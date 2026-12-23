import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from './testHarness';
import { WebdavServer } from '../src/adapters/webdav/webdavServer';
import { davRelativePath } from '../src/adapters/webdav/davPaths';
import { buildMultiStatus } from '../src/adapters/webdav/propfindResponse';

type Answer = { status: number; body: string; headers: http.IncomingHttpHeaders };

async function withShare(
  run: (ctx: {
    base: string;
    synced: string[];
    port: number;
    send: (method: string, url: string, headers?: Record<string, string>, body?: string) => Promise<Answer>;
  }) => Promise<void>,
): Promise<void> {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dav-audit-'));
  const synced: string[] = [];
  const dav = new WebdavServer({
    configPort: { getConfig: () => ({ content: { webdav: { enabled: true } } }) } as never,
    contentManager: { syncLibraryPath: (relative: string) => synced.push(relative) } as never,
    baseDir: base,
    storagePrefix: 'local',
  });
  (dav as unknown as { auth: unknown }).auth = { unconfigured: false, authenticate: () => 'someone' };
  // As the gateway does it: the path handed over has been decoded already.
  const server = http.createServer((req, res) => {
    void dav.handle(req, res, decodeURIComponent((req.url ?? '/').split('?')[0]!));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const send = (method: string, url: string, headers: Record<string, string> = {}, body?: string): Promise<Answer> =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method, path: url, headers, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString(), headers: res.headers }),
        );
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end(body);
    });
  try {
    await run({ base, synced, port, send });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(base, { recursive: true, force: true });
  }
}

test('webdav: moving something onto itself or around itself keeps the source', async () => {
  await withShare(async ({ base, send }) => {
    await fs.mkdir(path.join(base, 'Album/Disc 1'), { recursive: true });
    await fs.writeFile(path.join(base, 'Album/Disc 1/a.mp3'), 'music');
    const cases: Array<[string, string]> = [
      ['/dav/Album', '/dav/Album'],
      ['/dav/Album', '/dav/Album/Disc%201'],
      ['/dav/Album/Disc%201', '/dav/Album'],
      ['/dav/Album/Disc%201/a.mp3', 'http://nas/dav/Album/Disc%201/a.mp3'],
      ['/dav/', '/dav/Album'],
    ];
    for (const method of ['MOVE', 'COPY']) {
      for (const [from, destination] of cases) {
        const answer = await send(method, from, { Destination: destination });
        assert.equal(answer.status, 403, `${method} ${from} -> ${destination}`);
        assert.equal(await fs.readFile(path.join(base, 'Album/Disc 1/a.mp3'), 'utf8'), 'music');
      }
    }
  });
});

test('webdav: a destination outside the mount is refused, not mapped into it', async () => {
  assert.equal(davRelativePath('/davies/x.mp3'), null);
  assert.equal(davRelativePath('/other/x.mp3'), null);
  await withShare(async ({ base, send }) => {
    await fs.writeFile(path.join(base, 'a.mp3'), 'music');
    assert.equal((await send('MOVE', '/dav/a.mp3', { Destination: '/other/b.mp3' })).status, 403);
    assert.equal((await send('MOVE', '/dav/a.mp3', { Destination: '/dav/none/b.mp3' })).status, 409);
    assert.deepEqual(await fs.readdir(base), ['a.mp3']);
  });
});

test('webdav: replacing a folder replaces it, and what it held leaves the index', async () => {
  for (const method of ['MOVE', 'COPY']) {
    await withShare(async ({ base, synced, send }) => {
      await fs.mkdir(path.join(base, 'new'));
      await fs.mkdir(path.join(base, 'old'));
      await fs.writeFile(path.join(base, 'new/1.mp3'), 'n');
      await fs.writeFile(path.join(base, 'old/2.mp3'), 'o');
      assert.equal((await send(method, '/dav/new', { Destination: '/dav/old' })).status, 204);
      assert.deepEqual(await fs.readdir(path.join(base, 'old')), ['1.mp3']);
      assert.deepEqual((await fs.readdir(base)).sort(), method === 'COPY' ? ['new', 'old'] : ['old']);
      assert.ok(synced.includes('local/old/2.mp3'), 'the replaced track was never looked at again');
      assert.ok(synced.includes('local/old/1.mp3'));
    });
  }
});

test('webdav: names with a percent sign survive', async () => {
  await withShare(async ({ base, send }) => {
    assert.equal((await send('PUT', '/dav/100%25.mp3', {}, 'x')).status, 201);
    assert.equal((await send('PUT', '/dav/a%2541.mp3', {}, 'y')).status, 201);
    assert.deepEqual((await fs.readdir(base)).sort(), ['100%.mp3', 'a%41.mp3']);
    assert.equal((await send('GET', '/dav/a%2541.mp3')).body, 'y');
  });
});

test('webdav: long names can be uploaded, and a folder is not a file to overwrite', async () => {
  await withShare(async ({ base, send }) => {
    const name = `${'x'.repeat(240)}.mp3`;
    assert.equal((await send('PUT', `/dav/${name}`, {}, 'x')).status, 201);
    await fs.mkdir(path.join(base, 'dir'));
    assert.equal((await send('PUT', '/dav/dir', {}, 'x')).status, 405);
    assert.deepEqual((await fs.readdir(base)).sort(), ['dir', name].sort());
  });
});

test('webdav: byte ranges', async () => {
  await withShare(async ({ base, send }) => {
    await fs.writeFile(path.join(base, 'a.mp3'), '0123456789');
    const range = async (value: string): Promise<[number, string]> => {
      const answer = await send('GET', '/dav/a.mp3', { Range: value });
      return [answer.status, answer.body];
    };
    assert.deepEqual(await range('bytes=-3'), [206, '789']);
    assert.deepEqual(await range('bytes=-30'), [206, '0123456789']);
    assert.deepEqual(await range('bytes=8-100'), [206, '89']);
    assert.deepEqual(await range('bytes=2-4'), [206, '234']);
    assert.deepEqual(await range('bytes=7-'), [206, '789']);
    assert.equal((await range('bytes=10-'))[0], 416);
    assert.equal((await range('bytes=-0'))[0], 416);
  });
});

test('webdav: a file that cannot be opened fails the request, not the process', async () => {
  await withShare(async ({ base }) => {
    const dav = new WebdavServer({
      configPort: { getConfig: () => ({}) } as never,
      contentManager: {} as never,
      baseDir: base,
      storagePrefix: 'local',
    });
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Length': 5 });
      void (dav as unknown as { sendFile: (target: string, res: http.ServerResponse) => Promise<void> })
        .sendFile(path.join(base, 'gone.mp3'), res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    await assert.rejects(
      new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, agent: false }, (res) => {
          res.on('error', reject);
          res.on('end', resolve);
          res.resume();
        }).on('error', reject);
      }),
    );
    await new Promise((resolve) => server.close(resolve));
  });
});

test('webdav: an upload cut off half way leaves nothing behind', async () => {
  await withShare(async ({ base, port }) => {
    const req = http.request({
      host: '127.0.0.1', port, method: 'PUT', path: '/dav/a.mp3', headers: { 'Content-Length': '1000' }, agent: false,
    });
    req.on('error', () => undefined);
    req.write('part');
    for (let i = 0; i < 100 && (await fs.readdir(base)).length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal((await fs.readdir(base)).length, 1);
    req.destroy();
    for (let i = 0; i < 100 && (await fs.readdir(base)).length > 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(await fs.readdir(base), []);
  });
});

test('webdav: one odd filename does not break the listing of its folder', () => {
  const xml = buildMultiStatus([
    { relative: 'a\u0007b.mp3', name: 'a\u0007b.mp3', isDirectory: false, size: 1, mtimeMs: 0 },
  ]);
  assert.ok(xml.includes('<D:displayname>ab.mp3</D:displayname>'));
  assert.ok(xml.includes('/dav/a%07b.mp3'));
});
