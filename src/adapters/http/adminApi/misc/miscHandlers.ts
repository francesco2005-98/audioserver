import type { IncomingMessage, ServerResponse } from 'node:http';
import { createWriteStream, promises as fs, existsSync, readFileSync } from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { isDevBuild, readBuildChannel, readBuildVersion, readGitBranch, readPackageVersion } from '@/shared/serverVersion';
import { compareVersions } from '@/shared/semver';
import {
  describeBundle,
  readBundleManifest,
  readCoreBundleRequirements,
  rejectIfCoreTooOld,
  type WebBundleName,
} from '@/shared/bundleManifest';
import type { ComponentLogger } from '@/shared/logging/logger';
import { logManager } from '@/shared/logging/logger';
import { logBuffer } from '@/shared/logging/logBuffer';
import type { LogLevel } from '@/types/logLevel';
import type { ConfigPort } from '@/ports/ConfigPort';
import { hasAdminUser } from '@/application/auth/localUsers';
import type { GroupManagerReadPort } from '@/application/groups/groupManager';
import type { SnapcastCore } from '@/adapters/outputs/snapcast/snapcastCore';
import type { Route } from '@/adapters/http/adminApi/routeTypes';
import type { LoxoneWsNotifier } from '@/adapters/loxone/ws/notifier';
import { loxonePairingMonitor } from '@/adapters/loxone/pairingMonitor';
import { currentTimezone, localIsoTimestamp, utcOffset } from '@/shared/time/timezone';
import type { AudioserverCorePeerRegistry } from '@/adapters/discovery/audioserverCorePeerRegistry';
import { buildAudioServersList } from '@/adapters/discovery/audioServersList';
import { fetchUpstreamJson } from '@/adapters/http/adminApi/misc/upstreamJson';
import {
  bundleAssetUrl,
  resolveBundleRelease,
  type ReleaseChannel,
  type ResolvedBundleRelease,
} from '@/shared/bundleRelease';
import { moveDir, pathExists } from '@/adapters/http/adminApi/misc/bundleFiles';
import { runCommand } from '@/adapters/http/adminApi/misc/runCommand';
import {
  installServerBundle,
  isServerDowngrade,
  readStagedServerVersion,
} from '@/adapters/http/adminApi/misc/serverBundleInstall';
import { createUpdateChecker } from '@/adapters/http/adminApi/misc/updateCheck';

const ADDON_PACKAGE_PREFIX = '@audioserver/node-';

function ttlFromEnv(name: string, fallbackMs: number): number {
  const raw = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(raw) && raw > 0 ? raw * 1000 : fallbackMs;
}

/**
 * One checker for the whole process, so every admin browser, tab and device behind one
 * IP shares a single set of upstream queries instead of each spending from the same
 * GitHub budget on every page load.
 *
 * GitHub release lookups are rate-limited (60 req/h per IP unauthenticated, 5000 with
 * a `GITHUB_TOKEN`) so core/UI/player tags refresh on a slow cadence. npm has no such
 * limit, so component packages refresh fast — that is where "new version → button
 * within ~a minute, no page refresh" comes from. Both TTLs are overridable (seconds).
 */
const updateChecker = createUpdateChecker({
  fetchJson: fetchUpstreamJson,
  // Not the bundled ones: a version under their name on npm is somebody else's package.
  declaredPackages: () =>
    Object.fromEntries(
      Object.entries(readDeclaredAddonPackages()).filter(([, range]) => !range.startsWith('file:')),
    ),
  githubTtlMs: ttlFromEnv('UPDATE_CHECK_GITHUB_TTL_S', 15 * 60 * 1000),
  npmTtlMs: ttlFromEnv('UPDATE_CHECK_NPM_TTL_S', 60 * 1000),
});

type AdminUiUpdateRequest = { release?: string };

type AdminUiUpdateResult = {
  ok: boolean;
  release: string;
  distUrl: string;
  targetDir: string;
  updatedAt?: string;
  error?: string;
  /**
   * Why it did not happen, when the answer is not "something broke".
   *
   * `core-too-old` is the bundle refusing this server rather than a failure to install,
   * and the route turns it into a 409 so the UI can say which core is needed instead of
   * showing the red box it shows for a download that died halfway.
   */
  reason?: 'core-too-old';
  /** The same text as `error`, under the key the Admin UI's error handler reads. */
  message?: string;
  /** The `minCore` the rejected bundle asked for, and what this server runs. */
  requiredCore?: string;
  runningCore?: string;
  /** The version that was installed, read back from the swapped-in manifest. */
  installed?: string | null;
};

/** Result of a server-core update. Extends the web-bundle shape with the
 *  dependency-sync + restart signals that only apply to the backend. */
type ServerUpdateResult = {
  ok: boolean;
  release: string;
  distUrl: string;
  targetDir: string;
  /** True when the lockfile changed and node_modules was brought in line with it. */
  depsChanged?: boolean;
  /** New code is staged but only takes effect after a process restart. */
  restartRequired?: boolean;
  /** Whether this deployment will restart itself (containerized/supervised). */
  willRestart?: boolean;
  updatedAt?: string;
  error?: string;
  /** The channel's newest release is not newer than what runs here; answered with a 409. */
  reason?: 'not-newer';
  /** The same text as `error`, under the key the Admin UI's error handler reads. */
  message?: string;
};

export type RuntimeConfigSlice = {
  loxone: { firmwareVersion: string; apiVersion: string };
  http: { publicDir: string };
};

export type MiscHandlerDeps = {
  log: ComponentLogger;
  configPort: ConfigPort;
  groupManager: GroupManagerReadPort;
  snapcastCore: SnapcastCore;
  runtimeConfig: RuntimeConfigSlice;
  onReinitialize?: () => Promise<boolean>;
  onSoftRestart?: () => Promise<boolean>;
  onLoxoneToggle?: (enabled: boolean) => Promise<void>;
  loxoneNotifier?: LoxoneWsNotifier;
  audioserverCorePeers: AudioserverCorePeerRegistry;
  /**
   * Versions the speakers are running, oldest first.
   *
   * Here rather than on its own screen because "something is behind" has one home in this UI: the
   * chip in the shell reads this payload, and a speaker left on an old build is exactly the kind of
   * thing nobody goes looking for.
   */
  audioserverClientVersions?: () => string[];
  /** Whether this request carries a valid admin session; see handleInfo. */
  isAuthenticated: (req: IncomingMessage) => boolean;
  readJsonBody: (req: IncomingMessage, res: ServerResponse, maxBytes?: number) => Promise<unknown>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
};

/**
 * A refused bundle is not a broken server.
 *
 * 409 rather than 500, because nothing went wrong: the install was declined because this
 * core is older than the bundle requires, the previous bundle is untouched, and the fix is
 * an action the user takes (update the core first) rather than a retry.
 */
function webBundleFailureStatus(result: AdminUiUpdateResult): number {
  return result.reason === 'core-too-old' ? 409 : 500;
}

export function buildMiscRoutes(deps: MiscHandlerDeps): Route[] {
  // In-flight gates — captured by handler closures so the update routes reject
  // overlapping requests with 409.
  let adminUiUpdateInFlight: Promise<AdminUiUpdateResult> | null = null;
  let playerUpdateInFlight: Promise<AdminUiUpdateResult> | null = null;
  let serverUpdateInFlight: Promise<ServerUpdateResult> | null = null;
  const containerized = detectContainerized();

  return [
    {
      method: 'POST',
      pattern: /^\/snapcast\/clients\/([^/]+)\/stream$/,
      handler: async (req, res, match) => {
        const clientId = decodeURIComponent(match[1] ?? '').trim();
        const body = (await deps.readJsonBody(req, res)) as { streamId?: string } | null;
        if (res.writableEnded) {
          return;
        }
        const streamId = body?.streamId?.trim();
        if (!clientId || !streamId) {
          deps.sendJson(res, 400, { error: 'invalid-snapcast-mapping' });
          return;
        }
        const result = deps.snapcastCore.setClientStream(clientId, streamId);
        deps.sendJson(res, 200, { clientId, streamId, ...result });
      },
    },
    {
      method: 'POST',
      pattern: /^\/setup\/reinitialize$/,
      handler: async (_req, res) => handleReinitialize(res, deps),
    },
    {
      method: 'POST',
      pattern: /^\/setup\/restart$/,
      handler: async (_req, res) => handleSoftRestart(res, deps),
    },
    {
      method: 'POST',
      pattern: /^\/setup\/loxone$/,
      handler: async (req, res) => handleLoxoneToggle(req, res, deps),
    },
    {
      method: 'GET',
      pattern: /^\/setup\/loxone\/pairing$/,
      handler: async (_req, res) => handleLoxonePairing(res, deps),
    },
    {
      method: 'POST',
      pattern: /^\/setup\/loxone\/capture$/,
      handler: async (req, res) => {
        const body = (await deps.readJsonBody(req, res)) as { stop?: boolean; seconds?: number } | null;
        if (res.writableEnded) return;
        if (body?.stop) {
          loxonePairingMonitor.stopCapture();
        } else {
          loxonePairingMonitor.startCapture((Number(body?.seconds) || 120) * 1000);
        }
        handleLoxonePairing(res, deps);
      },
    },
    {
      method: 'POST',
      pattern: /^\/adminui\/update$/,
      handler: async (req, res) => {
        const body = (await deps.readJsonBody(req, res)) as AdminUiUpdateRequest | null;
        if (res.writableEnded) {
          return;
        }
        // After the body: two requests could both pass a check made before it.
        if (adminUiUpdateInFlight) {
          deps.sendJson(res, 409, { error: 'adminui-update-in-progress' });
          return;
        }
        const release = typeof body?.release === 'string' ? body.release.trim() : '';
        const task = performAdminUiUpdate(release || undefined, deps);
        adminUiUpdateInFlight = task;
        try {
          const result = await task;
          if (!result.ok) {
            deps.sendJson(res, webBundleFailureStatus(result), result);
            return;
          }
          deps.sendJson(res, 200, result);
        } finally {
          if (adminUiUpdateInFlight === task) {
            adminUiUpdateInFlight = null;
          }
        }
      },
    },
    {
      method: 'POST',
      pattern: /^\/player\/update$/,
      handler: async (req, res) => {
        const body = (await deps.readJsonBody(req, res)) as AdminUiUpdateRequest | null;
        if (res.writableEnded) {
          return;
        }
        if (playerUpdateInFlight) {
          deps.sendJson(res, 409, { error: 'player-update-in-progress' });
          return;
        }
        const release = typeof body?.release === 'string' ? body.release.trim() : '';
        const task = performWebBundleUpdate(PLAYER_BUNDLE, release || undefined, deps);
        playerUpdateInFlight = task;
        try {
          const result = await task;
          if (!result.ok) {
            deps.sendJson(res, webBundleFailureStatus(result), result);
            return;
          }
          deps.sendJson(res, 200, result);
        } finally {
          if (playerUpdateInFlight === task) {
            playerUpdateInFlight = null;
          }
        }
      },
    },
    {
      method: 'POST',
      pattern: /^\/server\/update$/,
      handler: async (req, res) => {
        const body = (await deps.readJsonBody(req, res)) as AdminUiUpdateRequest | null;
        if (res.writableEnded) {
          return;
        }
        if (serverUpdateInFlight) {
          deps.sendJson(res, 409, { error: 'server-update-in-progress' });
          return;
        }
        const release = typeof body?.release === 'string' ? body.release.trim() : '';
        // Containerized deployments are brought back by the restart policy; native
        // installs only auto-restart when a supervisor (systemd/pm2) is signalled.
        const willRestart = containerized || isRestartSupervised();
        const task = performServerUpdate(release || undefined, willRestart, deps);
        serverUpdateInFlight = task;
        try {
          const result = await task;
          if (!result.ok) {
            deps.sendJson(res, result.reason === 'not-newer' ? 409 : 500, result);
            return;
          }
          deps.sendJson(res, 200, result);
          if (result.willRestart) {
            deps.log.info('server update: restarting to apply new code', {});
            scheduleRestart();
          }
        } finally {
          if (serverUpdateInFlight === task) {
            serverUpdateInFlight = null;
          }
        }
      },
    },
    {
      method: 'POST',
      pattern: /^\/components\/update$/,
      // The components ship inside the server bundle. They are not published anywhere, so asking
      // the npm registry for them would run the code of whoever registered the name.
      handler: (_req, res) =>
        deps.sendJson(res, 409, {
          error: 'component-bundled',
          message: 'Components are part of the server. Update the server to update them.',
        }),
    },
    {
      method: 'GET',
      pattern: /^\/info$/,
      handler: (req, res) => handleInfo(req, res, deps, containerized),
    },
    {
      method: 'GET',
      pattern: /^\/updates\/check$/,
      handler: async (req, res) => {
        const force = (() => {
          try {
            return new URL(req.url ?? '', 'http://localhost').searchParams.get('force') === '1';
          } catch {
            return false;
          }
        })();
        try {
          // Caching, coalescing, backoff and stale-on-failure live in the checker.
          deps.sendJson(res, 200, await updateChecker.check(force));
        } catch (err) {
          deps.log.warn('update check failed', { err });
          deps.sendJson(res, 502, { error: 'update-check-failed' });
        }
      },
    },
    {
      method: 'GET',
      pattern: /^\/audioservers$/,
      handler: (_req, res) => handleAudioServers(res, deps),
    },
    { method: 'GET', pattern: /^\/logs$/, handler: (_req, res) => handleLogsSnapshot(res, deps) },
    {
      method: 'GET',
      pattern: /^\/logs\/stream$/,
      handler: (req, res) => handleLogsStream(req, res, deps),
    },
    { method: 'GET', pattern: /^\/groups$/, handler: (_req, res) => handleGroups(res, deps) },
    {
      method: 'POST',
      pattern: /^\/logs\/level$/,
      handler: async (req, res) => handleLogLevelUpdate(req, res, deps),
    },
  ];
}

/**
 * Server status. Reachable without a session, because the Admin UI has to know whether
 * to show a login form or a create-admin welcome before it can authenticate — asking
 * an authenticated route would only ever return 401, which cannot distinguish "log in"
 * from "fresh install".
 *
 * That bootstrap needs three flags. Everything else — the serial, the Miniserver's IP
 * and serial, the installed package inventory — is only interesting once you are in,
 * and was readable by anyone on the network for as long as the whole payload was
 * public. So an unauthenticated caller gets the three flags and nothing more.
 */
function handleInfo(
  req: IncomingMessage,
  res: ServerResponse,
  deps: MiscHandlerDeps,
  containerized: boolean,
): void {
  try {
    const cfg = deps.configPort.getConfig();

    // What the Admin UI reads before login, and all it reads.
    const bootstrap = {
      paired: !!cfg.system.audioserver.paired,
      setupComplete: cfg.system.audioserver.setupComplete === true,
      // Drives the admin UI: a create-admin welcome when false, login when true.
      hasAdminUser: hasAdminUser(deps.configPort),
    };

    if (!deps.isAuthenticated(req)) {
      deps.sendJson(res, 200, bootstrap);
      return;
    }

    const pkgVersion = readPackageVersion();
    const buildVersion = readBuildVersion(pkgVersion);
    const packages = readAddonPackageVersions();
    // Judged against the package version, not the build version: a nightly's `+dev-2026…`
    // stamp distinguishes two builds of the same core and must not change whether a
    // bundle fits it.
    const publicDir = deps.runtimeConfig.http.publicDir;
    // On dev every bundle fits, because dev installs every bundle. Reporting otherwise would
    // put a permanent "built for a newer server" note on a branch that is meant to run ahead.
    const dev = isDevBuild();
    const fitsAnything = (bundle: ReturnType<typeof describeBundle>) =>
      dev ? { ...bundle, satisfied: true } : bundle;
    const player = fitsAnything(describeBundle(publicDir, 'player', pkgVersion));
    const adminUi = fitsAnything(describeBundle(publicDir, 'admin', pkgVersion));
    // The oldest, because that is what "the speakers run X" has to mean when they disagree.
    const runningClients = (deps.audioserverClientVersions?.() ?? []).filter(Boolean).sort(compareVersions);
    const audioserverClient = { installed: runningClients[0] ?? null };

    const payload = {
      ...bootstrap,
      version: buildVersion,
      // Which artifact this is (dev/testing/beta/stable), so the UI can warn on a
      // build never meant for a real system instead of guessing from the version
      // string. Distinct from the update channel above, which is about which
      // releases this install is offered.
      buildChannel: readBuildChannel(),
      // Only set when running from a working copy, and it is where the channel
      // above came from in that case. Null in a container, which carries no
      // repository.
      gitBranch: containerized ? null : readGitBranch(),
      uptime: Math.floor(process.uptime()),
      timezone: currentTimezone(),
      utcOffset: utcOffset(),
      serverTime: localIsoTimestamp(),
      name: cfg.system.audioserver.name ?? 'Unconfigured',
      serial: cfg.system.audioserver.macId ?? '',
      firmwareVersion: deps.runtimeConfig.loxone.firmwareVersion,
      apiVersion: deps.runtimeConfig.loxone.apiVersion,
      miniserverIp: cfg.system.miniserver.ip ?? '',
      miniserverSerial: cfg.system.miniserver.serial ?? '',
      zones: cfg.zones?.length ?? 0,
      activeAdapters: cfg.system.audioserver.extensions?.length ?? 0,
      loxoneEnabled: cfg.system.audioserver.loxoneEnabled === true,
      packages,
      player,
      // Added alongside `player`, never replacing it: an Admin UI older than this server
      // reads `player.installed` and must keep working, which is the whole point of the
      // compatibility work this field belongs to.
      adminUi,
      /**
       * The other direction: bundle versions this core wants to be talking to.
       *
       * It cannot be enforced — a console too old to serve is already the one rendering
       * the page — so it is reported for the UI to say out loud and point at its own
       * update button.
       */
      requires: readCoreBundleRequirements(resolve(process.cwd(), 'package.json')),
      audioserverClient,
      containerized,
      // Whether a server-core update will auto-restart, so the UI can either
      // promise a reboot or tell the user to restart the service manually.
      restartSupervised: containerized || isRestartSupervised(),
    };

    deps.sendJson(res, 200, payload);
  } catch (err) {
    deps.log.error('failed to produce admin info', { err });
    deps.sendJson(res, 500, { error: 'info-unavailable' });
  }
}

/**
 * Lists every audioserver the Miniserver knows about (see buildAudioServersList). Used by the admin
 * UI to offer a "switch audioserver" control — the browser then re-points at the chosen server's
 * /admin/.
 */
function handleAudioServers(res: ServerResponse, deps: MiscHandlerDeps): void {
  try {
    const { self, servers } = buildAudioServersList(deps.configPort, deps.audioserverCorePeers);
    deps.sendJson(res, 200, { self, servers });
  } catch (err) {
    deps.log.warn('audioservers list failed', { err });
    deps.sendJson(res, 500, { error: 'audioservers-unavailable' });
  }
}

async function handleReinitialize(res: ServerResponse, deps: MiscHandlerDeps): Promise<void> {
  if (!deps.onReinitialize) {
    deps.sendJson(res, 501, { error: 'reinitialize-not-supported' });
    return;
  }
  try {
    const ok = await deps.onReinitialize();
    if (!ok) {
      deps.sendJson(res, 500, { error: 'reinitialize-failed' });
      return;
    }
    deps.loxoneNotifier?.notifyRestart();
    deps.sendJson(res, 200, { ok: true });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    deps.log.error('reinitialize failed', { message });
    deps.sendJson(res, 500, { error: 'reinitialize-error', message });
  }
}

// Full stop+start of the running services, re-reading config so the deployment-mode
// gate is re-evaluated. This is how a mode choice takes effect: picking 'loxone'
// brings the protocol stack up (so a Miniserver can pair), 'standalone' tears it down.
// The restart tears down this very HTTP server, so we answer first and kick the
// restart off on the next tick — the client polls status to learn when it's back.
async function handleSoftRestart(res: ServerResponse, deps: MiscHandlerDeps): Promise<void> {
  if (!deps.onSoftRestart) {
    deps.sendJson(res, 501, { error: 'restart-not-supported' });
    return;
  }
  const onSoftRestart = deps.onSoftRestart;
  deps.sendJson(res, 202, { ok: true, restarting: true });
  setTimeout(() => {
    void onSoftRestart().catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      deps.log.error('soft restart failed', { message });
    });
  }, 100);
}

// Connect/disconnect the Loxone integration by starting/stopping just its protocol
// subsystem (command engine + Miniserver/native-app servers + discovery). The rest
// of the server keeps running, so unlike a mode switch there is no restart here.
async function handleLoxoneToggle(
  req: IncomingMessage,
  res: ServerResponse,
  deps: MiscHandlerDeps,
): Promise<void> {
  if (!deps.onLoxoneToggle) {
    deps.sendJson(res, 501, { error: 'loxone-toggle-not-supported' });
    return;
  }
  const body = (await deps.readJsonBody(req, res)) as { enabled?: boolean } | null;
  if (res.writableEnded) return;
  if (!body || typeof body.enabled !== 'boolean') {
    deps.sendJson(res, 400, { error: 'invalid-loxone-payload' });
    return;
  }
  try {
    await deps.onLoxoneToggle(body.enabled);
    deps.sendJson(res, 200, { ok: true, loxoneEnabled: body.enabled });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    deps.log.error('loxone toggle failed', { message });
    deps.sendJson(res, 500, { error: 'loxone-toggle-error', message });
  }
}

/** Where pairing with the Miniserver got to, for the Loxone window. */
function handleLoxonePairing(res: ServerResponse, deps: MiscHandlerDeps): void {
  const cfg = deps.configPort.getConfig();
  const audioserver = cfg.system?.audioserver;
  deps.sendJson(res, 200, {
    ...loxonePairingMonitor.snapshot(),
    now: Date.now(),
    enabled: audioserver?.loxoneEnabled === true,
    paired: audioserver?.paired === true,
    serial: audioserver?.macId?.trim().toUpperCase() ?? null,
    ip: audioserver?.ip?.trim() || null,
    storedCrc32: cfg.rawAudioConfig?.crc32 ?? null,
    miniserver: {
      ip: cfg.system?.miniserver?.ip?.trim() || null,
      serial: cfg.system?.miniserver?.serial?.trim() || null,
    },
  });
}

function handleLogsSnapshot(res: ServerResponse, deps: MiscHandlerDeps): void {
  try {
    const snapshot = logBuffer.snapshot();
    const cfg = deps.configPort.getConfig();
    const consoleLevel = cfg.system?.logging?.consoleLevel ?? 'none';
    deps.sendJson(res, 200, { ...snapshot, consoleLevel });
  } catch (err) {
    deps.log.warn('logs snapshot failed', { err });
    deps.sendJson(res, 500, { error: 'logs-fetch-failed' });
  }
}

/** Longer than a page reload or a reconnecting stream takes. */
const LOG_LEVEL_RESTORE_MS = 60_000;
let openLogStreams = 0;
let logLevelRestore: NodeJS.Timeout | null = null;
/** Whether a log viewer changed the level, so there is something to undo. */
let raisedLogLevel = false;

/** Ends what the log viewer asked for once nobody is watching any more. */
function scheduleLogLevelRestore(deps: MiscHandlerDeps): void {
  if (logLevelRestore) clearTimeout(logLevelRestore);
  logLevelRestore = null;
  if (!raisedLogLevel || openLogStreams > 0) return;
  logLevelRestore = setTimeout(() => {
    logLevelRestore = null;
    raisedLogLevel = false;
    // The same fallback the start uses.
    logManager.configure({ level: deps.configPort.getConfig().system?.logging?.consoleLevel ?? 'info' });
  }, LOG_LEVEL_RESTORE_MS);
  logLevelRestore.unref();
}

function handleLogsStream(req: IncomingMessage, res: ServerResponse, deps: MiscHandlerDeps): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  res.flushHeaders?.();
  res.write('\n');

  const heartbeat = setInterval(() => {
    if (!res.writableEnded) {
      res.write(': keep-alive\n\n');
    }
  }, 25000);

  const unsubscribe = logBuffer.subscribe((entry) => {
    if (res.writableEnded) {
      return;
    }
    res.write(`data: ${JSON.stringify(entry)}\n\n`);
  });

  openLogStreams += 1;
  scheduleLogLevelRestore(deps);
  let closed = false;
  const cleanup = () => {
    if (closed) return;
    closed = true;
    openLogStreams -= 1;
    scheduleLogLevelRestore(deps);
    unsubscribe();
    clearInterval(heartbeat);
    if (!res.writableEnded) {
      res.end();
    }
  };

  req.on('close', cleanup);
  req.on('error', cleanup);
}

async function handleLogLevelUpdate(
  req: IncomingMessage,
  res: ServerResponse,
  deps: MiscHandlerDeps,
): Promise<void> {
  const body = (await deps.readJsonBody(req, res)) as { level?: string } | null;
  if (res.writableEnded) {
    return;
  }
  const level = parseLogLevel(body?.level);
  if (!level) {
    deps.sendJson(res, 400, { error: 'invalid-log-level' });
    return;
  }
  // For as long as the log is being watched, not for good: opening the log screen asks for
  // everything, and storing that left the server writing at its noisiest from then on.
  logManager.configure({ level });
  raisedLogLevel = true;
  scheduleLogLevelRestore(deps);
  deps.sendJson(res, 204, {});
}

function parseLogLevel(value: unknown): LogLevel | null {
  const normalized = typeof value === 'string' ? value.toLowerCase() : '';
  switch (normalized) {
    case 'spam':
    case 'debug':
    case 'info':
    case 'warn':
    case 'error':
    case 'none':
      return normalized as LogLevel;
    default:
      return null;
  }
}

function handleGroups(res: ServerResponse, deps: MiscHandlerDeps): void {
  try {
    const cfg = deps.configPort.getConfig();
    const zoneNameMap = new Map<number, string>();
    (cfg.zones ?? []).forEach((zone) => {
      zoneNameMap.set(zone.id, zone.name);
    });
    const groups = deps.groupManager.getAllGroups().map((group) => ({
      leader: group.leader,
      leaderName: zoneNameMap.get(group.leader) ?? `Zone ${group.leader}`,
      members: group.members,
      memberNames: group.members.map((id) => zoneNameMap.get(id) ?? `Zone ${id}`),
      backend: group.backend,
      externalId: group.externalId ?? null,
      source: group.source,
      updatedAt: group.updatedAt,
    }));
    deps.sendJson(res, 200, { groups });
  } catch (err) {
    deps.log.warn('group fetch failed', { err });
    deps.sendJson(res, 500, { error: 'groups-fetch-failed' });
  }
}

// ---- Info helpers ----


function readAddonPackageVersions(): Record<string, { installed: string | null; declared: string | null }> {
  const declared = readDeclaredAddonPackages();
  const result: Record<string, { installed: string | null; declared: string | null }> = {};
  for (const [name, declaredRange] of Object.entries(declared)) {
    result[name] = {
      declared: declaredRange ?? null,
      installed: readInstalledPackageVersion(name),
    };
  }
  return result;
}

function readDeclaredAddonPackages(): Record<string, string> {
  try {
    const json = readFileSync(resolve(process.cwd(), 'package.json'), 'utf8');
    const parsed = JSON.parse(json) as { dependencies?: Record<string, string> };
    const deps = parsed.dependencies ?? {};
    const result: Record<string, string> = {};
    for (const [name, range] of Object.entries(deps)) {
      if (!name.startsWith(ADDON_PACKAGE_PREFIX)) continue;
      if (typeof range !== 'string') continue;
      result[name] = range;
    }
    return result;
  } catch {
    return {};
  }
}

function readInstalledPackageVersion(name: string): string | null {
  try {
    const parts = name.split('/').filter(Boolean);
    const pkgJsonPath = resolve(process.cwd(), 'node_modules', ...parts, 'package.json');
    const json = readFileSync(pkgJsonPath, 'utf8');
    const parsed = JSON.parse(json) as { version?: string };
    return typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : null;
  } catch {
    return null;
  }
}

function detectContainerized(): boolean {
  const forced = (process.env.LOX_DEPLOYMENT ?? '').trim().toLowerCase();
  if (forced === 'docker' || forced === 'container') return true;
  if (forced === 'git' || forced === 'host' || forced === 'standalone') return false;

  if (existsSync('/.dockerenv')) return true;

  try {
    const cgroup = readFileSync('/proc/1/cgroup', 'utf8');
    return /(docker|containerd|kubepods|podman|lxc)/i.test(cgroup);
  } catch {
    return false;
  }
}

// ---- Update helpers ----

/** Static descriptor for a downloadable web bundle that the AudioServer serves
 *  from its public dir and can update in-place (atomic swap + rollback). */
type WebBundleSpec = {
  /** Human label used in log lines, e.g. "admin ui" / "player". */
  label: string;
  repo: string;
  assetName: string;
  /** Sub-directory under publicDir that holds the served bundle. */
  publicSubdir: WebBundleName;
  /** Prefix for the temp staging/backup dirs + archive file. */
  workPrefix: string;
  /** Optional env overrides for the release tag and full dist URL. */
  releaseEnv?: string;
  distUrlEnv?: string;
};

const ADMINUI_BUNDLE: WebBundleSpec = {
  label: 'admin ui',
  repo: 'francesco2005-98/audioserver',
  assetName: 'admin-dist.tgz',
  publicSubdir: 'admin',
  workPrefix: 'admin',
  releaseEnv: 'ADMINUI_RELEASE',
  distUrlEnv: 'ADMINUI_DIST_URL',
};

const PLAYER_BUNDLE: WebBundleSpec = {
  label: 'player',
  repo: 'francesco2005-98/audioserver',
  assetName: 'player-dist.tgz',
  publicSubdir: 'player',
  workPrefix: 'player',
  releaseEnv: 'PLAYER_RELEASE',
  distUrlEnv: 'PLAYER_DIST_URL',
};

/**
 * Which release of a web bundle this install should get.
 *
 * A pin wins outright — an explicit tag or a `*_DIST_URL` is honoured verbatim, because
 * somebody naming a version is not asking for our opinion. The preflight still runs, so a
 * pin that cannot work is refused rather than installed.
 *
 * Everything else is `resolveBundleRelease`, shared with the build so an image cannot bake
 * in a console the running server would have refused.
 */
async function resolveWebBundleRelease(
  spec: WebBundleSpec,
  releaseOverride: string | undefined,
  log: ComponentLogger,
): Promise<ResolvedBundleRelease & { channel: ReleaseChannel | 'pinned' }> {
  const urlOverride = (spec.distUrlEnv ? process.env[spec.distUrlEnv]?.trim() : '') || '';
  const explicit = (
    releaseOverride ??
    (spec.releaseEnv ? process.env[spec.releaseEnv] : undefined) ??
    ''
  ).trim();

  if (explicit && explicit !== 'latest') {
    return {
      release: explicit,
      distUrl: urlOverride || bundleAssetUrl(spec.repo, spec.assetName, explicit),
      channel: 'pinned',
      picked: 'newest',
    };
  }
  if (urlOverride) {
    return { release: explicit || 'latest', distUrl: urlOverride, channel: 'pinned', picked: 'newest' };
  }

  const channel = detectReleaseChannel();
  const resolved = await resolveBundleRelease({
    repo: spec.repo,
    assetName: spec.assetName,
    coreVersion: readPackageVersion(),
    channel,
    newestWins: isDevBuild(),
    fetchJson: fetchUpstreamJson,
    log: (message, detail) => log.debug(`${spec.label} ${message}`, detail ?? {}),
  });
  return { ...resolved, channel };
}

async function performAdminUiUpdate(
  releaseOverride: string | undefined,
  deps: MiscHandlerDeps,
): Promise<AdminUiUpdateResult> {
  return performWebBundleUpdate(ADMINUI_BUNDLE, releaseOverride, deps);
}

async function performWebBundleUpdate(
  spec: WebBundleSpec,
  releaseOverride: string | undefined,
  deps: MiscHandlerDeps,
): Promise<AdminUiUpdateResult> {
  const targetDir = join(deps.runtimeConfig.http.publicDir, spec.publicSubdir);
  const stagingDir = join(deps.runtimeConfig.http.publicDir, `${spec.workPrefix}-staging-${Date.now()}`);
  const backupDir = join(deps.runtimeConfig.http.publicDir, `${spec.workPrefix}-backup-${Date.now()}`);
  const archivePath = join(os.tmpdir(), `${spec.workPrefix}-dist-${Date.now()}.tgz`);
  const runningCore = readPackageVersion();

  // Resolved inside the try so a failed listing yields a clean error result rather than a
  // rejected promise, mirroring how performServerUpdate handles its channel lookup.
  let release = (releaseOverride ?? '').trim() || 'latest';
  let distUrl = '';
  let backupCreated = false;

  try {
    const resolved = await resolveWebBundleRelease(spec, releaseOverride, deps.log);
    release = resolved.release;
    distUrl = resolved.distUrl;
    deps.log.info(`${spec.label} update started`, {
      release,
      distUrl,
      channel: resolved.channel,
      picked: resolved.picked,
      targetDir,
    });

    try {
      await fs.rm(archivePath, { force: true });
    } catch {
      // Best-effort cleanup.
    }
    await fs.rm(stagingDir, { recursive: true, force: true });
    await fs.mkdir(stagingDir, { recursive: true });

    await downloadBundle(distUrl, archivePath);
    await extractBundle(archivePath, stagingDir);
    try {
      await fs.rm(archivePath, { force: true });
    } catch {
      // Best-effort cleanup.
    }

    /*
     * The gate. Read what the bundle asks for and refuse it here, while the only thing on
     * disk is a staging directory nobody serves.
     *
     * This is the one chokepoint every runtime install passes through — both bundles share
     * this function, and a pin, an env override and a resolver pick all arrive here — so it
     * is the only place the check has to exist to be total. Refusing before the swap is
     * also what makes it free: nothing is rolled back because nothing moved.
     */
    const staged = readBundleManifest(stagingDir);
    // Waived on dev, where the version number is the only thing behind: the branch already
    // carries the endpoints of the next release while still calling itself the last one, so
    // the minimum would refuse a bundle this server can serve perfectly well.
    const rejection = isDevBuild() ? null : rejectIfCoreTooOld(runningCore, staged);
    if (rejection) {
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      deps.log.warn(`${spec.label} update refused, needs a newer core`, { release, ...rejection });
      const sentence = `${spec.label} ${staged.version ?? release} needs server core ${rejection.requiredCore} or newer — this server runs ${rejection.runningCore}. Update the server first.`;
      return {
        ok: false,
        reason: 'core-too-old',
        error: sentence,
        // `message` as well, because that is the field the Admin UI's fetch wrapper shows to
        // a person; without it the card renders the raw JSON body of this very response.
        message: sentence,
        ...rejection,
        release,
        distUrl,
        targetDir,
      };
    }

    if (await pathExists(targetDir)) {
      await fs.rm(backupDir, { recursive: true, force: true });
      await moveDir(targetDir, backupDir);
      backupCreated = true;
    }
    await moveDir(stagingDir, targetDir);
    if (backupCreated) {
      try {
        await fs.rm(backupDir, { recursive: true, force: true });
      } catch (cleanupErr) {
        const cleanupMessage = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
        deps.log.warn(`${spec.label} cleanup failed`, { cleanupMessage });
      }
    }

    // Read back from what is now being served, rather than echoing the tag: the two differ
    // whenever the resolver fell back to `latest`, and the UI shows this as the version.
    const installed = readBundleManifest(targetDir).version;
    deps.log.info(`${spec.label} update finished`, { release, distUrl, installed });
    return {
      ok: true,
      updatedAt: new Date().toISOString(),
      installed,
      release,
      distUrl,
      targetDir,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    deps.log.warn(`${spec.label} update failed`, { release, distUrl, message });

    try {
      if (await pathExists(stagingDir)) {
        await fs.rm(stagingDir, { recursive: true, force: true });
      }
    } catch {
      // Best-effort cleanup.
    }

    try {
      await fs.rm(archivePath, { force: true });
    } catch {
      // Best-effort cleanup.
    }

    if (backupCreated) {
      try {
        await fs.rm(targetDir, { recursive: true, force: true });
        await moveDir(backupDir, targetDir);
      } catch (rollbackErr) {
        const rollbackMessage = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
        deps.log.warn(`${spec.label} rollback failed`, { rollbackMessage });
      }
    }

    return { ok: false, error: message, release, distUrl, targetDir };
  }
}

const SERVER_REPO = 'francesco2005-98/audioserver';
const SERVER_ASSET = 'server-dist.tgz';
/** Generous, since a small board on a slow line may build an addon; endless is what it must not be. */
const NPM_TIMEOUT_MS = 20 * 60_000;
const TAR_TIMEOUT_MS = 5 * 60_000;

/** True when a native (non-container) deployment runs under a supervisor that
 *  restarts the process on exit (systemd `Restart=`, pm2, …). Set explicitly so
 *  we never kill a bare `npm start` that would not come back. */
function isRestartSupervised(): boolean {
  const v = (process.env.LOX_RESTART_SUPERVISED ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

/** Exit shortly after the response has flushed so the supervisor/restart policy
 *  starts a fresh process against the freshly-swapped dist. */
function scheduleRestart(): void {
  setTimeout(() => process.exit(0), 500).unref();
}

type ResolvedRelease = { release: string; distUrl: string; channel: ReleaseChannel | 'pinned' };

/** Determines the release channel from the running version: a SemVer prerelease
 *  suffix (e.g. `4.0.0-beta.15`) means the beta channel. Override with
 *  SERVER_RELEASE_CHANNEL. Mirrors the Docker `:latest` vs `:beta` tag split. */
function detectReleaseChannel(): ReleaseChannel {
  const forced = (process.env.SERVER_RELEASE_CHANNEL ?? '').trim().toLowerCase();
  if (forced === 'beta' || forced === 'prerelease') return 'beta';
  if (forced === 'stable' || forced === 'latest') return 'stable';
  return readPackageVersion().includes('-') ? 'beta' : 'stable';
}

/** Newest prerelease tag that actually carries a server-dist asset — older betas
 *  predating this feature are skipped so we never resolve to a 404. */
async function fetchLatestPrereleaseTag(): Promise<string | null> {
  const data = await fetchUpstreamJson(
    `https://api.github.com/repos/${SERVER_REPO}/releases?per_page=30`,
  );
  if (!Array.isArray(data)) return null;
  for (const entry of data) {
    if (!entry || typeof entry !== 'object') continue;
    const rel = entry as {
      tag_name?: string;
      prerelease?: boolean;
      draft?: boolean;
      assets?: Array<{ name?: string }>;
    };
    if (rel.draft || !rel.prerelease) continue;
    if (!Array.isArray(rel.assets) || !rel.assets.some((a) => a?.name === SERVER_ASSET)) continue;
    const tag = typeof rel.tag_name === 'string' ? rel.tag_name.trim() : '';
    if (tag) return tag;
  }
  return null;
}

/**
 * Resolves which release the server should update to. An explicit tag or a
 * SERVER_DIST_URL override is honoured verbatim ('pinned'). Otherwise the
 * channel is derived from the running version: stable uses the fast static
 * `releases/latest` URL; beta queries the releases API for the newest
 * prerelease, since `releases/latest` never resolves to a prerelease.
 */
async function resolveServerRelease(releaseOverride: string | undefined): Promise<ResolvedRelease> {
  const urlOverride = process.env.SERVER_DIST_URL?.trim();
  const explicit = (releaseOverride ?? process.env.SERVER_RELEASE ?? '').trim();

  if (explicit && explicit !== 'latest') {
    return {
      release: explicit,
      distUrl:
        urlOverride ||
        `https://github.com/${SERVER_REPO}/releases/download/${encodeURIComponent(explicit)}/${SERVER_ASSET}`,
      channel: 'pinned',
    };
  }
  if (urlOverride) {
    return { release: explicit || 'latest', distUrl: urlOverride, channel: 'pinned' };
  }

  const channel = detectReleaseChannel();
  if (channel === 'stable') {
    return {
      release: 'latest',
      distUrl: `https://github.com/${SERVER_REPO}/releases/latest/download/${SERVER_ASSET}`,
      channel,
    };
  }

  const tag = await fetchLatestPrereleaseTag();
  if (!tag) {
    throw new Error('no beta release with a server-dist asset found');
  }
  return {
    release: tag,
    distUrl: `https://github.com/${SERVER_REPO}/releases/download/${encodeURIComponent(tag)}/${SERVER_ASSET}`,
    channel,
  };
}

/**
 * Updates the server core in place: downloads server-dist.tgz (dist/, packages/ and the
 * manifests) and hands it to {@link installServerBundle}, which swaps it in as a whole or not
 * at all. The new code only loads after the restart signalled by the caller.
 *
 * `npm install`, not `npm ci`: ci deletes node_modules and installs every package again, which
 * rebuilds every native addon. The runtime image has no compiler, so an addon without a prebuild
 * for the platform (utf-8-validate on arm64) would fail the whole update. install against the
 * same lockfile only touches the packages that changed.
 */
async function performServerUpdate(
  releaseOverride: string | undefined,
  willRestart: boolean,
  deps: MiscHandlerDeps,
): Promise<ServerUpdateResult> {
  const root = process.cwd();
  const targetDir = join(root, 'dist');
  const stagingDir = join(root, `server-staging-${Date.now()}`);
  const archivePath = join(os.tmpdir(), `server-dist-${Date.now()}.tgz`);

  // Resolved inside the try so a failed channel lookup yields a clean error result.
  let release = (releaseOverride ?? process.env.SERVER_RELEASE ?? 'latest').trim() || 'latest';
  let distUrl = '';

  try {
    const resolved = await resolveServerRelease(releaseOverride);
    release = resolved.release;
    distUrl = resolved.distUrl;
    deps.log.info('server update started', { release, distUrl, channel: resolved.channel, targetDir });

    await fs.rm(archivePath, { force: true }).catch(() => {});
    await fs.rm(stagingDir, { recursive: true, force: true });
    await fs.mkdir(stagingDir, { recursive: true });

    await downloadBundle(distUrl, archivePath);
    await extractBundle(archivePath, stagingDir);

    // A pinned release is somebody's explicit choice, a step back included.
    const running = readPackageVersion();
    const staged = readStagedServerVersion(stagingDir);
    if (resolved.channel !== 'pinned' && isServerDowngrade(running, staged, isDevBuild())) {
      const message = `The newest ${resolved.channel} release is ${staged}, and this server already runs ${running}. Nothing was changed.`;
      deps.log.warn('server update refused, the release is not newer', { running, staged });
      return {
        ok: false,
        reason: 'not-newer',
        error: message,
        message,
        restartRequired: false,
        willRestart: false,
        release,
        distUrl,
        targetDir,
      };
    }

    const { depsChanged } = await installServerBundle({
      root,
      stagingDir,
      installDependencies: () => {
        deps.log.info('server update: lockfile changed, running npm install', {});
        return runCommand('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], {
          cwd: root,
          timeoutMs: NPM_TIMEOUT_MS,
        });
      },
      log: deps.log,
    });

    deps.log.info('server update finished', { release, depsChanged, willRestart });
    return {
      ok: true,
      updatedAt: new Date().toISOString(),
      depsChanged,
      restartRequired: true,
      willRestart,
      release,
      distUrl,
      targetDir,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    deps.log.warn('server update failed', { release, distUrl, message });
    return {
      ok: false,
      error: message,
      restartRequired: false,
      willRestart: false,
      release,
      distUrl,
      targetDir,
    };
  } finally {
    await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    await fs.rm(archivePath, { force: true }).catch(() => {});
  }
}

async function downloadBundle(url: string, dest: string, redirects = 0): Promise<void> {
  if (redirects > 5) {
    throw new Error(`Too many redirects while downloading ${url}`);
  }

  await new Promise<void>((resolveOuter, rejectOuter) => {
    const request = https.get(
      url,
      { headers: { 'User-Agent': 'audioserver-bundle-fetch' } },
      (response) => {
        const status = response.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
          response.resume();
          resolveOuter(downloadBundle(response.headers.location, dest, redirects + 1));
          return;
        }

        if (status !== 200) {
          response.resume();
          rejectOuter(new Error(`Failed to download bundle (${status}) from ${url}`));
          return;
        }

        pipeline(response, createWriteStream(dest)).then(resolveOuter).catch(rejectOuter);
      },
    );

    request.on('error', rejectOuter);
    // Idle time, not total time. A stalled download would otherwise leave the update "in
    // progress", and every further attempt refused, until the server is restarted.
    request.setTimeout(30_000, () =>
      request.destroy(new Error(`Download stalled for ${url}`)),
    );
  });
}

async function extractBundle(archive: string, dest: string): Promise<void> {
  await runCommand('tar', ['-xzf', archive, '-C', dest], { timeoutMs: TAR_TIMEOUT_MS });
}
