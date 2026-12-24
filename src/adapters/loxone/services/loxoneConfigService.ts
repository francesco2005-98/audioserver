import { isIP } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { normalizeSerial } from '@/shared/utils/mac';
import { asyncCrc32 } from '@/shared/utils/crc32';
import { createLogger } from '@/shared/logging/logger';
import { loxonePairingMonitor } from '@/adapters/loxone/pairingMonitor';
import type { AudioServerConfig, AudioserverExtensionConfig } from '@/domain/config/types';
import { extractZonesFromLoxoneConfig, buildZoneConfigs } from '@/adapters/loxone/services/loxoneZoneExtractor';
import type { ZoneManagerFacade } from '@/application/zones/createZoneManager';
import type { ConfigPort } from '@/ports/ConfigPort';
import type { ContentManager } from '@/adapters/content/contentManager';
import type { NotifierPort } from '@/ports/NotifierPort';

type RawConfigPayload = {
  raw: unknown;
  rawString: string;
};

/**
 * Lightweight domain service that exposes configuration operations required by
 * the Loxone HTTP handlers.
 */
export class LoxoneConfigService {
  private readonly log = createLogger('Loxone', 'ConfigService');
  /** Host we already classified, so a later config push does not probe again. */
  private confirmedProtocol: { host: string; port: number } | null = null;

  constructor(
    private readonly zoneManager: ZoneManagerFacade,
    private readonly configPort: ConfigPort,
    private readonly contentManager: ContentManager,
    private readonly notifier: NotifierPort,
  ) {}

  private get zones(): ZoneManagerFacade {
    return this.zoneManager;
  }

  private get config(): ConfigPort {
    return this.configPort;
  }

  private get content(): ContentManager {
    return this.contentManager;
  }

  private get notifications(): NotifierPort {
    return this.notifier;
  }

  public getCurrentConfigInfo(): {
    crc32: string | null;
    extensions: Array<{ serial: string; mac: string; name: string }>;
  } {
    const cfg = this.config.getConfig();
    return {
      crc32: cfg.rawAudioConfig.crc32,
      // setconfig names an extension by `serial`, the earlier reply used `mac`. Both carry it,
      // since nothing says which one the Miniserver reads back.
      extensions: (cfg.system.audioserver.extensions ?? []).flatMap((extension) => {
        const serial = normalizeSerial(extension.mac);
        if (!serial) return [];
        const name = extension.name?.trim() || fallbackExtensionName(serial);
        return [{ serial, mac: serial, name }];
      }),
    };
  }

  /** Registers one more Stereo Extension and returns its serial. The Miniserver learns it from getconfig. */
  public async addExtension(name?: string): Promise<{ mac: string; name: string }> {
    const created = await addAudioserverExtension(this.config, name);
    this.log.info('stereo extension added', created);
    return created;
  }

  public async removeExtension(mac: string): Promise<void> {
    await removeAudioserverExtension(this.config, mac);
  }

  public async setRawAudioConfig(payload: RawConfigPayload): Promise<string | null> {
    let crc32: string | null = null;

    await this.config.updateConfig(async (cfg) => {
      const matched = await this.applySystemMetadata(cfg, payload.raw);
      if (!matched) {
        // Storing its checksum would tell the Miniserver the project has arrived, and it
        // would never send one for this server again.
        return;
      }
      crc32 = await this.persistRawConfig(cfg, payload);
      this.extractZonesFromPayload(cfg, payload.raw);
      await this.zones.replaceAll(cfg.zones, cfg.inputs, cfg.groups ?? null);
      this.content.refreshFromConfig();
    });

    return crc32;
  }

  public async applyVolumePreset(players: unknown[]): Promise<number> {
    const entries = Array.isArray(players) ? players : [];
    let updated = 0;

    await this.config.updateConfig((cfg) => {
      entries.forEach((entry) => {
        if (!entry || typeof entry !== 'object') {
          return;
        }
        const payload = entry as Record<string, unknown>;
        const zoneId = Number(payload.playerid);
        if (!Number.isFinite(zoneId)) {
          return;
        }
        const zone = cfg.zones.find((z) => z.id === zoneId);
        if (!zone) {
          this.log.debug('volume preset ignored; unknown zone', { zoneId });
          return;
        }
        const volumes = zone.volumes as unknown as Record<string, number>;
        let changed = false;
        for (const [key, value] of Object.entries(payload)) {
          if (key in volumes && typeof value === 'number') {
            volumes[key] = value;
            changed = true;
          }
        }
        if (changed) {
          updated += 1;
        }
      });
    });

    this.log.info('volume preset applied', {
      players: entries.length,
      updated,
    });
    return updated;
  }

  public async applyDefaultVolume(zoneId: number, value: number): Promise<void> {
    await this.updateZone(zoneId, (zone) => {
      zone.volumes.default = value;
    });
  }

  public async applyMaxVolume(zoneId: number, value: number): Promise<void> {
    await this.updateZone(zoneId, (zone) => {
      zone.volumes.maxVolume = value;
    });
  }

  public async applyEventVolumes(
    zoneId: number,
    updater: Record<string, unknown>,
  ): Promise<boolean> {
    let applied = false;
    await this.config.updateConfig((cfg) => {
      const zone = cfg.zones.find((z) => z.id === zoneId);
      if (!zone) {
        this.log.warn('zone not found for event volumes update', { zoneId });
        return;
      }
      const volumes = zone.volumes as unknown as Record<string, number>;
      for (const [key, value] of Object.entries(updater)) {
        if (typeof value === 'number' && Number.isFinite(value) && key in volumes) {
          volumes[key] = value;
          applied = true;
        }
      }
    });
    return applied;
  }

  public async applyPlayerNames(
    updates: Array<{ zoneId: number; name: string }>,
  ): Promise<void> {
    if (!updates.length) {
      return;
    }
    await this.config.updateConfig((cfg) => {
      for (const { zoneId, name } of updates) {
        const zone = cfg.zones.find((z) => z.id === zoneId);
        if (zone) {
          zone.name = name;
        } else {
          this.log.debug('player name update ignored; unknown zone', { zoneId, name });
        }
      }
    });
    updates.forEach(({ zoneId, name }) => this.zones.renameZone(zoneId, name));
  }

  private async updateZone(
    zoneId: number,
    updateFn: (zone: AudioServerConfig['zones'][number]) => void,
  ): Promise<void> {
    await this.config.updateConfig((cfg) => {
      const zone = cfg.zones.find((z) => z.id === zoneId);
      if (!zone) {
        this.log.warn('zone not found for config update', { zoneId });
        return;
      }
      updateFn(zone);
    });
  }

  private async persistRawConfig(
    cfg: AudioServerConfig,
    payload: RawConfigPayload,
  ): Promise<string> {
    const crc32 = await this.computeCrc(payload.rawString);
    cfg.rawAudioConfig = {
      raw: payload.raw,
      rawString: payload.rawString,
      crc32,
    };
    return crc32;
  }

  public notifyReloadMusicApp(
    action: 'useradd' | 'userdel',
    provider: string,
    userId: string,
  ): void {
    this.notifications.notifyReloadMusicApp(action, provider, userId);
  }

  private extractZonesFromPayload(cfg: AudioServerConfig, parsed: unknown): void {
    const macId = cfg.system.audioserver.macId?.trim().toUpperCase();
    if (!macId || !parsed) {
      return;
    }

    const descriptors = extractZonesFromLoxoneConfig(parsed, macId);
    if (!descriptors.length) {
      return;
    }

    cfg.zones = buildZoneConfigs(descriptors, cfg.zones ?? []);
  }

  private async computeCrc(rawString: string): Promise<string> {
    return asyncCrc32(rawString);
  }

  /** Returns whether the project had a section for this server. */
  private async applySystemMetadata(cfg: AudioServerConfig, parsed: unknown): Promise<boolean> {
    let macId = cfg.system.audioserver.macId?.trim().toUpperCase();
    const serials = this.serverSerials(parsed);
    let section = macId ? this.findServerSection(parsed, macId) : undefined;
    let adopted = false;
    // The Miniserver only pushes to the box it means. A single section under a
    // different serial is this server under the serial Loxone Config carries,
    // typically one left over from a previous installation.
    if (!section && serials.length === 1 && serials[0]) {
      adopted = true;
      this.log.warn('miniserver config is for another serial; adopting it', {
        serial: macId ?? null,
        adopted: serials[0],
      });
      macId = serials[0];
      changeAudioserverSerial(cfg, macId);
      section = this.findServerSection(parsed, macId);
    }
    this.log.info('miniserver config received', {
      serial: macId ?? null,
      matched: Boolean(section),
      serials,
    });
    loxonePairingMonitor.setConfig({ serial: macId ?? null, serials, matched: Boolean(section), adopted });
    if (!macId || !section) {
      return false;
    }

    const serverIp = this.normalizeString(section.host);
    const name = this.normalizeString(section.name);
    const uuid = this.normalizeString(section.uuid);
    const hostIp = this.normalizeString(section.ip);
    const hostPort = this.normalizePort(section.port);
    const masterSerial = this.normalizeString(section.master);

    if (serverIp) {
      cfg.system.audioserver.ip = serverIp;
    }
    if (name) {
      cfg.system.audioserver.name = name;
    }
    if (uuid) {
      cfg.system.audioserver.uuid = uuid;
    }
    cfg.system.audioserver.paired = true;

    if (Array.isArray(section.extensions)) {
      cfg.system.audioserver.extensions = mergeExtensions(
        macId,
        section.extensions,
        cfg.system.audioserver.extensions ?? [],
        // Still the previous project: the new one is stored after this.
        this.projectExtensionSerials(cfg, macId),
      );
    }

    if (hostIp) {
      const previousIp = cfg.system.miniserver.ip;
      const previousPort = cfg.system.miniserver.port;
      // The admin login asks the Miniserver, and this command needs no login. So the first
      // address is trusted, and a later one only once an admin confirms it.
      cfg.system.miniserver.loginHost ??= previousIp || hostIp;
      if (cfg.system.miniserver.loginHost !== hostIp) {
        this.log.warn('miniserver address changed; confirm it in the admin to log in with loxone users', {
          confirmed: cfg.system.miniserver.loginHost,
          received: hostIp,
        });
      }
      cfg.system.miniserver.ip = hostIp;
      if (hostPort !== undefined) {
        cfg.system.miniserver.port = hostPort;
      }
      const nextPort = cfg.system.miniserver.port;
      const endpointChanged = previousIp !== hostIp || previousPort !== nextPort;
      const alreadyConfirmed =
        this.confirmedProtocol?.host === hostIp && this.confirmedProtocol.port === nextPort;
      if (
        typeof nextPort === 'number' &&
        (endpointChanged || !alreadyConfirmed)
      ) {
        const detected = await this.detectProtocolViaTlsProbe(hostIp, nextPort);
        // A timeout is inconclusive. Recording it as HTTP made every later login
        // use the wrong scheme, and the same port never triggered another probe.
        if (detected) {
          cfg.system.miniserver.protocol = detected;
          this.confirmedProtocol = { host: hostIp, port: nextPort };
        } else if (endpointChanged) {
          this.confirmedProtocol = null;
        }
      }
    }
    if (masterSerial) {
      cfg.system.miniserver.serial = masterSerial;
    }
    return true;
  }

  /** Serials of the extensions in the project stored last. */
  private projectExtensionSerials(cfg: AudioServerConfig, macId: string): Set<string> {
    const section = this.findServerSection(cfg.rawAudioConfig?.raw, macId);
    const entries: unknown[] = Array.isArray(section?.extensions) ? section.extensions : [];
    return new Set(
      entries
        .map((entry) => normalizeSerial((entry as { serial?: unknown } | null)?.serial))
        .filter(Boolean),
    );
  }

  private serverSerials(parsed: unknown): string[] {
    if (!Array.isArray(parsed)) {
      return [];
    }
    const serials = new Set<string>();
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') {
        continue;
      }
      for (const [key, value] of Object.entries(entry as Record<string, unknown>)) {
        const serial = key.trim().toUpperCase();
        if (/^[0-9A-F]{12}$/.test(serial) && value && typeof value === 'object') {
          serials.add(serial);
        }
      }
    }
    return [...serials];
  }

  private findServerSection(parsed: unknown, macId: string): any | undefined {
    if (!Array.isArray(parsed)) {
      return undefined;
    }
    const needle = macId.trim().toUpperCase();
    const items: Record<string, unknown>[] = parsed as Record<string, unknown>[];
    for (let index = 0; index < items.length; index += 1) {
      const entry: Record<string, unknown> | undefined = items[index];
      if (!entry || typeof entry !== 'object') {
        continue;
      }
      const matchKey = Object.keys(entry).find(
        (key) => key.trim().toUpperCase() === needle,
      );
      if (matchKey) {
        return entry[matchKey];
      }
    }
    return undefined;
  }

  private normalizeString(value: unknown): string | undefined {
    if (typeof value !== 'string') {
      return undefined;
    }
    const trimmed = value.trim();
    return trimmed || undefined;
  }

  private normalizePort(value: unknown): number | undefined {
    let parsed: number | undefined;
    if (typeof value === 'number' && Number.isFinite(value)) {
      parsed = value;
    } else if (typeof value === 'string' && value.trim()) {
      parsed = Number.parseInt(value.trim(), 10);
    }

    if (parsed === undefined) {
      return undefined;
    }
    if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
      return undefined;
    }
    return parsed;
  }

  private async detectProtocolViaTlsProbe(
    host: string,
    port: number,
  ): Promise<'http' | 'https' | null> {
    const socketHost = this.normalizeSocketHost(host);
    if (!socketHost) {
      return null;
    }

    const detected = await new Promise<'http' | 'https' | null>((resolve) => {
      let settled = false;
      const finish = (result: 'http' | 'https' | null): void => {
        if (settled) {
          return;
        }
        settled = true;
        resolve(result);
      };

      const socket = tlsConnect(
        {
          host: socketHost,
          port,
          rejectUnauthorized: false,
          servername: isIP(socketHost) ? undefined : socketHost,
          timeout: 1500,
        },
        () => {
          socket.end();
          finish('https');
        },
      );

      // A TLS alert on a plain HTTP port is "http". No route or a timeout says nothing,
      // so the next config push tries again instead of sticking on the wrong scheme.
      socket.once('error', (err: NodeJS.ErrnoException) => {
        const code = err.code ?? '';
        if (
          code === 'ETIMEDOUT' ||
          code === 'ECONNREFUSED' ||
          code === 'EHOSTUNREACH' ||
          code === 'ENETUNREACH' ||
          code === 'ECONNRESET'
        ) {
          finish(null);
          return;
        }
        finish('http');
      });
      socket.once('timeout', () => {
        socket.destroy();
        finish(null);
      });
      socket.once('close', () => finish(null));
    });

    return detected;
  }

  private normalizeSocketHost(host: string): string {
    const trimmed = host.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      return trimmed.slice(1, -1).trim();
    }
    return trimmed;
  }

}

const MAX_EXTENSIONS = 10;

/**
 * Told when the set of extensions changes from this side.
 *
 * The Miniserver learns about a device from the hardware events, and those used to go out only
 * when it connected. An extension added in the admin afterwards stayed unknown until the next
 * reconnect, so the Tree Turbo search had nothing to list.
 */
const extensionListeners = new Set<() => void>();

export function onExtensionsChanged(listener: () => void): () => void {
  extensionListeners.add(listener);
  return () => {
    extensionListeners.delete(listener);
  };
}

function extensionsChanged(): void {
  for (const listener of extensionListeners) {
    try {
      listener();
    } catch {
      // One listener failing must not stop the others or the request.
    }
  }
}

function fallbackExtensionName(serial: string): string {
  return `Stereo Extension ${serial.slice(-4)}`;
}

/** The lowest number no extension is named after, so removing one does not lead to two of a name. */
function defaultExtensionName(existing: readonly AudioserverExtensionConfig[]): string {
  const taken = new Set(existing.map((entry) => entry.name?.trim().toLowerCase()));
  let index = 1;
  while (taken.has(`stereo extension ${index}`)) {
    index += 1;
  }
  return `Stereo Extension ${index}`;
}

/**
 * The extensions after a project arrived: its own, plus those added here that no project has
 * listed yet.
 *
 * An extension is added in the admin first and paired in Loxone Config afterwards. Any deploy in
 * between carries a project without it, and taking that list as complete removed the extension
 * again before it could be paired. One that an earlier project did list and this one does not was
 * deleted in Loxone Config, so that one goes.
 */
function mergeExtensions(
  baseMac: string,
  entries: unknown[],
  existing: readonly AudioserverExtensionConfig[],
  previouslyInProject: ReadonlySet<string>,
): AudioserverExtensionConfig[] {
  const base = normalizeSerial(baseMac);
  const known = new Map(existing.map((entry) => [normalizeSerial(entry.mac), entry]));
  const listed = entries
    .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object')
    .map((entry) => ({
      serial: normalizeSerial(entry.serial),
      name: typeof entry.name === 'string' ? entry.name.trim() : '',
    }));
  // Serials the project states are taken first: a zone refers to its extension by serial, so
  // an entry without one must not be given a serial that a later entry owns.
  const stated = new Set([base, ...listed.map((entry) => entry.serial)].filter(Boolean));
  const seen = new Set<string>([base]);
  const merged: AudioserverExtensionConfig[] = [];
  for (const entry of listed) {
    let mac: string | null = entry.serial;
    if (!mac || seen.has(mac)) {
      mac = nextExtensionSerial(base, [...stated, ...seen]);
    }
    if (!mac) {
      continue;
    }
    seen.add(mac);
    merged.push({ mac, name: entry.name || known.get(mac)?.name?.trim() || fallbackExtensionName(mac) });
  }
  for (const [mac, entry] of known) {
    if (mac && !seen.has(mac) && !previouslyInProject.has(mac)) {
      merged.push({ mac, name: entry.name?.trim() || fallbackExtensionName(mac) });
    }
  }
  return merged;
}

/**
 * Gives the server another serial. Its own zones move along, otherwise they look like they
 * sit on an extension, and the stored checksum is dropped so the Miniserver sends the
 * project for the new serial instead of finding it already delivered.
 */
export function changeAudioserverSerial(cfg: AudioServerConfig, macId: string): void {
  const previous = normalizeSerial(cfg.system.audioserver.macId);
  const next = normalizeSerial(macId);
  cfg.system.audioserver.macId = next;
  if (previous === next) {
    return;
  }
  cfg.system.audioserver.extensions = (cfg.system.audioserver.extensions ?? []).filter(
    (entry) => normalizeSerial(entry.mac) !== next,
  );
  for (const zone of cfg.zones ?? []) {
    if (previous && normalizeSerial(zone.sourceMac) === previous) {
      zone.sourceMac = next;
      if (zone.sourceSerial !== undefined) {
        zone.sourceSerial = next;
      }
    }
  }
  if (cfg.rawAudioConfig) {
    cfg.rawAudioConfig.crc32 = null;
  }
}

export async function addAudioserverExtension(
  configPort: ConfigPort,
  name?: string,
): Promise<{ mac: string; name: string }> {
  let created: { mac: string; name: string } | null = null;
  await configPort.updateConfig((cfg) => {
    const base = cfg.system.audioserver.macId ?? '';
    const existing = cfg.system.audioserver.extensions ?? [];
    if (existing.length >= MAX_EXTENSIONS) {
      throw new Error('extension-limit');
    }
    const serial = nextExtensionSerial(base, existing.map((entry) => entry.mac));
    if (!serial) {
      throw new Error('extension-serial');
    }
    created = { mac: serial, name: name?.trim() || defaultExtensionName(existing) };
    cfg.system.audioserver.extensions = [...existing, created];
  });
  if (!created) {
    throw new Error('extension-serial');
  }
  extensionsChanged();
  return created;
}

export async function removeAudioserverExtension(configPort: ConfigPort, mac: string): Promise<void> {
  const needle = normalizeSerial(mac);
  if (!needle) {
    throw new Error('extension-serial');
  }
  await configPort.updateConfig((cfg) => {
    const existing = cfg.system.audioserver.extensions ?? [];
    const remaining = existing.filter((entry) => normalizeSerial(entry.mac) !== needle);
    if (remaining.length === existing.length) {
      throw new Error('extension-not-found');
    }
    // Loxone Config put zones on it and would bring it back with the next deploy.
    if ((cfg.zones ?? []).some((zone) => normalizeSerial(zone.sourceMac) === needle)) {
      throw new Error('extension-in-use');
    }
    cfg.system.audioserver.extensions = remaining;
  });
  extensionsChanged();
}

/** The next free serial after the Audioserver's own, skipping any already taken. */
export function nextExtensionSerial(baseMac: string, taken: Array<string | undefined>): string | null {
  const normalized = baseMac.replace(/[^0-9A-F]/gi, '').toUpperCase();
  if (!/^[0-9A-F]{12}$/.test(normalized)) {
    return null;
  }
  const used = new Set(
    taken
      .map((value) => value?.replace(/[^0-9A-F]/gi, '').toUpperCase())
      .filter((value): value is string => Boolean(value)),
  );
  used.add(normalized);
  let value = BigInt(`0x${normalized}`);
  for (let step = 0; step < 64; step += 1) {
    value += 1n;
    const serial = value.toString(16).toUpperCase().padStart(normalized.length, '0');
    if (!used.has(serial)) {
      return serial;
    }
  }
  return null;
}
