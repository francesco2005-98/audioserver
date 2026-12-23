/**
 * Runs the HTTP gateway for real, in a process and a data folder of its own.
 *
 * Not a test file: auditHttpService.test.ts starts it. The gateway writes a certificate and the
 * session store under the working directory, which must not be the repository's own data folder.
 */
import 'tsconfig-paths/register';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-http-'));
fs.mkdirSync(path.join(workDir, 'data'));
process.chdir(workDir);

const results: Record<string, unknown> = {};

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A dependency nobody calls in these scenarios. */
const unused = (): never => {
  const target: () => void = () => undefined;
  const stand: unknown = new Proxy(target, {
    get: (_target, key) => (key === 'then' || typeof key === 'symbol' ? undefined : unused()),
    apply: () => undefined,
  });
  return stand as never;
};

async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

function upgrade(port: number, target: string): Promise<{ status: number; socket: net.Socket }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(
        `GET ${target} HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
          'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
      );
    });
    let answered = false;
    socket.on('data', (data) => {
      if (answered) return;
      answered = true;
      resolve({ status: Number(/^HTTP\/1\.1 (\d+)/.exec(data.toString('latin1'))?.[1]), socket });
    });
    socket.on('close', () => resolve({ status: 0, socket }));
    socket.on('error', reject);
  });
}

function request(
  port: number,
  options: http.RequestOptions,
  body?: Buffer,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, agent: false, ...options }, (res) => {
      let text = '';
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function main(): Promise<void> {
  // Loaded here, not at the top: the session store fixes its path when it is loaded.
  const { HttpService } = require('../src/adapters/http/httpService') as typeof import('../src/adapters/http/httpService');
  const { SnapcastCore } = require('../src/adapters/outputs/snapcast/snapcastCore') as typeof import('../src/adapters/outputs/snapcast/snapcastCore');
  const { AdminSessionStore } = require('../src/adapters/http/adminApi/auth/adminSessionStore') as typeof import('../src/adapters/http/adminApi/auth/adminSessionStore');

  // ── Session store ──
  const sessionsFile = path.join(workDir, 'data', 'sessions.json');
  fs.writeFileSync(sessionsFile, '[]', { mode: 0o644 });
  const admins = new Set(['anna', 'ben']);
  const store = new AdminSessionStore((username) => admins.has(username));
  const asRequest = (id: string) => ({ headers: { authorization: `Bearer ${id}` }, url: '/' }) as never;
  const anna = store.create('anna');
  const annaElsewhere = store.create('anna');
  const ben = store.create('ben');
  const guest = store.create('miniserver-user', 'loxone');
  results.sessionsMode = (fs.statSync(sessionsFile).mode & 0o777).toString(8);
  admins.delete('ben');
  results.demotedSession = store.getFromRequest(asRequest(ben.id)) !== null;
  results.loxoneSession = store.getFromRequest(asRequest(guest.id)) !== null;
  store.revokeUser('anna', asRequest(anna.id));
  results.ownSessionKept = store.getFromRequest(asRequest(anna.id)) !== null;
  results.otherSessionRevoked = store.getFromRequest(asRequest(annaElsewhere.id)) === null;
  const reloaded = new AdminSessionStore((username) => admins.has(username));
  results.sessionSurvivesRestart = reloaded.getFromRequest(asRequest(anna.id)) !== null;

  // ── Gateway ──
  const port = await freePort();
  const snapcastCore = new SnapcastCore(unused());
  let executed = 0;
  const makeService = () =>
    new HttpService({ port, host: '127.0.0.1', publicDir: workDir, musicDir: workDir } as never, {
      ...Object.fromEntries(
        [
          'configPort', 'zoneManager', 'contentManager', 'browserZoneRegistry', 'favoritesManager',
          'recentsManager', 'groupManager', 'audioManager', 'zoneAudioPrefs', 'engine', 'streamEvents',
          'lineInActivation', 'lineInActivationService', 'lineInRegistry', 'connectionRegistry',
          'squeezeliteCli', 'squeezeliteCore', 'apiEventHub', 'lifecycle', 'alerts', 'mdnsPort',
        ].map((name) => [name, unused()]),
      ),
      browserZoneRegistry: undefined,
      streamProxyRoutes: [],
      snapcastCore,
      loxoneProcessor: {
        execute: async () => {
          executed += 1;
          return '{}';
        },
      },
    } as never);

  const blocker = net.createServer();
  await new Promise<void>((resolve) => blocker.listen(port, '127.0.0.1', resolve));
  const service = makeService();
  results.startOnTakenPort = await service.start().then(() => 'started', () => 'failed');
  await new Promise<void>((resolve) => blocker.close(() => resolve()));
  await service.start();

  const malformed = await upgrade(port, '/ingest/%');
  results.malformedIngestStatus = malformed.status;
  const preflight = await request(port, { method: 'OPTIONS', path: '/api/v1/zones' });
  results.allowHeaders = preflight.headers['access-control-allow-headers'];
  const large = Buffer.alloc(65 * 1024 * 1024, 0x61);
  results.oversizedCommand = await request(port, {
    method: 'POST',
    path: '/audio/cfg/setconfig',
    headers: { 'Content-Length': large.length },
  }, large).then((answer) => answer.status, () => 'reset');
  results.executedAfterOversized = executed;
  results.normalCommand = (
    await request(port, { method: 'POST', path: '/audio/cfg/x' }, Buffer.from('hello'))
  ).status;
  results.executedAfterNormal = executed;

  const first = await upgrade(port, '/snapcast');
  results.snapcastBefore = first.status;
  const silent = net.connect(port, '127.0.0.1');
  silent.on('error', () => undefined);
  await delay(50);
  const startedAt = Date.now();
  await service.stop();
  results.stopIsPrompt = Date.now() - startedAt < 2000;
  const restarted = makeService();
  await restarted.start();
  const second = await upgrade(port, '/snapcast');
  results.snapcastAfterRestart = second.status;
  await restarted.stop();
}

const watchdog = setTimeout(() => {
  console.log(JSON.stringify({ ...results, error: 'timeout' }));
  process.exit(1);
}, 60_000);

main()
  .catch((error) => {
    results.error = error instanceof Error ? error.stack : String(error);
  })
  .finally(() => {
    clearTimeout(watchdog);
    process.chdir('/');
    fs.rmSync(workDir, { recursive: true, force: true });
    console.log(JSON.stringify(results));
    process.exit(0);
  });
