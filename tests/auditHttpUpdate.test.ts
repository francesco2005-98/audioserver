import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { mock } from 'node:test';
import { test } from './testHarness';
import { ApiHandler } from '../src/adapters/http/api/apiHandler';
import { DestinationService } from '../src/adapters/http/api/destinationService';
import { handleSoloistBinaryUpload } from '../src/adapters/http/adminApi/spotify/soloistHandlers';
import { makeSoloistAdminFake } from './fakes/soloistAdmin';
import { buildSpotifyRoutes } from '../src/adapters/http/adminApi/spotify/spotifyHandlers';
import { logManager } from '../src/shared/logging/logger';
import { buildContentRoutes } from '../src/adapters/http/adminApi/content/contentHandlers';
import { buildMiscRoutes } from '../src/adapters/http/adminApi/misc/miscHandlers';
import { buildMqttRoutes } from '../src/adapters/http/adminApi/mqtt/mqttHandlers';
import { buildZonesRoutes } from '../src/adapters/http/adminApi/zones/zonesHandlers';
import { runCommand } from '../src/adapters/http/adminApi/misc/runCommand';
import {
  installServerBundle,
  isServerDowngrade,
} from '../src/adapters/http/adminApi/misc/serverBundleInstall';
import type { Route } from '../src/adapters/http/adminApi/routeTypes';

const silentLog = { debug() {}, info() {}, warn() {}, error() {}, spam() {} } as never;

type Tree = Record<string, string>;

/** Writes files by path; a value starting with `->` makes a link instead. */
async function plant(root: string, tree: Tree): Promise<void> {
  for (const [name, content] of Object.entries(tree)) {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    if (content.startsWith('->')) await fs.symlink(content.slice(2), file);
    else await fs.writeFile(file, content);
  }
}

async function snapshot(root: string, prefix = ''): Promise<Tree> {
  const tree: Tree = {};
  for (const entry of await fs.readdir(path.join(root, prefix), { withFileTypes: true })) {
    const name = path.posix.join(prefix, entry.name);
    if (entry.isDirectory()) Object.assign(tree, await snapshot(root, name));
    else if (entry.isSymbolicLink()) tree[name] = `->${await fs.readlink(path.join(root, name))}`;
    else tree[name] = await fs.readFile(path.join(root, name), 'utf8');
  }
  return tree;
}

const INSTALLED: Tree = {
  'dist/server.js': 'old',
  'dist/removed.js': 'old',
  'packages/node-a/index.js': 'old',
  'packages/node-a/node_modules/dep/index.js': 'nested',
  'node_modules/@audioserver/node-a': '->../../packages/node-a',
  'node_modules/lib/index.js': 'old',
  'package.json': '{"version":"1.0.0"}',
  'package-lock.json': 'lock-1',
};

const BUNDLE: Tree = {
  'dist/server.js': 'new',
  'packages/node-a/index.js': 'new',
  'package.json': '{"version":"1.1.0"}',
  'package-lock.json': 'lock-2',
};

async function withInstall(
  bundle: Tree,
  run: (context: { root: string; install: (npm: () => Promise<void>) => Promise<{ depsChanged: boolean }> }) => Promise<void>,
): Promise<void> {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-update-'));
  const root = path.join(base, 'app');
  const stagingDir = path.join(base, 'staging');
  try {
    await plant(root, INSTALLED);
    await plant(stagingDir, bundle);
    await run({
      root,
      install: (installDependencies) =>
        installServerBundle({ root, stagingDir, installDependencies, log: silentLog }),
    });
  } finally {
    await fs.rm(base, { recursive: true, force: true });
  }
}

test('server update: dist, packages and manifests are replaced together', async () => {
  await withInstall(BUNDLE, async ({ root, install }) => {
    let sawNewPackages = false;
    const { depsChanged } = await install(async () => {
      sawNewPackages = (await snapshot(root))['packages/node-a/index.js'] === 'new';
    });
    assert.equal(depsChanged, true);
    assert.equal(sawNewPackages, true, 'npm links into packages/, so they come first');
    assert.deepEqual(await snapshot(root), {
      ...BUNDLE,
      'packages/node-a/node_modules/dep/index.js': 'nested',
      'node_modules/@audioserver/node-a': '->../../packages/node-a',
      'node_modules/lib/index.js': 'old',
    });
  });
});

test('server update: a failed npm install brings everything back, node_modules included', async () => {
  await withInstall(BUNDLE, async ({ root, install }) => {
    await assert.rejects(
      install(async () => {
        await fs.rm(path.join(root, 'node_modules/lib'), { recursive: true });
        await fs.rm(path.join(root, 'node_modules/@audioserver/node-a'));
        await fs.writeFile(path.join(root, 'package-lock.json'), 'half');
        throw new Error('no network');
      }),
      /no network/,
    );
    assert.deepEqual(await snapshot(root), INSTALLED, 'and no backup folder is left');
  });
});

test('server update: a bundle without packages/ keeps the installed ones', async () => {
  const { 'packages/node-a/index.js': _dropped, ...older } = BUNDLE;
  await withInstall({ ...older, 'package-lock.json': 'lock-1' }, async ({ root, install }) => {
    const { depsChanged } = await install(async () => {
      throw new Error('must not run for the same lockfile');
    });
    assert.equal(depsChanged, false);
    const tree = await snapshot(root);
    assert.equal(tree['dist/server.js'], 'new');
    assert.equal(tree['packages/node-a/index.js'], 'old');
  });
});

test('server update: a bundle without dist/ changes nothing', async () => {
  await withInstall({ 'package.json': '{}' }, async ({ root, install }) => {
    await assert.rejects(install(async () => undefined), /missing dist/);
    assert.deepEqual(await snapshot(root), INSTALLED);
  });
});

test('server update: the channel never takes a server backwards', () => {
  assert.equal(isServerDowngrade('4.1.0-beta.2', '4.0.0', false), true);
  assert.equal(isServerDowngrade('4.1.0', '4.1.0', false), false);
  assert.equal(isServerDowngrade('4.1.0', '4.1.0', true), true, 'a dev build is past its number');
  assert.equal(isServerDowngrade('4.1.0-beta.2', '4.1.0', false), false);
  assert.equal(isServerDowngrade('4.1.0', null, false), false);
});

test('update commands: a program that hangs is ended, children included', async () => {
  const startedAt = Date.now();
  await assert.rejects(
    runCommand('sh', ['-c', 'sleep 30 & wait'], { timeoutMs: 100 }),
    /did not finish/,
  );
  assert.ok(Date.now() - startedAt < 4000);
  await assert.rejects(runCommand('sh', ['-c', 'echo broken >&2; exit 3'], { timeoutMs: 5000 }), /code 3: broken/);
  await runCommand('true', [], { timeoutMs: 5000 });
});

async function call(
  routes: Route[],
  method: string,
  route: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const answer = { status: 0, body: {} as Record<string, unknown> };
  const match = routes.find((entry) => entry.method === method && entry.pattern.test(route));
  assert.ok(match, `no route for ${method} ${route}`);
  await match.handler(answer as never, answer as never, match.pattern.exec(route)!, route);
  return answer;
}

const sendJson = (res: unknown, status: number, body: unknown) => {
  Object.assign(res as object, { status, body });
};

test('component update: bundled packages are never fetched from the npm registry', async () => {
  const routes = buildMiscRoutes({
    log: silentLog,
    readJsonBody: async () => ({ name: '@audioserver/node-sonos' }),
    sendJson,
  } as never);
  const { status, body } = await call(routes, 'POST', '/components/update');
  assert.equal(status, 409);
  assert.equal(body.error, 'component-bundled');
});

test('library rescan: answers before the scan is done, and survives one that fails', async () => {
  for (const rescanLibrary of [
    () => new Promise<void>(() => undefined),
    () => Promise.reject(new Error('disk gone')),
  ]) {
    const routes = buildContentRoutes({ log: silentLog, sendJson, contentManager: { rescanLibrary } } as never);
    assert.equal((await call(routes, 'POST', '/content/library/rescan')).status, 202);
    await new Promise((resolve) => setImmediate(resolve));
  }
});

test('mqtt config: an emptied port field goes back to the default port', async () => {
  const cfg = { mqtt: { port: 8883, host: 'broker' } as Record<string, unknown> };
  const routes = buildMqttRoutes({
    log: silentLog,
    configPort: {
      getConfig: () => cfg,
      updateConfig: async (mutator: (config: unknown) => void) => mutator(cfg),
    },
    readJsonBody: async () => ({ port: null }),
    sendJson,
  } as never);
  const route = routes.find((entry) => entry.method !== 'GET' && !entry.pattern.test('/mqtt/status'))!;
  await route.handler({} as never, {} as never, [] as never, '');
  assert.equal('port' in cfg.mqtt, false);
});

test('zone output delay: an empty body is answered instead of left hanging', async () => {
  const routes = buildZonesRoutes({ log: silentLog, readJsonBody: async () => null, sendJson } as never);
  const route = routes.find((entry) => /latency/.test(entry.pattern.source));
  assert.ok(route);
  const answer = { status: 0 };
  await route.handler({} as never, answer as never, ['', '3'] as never, '');
  assert.equal(answer.status, 400);
});

test('log level: watching the log raises it for that time only', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const levels: Array<string | undefined> = [];
  const realConfigure = logManager.configure.bind(logManager);
  logManager.configure = (options) => void levels.push(options.level);
  let updates = 0;
  const routes = buildMiscRoutes({
    log: silentLog,
    configPort: {
      getConfig: () => ({ system: { logging: { consoleLevel: 'warn' } } }),
      updateConfig: async () => {
        updates += 1;
      },
    },
    readJsonBody: async () => ({ level: 'spam' }),
    sendJson,
  } as never);
  try {
    await call(routes, 'POST', '/logs/level');
    const stream = routes.find((entry) => entry.pattern.test('/logs/stream'))!;
    const req = new EventEmitter();
    const res = { writableEnded: false, writeHead() {}, write() {}, end() {} };
    await stream.handler(req as never, res as never, [] as never, '');
    mock.timers.tick(600_000);
    assert.deepEqual(levels, ['spam'], 'kept for as long as somebody watches');
    req.emit('close');
    mock.timers.tick(60_000);
    assert.deepEqual(levels, ['spam', 'warn']);
    assert.equal(updates, 0, 'never stored');
  } finally {
    logManager.configure = realConfigure;
    mock.timers.reset();
  }
});

test('streaming service: an emptied optional field goes, one left out stays', async () => {
  const stored = {
    id: 'yt',
    label: 'YT',
    provider: 'youtube',
    youtubeApiKey: 'key',
    deezerArl: 'arl',
    tidalClientId: 'cid',
  };
  const cfg = { content: { streamingServices: [stored as Record<string, unknown>] }, zones: [] };
  let body: Record<string, unknown> = {};
  const routes = buildSpotifyRoutes({
    log: silentLog,
    configPort: {
      getConfig: () => cfg,
      updateConfig: async (mutator: (config: unknown) => void) => mutator(cfg),
    },
    contentManager: { refreshFromConfig() {} },
    zoneManager: { refreshContentProviders() {} },
    musicAssistantStreamService: { configureFromConfig() {}, registerZones: async () => undefined },
    notifier: { notifyReloadMusicApp() {} },
    ytMusicAdmin: { normalizePotServerUrl: () => '' },
    readJsonBody: async () => body,
    sendJson,
  } as never);
  const route = routes.find((entry) => entry.method === 'POST' && /services\$/.test(entry.pattern.source))
    ?? routes.find((entry) => entry.method === 'POST' && /bridges\$/.test(entry.pattern.source));
  assert.ok(route, routes.map((entry) => entry.pattern.source).join(' '));
  const save = async (fields: Record<string, unknown>) => {
    body = { id: 'yt', provider: 'youtube', label: 'YT', ...fields };
    const answer = { status: 0, body: {} };
    await route.handler({} as never, answer as never, [] as never, '');
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
  };
  await save({});
  assert.equal(cfg.content.streamingServices[0]!.youtubeApiKey, 'key');
  await save({ youtubeApiKey: '', deezerArl: null });
  const after = cfg.content.streamingServices[0]!;
  assert.equal('youtubeApiKey' in after, false);
  assert.equal('deezerArl' in after, false);
  assert.equal(after.tidalClientId, 'cid');
});

test('local destination: a caller on https gets a socket url a browser will open', async () => {
  const service = new DestinationService(
    {} as never,
    { register: async () => ({ zoneId: 9000, serial: 'browser-9000', name: 'Tab' }) } as never,
    7090,
    () => null,
  );
  assert.equal(
    (await service.registerLocal({ host: 'audio.example', secure: true }))?.streamUrl,
    'wss://audio.example/sendspin',
  );
  assert.equal(
    (await service.registerLocal({ host: 'audio.example' }))?.streamUrl,
    'ws://audio.example/sendspin',
  );

  const seen: unknown[] = [];
  const api = new ApiHandler({
    registerLocalDestination: async (options: { secure?: boolean }) => {
      seen.push(options.secure);
      return null;
    },
  } as never);
  for (const [headers, encrypted] of [
    [{}, false],
    [{ 'x-forwarded-proto': 'https, http' }, false],
    [{}, true],
  ] as const) {
    const req = Object.assign(new PassThrough(), {
      method: 'POST',
      url: '/api/v1/destinations/local',
      headers,
      socket: { encrypted },
    });
    req.end('{}');
    const res = { writeHead: () => res, setHeader() {}, end() {}, on() {} };
    await api.handle(req as never, res as never);
  }
  assert.deepEqual(seen, [undefined, true, true]);
});

test('soloist upload: the rooms are synced once the program is in place, not after a refusal', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-soloist-'));
  const target = path.join(dir, 'bin', 'soloist');
  const machine = { arm64: 0xb7, arm: 0x28, x64: 0x3e }[process.arch as string] ?? 0;
  const program = Buffer.alloc(64);
  program.set([0x7f, 0x45, 0x4c, 0x46]);
  program.writeUInt16LE(machine, 18);
  const zones = [{ id: 12 }];
  const synced: Array<{ zones: unknown; stored: boolean }> = [];
  let body = Buffer.from('not a program');
  const deps = {
    configPort: { getConfig: () => ({ zones, inputs: {} }) },
    soloistAdmin: makeSoloistAdminFake({ binaryPath: () => target }),
    spotifyInputService: {
      syncZones: (list: unknown) => synced.push({ zones: list, stored: existsSync(target) }),
      soloistAccounts: async () => [],
    },
    readBinaryBody: async () => body,
    sendJson,
  } as never;
  try {
    const refused = { status: 0 };
    await handleSoloistBinaryUpload({} as never, refused as never, deps);
    assert.equal(refused.status, 400);
    assert.equal(synced.length, 0);

    body = program;
    const stored = { status: 0 };
    await handleSoloistBinaryUpload({} as never, stored as never, deps);
    assert.equal(stored.status, 200);
    assert.deepEqual(synced, [{ zones, stored: true }]);
    assert.deepEqual(await fs.readdir(path.dirname(target)), ['soloist']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
