import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { test } from './testHarness';
import { MusicAssistantClient } from '../src/shared/musicassistant/musicAssistantClient';
import { MusicAssistantBridgeProvider } from '../src/adapters/content/providers/musicassistant/musicAssistantBridgeProvider';

async function maServer(onMessage: (ws: WebSocket, msg: any) => void) {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  wss.on('connection', (ws) => ws.on('message', (raw) => onMessage(ws, JSON.parse(String(raw)))));
  const close = async (): Promise<void> => {
    for (const ws of wss.clients) ws.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  };
  return { port: (wss.address() as AddressInfo).port, close };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 50));

test('music assistant: a released client does not dial again', async () => {
  const server = await maServer((ws, msg) => ws.send(JSON.stringify({ message_id: msg.message_id, result: 1 })));
  const client = new MusicAssistantClient('127.0.0.1', server.port);
  try {
    assert.equal(await client.rpc('x'), 1);
    client.cleanup();
    await settle();
    assert.equal((client as any).reconnectTimer, undefined);
    await assert.rejects(client.rpc('x'), /closed/);
  } finally {
    clearTimeout((client as any).reconnectTimer);
    await server.close();
  }
});

test('music assistant: a refused token backs off instead of redialling at full speed', async () => {
  const server = await maServer((ws, msg) =>
    ws.send(JSON.stringify({ message_id: msg.message_id, error_code: 401, details: 'bad token' })),
  );
  const client = new MusicAssistantClient('127.0.0.1', server.port, 'token');
  try {
    for (let i = 0; i < 2; i += 1) {
      await assert.rejects(client.connect(), /bad token/);
      await settle();
      clearTimeout((client as any).reconnectTimer);
      (client as any).reconnectTimer = undefined;
    }
    assert.equal((client as any).reconnectAttempts, 2);
  } finally {
    client.cleanup();
    await server.close();
  }
});

function provider(api: Record<string, unknown>): MusicAssistantBridgeProvider {
  const instance = new MusicAssistantBridgeProvider({ providerId: 'spotify@ma', serviceNativePrefix: 'musicassistant' });
  (instance as any).api = { release: () => undefined, getRecommendations: async () => [], ...api };
  return instance;
}

const tracks = Array.from({ length: 7 }, (_, n) => ({ item_id: String(n), name: `T${n}`, provider: 'library' }));
const id64 = (uri: string): string => `b64_${Buffer.from(uri, 'utf8').toString('base64')}`;

test('music assistant: playlist, album and artist tracks page whether or not MA pages them', async () => {
  for (const paged of [true, false]) {
    const list = async (_id: string, _p: string, offset = 0, limit = 50): Promise<any[]> =>
      paged ? tracks.slice(offset, offset + limit) : tracks;
    const ma = provider({ getPlaylistTracks: async () => tracks, getAlbumTracks: list, getArtistTracks: list });
    for (const kind of ['playlist', 'album', 'artist']) {
      const folderId = `musicassistant:${kind}:${id64(`library://${kind}/1`)}`;
      const names: string[] = [];
      for (let offset = 0; ; ) {
        const folder = await ma.getFolder(folderId, offset, 3);
        assert.ok(folder!.items.length <= 3);
        names.push(...folder!.items.map((item) => item.name));
        offset += folder!.items.length;
        if (!folder!.items.length || offset >= folder!.totalitems) break;
      }
      assert.deepEqual(names, tracks.map((t) => t.name), `${kind} paged=${paged}`);
    }
  }
});

test('music assistant: an outage is not reported as an empty library', async () => {
  const ma = provider({ getLibraryAlbums: async () => null, getPlaylistTracks: async () => null });
  assert.equal(await ma.getFolder('albums', 0, 50), null);
  assert.equal(await ma.getFolder(`playlist:${id64('library://playlist/1')}`, 0, 50), null);
});

test('music assistant: ids survive a slash in their base64 and an account slug in front', async () => {
  const uri = 'library://playlist/a?b';
  const uriWithSlash = ['', 'x', 'xx'].map((pad) => `library://playlist/${pad}?`).find((u) => id64(u).includes('/'))!;
  assert.ok(uriWithSlash);
  const asked: string[] = [];
  const ma = provider({
    getPlaylistTracks: async (id: string) => {
      asked.push(id);
      return tracks;
    },
  });
  await ma.getFolder(`musicassistant:playlist:${id64(uriWithSlash)}`, 0, 50);
  await ma.getFolder(`musicassistant:hall:playlist:${id64(uri)}`, 0, 50);
  assert.deepEqual(asked, [uriWithSlash.slice('library://playlist/'.length), 'a?b']);
});
