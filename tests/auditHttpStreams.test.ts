import assert from 'node:assert/strict';
import { once } from 'node:events';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { test } from './testHarness';
import { MusicStreamingHandler } from '../src/adapters/http/music/musicStreamingHandler';
import { AudioProxyHandler } from '../src/adapters/http/streams/audioProxyHandler';
import { AudioStreamHandler } from '../src/adapters/http/streams/audioStreamHandler';
import { LineInIngestWebSocket } from '../src/adapters/http/streams/lineInIngestWs';
import { serveCover } from '../src/adapters/http/streams/serveCover';
import { SendspinGateway } from '../src/adapters/http/sendspin/sendspinGateway';
import { parseMqttCommand } from '../src/domain/server/mqttCommands';

const silentLog = { debug() {}, info() {}, warn() {}, error() {}, spam() {} } as never;

type Listener = (req: http.IncomingMessage, res: http.ServerResponse) => void;

async function serve(listener: Listener): Promise<{ url: string; close: () => void }> {
  const server = http.createServer(listener);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

async function get(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    http
      .get(url, { headers, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
        );
        res.on('error', reject);
      })
      .on('error', reject);
  });
}

async function until(condition: () => boolean, ms = 2000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return condition();
}

test('music files: suffix ranges and ends past the file follow the http rules', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-music-'));
  await fs.writeFile(path.join(dir, 'a.mp3'), '0123456789');
  const handler = new MusicStreamingHandler(dir);
  const server = await serve((req, res) => void handler.handle(req, res, req.url ?? '/'));
  const ask = async (range: string) => {
    const answer = await get(`${server.url}/music/a.mp3`, { Range: range });
    return [answer.status, answer.body.toString(), answer.headers['content-range']];
  };
  try {
    assert.deepEqual(await ask('bytes=-3'), [206, '789', 'bytes 7-9/10']);
    assert.deepEqual(await ask('bytes=-50'), [206, '0123456789', 'bytes 0-9/10']);
    assert.deepEqual(await ask('bytes=8-99'), [206, '89', 'bytes 8-9/10']);
    assert.deepEqual(await ask('bytes=2-4'), [206, '234', 'bytes 2-4/10']);
    const past = await ask('bytes=10-');
    assert.equal(past[0], 416);
    assert.equal(past[2], 'bytes */10');
  } finally {
    server.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('audio proxy: the station is let go when its listener leaves', async () => {
  let stationClosed = false;
  const station = await serve((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
    const timer = setInterval(() => res.write(Buffer.alloc(16 * 1024)), 5);
    res.on('close', () => {
      clearInterval(timer);
      stationClosed = true;
    });
  });
  const handler = new AudioProxyHandler({} as never);
  const proxy = await serve((req, res) => void handler.handle(req, res));
  try {
    await new Promise<void>((resolve, reject) => {
      const req = http.get(
        `${proxy.url}/streams/proxy?u=${encodeURIComponent(`${station.url}/live`)}`,
        { agent: false },
        (res) => {
          res.on('error', () => undefined);
          res.once('data', () => {
            req.destroy();
            resolve();
          });
        },
      );
      req.on('error', reject);
    });
    assert.equal(await until(() => stationClosed), true);
  } finally {
    proxy.close();
    station.close();
  }
});

test('proxies: a compressed upstream is not given its compressed length', async () => {
  const plain = Buffer.alloc(5000, 0x61);
  const packed = gzipSync(plain);
  const upstream = await serve((_req, res) => {
    res.writeHead(200, {
      'Content-Type': 'audio/mpeg',
      'Content-Encoding': 'gzip',
      'Content-Length': packed.length,
    });
    res.end(packed);
  });
  const handler = new AudioProxyHandler({} as never);
  const proxy = await serve((req, res) => {
    if (req.url?.startsWith('/cover')) void serveCover(res, `${upstream.url}/c`, silentLog);
    else void handler.handle(req, res);
  });
  try {
    const audio = await get(`${proxy.url}/streams/proxy?u=${encodeURIComponent(`${upstream.url}/a`)}`);
    assert.equal(audio.body.length, plain.length);
    const cover = await get(`${proxy.url}/cover`);
    assert.equal(cover.body.length, plain.length);
  } finally {
    proxy.close();
    upstream.close();
  }
});

/** A response that accepts little until it is read. */
function slowResponse() {
  const res = new PassThrough({ highWaterMark: 1024 });
  return Object.assign(res, { writeHead: () => res });
}

test('icy stream: a listener that stops reading holds the source back', async () => {
  const handler = new AudioStreamHandler({} as never, {} as never, {} as never, {} as never);
  const source = new PassThrough({ highWaterMark: 64 * 1024 });
  const res = slowResponse();
  const internals = handler as unknown as { pipeWithIcyMetadata: (...args: unknown[]) => void };
  internals.pipeWithIcyMetadata(new PassThrough(), res, source, { metadata: { title: 't' } }, 8192);
  for (let i = 0; i < 200; i += 1) source.write(Buffer.alloc(16 * 1024));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(res.writableLength < 256 * 1024, `queued ${res.writableLength} bytes`);

  let received = 0;
  res.on('data', (chunk: Buffer) => (received += chunk.length));
  source.end();
  await once(res, 'end');
  assert.ok(received > 200 * 16 * 1024, 'all of it still arrives, metadata included');
});

test('sync stream: the queued end of a track reaches the client before the response ends', async () => {
  const source = new PassThrough();
  const engine = { createStream: () => source, start: () => undefined };
  const handler = new AudioStreamHandler(engine as never, {} as never, {} as never, {} as never);
  const internals = handler as unknown as { handleSyncStream: (...args: unknown[]) => Promise<void> };
  const res = slowResponse();
  const req = Object.assign(new PassThrough(), { url: '/streams/1/x.mp3?sync=s&expect=2', headers: {} });
  await internals.handleSyncStream(
    req, res, {}, 1, 'mp3', {}, 'chunked', { icyEnabledOverride: false }, { syncId: 's', expected: 2 },
  );
  const total = 40 * 16 * 1024;
  for (let i = 0; i < 40; i += 1) source.write(Buffer.alloc(16 * 1024));
  source.end();
  await new Promise((resolve) => setTimeout(resolve, 20));

  let received = 0;
  res.on('data', (chunk: Buffer) => (received += chunk.length));
  await once(res, 'end');
  assert.equal(received, total);
});

test('line-in socket: audio nobody reads does not pile up', () => {
  const sources: PassThrough[] = [];
  const ingest = new LineInIngestWebSocket({
    start: (_id: string, source: PassThrough) => sources.push(source),
  } as never);
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const socket = {
    on: (event: string, fn: (...args: unknown[]) => void) => listeners.set(event, fn),
    close: () => undefined,
  };
  const internals = ingest as unknown as { handleConnection: (...args: unknown[]) => void };
  internals.handleConnection(socket, { url: '/ingest/turntable' });
  for (let i = 0; i < 400; i += 1) listeners.get('message')?.(Buffer.alloc(16 * 1024), true);
  const source = sources[0]!;
  assert.ok(source.writableLength + source.readableLength < 3 * 1024 * 1024);
  listeners.get('close')?.();
});

test('browser zones: a zone removed elsewhere leaves nothing behind for the next one', async () => {
  const records: Array<{ serial: string; zoneId: number }> = [{ serial: 'browser-a', zoneId: 7 }];
  const unregistered: number[] = [];
  const gateway = new SendspinGateway({
    list: () => records,
    register: async () => ({ zoneId: 8 }),
    unregister: async (zoneId: number) => unregistered.push(zoneId),
  } as never);
  const internals = gateway as unknown as {
    reconcileBrowserZones: (active: Map<string, string>, connected: Set<string>) => void;
    teardownDeadlines: Map<string, number>;
  };
  try {
    internals.reconcileBrowserZones(new Map(), new Set());
    internals.teardownDeadlines.set('browser-a', Date.now() - 1); // the grace period passes
    records.length = 0; // while the API removes the zone
    internals.reconcileBrowserZones(new Map(), new Set());
    records.push({ serial: 'browser-a', zoneId: 9 }); // and the tab registers again
    internals.reconcileBrowserZones(new Map(), new Set());
    await Promise.resolve();
    assert.deepEqual(unregistered, [], 'the new zone gets its own grace period');
  } finally {
    gateway.close();
  }
});

test('mqtt: an empty message sets neither volume nor position', () => {
  for (const field of ['volume', 'position']) {
    for (const payload of ['', '  ']) {
      const result = parseMqttCommand('house', `house/zones/3/set/${field}`, payload, false);
      assert.notEqual(result.kind, 'command', `${field} ${JSON.stringify(payload)}`);
      assert.equal(JSON.stringify(result).includes('"payload":"0"'), false);
    }
  }
});
