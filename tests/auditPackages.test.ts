import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from './testHarness';

// The packages under packages/ ship compiled only, so these tests load the shipped files.
// Everything runs on loopback or on fakes.

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-require-imports */
const load = (file: string): any => require(path.join(__dirname, '..', 'packages', file));
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(condition: () => boolean, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) {
    await wait(10);
  }
  return condition();
}

async function listen(server: net.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return (server.address() as AddressInfo).port;
}

/** Collects what would otherwise take the whole server down. */
async function uncaughtDuring(run: () => Promise<void>): Promise<string[]> {
  const caught: string[] = [];
  const before = process.listeners('uncaughtException');
  process.removeAllListeners('uncaughtException');
  const record = (err: Error): void => void caught.push(err.message);
  process.on('uncaughtException', record);
  try {
    await run();
    await wait(50);
  } finally {
    process.removeListener('uncaughtException', record);
    before.forEach((listener) => process.on('uncaughtException', listener));
  }
  return caught;
}

// ── node-snapcast ─────────────────────────────────────────────────────────────

const PCM = { sampleRate: 48000, channels: 2, pcmBitDepth: 16 };

test('snapcast: a source replaced under the same stream id leaves its successor running', async () => {
  const { SnapcastCore } = load('node-snapcast/dist/index.js');
  const core = new SnapcastCore();
  const first = new PassThrough();
  const second = new PassThrough();
  core.setStream('1', 1, PCM, first);
  await wait(10);
  core.setStream('1', 1, PCM, second);
  await wait(50);
  try {
    assert.equal(first.destroyed, true);
    assert.equal(second.destroyed, false, 'the new source must survive the old consumer ending');
    assert.equal(core.streams.get('1')?.source, second);
  } finally {
    core.close();
    core.clearStream();
  }
});

test('snapcast: a malformed escape in the stream path does not throw', () => {
  const { SnapcastCore } = load('node-snapcast/dist/index.js');
  const core = new SnapcastCore();
  assert.equal(core.extractStreamId('/snapcast/%'), '%');
  assert.equal(core.extractStreamId('/stream/%E0%A4%A'), '%E0%A4%A');
  assert.equal(core.extractStreamId('/stream/living%20room'), 'living room');
  core.close();
});

test('snapcast: the server clock advances finer than the 10 ms steps of os.uptime()', () => {
  const { SnapcastCore } = load('node-snapcast/dist/index.js');
  const core = new SnapcastCore();
  const seen = new Set<number>();
  let previous = 0;
  const until = performance.now() + 5;
  while (performance.now() < until) {
    const now = core.nowUs();
    assert.ok(now >= previous, 'the clock must not run backwards');
    previous = now;
    seen.add(now);
  }
  assert.ok(seen.size > 20, `expected microsecond steps, saw ${seen.size} values in 5 ms`);
  core.close();
});

// ── node-slimproto ────────────────────────────────────────────────────────────

test('slimproto: a reconnect supersedes the half-open connection of the same player', () => {
  const { SlimServer } = load('node-slimproto/dist/server.js');
  const { EventType } = load('node-slimproto/dist/models.js');
  const server = new SlimServer();
  const events: string[] = [];
  server.subscribe((event: { type: string }) => void events.push(event.type));
  const fakePlayer = (): any => ({
    playerId: 'aa:bb',
    connected: true,
    disconnected: false,
    disconnect(): void {
      this.disconnected = true;
      this.connected = false;
      server.handleClientEvent(this, EventType.PLAYER_DISCONNECTED);
    },
  });
  const stale = fakePlayer();
  const fresh = fakePlayer();
  server.handleClientEvent(stale, EventType.PLAYER_CONNECTED);
  server.handleClientEvent(fresh, EventType.PLAYER_CONNECTED);
  assert.equal(server.getPlayer('aa:bb'), fresh);
  assert.equal(stale.disconnected, true);
  assert.equal(fresh.disconnected, false);
  server.handleDisconnect(stale);
  assert.equal(server.getPlayer('aa:bb'), fresh, 'the old socket closing must not drop the player');
  assert.deepEqual(events, [EventType.PLAYER_CONNECTED, EventType.PLAYER_CONNECTED]);
  fresh.disconnect();
  assert.equal(server.getPlayer('aa:bb'), undefined);
  assert.equal(events.at(-1), EventType.PLAYER_DISCONNECTED);
});

test('slimproto: the first volume reaches the player even when it equals the default', async () => {
  const { SlimClient } = load('node-slimproto/dist/client.js');
  const frames: string[] = [];
  const socket: any = new EventEmitter();
  socket.destroyed = false;
  socket.write = (packet: Buffer, done: () => void): void => {
    frames.push(packet.subarray(2, 6).toString('ascii'));
    done();
  };
  const client = new SlimClient(socket, () => undefined);
  await client.volumeSet(client.volumeControl.volume);
  assert.deepEqual(frames, ['audg']);
  await client.volumeSet(client.volumeControl.volume);
  assert.deepEqual(frames, ['audg'], 'an unchanged volume is not sent twice');
});

test('slimproto: a taken discovery port is reported, not thrown', async () => {
  const { startDiscovery } = load('node-slimproto/dist/discovery.js');
  const holder = dgram.createSocket({ type: 'udp4' });
  await new Promise<void>((resolve) => holder.bind(0, '0.0.0.0', () => resolve()));
  const warn = console.warn;
  const warnings: unknown[] = [];
  console.warn = (...args: unknown[]): void => void warnings.push(args[0]);
  try {
    const uncaught = await uncaughtDuring(async () => {
      startDiscovery({ ipAddress: '127.0.0.1', controlPort: holder.address().port });
      await wait(50);
    });
    assert.deepEqual(uncaught, []);
    assert.equal(warnings.length, 1);
  } finally {
    console.warn = warn;
    holder.close();
  }
});

// ── node-googlecast ───────────────────────────────────────────────────────────

test('googlecast: a silent device trips the heartbeat timeout, an answering one does not', async () => {
  const { CastChannel } = load('node-googlecast/dist/transport/castChannel.js');
  const run = async (answers: boolean): Promise<boolean> => {
    const channel = new CastChannel({ host: 'unused', pingIntervalMs: 20, pongTimeoutMs: 100 });
    let destroyed = false;
    channel.socket = { destroy: () => void (destroyed = true) };
    channel.on('error', () => undefined);
    channel.sendJson = async (): Promise<void> => {
      if (answers) {
        setTimeout(() => channel.clearPongTimer?.(), 1);
      }
    };
    channel.startHeartbeat();
    await wait(300);
    channel.cleanup();
    return destroyed;
  };
  assert.equal(await run(false), true, 'pings must not keep postponing the timeout');
  assert.equal(await run(true), false);
});

test('googlecast: a connect timeout closes the socket', async () => {
  const { CastChannel } = load('node-googlecast/dist/transport/castChannel.js');
  let closed = false;
  const server = net.createServer((socket) => {
    socket.on('error', () => undefined);
    socket.on('data', () => undefined);
    socket.on('close', () => void (closed = true));
  });
  const port = await listen(server);
  const channel = new CastChannel({ host: '127.0.0.1', port, connectTimeoutMs: 80 });
  channel.on('error', () => undefined);
  try {
    await assert.rejects(channel.connect(), /timed out/);
    assert.ok(await waitUntil(() => closed, 1000), 'the abandoned connection must be closed');
  } finally {
    channel.socket?.destroy();
    server.close();
  }
});

// ── node-sendspin ─────────────────────────────────────────────────────────────

test('sendspin: an over-long close reason still closes the socket', () => {
  const { SendspinSession } = load('node-sendspin/dist/server/session.js');
  const closes: Array<[number, string]> = [];
  const ws = {
    close(code: number, reason: string): void {
      if (Buffer.byteLength(reason) > 123) {
        throw new RangeError('The message must not be greater than 123 bytes');
      }
      closes.push([code, reason]);
    },
  };
  SendspinSession.prototype.closeWith.call({ ws }, 1008, 'ü'.repeat(200));
  assert.equal(closes.length, 1);
  assert.equal(closes[0]?.[0], 1008);
});

// ── node-airplay ──────────────────────────────────────────────────────────────

test('airplay receiver: malformed requests and audio end a session, not the process', async () => {
  const { AirPlayReceiver } = load('node-airplay/dist/index.js');
  const receiver = new AirPlayReceiver({ name: 'test', port: 0 }, () => undefined);
  const { port } = await receiver.start();
  const talk = async (requests: string[]): Promise<{ reply: string; closed: boolean; socket: net.Socket }> => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const state = { reply: '', closed: false, socket };
    socket.on('error', () => undefined);
    socket.on('data', (chunk) => void (state.reply += chunk.toString('latin1')));
    socket.on('close', () => void (state.closed = true));
    for (const request of requests) {
      const before = state.reply.length;
      socket.write(request);
      await waitUntil(() => state.closed || state.reply.length > before, 1000);
    }
    return state;
  };
  const announce = (sdp: string): string =>
    `ANNOUNCE rtsp://x/1 RTSP/1.0\r\nCSeq: 1\r\nContent-Length: ${sdp.length}\r\n\r\n${sdp}`;
  try {
    const uncaught = await uncaughtDuring(async () => {
      const badKey = await talk([announce('a=rsaaeskey:AAAA\r\n')]);
      assert.equal(badKey.closed, true);

      const fmtp = 'a=fmtp:96 352 0 16 40 10 14 2 255 0 0 44100\r\n';
      const session = await talk([
        announce(fmtp),
        'SETUP rtsp://x/1 RTSP/1.0\r\nCSeq: 2\r\nTransport: RTP/AVP/UDP\r\n\r\n',
      ]);
      const audioPort = Number(/server_port=(\d+)/.exec(session.reply)?.[1]);
      assert.ok(audioPort > 0, session.reply);
      const udp = dgram.createSocket('udp4');
      // Stereo tag, hasSize set, and a frame count of 2^32-1.
      const packet = Buffer.concat([Buffer.alloc(12), Buffer.from([0x20, 0x00, 0x11]), Buffer.alloc(16, 0xff)]);
      await new Promise((resolve) => udp.send(packet, audioPort, '127.0.0.1', resolve));
      assert.ok(await waitUntil(() => receiver.stats.undecodable === 1, 1000));
      udp.close();
      session.socket.destroy();
    });
    assert.deepEqual(uncaught, []);
  } finally {
    receiver.stop();
  }
});

/** An RTSP peer that hands each complete request to `onRequest`. */
async function rtspPeer(
  onRequest: (socket: net.Socket, method: string, cseq: string) => void,
): Promise<{ port: number; stop: () => void }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('data', (chunk) => {
      const text = chunk.toString('latin1');
      onRequest(socket, text.split(' ')[0] ?? '', /CSeq: (\d+)/.exec(text)?.[1] ?? '');
    });
  });
  const port = await listen(server);
  return { port, stop: () => (sockets.forEach((socket) => socket.destroy()), void server.close()) };
}

test('airplay rtsp: the late answer to a timed-out request is not given to the next one', async () => {
  const { RtspConnection } = load('node-airplay/dist/rtsp.js');
  const peer = await rtspPeer((socket, method, cseq) => {
    if (method === 'SECOND') {
      socket.write('RTSP/1.0 500 Late\r\nCSeq: 1\r\n\r\n');
      socket.write(`RTSP/1.0 200 OK\r\nCSeq: ${cseq}\r\n\r\n`);
    }
  });
  const rtsp = new RtspConnection('127.0.0.1', peer.port, '1');
  try {
    await rtsp.connect();
    await assert.rejects(rtsp.request('FIRST', { timeoutMs: 40 }), /timed out/);
    assert.equal((await rtsp.request('SECOND', { timeoutMs: 1000 })).status, 200);
  } finally {
    rtsp.close();
    peer.stop();
  }
});

test('airplay rtsp: an undecryptable frame fails the request and closes the channel', async () => {
  const { RtspConnection } = load('node-airplay/dist/rtsp.js');
  const peer = await rtspPeer((socket) => void socket.write('garbage'));
  let closedReason = '';
  const rtsp = new RtspConnection('127.0.0.1', peer.port, '1', (reason: string) => {
    closedReason = reason;
  });
  try {
    await rtsp.connect();
    rtsp.enableEncryption({
      encrypt: (data: Buffer) => data,
      decrypt: () => {
        throw new Error('bad tag');
      },
    });
    const uncaught = await uncaughtDuring(async () => {
      await assert.rejects(rtsp.request('GET', { timeoutMs: 300 }), /bad tag/);
    });
    assert.deepEqual(uncaught, []);
    assert.ok(await waitUntil(() => closedReason !== '', 1000));
  } finally {
    rtsp.close();
    peer.stop();
  }
});

test('airplay raop: a refused SETUP releases the UDP sockets it had opened', async () => {
  const { connectRaop } = load('node-airplay/dist/raop.js');
  const udpSockets = (): number =>
    process.getActiveResourcesInfo().filter((type) => type.startsWith('UDP')).length;
  const peer = await rtspPeer((socket, method, cseq) => {
    const status = method === 'SETUP' ? '453 Not Enough Bandwidth' : '200 OK';
    socket.write(`RTSP/1.0 ${status}\r\nCSeq: ${cseq}\r\n\r\n`);
  });
  const before = udpSockets();
  try {
    await assert.rejects(connectRaop({ host: '127.0.0.1', port: peer.port }), /SETUP failed/);
    assert.ok(await waitUntil(() => udpSockets() <= before, 500), 'the sockets must be closed');
  } finally {
    peer.stop();
  }
});

// ── node-upnp ─────────────────────────────────────────────────────────────────

const UPNP_BUILDS = ['node-upnp/dist/index.js', 'node-upnp/dist/esm/index.js'];

test('upnp: overlapping event subscriptions share one callback server', async () => {
  for (const build of UPNP_BUILDS) {
    const { DlnaEventSubscriber } = load(build);
    const created: http.Server[] = [];
    const original = http.createServer;
    (http as any).createServer = (...args: any[]): http.Server => {
      const server = (original as any)(...args);
      created.push(server);
      return server;
    };
    const subscriber = new DlnaEventSubscriber(1, '127.0.0.1', {});
    try {
      await Promise.all([subscriber.start({}), subscriber.start({})]);
    } finally {
      (http as any).createServer = original;
      subscriber.dispose();
    }
    assert.equal(created.length, 1, build);
    assert.equal(created[0]?.listening, false, 'dispose must close it');
  }
});

test('upnp renderer: subscription ids stay unique and an unknown renewal gets 412', async () => {
  for (const build of UPNP_BUILDS) {
    const { UpnpMediaRenderer } = load(build);
    const renderer = new UpnpMediaRenderer({
      udn: 'uuid:test',
      friendlyName: () => 'Test',
      baseUrl: () => 'http://127.0.0.1',
      handler: { onPlay: () => undefined },
    });
    renderer.notifySubscriber = (): void => undefined;
    const send = async (method: string, headers: Record<string, string>): Promise<any> => {
      const result: any = {};
      await renderer.handle({ method, headers }, {
        writeHead: (status: number, out: Record<string, string> = {}) => Object.assign(result, { status, sid: out.SID }),
        end: () => undefined,
      }, 'avt/event');
      return result;
    };
    const subscribe = (n: number): Promise<any> => send('SUBSCRIBE', { callback: `<http://127.0.0.1/${n}>` });
    const first = await subscribe(1);
    const second = await subscribe(2);
    await send('UNSUBSCRIBE', { sid: first.sid });
    const third = await subscribe(3);
    assert.notEqual(third.sid, second.sid, build);
    assert.equal(renderer.subscriptions.size, 2);
    assert.equal((await send('SUBSCRIBE', { sid: second.sid })).status, 200);
    assert.equal((await send('SUBSCRIBE', { sid: first.sid })).status, 412);
    renderer.dispose();
  }
});

test('upnp: stopping the advertiser waits for the byebye datagrams', async () => {
  for (const build of UPNP_BUILDS) {
    const { SsdpAdvertiser } = load(build);
    const advertiser = new SsdpAdvertiser();
    advertiser.addDevice({ udn: 'uuid:t', deviceType: 'd', serviceTypes: ['s'], location: () => 'http://x' });
    const log: string[] = [];
    advertiser.running = true;
    advertiser.socket = {
      send: (...args: any[]) => {
        const done = args.at(-1);
        setTimeout(() => {
          log.push('sent');
          if (typeof done === 'function') done();
        }, 5);
      },
      close: (done: () => void) => {
        log.push('close');
        done();
      },
    };
    await advertiser.stop();
    assert.deepEqual(log, ['sent', 'sent', 'sent', 'sent', 'close'], build);
  }
});

test('upnp: an ssdp search for a host that does not resolve does not throw', async () => {
  for (const build of UPNP_BUILDS) {
    const { discoverDlnaDevices } = load(build);
    const original = dgram.createSocket;
    (dgram as any).createSocket = (): any => {
      const socket: any = new EventEmitter();
      socket.bind = (done: () => void): void => void setImmediate(done);
      socket.send = (...args: any[]): void => {
        if (args[4] === 'no-such-host.invalid') {
          setImmediate(() => socket.emit('error', new Error('getaddrinfo ENOTFOUND')));
        }
      };
      socket.close = (): void => undefined;
      return socket;
    };
    try {
      const uncaught = await uncaughtDuring(async () => {
        assert.deepEqual(await discoverDlnaDevices({ host: 'no-such-host.invalid', mx: 1, timeoutMs: 1 }), []);
      });
      assert.deepEqual(uncaught, [], build);
    } finally {
      (dgram as any).createSocket = original;
    }
  }
});

test('upnp id3: characters outside Latin-1 are dropped, not mangled', () => {
  for (const build of UPNP_BUILDS) {
    const { buildId3v2Tag } = load(build);
    const tag: Buffer = buildId3v2Tag({ title: 'Żółw é' });
    assert.equal(tag.subarray(21, -1).toString('latin1'), 'ów é', build);
  }
});

// ── node-sonos ────────────────────────────────────────────────────────────────

const SONOS_BUILDS = ['node-sonos/dist', 'node-sonos/dist/esm'];

test('sonos: disconnecting while the websocket is still connecting does not throw', async () => {
  const sockets: net.Socket[] = [];
  const server = net.createServer((socket) => {
    sockets.push(socket);
    socket.on('error', () => undefined);
  });
  const port = await listen(server);
  try {
    for (const build of SONOS_BUILDS) {
      const { SonosWebSocketApi } = load(`${build}/sonos/api/websocket.js`);
      const api = new SonosWebSocketApi(`ws://127.0.0.1:${port}`);
      api.logger = {};
      const uncaught = await uncaughtDuring(async () => {
        void api.connect().catch(() => undefined);
        await wait(30);
        await api.disconnect();
      });
      assert.deepEqual(uncaught, [], build);
    }
  } finally {
    sockets.forEach((socket) => socket.destroy());
    server.close();
  }
});

test('sonos: disconnect works before the socket exists and after it was lost', async () => {
  for (const build of SONOS_BUILDS) {
    const { SonosClient } = load(`${build}/index.js`);
    const { PlaybackNamespace } = load(`${build}/sonos/api/namespaces/playback.js`);
    const early = new SonosClient('127.0.0.1', { logger: {} });
    await early.disconnect();

    const client = new SonosClient('127.0.0.1', { logger: {} });
    let stopped = false;
    const api: any = {
      connected: true,
      logger: {},
      sendCommand: async () => ({}),
      sendCommandNoWait: () => {
        throw new Error('Not connected');
      },
      disconnect: async () => void (stopped = true),
    };
    client.api = api;
    const unsubscribe = await new PlaybackNamespace(api).subscribe('g', () => undefined);
    client.groupMap.set('g', { cleanup: unsubscribe });
    api.connected = false;
    await client.disconnect();
    assert.equal(stopped, true, 'the reconnect loop must be told to stop');
  }
});

test('sonos: the import entry point loads', async () => {
  const entry = load('node-sonos/dist/esm/index.js');
  assert.equal(typeof entry.SonosClient, 'function');
  assert.equal(load('node-sonos/dist/esm/package.json').type, 'commonjs');
});
