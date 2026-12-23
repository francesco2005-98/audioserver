import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { test } from './testHarness';
import { instanceName } from '../src/adapters/inputs/spotify/soloist/soloistAnnouncement';
import { extractSoloistFromArchive } from '../src/adapters/inputs/spotify/soloist/soloistArchive';
import { allowConnectPort, handleConnectProxy } from '../src/adapters/inputs/spotify/soloist/soloistConnectProxy';
import {
  cancelAccountPairing,
  cancelAllPairings,
  pairingSnapshot,
  startAccountPairing,
} from '../src/adapters/inputs/spotify/soloist/soloistPairing';
import { SoloistPlaybackService } from '../src/adapters/inputs/spotify/soloist/soloistPlaybackService';
import {
  accountPairingStore,
  accountStore,
  probeBinary,
  soloistBinaryPath,
  startPairing,
} from '../src/adapters/inputs/spotify/soloist/soloistProcess';
import type { PlaybackSource } from '../src/ports/EngineTypes';

/**
 * An engine that behaves the way the real one was measured to: one process per data directory, a
 * lock that outlives the request to stop, and a control channel that answers in its own time.
 */
const ENGINE = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('soloist 1.0.0 build 1786723306'); process.exit(0); }
const arg = (name) => args[args.indexOf(name) + 1];
const data = arg('-D');
const root = process.cwd();
const note = (what) => fs.appendFileSync(path.join(root, 'runs.log'), what + ' ' + path.basename(path.dirname(data)) + ' ' + process.pid + '\\n');
const setting = (name) => { try { return Number(fs.readFileSync(path.join(root, name), 'utf8')); } catch { return 0; } };
fs.mkdirSync(data, { recursive: true });
const lock = path.join(data, 'lock');
try { fs.writeFileSync(lock, String(process.pid), { flag: 'wx' }); } catch {
  note('busy');
  process.stderr.write('error: cannot lock ');
  setTimeout(() => process.stderr.write('data directory', () => process.exit(1)), 30);
  return;
}
note('start');
process.on('SIGTERM', () => {
  if (setting('stubborn')) return;
  setTimeout(() => { fs.rmSync(lock, { force: true }); note('exit'); process.exit(0); }, 200);
});
setInterval(() => undefined, 1000);
if (args.includes('-p')) return;
const { WebSocketServer } = require(${JSON.stringify(require.resolve('ws'))});
const server = new WebSocketServer({ host: '127.0.0.1', port: Number(arg('-w').split(':')[1]) });
server.on('connection', (socket) => {
  const say = (event) => socket.send(JSON.stringify(event));
  say({ type: 'auth_state', logged_in: true });
  socket.on('message', (raw) => {
    const command = JSON.parse(raw.toString());
    if (command.command === 'activate') say({ type: 'device_changed', is_active: true });
    if (command.command === 'play') {
      note('play');
      setTimeout(() => say({ type: 'playback_state', status: 'playing', is_active: true, item: { uri: command.uri } }), setting('play-delay'));
    }
  });
});
`;

type Harness = {
  root: string;
  service: SoloistPlaybackService;
  stops: number[];
  zones: Array<{ id: number; name: string }>;
  runs: () => string[];
  alive: () => string[];
  runners: () => number[];
};

async function until(check: () => boolean, what: string, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function withEngine(run: (h: Harness) => Promise<void>): Promise<void> {
  const cwd = process.cwd();
  const root = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'soloist-audit-')));
  process.chdir(root);
  try {
    await fsp.mkdir(path.dirname(soloistBinaryPath()), { recursive: true });
    await fsp.writeFile(soloistBinaryPath(), ENGINE, { mode: 0o755 });
    for (const account of ['anna', 'ben']) {
      await fsp.mkdir(path.join(accountStore(account).data, 'settings', 'Users', `${account}-user`), { recursive: true });
    }
    const zones = [{ id: 1, name: 'Hall' }, { id: 2, name: 'Bath' }];
    const service = new SoloistPlaybackService({
      getConfig: () => ({ content: { spotify: { soloist: { apiKey: 'spak_test' } } }, zones }),
      updateConfig: () => Promise.resolve(),
    } as never);
    const stops: number[] = [];
    const internals = service as unknown as {
      audio: unknown;
      watchForBuilds: () => void;
      controller: unknown;
      runners: Map<number, unknown>;
    };
    internals.watchForBuilds = () => undefined;
    internals.audio = {
      ensure: () => Promise.resolve(true),
      childEnv: () => Promise.resolve({}),
      forgetSpec: () => undefined,
      discardPending: () => undefined,
      waitForSpec: () => Promise.resolve(null),
      takeStream: () => new PassThrough(),
      specFor: () => ({ format: 's16le', rate: 44100, channels: 2 }),
      heardFrom: () => true,
      remove: () => Promise.resolve(),
      stop: () => Promise.resolve(),
    };
    internals.controller = {
      currentZoneVolume: () => null,
      transport: (zoneId: number, command: string) => command === 'stop' && stops.push(zoneId),
    };
    const lines = (): string[] => {
      try {
        return fs.readFileSync(path.join(root, 'runs.log'), 'utf8').trim().split('\n').filter(Boolean);
      } catch {
        return [];
      }
    };
    const harness: Harness = {
      root,
      service,
      stops,
      zones,
      runs: () => lines().map((line) => line.split(' ').slice(0, 2).join(' ')),
      alive: () =>
        lines()
          .filter((line) => line.startsWith('start '))
          .filter((line) => {
            try {
              process.kill(Number(line.split(' ')[2]), 0);
              return true;
            } catch {
              return false;
            }
          })
          .map((line) => line.split(' ')[1]!),
      runners: () => [...internals.runners.keys()],
    };
    try {
      await run(harness);
    } finally {
      await fsp.rm(path.join(root, 'stubborn'), { force: true });
      await service.shutdown();
      assert.deepEqual(harness.alive(), [], 'processes left behind');
    }
  } finally {
    process.chdir(cwd);
    await fsp.rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

const URI_A = 'spotify:track:aaaaaaaaaaaaaaaaaaaaaa';
const URI_B = 'spotify:track:bbbbbbbbbbbbbbbbbbbbbb';

test('soloist: a room restarted for a setting waits for its own store', async () => {
  await withEngine(async ({ service, runs, runners }) => {
    await service.syncZones([1]);
    assert.deepEqual(runners(), [1]);
    service.dropForQualityChange();
    await service.syncZones([1]);
    assert.deepEqual(runners(), [1], 'the room did not come back');
    await service.renameZone(1, 'Kitchen');
    assert.deepEqual(runners(), [1], 'the renamed room did not come back');
    assert.ok(!runs().includes('busy zone-1'));
  });
});

test('soloist: the next track replaces one that is still starting', async () => {
  await withEngine(async ({ root, service, runs, alive }) => {
    await fsp.writeFile(path.join(root, 'play-delay'), '600');
    const first = service.getPlaybackSource(1, URI_A, 0, 'anna');
    await until(() => runs().includes('play account-anna'), 'the first run');
    const second = service.getPlaybackSource(1, URI_B, 0, 'anna');
    const [a, b]: Array<PlaybackSource | null> = await Promise.all([first, second]);
    assert.equal(a, null);
    assert.equal(b?.kind, 'pipe');
    assert.deepEqual(alive(), ['account-anna']);
    assert.ok(!runs().includes('busy account-anna'));
    assert.equal(service.lastPlaybackFailure(), null);
  });
});

test('soloist: a room stopped while its track is starting stays stopped', async () => {
  await withEngine(async ({ root, service, runs, alive, runners }) => {
    await service.syncZones([1]);
    await fsp.writeFile(path.join(root, 'play-delay'), '600');
    const playing = service.getPlaybackSource(1, URI_A, 0, 'anna');
    await until(() => runs().includes('play account-anna'), 'the run');
    await service.stopZone(1);
    assert.equal(await playing, null);
    // And it goes back to being a device that can be picked.
    await until(() => runners().includes(1), 'the idle device');
    assert.deepEqual(alive(), ['zone-1']);
  });
});

test('soloist: an account moves out of a room that is still starting on it', async () => {
  await withEngine(async ({ root, service, runs, alive, stops }) => {
    await fsp.writeFile(path.join(root, 'play-delay'), '600');
    const hall = service.getPlaybackSource(1, URI_A, 0, 'anna');
    await until(() => runs().includes('play account-anna'), 'the run');
    const bath = service.getPlaybackSource(2, URI_B, 0, 'anna');
    assert.equal(await hall, null);
    assert.equal((await bath)?.kind, 'pipe');
    assert.deepEqual(stops, [1]);
    assert.deepEqual(alive(), ['account-anna']);
  });
});

test('soloist: a room playing its queue gets no second device beside it', async () => {
  await withEngine(async ({ service, alive, runners }) => {
    await service.syncZones([1]);
    assert.equal((await service.getPlaybackSource(1, URI_A, 0, 'anna'))?.kind, 'pipe');
    // A settings save, in the middle of the music.
    await service.syncZones([1, 2]);
    assert.deepEqual(runners(), [2]);
    assert.deepEqual(alive().sort(), ['account-anna', 'zone-2']);
    // The room is removed: its run goes too, or it would hold the account for ever.
    await service.syncZones([2]);
    await until(() => alive().length === 1, 'the run to go');
    assert.deepEqual(alive(), ['zone-2']);
  });
});

test('soloist: shutting down takes along what was still starting', async () => {
  await withEngine(async ({ service, runs, alive }) => {
    const syncing = service.syncZones([1]);
    await until(() => runs().includes('start zone-1'), 'the daemon');
    const pairing = await startAccountPairing({ accountId: 'ben', apiKey: 'spak_test', deviceName: 'x' });
    assert.equal(pairing.state, 'pairing');
    await until(() => alive().length === 2, 'the pairing');
    await service.shutdown();
    await syncing;
    assert.deepEqual(alive(), []);
  });
});

test('soloist: a refused store is said at once, and by name', async () => {
  await withEngine(async ({ service }) => {
    // Somebody else's process: nothing here will ever free it.
    await fsp.writeFile(path.join(accountStore('anna').data, 'lock'), '1');
    const began = Date.now();
    assert.equal(await service.getPlaybackSource(1, URI_A, 0, 'anna'), null);
    assert.equal(service.lastPlaybackFailure(), 'store_busy');
    assert.ok(Date.now() - began < 10_000, 'waited out the whole start budget');
  });
});

test('soloist: a pairing called off before it began starts nothing', async () => {
  await withEngine(async ({ runs, alive }) => {
    const starting = startAccountPairing({ accountId: 'ben', apiKey: 'spak_test', deviceName: 'x' });
    cancelAccountPairing('ben');
    await starting;
    assert.equal(pairingSnapshot('ben')?.state, 'idle');
    assert.deepEqual(runs(), []);

    // Called off and started again at once: the first one's tidying up must not hit the second.
    await startAccountPairing({ accountId: 'ben', apiKey: 'spak_test', deviceName: 'x' });
    await until(() => alive().length === 1, 'the first attempt');
    cancelAccountPairing('ben');
    await startAccountPairing({ accountId: 'ben', apiKey: 'spak_test', deviceName: 'x' });
    await until(() => runs().filter((line) => line.startsWith('start')).length === 2, 'the second attempt');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(alive().length, 1);
    assert.ok(fs.existsSync(path.join(accountPairingStore('ben').data, 'lock')), 'its directory was taken away');
    await cancelAllPairings();
  });
});

test('soloist: a process that will not leave is killed', async () => {
  await withEngine(async ({ root, alive }) => {
    await fsp.writeFile(path.join(root, 'stubborn'), '1');
    const handle = startPairing({ store: accountPairingStore('ben'), apiKey: 'k', deviceName: 'x' });
    await until(() => alive().length === 1, 'the process');
    handle.stop();
    await handle.done;
    assert.deepEqual(alive(), []);
  });
});

test('soloist: the version is read however late it arrives', async () => {
  await withEngine(async () => {
    assert.equal((await probeBinary()).version, '1.0.0');
  });
});

function tarEntry(name: string, size: string, data: Buffer): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0);
  header.write(size, 124);
  header.write('0', 156);
  return Buffer.concat([header, data]);
}

test('soloist: a damaged archive is refused instead of walked for ever', () => {
  assert.equal(extractSoloistFromArchive(tarEntry('x', '-0000001000', Buffer.alloc(512))), null);
  assert.equal(extractSoloistFromArchive(tarEntry('soloist', 'zzz', Buffer.alloc(512))), null);
  // Cut short: half a program is not a program.
  assert.equal(extractSoloistFromArchive(tarEntry('soloist', '00000010000', Buffer.alloc(512))), null);
  const whole = extractSoloistFromArchive(gzipSync(tarEntry('soloist', '00000000003', Buffer.from('elf'.padEnd(512, '\0')))));
  assert.equal(whole?.toString(), 'elf');
});

test('soloist: a device name fits a dns label in bytes', () => {
  const name = instanceName(`Audioserver — ${'Küche und Eßzimmer '.repeat(4)}`);
  assert.ok(Buffer.byteLength(name) <= 63, `${Buffer.byteLength(name)} bytes`);
  assert.ok(name.startsWith('Audioserver — Küche'));
  assert.equal(instanceName('Hall'), 'Hall');
});

test('soloist: a connect answer cut short reaches the phone as cut short', async () => {
  const upstream = http.createServer((req, res) => {
    if (req.url?.includes('hang')) {
      req.socket.on('close', () => {
        hungUp = true;
      });
      return;
    }
    res.writeHead(200, { 'Transfer-Encoding': 'chunked' });
    res.write('{"half":');
    setTimeout(() => res.destroy(), 20);
  });
  let hungUp = false;
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const port = (upstream.address() as AddressInfo).port;
  const disallow = allowConnectPort(port);
  const gateway = http.createServer((req, res) => handleConnectProxy(req, res, `/spotify-connect/${port}/zc`));
  await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  const gatewayPort = (gateway.address() as AddressInfo).port;
  try {
    await assert.rejects(
      new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: gatewayPort, path: '/a', agent: false }, (res) => {
          res.on('error', reject);
          res.on('end', resolve);
          res.resume();
        }).on('error', reject);
      }),
    );
    const leaving = http.get({ host: '127.0.0.1', port: gatewayPort, path: '/a?hang', agent: false });
    leaving.on('error', () => undefined);
    setTimeout(() => leaving.destroy(), 60);
    await until(() => hungUp, 'the request to soloist to be given up', 2000);
  } finally {
    disallow();
    gateway.closeAllConnections();
    upstream.closeAllConnections();
    gateway.close();
    upstream.close();
  }
});
