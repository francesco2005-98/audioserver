import assert from 'node:assert/strict';
import net, { type AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { test } from './testHarness';
import { AirplayInstance, type AirplayInstanceController } from '../src/adapters/inputs/airplay/airplayInstance';
import { BluetoothInputService } from '../src/adapters/inputs/bluetooth/bluetoothInputService';
import { LineInIngestRegistry } from '../src/adapters/inputs/linein/lineInIngestRegistry';
import { LineInIngestTcp } from '../src/adapters/inputs/linein/lineInIngestTcp';
import { LineInMetadataService } from '../src/adapters/inputs/linein/lineInMetadataService';
import { SendspinClient } from '../src/adapters/inputs/musicassistant/sendspinClient';
import { MusicAssistantStreamService } from '../src/adapters/inputs/musicassistant/musicAssistantStreamService';
import { TagReader } from '../src/adapters/inputs/pulse/pulseProtocol';
import { MusicAssistantApi } from '../src/shared/musicassistant/musicAssistantApi';

const noop = (): void => undefined;
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean, what: string, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out waiting for: ${what}`);
    await wait(10);
  }
}

// --- line-in ---------------------------------------------------------------

test('line-in: a replaced sender hanging up does not end the one that replaced it', async () => {
  const registry = new LineInIngestRegistry();
  const stops: string[] = [];
  registry.onStop('tt', (_session, reason) => stops.push(reason ?? ''));
  const before = new PassThrough();
  const after = new PassThrough();
  registry.start('tt', before);
  const session = registry.start('tt', after);
  before.end();
  before.destroy();
  await wait(20);
  assert.equal(registry.getSession('tt'), session);
  assert.deepEqual(stops, ['replaced']);
  after.write('live');
  await wait(5);
  assert.equal(session.stream.read()?.toString(), 'live');
});

async function withTcpIngest(
  run: (registry: LineInIngestRegistry, port: number, ingest: LineInIngestTcp) => Promise<void>,
): Promise<void> {
  const registry = new LineInIngestRegistry();
  const ingest = new LineInIngestTcp(registry);
  const internals = ingest as unknown as { resolvePort: () => number; resolveHost: () => string; server: net.Server };
  internals.resolvePort = () => 0;
  internals.resolveHost = () => '127.0.0.1';
  await ingest.start();
  try {
    await run(registry, (internals.server.address() as AddressInfo).port, ingest);
  } finally {
    await ingest.stop();
  }
}

test('line-in tcp: a sender may start its audio in the same packet as its id', async () => {
  await withTcpIngest(async (registry, port) => {
    const audio = Buffer.alloc(4096, 7);
    const socket = net.connect(port, '127.0.0.1');
    socket.on('error', noop);
    socket.write(Buffer.concat([Buffer.from('turntable\n'), audio]));
    await until(() => (registry.getSession('turntable')?.bytesIn ?? 0) === audio.length, 'the audio');
    socket.destroy();
  });
});

test('line-in tcp: nobody listening costs audio, not memory, and frames stay whole', async () => {
  await withTcpIngest(async (registry, port) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.on('error', noop);
    socket.write('turntable\n');
    // Every frame carries its own number, so a slip of a single byte shows.
    const total = 4 * 1024 * 1024;
    const audio = Buffer.alloc(total);
    for (let i = 0; i < total / 4; i += 1) {
      audio.writeUInt32LE(((0xa5 << 24) | (i & 0xffffff)) >>> 0, i * 4);
    }
    for (let offset = 0; offset < total; offset += 9_999) {
      socket.write(audio.subarray(offset, offset + 9_999));
    }
    await until(() => socket.writableLength === 0, 'the sender to be done');
    await wait(50);
    const stream = registry.getStream('turntable')!;
    const got: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => got.push(chunk));
    await wait(100);
    socket.write(audio.subarray(0, 40_000));
    await wait(100);
    const received = Buffer.concat(got);
    assert.ok(received.length < 1024 * 1024, `kept ${received.length} bytes`);
    for (let at = 3; at < received.length; at += 4) {
      if (received[at] !== 0xa5) assert.fail(`out of step at ${at}`);
    }
    socket.destroy();
  });
});

test('line-in tcp: stopping does not wait for the senders', async () => {
  await withTcpIngest(async (registry, port, ingest) => {
    const socket = net.connect(port, '127.0.0.1');
    socket.on('error', noop);
    socket.write('turntable\n');
    await until(() => registry.getSession('turntable') !== null, 'the session');
    await Promise.race([
      ingest.stop(),
      wait(1000).then(() => assert.fail('stop() is still waiting')),
    ]);
  });
});

test('line-in metadata: stopping ends the captures and plans nothing new', async () => {
  const registry = new LineInIngestRegistry();
  const service = new LineInMetadataService(registry);
  service.initOnce({
    zoneManager: {} as never,
    configPort: { getConfig: () => ({ inputs: {} }) } as never,
  });
  service.start();
  const source = new PassThrough();
  const session = registry.start('tt', source);
  await wait(5);
  assert.equal(session.stream.listenerCount('data'), 1);
  service.stop();
  assert.equal(session.stream.listenerCount('data'), 0);
  assert.equal((service as unknown as { pollTimers: Map<string, unknown> }).pollTimers.size, 0);
  source.destroy();
});

// --- airplay ---------------------------------------------------------------

function airplay(): {
  zone: AirplayInstance;
  volumes: number[];
  times: number[];
  event: (event: Record<string, unknown>) => void;
  published: string[];
} {
  const volumes: number[] = [];
  const times: number[] = [];
  const published: string[] = [];
  const controller: AirplayInstanceController = {
    startPlayback: noop,
    updateMetadata: noop,
    updateCover: () => undefined,
    updateVolume: (_zoneId, volume) => volumes.push(volume),
    updateTiming: (_zoneId, elapsed) => times.push(elapsed),
    pausePlayback: noop,
    resumePlayback: noop,
    stopPlayback: noop,
  };
  const mdns = {
    publish: (options: { name: string }) => {
      published.push(options.name);
      return { stop: () => published.splice(published.indexOf(options.name), 1) };
    },
  };
  const zone = new AirplayInstance(
    7, 'Kitchen', '88AEDD681068', { enabled: true }, controller, { getPlayer: () => null } as never, mdns as never,
  );
  return {
    zone, volumes, times, published,
    event: (event) => (zone as unknown as { handleRaopEvent: (event: unknown) => void }).handleRaopEvent(event),
  };
}

test('airplay: one percent is one percent', () => {
  const { volumes, event } = airplay();
  for (const value of [0, 1, 2, 100, 1]) {
    event({ type: 'volume', value });
  }
  assert.deepEqual(volumes, [0, 1, 2, 100, 1]);
});

test('airplay: the clock goes on from where the sender says it is', () => {
  const { zone, times, event } = airplay();
  const pcm = Buffer.alloc(44100 * 4, 0x20);
  // Joining in the middle of a track: the position comes first, then its name, then the audio.
  event({ type: 'progress', elapsedMs: 90_000, durationMs: 200_000 });
  event({ type: 'metadata', title: 'One' });
  event({ type: 'pcm', data: pcm, sampleRate: 44100, channels: 2 });
  assert.equal(times.at(-1), 91);
  event({ type: 'progress', elapsedMs: 150_000, durationMs: 200_000 });
  event({ type: 'pcm', data: pcm, sampleRate: 44100, channels: 2 });
  assert.equal(times.at(-1), 151);
  // A new track does start over.
  event({ type: 'metadata', title: 'Two' });
  event({ type: 'pcm', data: pcm, sampleRate: 44100, channels: 2 });
  assert.equal(times.at(-1), 1);
  void zone.stop();
});

test('airplay: a receiver that is up too late takes itself down', async () => {
  const { zone, published } = airplay();
  const stopped: number[] = [];
  const pending: Array<() => void> = [];
  let count = 0;
  (zone as unknown as { listenOnFreePort: () => Promise<unknown> }).listenOnFreePort = () => {
    const id = (count += 1);
    return new Promise((resolve) => {
      pending.push(() =>
        resolve({
          receiver: { stop: () => stopped.push(id) },
          advertisement: { instanceName: `AA@${id}`, port: 6000 + id, txt: {} },
        }),
      );
    });
  };
  const first = zone.start();
  await zone.stop();
  const second = zone.start();
  pending.forEach((settle) => settle());
  await Promise.all([first, second]);
  assert.deepEqual(stopped, [1]);
  assert.deepEqual(published, ['AA@2']);
  await zone.stop();
  assert.deepEqual(published, []);
});

// --- bluetooth, pulse ------------------------------------------------------

test('bluetooth: one device named by two zones is heard once', () => {
  const registered: string[] = [];
  const service = new BluetoothInputService({
    register: (clientId) => {
      registered.push(clientId);
      return noop;
    },
  });
  const zone = (id: number): never =>
    ({ id, name: `Zone ${id}`, inputs: { bluetooth: { enabled: true, deviceId: 'hall' } } }) as never;
  service.syncZones([zone(1), zone(2)]);
  assert.equal(registered.length, 1);
});

test('pulse: a string without an end is an error, not a loop', () => {
  assert.throws(() => new TagReader(Buffer.from('tabc')).next(), RangeError);
  assert.equal(new TagReader(Buffer.from('tabc\0')).next(), 'abc');
});

// --- music assistant -------------------------------------------------------

type Command = { command?: string; volume?: number; mute?: boolean };

async function withMaServer(
  run: (ctx: { sockets: WebSocket[]; port: number; client: SendspinClient; commands: Command[]; times: () => number }) => Promise<void>,
): Promise<void> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const sockets: WebSocket[] = [];
  let times = 0;
  server.on('connection', (socket) => {
    sockets.push(socket);
    socket.on('message', (raw) => {
      const message = JSON.parse(raw.toString()) as { type: string };
      if (message.type === 'auth') socket.send(JSON.stringify({ type: 'auth_ok' }));
      if (message.type === 'client/time') times += 1;
    });
  });
  const commands: Command[] = [];
  const log = { info: noop, warn: noop, debug: noop, spam: noop, error: noop } as never;
  const port = (server.address() as AddressInfo).port;
  const client = new SendspinClient('127.0.0.1', port, 'token', 'lox-hall', 1, 'spotify@ma', log, {
    command: (_zoneId, _playerId, payload) => commands.push(payload),
  });
  try {
    await run({ sockets, port, client, commands, times: () => times });
  } finally {
    client.close();
    sockets.forEach((socket) => socket.terminate());
    await new Promise((resolve) => server.close(resolve));
  }
}

test('music assistant: audio whose timestamp holds a bracket is still audio', async () => {
  await withMaServer(async ({ sockets, client }) => {
    assert.equal(await client.connect(), true);
    sockets[0]!.send(JSON.stringify({
      type: 'stream/start', payload: { player: { codec: 'pcm', sample_rate: 48000, channels: 2, bit_depth: 16 } },
    }));
    sockets[0]!.send(Buffer.concat([Buffer.from([4, 0, 0, 0, 0, 0x7b, 1, 2, 3]), Buffer.from('pcm!')]));
    const active = await client.awaitStream(1000);
    await until(() => (active?.stream.readableLength ?? 0) > 0, 'the audio');
    assert.equal(active!.stream.read().toString(), 'pcm!');
  });
});

test('music assistant: a mute carries no volume, and one percent is one percent', async () => {
  await withMaServer(async ({ sockets, client, commands }) => {
    await client.connect();
    const command = (player: Record<string, unknown>): void =>
      sockets[0]!.send(JSON.stringify({ type: 'server/command', payload: { player } }));
    command({ command: 'mute', mute: true });
    command({ command: 'volume', volume: 1 });
    command({ command: 'mute', mute: false });
    await until(() => commands.length === 3, 'the commands');
    assert.deepEqual(commands.map(({ volume, mute }) => [volume, mute]), [
      [undefined, true], [1, undefined], [undefined, false],
    ]);
  });
});

test('music assistant: a reconnect leaves one clock running, not two', async () => {
  await withMaServer(async ({ sockets, client }) => {
    await client.connect();
    const internals = client as unknown as { timeSyncTimer: NodeJS.Timeout & { _destroyed?: boolean }; ready: boolean };
    const before = internals.timeSyncTimer;
    sockets[0]!.terminate();
    await until(() => !client.isReady(), 'the drop');
    assert.equal(before._destroyed, true);
    assert.equal(await client.connect(), true);
    assert.notEqual(internals.timeSyncTimer, before);
  });
});

test('music assistant: a config sync leaves no closed player reconnecting, and events keep coming', () => {
  const acquire = MusicAssistantApi.acquire;
  type Sub = { filter: string; id: string };
  const apis: Array<{ subs: Sub[] }> = [];
  (MusicAssistantApi as unknown as { acquire: unknown }).acquire = () => {
    const subs: Sub[] = [];
    const api = {
      subs,
      release: noop,
      subscribe: (filter: string, _callback: unknown, id: string) => {
        const entry = { filter, id };
        subs.push(entry);
        return () => subs.splice(subs.indexOf(entry), 1);
      },
    };
    apis.push(api);
    return api;
  };
  try {
    const bridge = { id: 'musicassistant', provider: 'musicassistant', enabled: true, host: 'ma', apiKey: 'k' };
    const service = new MusicAssistantStreamService(
      { onQueueUpdate: noop, onOutputError: noop },
      { getConfig: () => ({ content: { streamingServices: [bridge] } }) } as never,
    );
    const volumes: number[] = [];
    service.setInputHandlers({ updateVolume: (_zoneId, volume) => volumes.push(volume) });
    const internals = service as unknown as {
      ensureSubscription: (zoneId: number, playerId: string) => void;
      startKeepAlive: (zoneId: number, playerId: string) => void;
      keepAliveTimers: Map<number, NodeJS.Timeout>;
      sendspinClients: Map<number, unknown>;
      handleInputCommand: (zoneId: number, playerId: string, payload: Command) => void;
    };
    service.configureFromConfig();
    internals.ensureSubscription(1, 'uplox');
    internals.sendspinClients.set(1, { connect: () => Promise.resolve(true), close: noop });
    internals.startKeepAlive(1, 'lox');
    assert.equal(internals.keepAliveTimers.size, 1);

    service.configureFromConfig();
    assert.equal(internals.keepAliveTimers.size, 0);
    assert.equal(apis[0]!.subs.length, 0);
    assert.equal(apis[1]!.subs.length, 4);

    bridge.enabled = false;
    service.configureFromConfig();
    assert.equal(apis[1]!.subs.length, 0);

    // A mute takes the room to nothing, and the unmute gives it back what it had.
    internals.handleInputCommand(1, 'lox', { command: 'volume', volume: 30 });
    internals.handleInputCommand(1, 'lox', { command: 'mute', mute: true });
    internals.handleInputCommand(1, 'lox', { command: 'mute', mute: false });
    assert.deepEqual(volumes, [30, 0, 30]);
  } finally {
    (MusicAssistantApi as unknown as { acquire: unknown }).acquire = acquire;
  }
});
