import {
  generateKeyPairSync,
  privateDecrypt,
  constants as cryptoConstants,
} from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import type { LoxoneHttpConfig } from '@/config/loxone';
import { buildResponse } from '@/adapters/loxone/commands/responses';
import type { CommandResult, HandlerFn } from '@/adapters/loxone/commands/types';
import { decodeBase64Segment, safeJsonParse } from '@/adapters/loxone/commands/utils/payload';
import type { LoxoneConfigService } from '@/adapters/loxone/services/loxoneConfigService';
import { createLogger } from '@/shared/logging/logger';
import { loxonePairingMonitor } from '@/adapters/loxone/pairingMonitor';
import { applyTimezone, currentTimezone, isValidTimezone } from '@/shared/time/timezone';
import {
  buildSpotifyAuthLink,
  deleteSpotifyAccount,
  spotifyCallbackOrigin,
} from '@/adapters/content/providers/spotify/serviceAuth';
import type { NotifierPort } from '@/ports/NotifierPort';
import type { ConfigPort } from '@/ports/ConfigPort';
import type { ContentManager } from '@/adapters/content/contentManager';
import type { SpotifyInputService } from '@/adapters/inputs/spotify/spotifyInputService';
import type { LoxoneWsNotifier } from '@/adapters/loxone/ws/notifier';

type KeyMaterial = {
  modulusHex: string;
  exponent: number;
  publicKeyPem: string;
};

type JsonWebKey = {
  n?: string;
  e?: string;
};

let keyPair: { publicKey: KeyObject; privateKey: KeyObject } | null = null;
let cachedMaterial: KeyMaterial | null = null;
let cachedPublicPemSpki: string | null = null;

type ConfigHandlerOptions = {
  onRestart?: () => Promise<boolean>;
  notifier: NotifierPort;
  loxoneNotifier?: LoxoneWsNotifier;
  configService: LoxoneConfigService;
  configPort: ConfigPort;
  contentManager: ContentManager;
  spotifyInputService: SpotifyInputService;
  /** Fired after a Miniserver config was stored, so the heartbeat and the startup ping can run. */
  onConfigured?: () => void;
};

/**
 * Implements the core `/audio/cfg/*` command set.
 */
export function createConfigHandlers(config: LoxoneHttpConfig, options: ConfigHandlerOptions) {
  if (!keyPair) {
    keyPair = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicExponent: 0x10001,
    });
  }
  const keyMaterial = createKeyMaterial();
  const log = createLogger('Loxone', 'ConfigHandlers');
  const notifier = options.notifier;
  const configService = options.configService;
  const configPort = options.configPort;
  const contentManager = options.contentManager;
  const spotifyInputService = options.spotifyInputService;
  const loxoneNotifier = options.loxoneNotifier;

  return {
    ready: handler((command) =>
      buildResponse(command, 'ready', {
        session: Date.now(),
      }),
    ),
    getConfig: handler((command) => {
      const info = configService.getCurrentConfigInfo();
      log.info('miniserver asked for the stored config', { crc32: info.crc32 ?? null });
      loxonePairingMonitor.getConfig(info.crc32 ?? null);
      return buildEmptyResponseWithPayload(command, {
        crc32: info.crc32 ?? null,
        extensions: info.extensions ?? [],
      });
    }),
    getKey: handler((command) =>
      buildEmptyResponseWithPayload(command, [
        { pubkey: keyMaterial.modulusHex, exp: keyMaterial.exponent },
      ]),
    ),
    getKeyFull: handler((command) =>
      buildResponse(command, 'getkey', [{ pubkey: exportPublicKeyPemSpki() }]),
    ),
    identify: handler((command) =>
      buildEmptyResponseWithPayload(command, {
        mac: configPort.getSystemConfig()?.audioserver?.macId?.trim().toUpperCase() || config.macAddress,
        services: [],
      }),
    ),
    miniserverTime: handler((command) =>
      buildEmptyResponseWithPayload(command, Date.now()),
    ),
    // `audio/cfg/timezone/Europe/Berlin`: the zone spans the rest of the path.
    timezone: handler(async (command) => {
      const prefix = 'audio/cfg/timezone/';
      const normalized = command.replace(/^\/+/, '');
      let zone = normalized.startsWith(prefix) ? normalized.slice(prefix.length) : '';
      try {
        zone = decodeURIComponent(zone).trim();
      } catch {
        zone = zone.trim();
      }
      if (!isValidTimezone(zone)) {
        log.warn('miniserver sent an unknown time zone', { zone });
        return buildResponse(command, 'timezone', { error: 'invalid-timezone', timezone: currentTimezone() });
      }
      if (configPort.getSystemConfig()?.audioserver?.timezone !== zone) {
        await configPort.updateConfig((cfg) => {
          cfg.system.audioserver.timezone = zone;
        });
        log.info('time zone taken from the miniserver', { zone });
      }
      return buildResponse(command, 'timezone', { timezone: applyTimezone(zone) });
    }),
    restart: handler(async (command) => {
      loxoneNotifier?.notifyRestart();
      if (!options.onRestart) {
        return buildEmptyResponseWithPayload(command, true);
      }
      const ok = await options.onRestart();
      return buildEmptyResponseWithPayload(command, ok);
    }),
    diagnosis: handler(async (command) => {
      try {
        const cfg = configPort.getConfig();
        // This surface is reachable on the LAN gateway without authentication (it mirrors
        // the Loxone command dialect for devices), so the raw config — which carries the
        // user store and every service credential — must not go out verbatim. The values
        // are encrypted at rest, but topology plus ciphertext is still more than a
        // diagnosis needs, so strip anything secret-shaped before answering.
        return buildResponse(command, 'diagnosis', redactConfigSecrets(cfg ?? {}));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return buildResponse(command, 'diagnosis', {
          error: 'diagnosis-failed',
          message,
        });
      }
    }),
    setConfig: handler(async (command) => {
      // Base64 has '/' in its alphabet, so the payload is everything after the
      // prefix rather than one path segment.
      const prefix = 'audio/cfg/setconfig/';
      const normalized = command.replace(/^\/+/, '');
      const encoded = normalized.startsWith(prefix)
        ? normalized.slice(prefix.length).split('?')[0]
        : getSegment(command, 3);
      if (!encoded) {
        loxonePairingMonitor.setConfigFailed('missing-payload');
        return buildResponse(command, 'setconfig', {
          success: false,
          error: 'missing-payload',
        });
      }

      let segment = encoded;
      try {
        segment = decodeURIComponent(encoded);
      } catch {
        segment = encoded;
      }
      const decoded = decodeBase64Segment(segment);
      const parsed = safeJsonParse<unknown>(decoded);
      if (!parsed) {
        log.warn('miniserver config could not be read', { length: encoded.length });
        loxonePairingMonitor.setConfigFailed('invalid-config');
        return buildResponse(command, 'setconfig', {
          success: false,
          error: 'invalid-config',
        });
      }

      const crc32 = await configService.setRawAudioConfig({
        raw: parsed,
        rawString: decoded,
      });
      options.onConfigured?.();

      const info = configService.getCurrentConfigInfo();
      // The Miniserver reads the result under the last path segment it sent.
      return buildEmptyResponseWithPayload(command, {
        crc32: crc32 ?? info.crc32 ?? null,
        extensions: info.extensions ?? [],
      });
    }),
    setConfigTimestamp: handler(async (command) => {
      const timestamp = Number(getSegment(command, 3));
      if (!Number.isFinite(timestamp)) {
        return buildResponse(command, 'setconfigtimestamp', {
          success: false,
          error: 'invalid-timestamp',
        });
      }

      const info = configService.getCurrentConfigInfo();
      return buildResponse(command, 'setconfigtimestamp', {
        success: true,
        timestamp,
        crc32: info.crc32 ?? null,
      });
    }),
    setVolumes: handler(async (command) => {
      const encoded = getSegment(command, 3);
      if (!encoded) {
        return buildResponse(command, 'volumes', {
          success: false,
          error: 'missing-payload',
        });
      }

      const decoded = decodeBase64Segment(decodeURIComponent(encoded));
      const parsed = safeJsonParse<{ players?: unknown[] }>(decoded);

      if (!parsed?.players) {
        return buildResponse(command, 'volumes', {
          success: false,
          error: 'invalid-volume-payload',
        });
      }

      const count = await configService.applyVolumePreset(parsed.players);
      return buildResponse(command, 'volumes', { success: true, players: count });
    }),
    setDefaultVolume: handler(async (command) => {
      const [, , , zone, value] = command.split('/');
      const zoneId = Number(zone);
      const volume = Number(value);

      if (!Number.isFinite(zoneId) || !Number.isFinite(volume)) {
        return buildResponse(command, 'defaultvolume', {
          success: false,
          error: 'invalid-parameters',
        });
      }

      await configService.applyDefaultVolume(zoneId, volume);
      return buildResponse(command, 'defaultvolume', {
        success: true,
        value: volume,
      });
    }),
    setMaxVolume: handler(async (command) => {
      const [, , , zone, value] = command.split('/');
      const zoneId = Number(zone);
      const volume = Number(value);

      if (!Number.isFinite(zoneId) || !Number.isFinite(volume)) {
        return buildResponse(command, 'maxvolume', {
          success: false,
          error: 'invalid-parameters',
        });
      }

      await configService.applyMaxVolume(zoneId, volume);
      return buildResponse(command, 'maxvolume', {
        success: true,
        value: volume,
      });
    }),
    setEventVolumes: handler(async (command) => {
      const encoded = getSegment(command, 3);
      if (!encoded) {
        return buildResponse(command, 'eventvolumes', {
          success: false,
          error: 'missing-payload',
        });
      }

      const decoded = decodeBase64Segment(decodeURIComponent(encoded));
      const parsed = safeJsonParse<Record<string, unknown>>(decoded);
      const zoneId = parsed && typeof parsed.playerid === 'number' ? parsed.playerid : NaN;

      if (!parsed || !Number.isFinite(zoneId)) {
        return buildResponse(command, 'eventvolumes', {
          success: false,
          error: 'invalid-event-payload',
        });
      }

      const { playerid: _ignored, ...volumeUpdates } = parsed;
      await configService.applyEventVolumes(zoneId, volumeUpdates);
      return buildResponse(command, 'eventvolumes', { success: true, zone: zoneId });
    }),
    getEq: handler((command) => buildResponse(command, 'geteq', [])),
    playerName: handler(async (command) => {
      const encoded = getSegment(command, 3);
      if (!encoded) {
        return buildResponse(command, 'playername', {
          success: false,
          error: 'missing-player-payload',
        });
      }
      try {
        const decoded = decodeURIComponent(encoded);
        const jsonStr = decodeBase64Segment(decoded);
        const parsed = safeJsonParse<unknown>(jsonStr);
        if (!parsed) {
          throw new Error('player payload is not valid JSON');
        }
        const updates = extractPlayerNameUpdates(parsed);
        if (!updates.length) {
          return buildResponse(command, 'playername', { success: true, result: '' });
        }
        await configService.applyPlayerNames(updates);
        log.info('updated player names', {
          updates: updates.length,
          zones: updates.map((u) => u.zoneId),
        });
        return buildResponse(command, 'playername', { success: true, result: '' });
      } catch (error) {
        log.warn('failed to apply player names', {
          message: error instanceof Error ? error.message : String(error),
        });
        return buildResponse(command, 'playername', {
          success: false,
          error: 'invalid-player-payload',
        });
      }
    }),
    serviceCfgGetLink: handler(async (command) => {
      const parts = command.split('/');
      const service = (parts[4] ?? parts[3] ?? '').toLowerCase();

      if (service !== 'spotify') {
        return buildResponse(command, 'servicecfg', { link: '' });
      }

      const cfg = configPort.getConfig();
      const callbackOrigin = spotifyCallbackOrigin(undefined, cfg.system?.audioserver?.ip);
      try {
        const link = buildSpotifyAuthLink({ callbackOrigin }, configPort);
        return buildResponse(command, 'servicecfg', { link });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return buildResponse(command, 'servicecfg', { link: '', error: message });
      }
    }),
    serviceCfgDelete: handler(async (command) => {
      const parts = command.split('/');
      const service = (parts[4] ?? '').toLowerCase();
      const userId = parts[5] ?? '';

      if (service === 'spotify' && userId) {
        await deleteSpotifyAccount(configPort, userId, notifier, contentManager, spotifyInputService);
        // notify frontend to refresh service state
        configService.notifyReloadMusicApp('userdel', 'spotify', userId);
      }

      loxoneNotifier?.notifyServiceChanged();

      return buildResponse(command, 'servicecfg', { action: 'deleted', error: 0 });
    }),
  };
}

function handler(
  fn: (command: string, payload?: Buffer) => CommandResult | Promise<CommandResult>,
): HandlerFn {
  return (command, payload) => fn(command, payload);
}

function buildEmptyResponseWithPayload(
  command: string,
  payload: unknown,
): CommandResult {
  const name = inferName(command);
  return buildResponse(command, name, payload as CommandResult['payload']);
}

function inferName(command: string): string {
  const parts = command.split('/').filter(Boolean);
  return parts.pop() ?? 'response';
}

function getSegment(command: string, index: number): string | undefined {
  return command.split('/')[index];
}

function createKeyMaterial(): KeyMaterial {
  if (cachedMaterial) {
    return cachedMaterial;
  }
  if (!keyPair) {
    keyPair = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicExponent: 0x10001,
    });
  }
  const { publicKey } = keyPair;

  const publicKeyPem = publicKey.export({ type: 'pkcs1', format: 'pem' }) as string;
  const jwk = publicKey.export({ format: 'jwk' }) as JsonWebKey;

  const modulusHex = jwk.n
    ? Buffer.from(jwk.n.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('hex')
    : '';
  const exponentBuffer = jwk.e
    ? Buffer.from(jwk.e.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
    : Buffer.from([0x01, 0x00, 0x01]);
  const exponent = exponentBuffer.readUIntBE(0, exponentBuffer.length);

  cachedMaterial = { modulusHex, exponent, publicKeyPem };
  return cachedMaterial;
}

function exportPublicKeyPemSpki(): string {
  if (cachedPublicPemSpki) {
    return cachedPublicPemSpki;
  }
  if (!keyPair) {
    keyPair = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicExponent: 0x10001,
    });
  }
  cachedPublicPemSpki = keyPair.publicKey.export({ type: 'spki', format: 'pem' }) as string;
  return cachedPublicPemSpki;
}

function ensureKeyPair(): { publicKey: KeyObject; privateKey: KeyObject } {
  if (!keyPair) {
    keyPair = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicExponent: 0x10001,
    });
  }
  return keyPair;
}

export function decryptWithAudioCfgKey(cipherBase64: string | undefined): string | null {
  if (!cipherBase64) {
    return null;
  }
  const keys = ensureKeyPair();
  try {
    const decrypted = privateDecrypt(
      {
        key: keys.privateKey,
        padding: cryptoConstants.RSA_PKCS1_PADDING,
      },
      Buffer.from(cipherBase64, 'base64'),
    );
    return decrypted.toString('utf8');
  } catch {
    return null;
  }
}

function extractPlayerNameUpdates(payload: unknown): Array<{ zoneId: number; name: string }> {
  const updates: Array<{ zoneId: number; name: string }> = [];

  const visit = (entry: unknown): void => {
    if (!entry || typeof entry !== 'object') {
      return;
    }
    const candidate = entry as Record<string, unknown>;
    const zoneId = Number(
      candidate.playerid ?? candidate.id ?? candidate.zoneid ?? candidate.zoneId,
    );
    const rawName =
      typeof candidate.name === 'string'
        ? candidate.name
        : typeof candidate.title === 'string'
          ? candidate.title
          : undefined;
    const trimmed = rawName?.trim();
    if (Number.isFinite(zoneId) && trimmed) {
      updates.push({ zoneId, name: trimmed });
    }
  };

  if (Array.isArray(payload)) {
    payload.forEach(visit);
  } else if (payload && typeof payload === 'object') {
    const container: unknown =
      (payload as Record<string, unknown>).players ??
      (payload as Record<string, unknown>).player;
    if (Array.isArray(container)) {
      container.forEach(visit);
    } else if (container && typeof container === 'object') {
      Object.values(container).forEach(visit);
    } else {
      visit(payload);
    }
  }

  const deduped = new Map<number, string>();
  for (const update of updates) {
    deduped.set(update.zoneId, update.name);
  }
  return Array.from(deduped.entries()).map(([zoneId, name]) => ({ zoneId, name }));
}

/** The placeholder a redacted secret is replaced with, so the diagnosis still shows the
 *  key existed without disclosing its value. */
export const REDACTED_PLACEHOLDER = '[redacted]';

/**
 * Keys whose value is a credential, matched case-insensitively anywhere in the key name.
 * Deliberately broad: a diagnosis never needs any of these, so over-redacting is the safe
 * side of the trade-off. Public, non-secret identifiers that the UI needs to read back
 * (a Spotify application's client id) are exempt below.
 */
const SECRET_KEY_PATTERN =
  /(password|passwd|secret|token|refresh|credential|cookie|apikey|api_key|privatekey|private_key|authhash|auth_hash|sessionkey|session_key)/i;

/** Keys that look secret-shaped but are public identifiers a diagnosis should keep. */
const SECRET_KEY_EXCEPTIONS = /^(clientid|client_id)$/i;

/**
 * Deep-copy a value with every credential-shaped field replaced by {@link REDACTED_PLACEHOLDER}.
 *
 * Used for the unauthenticated `audio/cfg/diagnosis` response. Never mutates the input, so the
 * live config is untouched. Arrays and nested objects are walked; non-object values pass through.
 */
export function redactConfigSecrets<T>(value: T, seen: WeakSet<object> = new WeakSet()): T {
  if (Array.isArray(value)) {
    return value.map((entry) => redactConfigSecrets(entry, seen)) as unknown as T;
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  // Guard against a cyclic config graph so redaction cannot recurse forever.
  if (seen.has(value as object)) {
    return value;
  }
  seen.add(value as object);
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEY_PATTERN.test(key) && !SECRET_KEY_EXCEPTIONS.test(key)) {
      // Keep empty/absent values legible rather than claiming a secret where there is none.
      result[key] =
        entry === undefined || entry === null || entry === '' ? entry : REDACTED_PLACEHOLDER;
      continue;
    }
    result[key] = redactConfigSecrets(entry, seen);
  }
  return result as T;
}
