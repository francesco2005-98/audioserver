import assert from 'node:assert/strict';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { EventType, PlayerState } from '@audioserver/node-slimproto';
import { test } from './testHarness';
import { LmsCliServer } from '../src/adapters/outputs/squeezelite/lmsCliServer';
import { SqueezeliteOutput } from '../src/adapters/outputs/squeezelite/squeezeliteOutput';
import { SnapcastOutput } from '../src/adapters/outputs/snapcast/snapcastOutput';
import { SnapcastTcpServer } from '../src/adapters/outputs/snapcast/snapcastTcpServer';
import { buildZoneOutputs } from '../src/adapters/outputs/factory';
import type { ConfigPort } from '../src/ports/ConfigPort';
import type { PlaybackSession } from '../src/ports/types/playback';
import type { ZoneConfig } from '../src/domain/config/types';
import { makeOutputPortsFake } from './fakes/outputPorts';

const PLAYER_ID = 'aa:bb:cc:dd:ee:ff';

function player(calls: string[]): Record<string, any> {
  return {
    playerId: PLAYER_ID,
    name: 'Living Room',
    connected: true,
    volumeLevel: 50,
    state: PlayerState.STOPPED,
    playUrl: async () => void calls.push('play'),
    stop: async () => void calls.push('stop'),
    pause: async () => void calls.push('pause'),
    unpause: async () => undefined,
    power: async () => undefined,
    volumeSet: async (level: number) => void calls.push(`volume ${level}`),
  };
}

function squeezelite(core: Record<string, unknown>): SqueezeliteOutput {
  const ports = makeOutputPortsFake({
    getConfig: () => ({}),
    getSystemConfig: () => ({ audioserver: {} }),
  } as unknown as ConfigPort);
  ports.squeezeliteCore = core as never;
  ports.zoneManager = { ...ports.zoneManager, getZoneState: () => ({ volume: 40 }) } as never;
  return new SqueezeliteOutput(3, 'Living Room', { playerId: PLAYER_ID }, ports);
}

const settle = (ms = 20): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

test('a squeezelite player that connects gets the zone volume, once per connection', async () => {
  const calls: string[] = [];
  let current = player(calls);
  let listener = (_event: unknown): void => undefined;
  const output = squeezelite({
    get players() {
      return [current];
    },
    getPlayer: () => current,
    subscribe: (fn: (event: unknown) => void) => {
      listener = fn;
      return () => undefined;
    },
  });
  const connect = (): void => {
    listener({ type: EventType.PLAYER_CONNECTED, playerId: PLAYER_ID });
    listener({ type: EventType.PLAYER_NAME_RECEIVED, playerId: PLAYER_ID });
  };
  connect();
  await settle();
  assert.deepEqual(calls, ['volume 40']);
  current = player(calls);
  connect();
  await settle();
  assert.deepEqual(calls, ['volume 40', 'volume 40'], 'a new connection starts at its own level');
  output.dispose();
});

test('a squeezelite stop while the player is awaited wins over the play', async () => {
  const calls: string[] = [];
  let found = (_player: unknown): void => undefined;
  const awaited = new Promise((resolve) => {
    found = resolve;
  });
  const output = squeezelite({
    players: [],
    getPlayer: () => undefined,
    waitForPlayer: () => awaited,
    subscribe: () => () => undefined,
  });
  const session = {
    state: 'playing',
    playbackSource: { kind: 'pipe' },
    stream: { id: 's', url: 'http://10.0.0.2/streams/3/current.flac' },
    metadata: { title: 'Song' },
  } as unknown as PlaybackSession;
  const playing = output.play(session);
  const stopping = output.stop(null);
  found(player(calls));
  await Promise.all([playing, stopping]);
  assert.ok(!calls.includes('play'), calls.join());
  output.dispose();
});

async function cli(): Promise<{ server: LmsCliServer; port: number }> {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => probe.once('listening', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  const living = player([]);
  const server = new LmsCliServer(
    { players: [living], getPlayer: () => living } as never,
    { getSystemConfig: () => ({ audioserver: { slimprotoCliPort: port } }) } as never,
  );
  await server.start();
  return { server, port };
}

test('the LMS CLI survives a client that resets, and stops with one still connected', async () => {
  const { server, port } = await cli();
  const rude = net.connect(port, '127.0.0.1');
  await new Promise((resolve) => rude.once('connect', resolve));
  rude.write('%zz players 0 10\n');
  await settle();
  rude.resetAndDestroy();
  await settle();

  const polite = net.connect(port, '127.0.0.1');
  polite.on('error', () => undefined);
  await new Promise((resolve) => polite.once('connect', resolve));
  const reply = new Promise<string>((resolve) => polite.once('data', (d) => resolve(String(d))));
  polite.write('players 0 10\n');
  assert.match(await reply, /Living%20Room/, 'a value with a space stays one token');

  const stopped = await Promise.race([server.stop().then(() => true), settle(1_000).then(() => false)]);
  polite.destroy();
  assert.equal(stopped, true);
});

test('the snapcast server stops with a client still connected', async () => {
  const server = new SnapcastTcpServer({ handleTcpConnection: () => undefined } as never) as any;
  server.resolvePort = () => 0;
  server.resolveHost = () => '127.0.0.1';
  await server.start();
  const client = net.connect((server.server.address() as AddressInfo).port, '127.0.0.1');
  client.on('error', () => undefined);
  await new Promise((resolve) => client.once('connect', resolve));
  await settle();
  const stopped = await Promise.race([server.stop().then(() => true), settle(1_000).then(() => false)]);
  client.destroy();
  assert.equal(stopped, true);
});

function snapcast(): { output: Record<string, any>; core: string[]; ports: Record<string, any> } {
  const ports = makeOutputPortsFake({} as ConfigPort) as Record<string, any>;
  const core: string[] = [];
  ports.snapcastCore = {
    ...ports.snapcastCore,
    setStream: () => core.push('set'),
    clearStream: () => core.push('clear'),
    setClientLatency: (id: string, ms: number) => {
      core.push(`latency ${id} ${ms}`);
      return { updated: true, connected: true, latency: ms };
    },
  };
  const output = new SnapcastOutput(3, 'Bath', { clientIds: ['own'], latencyMs: 80 }, ports as never) as any;
  return { output, core, ports };
}

test('a snapcast stop while the first audio is awaited leaves no stream behind', async () => {
  const { output, core, ports } = snapcast();
  const stream = new PassThrough();
  let ready = (_ok: boolean): void => undefined;
  ports.engine = {
    ...ports.engine,
    createStream: () => stream,
    waitForFirstChunk: () => new Promise<boolean>((resolve) => (ready = resolve)),
  };
  const playing = output.play({ playbackSource: { kind: 'pipe' }, stream: {} });
  await settle();
  await output.stop(null);
  ready(true);
  await playing;
  assert.ok(!core.includes('set'));
  assert.equal(stream.destroyed, true);
});

test("a snapcast group keeps each room's own delay", () => {
  const { output, core, ports } = snapcast();
  core.length = 0;
  ports.snapcastGroup.buildPlan = () => ({
    shouldPlay: true, streamId: '3', clientIds: ['own', 'other'], leaderZoneId: 3, isLeader: true,
  });
  output.refreshGrouping();
  assert.deepEqual(core.filter((c) => c.startsWith('latency')), ['latency own 80']);
});

test('a delay from the config form reaches the snapcast and squeezelite outputs', () => {
  const ports = makeOutputPortsFake({ getSystemConfig: () => ({}) } as unknown as ConfigPort);
  const latency = (transport: Record<string, unknown>): unknown => {
    const zone = { id: 3, name: 'Bath', transports: [transport], inputs: {} } as unknown as ZoneConfig;
    return buildZoneOutputs(zone, ports)[0]?.getLatencyMs?.();
  };
  assert.equal(latency({ id: 'snapcast', clientIds: ['own'], latencyMs: '120' }), 120);
  assert.equal(latency({ id: 'squeezelite', playerId: PLAYER_ID, latencyMs: '90' }), 90);
});
