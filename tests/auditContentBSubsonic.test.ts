import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { test } from './testHarness';
import { SubsonicApi } from '../src/adapters/subsonic/subsonicApi';
import { SubsonicStreamHandler } from '../src/adapters/subsonic/subsonicStreamHandler';
import { encodeContainerId, musicFolderId } from '../src/adapters/subsonic/subsonicIds';
import { MediaContentProvider } from '../src/adapters/mediaserver/mediaContentProvider';
import { TrackStreamHandler } from '../src/adapters/mediaserver/trackStreamHandler';
import { encodeContainerId as encodeDlnaContainer, encodeItemId } from '../src/adapters/mediaserver/objectId';
import type { ConfigPort } from '../src/ports/ConfigPort';
import type { ContentManager } from '../src/adapters/content/contentManager';
import type { ContentPort } from '../src/ports/ContentPort';
import type { EnginePort } from '../src/ports/EnginePort';
import type { BrowsableService, ContentFolder, ContentFolderItem } from '../src/ports/ContentTypes';

type Browse = (folderId: string, offset: number, limit: number) => Promise<ContentFolder | null>;

const album = (n: number): ContentFolderItem => ({
  id: `svc:album:${n}`,
  name: `Album ${n}`,
  type: 7,
  kind: 'album',
});

function page(name: string, all: ContentFolderItem[], offset: number, limit: number): ContentFolder {
  return { id: name, name, start: offset, totalitems: all.length, items: all.slice(offset, offset + limit) };
}

function makeApi(browse: Browse, over: Partial<Record<string, unknown>> = {}) {
  const service = {
    key: 'svc',
    provider: 'svc',
    title: 'Service',
    rootFolderId: 'root',
    id3Probe: 'root',
    searchSource: 'svc',
    browse,
  } as unknown as BrowsableService;
  const config = {
    getConfig: () => ({
      system: {
        audioserver: { mode: 'standalone', paired: false },
        users: [{ username: 'u', password: 'p', admin: true }],
      },
      content: { subsonic: { enabled: true } },
    }),
  } as unknown as ConfigPort;
  const manager = {
    listBrowsableServices: () => [service],
    resolveMetadata: async () => null,
    globalSearch: async () => ({ result: {} }),
    getScanStatus: () => 0,
    ...over,
  } as unknown as ContentManager;
  const api = new SubsonicApi(config, manager, {} as ContentPort, {} as EnginePort);
  const call = async (method: string, query = ''): Promise<any> => {
    const chunks: string[] = [];
    const res = {
      writeHead: () => res,
      end: (chunk?: unknown) => {
        if (chunk) chunks.push(String(chunk));
      },
    } as unknown as ServerResponse;
    const url = `/rest/${method}?u=u&p=p&c=t&f=json&${query}`;
    await api.handle({ url, method: 'GET', headers: {} } as unknown as IncomingMessage, res, `/rest/${method}`);
    return JSON.parse(chunks.join(''))['subsonic-response'];
  };
  return { call, service };
}

test('subsonic: a container the provider could not read is an error, not an empty directory', async () => {
  const { call } = makeApi(async () => null);
  const id = encodeURIComponent(encodeContainerId('dir', 'svc', 'svc:playlist:1'));
  for (const method of ['getMusicDirectory', 'getAlbum', 'getArtist', 'getPlaylist']) {
    assert.equal((await call(method, `id=${id}`)).status, 'failed', method);
  }
});

test('subsonic: radio stations and episodes are listed as playable songs', async () => {
  const items: ContentFolderItem[] = [
    { id: 'r1', name: 'Station', type: 2, tag: 'radio', audiopath: 'https://radio.example/live' },
    { id: 'e1', name: 'Episode', kind: 'episode', audiopath: 'svc:episode:1' } as ContentFolderItem,
  ];
  const { call } = makeApi(async (_id, offset, limit) => page('Radio', items, offset, limit));
  const id = encodeURIComponent(encodeContainerId('dir', 'svc', 'folder'));
  const body = await call('getMusicDirectory', `id=${id}`);
  assert.deepEqual(body.directory.child.map((c: any) => c.isDir), [false, false]);
});

test('subsonic: a failed collection probe is asked again instead of blanking the ID3 view', async () => {
  let up = false;
  const { call } = makeApi(async (folderId, offset, limit) => {
    if (!up) return null;
    return folderId === 'root'
      ? page('Service', [{ id: 'albums', name: 'Albums', type: 1 }], offset, limit)
      : page('Albums', [album(1)], offset, limit);
  });
  assert.equal((await call('getAlbumList2', 'type=newest')).albumList2.album?.length ?? 0, 0);
  up = true;
  assert.equal((await call('getAlbumList2', 'type=newest')).albumList2.album.length, 1);
});

test('subsonic: a large album list is read in pages the providers accept', async () => {
  const all = Array.from({ length: 180 }, (_, n) => album(n));
  const { call } = makeApi(async (folderId, offset, limit) => {
    // What the streaming APIs do with an oversized page.
    if (limit > 50) return null;
    return folderId === 'root'
      ? page('Service', [{ id: 'albums', name: 'Albums', type: 1 }], offset, limit)
      : page('Albums', all, offset, limit);
  });
  const merged = await call('getAlbumList2', 'type=newest&size=120&offset=20');
  assert.equal(merged.albumList2.album.length, 120);
  assert.equal(merged.albumList2.album[0].name, 'Album 20');
  const one = await call('getAlbumList2', `type=newest&size=500&musicFolderId=${musicFolderId('svc')}`);
  assert.equal(one.albumList2.album.length, 180);
});

test('subsonic: search offsets move on to the next results', async () => {
  const asked: string[] = [];
  const { call } = makeApi(async () => null, {
    globalSearch: async (source: string) => {
      asked.push(source);
      return {
        result: {
          tracks: Array.from({ length: 6 }, (_, n) => ({
            id: `t${n}`, name: `T${n}`, type: 2, kind: 'track', audiopath: `svc:track:${n}`,
          })),
        },
      };
    },
  });
  const body = await call('search3', 'query=x&songCount=2&songOffset=2');
  assert.deepEqual(body.searchResult3.song.map((s: any) => s.title), ['T2', 'T3']);
  assert.match(asked[0]!, /track#4/);
});

test('subsonic: a provider that only says "Album" gets the name the listing knew', async () => {
  const track = { id: 't', name: 'T', type: 2, kind: 'track', audiopath: 'svc:track:1' } as ContentFolderItem;
  const { call } = makeApi(async (_id, offset, limit) => page('Album', [track], offset, limit), {
    resolveMetadata: async (id: string) => (id === 'svc:album:1' ? { title: 'Kid A', artist: '', album: '' } : null),
  });
  const id = encodeURIComponent(encodeContainerId('album', 'svc', 'svc:album:1'));
  assert.equal((await call('getAlbum', `id=${id}`)).album.name, 'Kid A');
});

function fakeEngine(subscriber: PassThrough) {
  const state = { created: 0 };
  const engine = {
    createLocalSession: () => {
      state.created += 1;
      return { start: () => undefined, stop: () => undefined, createSubscriber: () => subscriber };
    },
  } as unknown as EnginePort;
  return { engine, state };
}

const content = (duration?: number): ContentPort =>
  ({
    resolvePlaybackSource: async () => ({ playbackSource: { kind: 'url', url: 'http://x/' } }),
    resolveMetadata: async () => ({ title: 'T', artist: '', album: '', duration }),
  }) as unknown as ContentPort;

function fakeRes() {
  const res = new PassThrough() as PassThrough & { writeHead?: unknown; headers?: Record<string, unknown> };
  res.writeHead = (_code: number, headers: Record<string, unknown>) => {
    res.headers = headers;
    return res;
  };
  return res;
}

const req = { method: 'GET', headers: {}, on: () => undefined } as unknown as IncomingMessage;

test('a client that hung up while the source resolved leaves no engine session behind', async () => {
  const subsonic = fakeEngine(new PassThrough());
  const gone = fakeRes();
  gone.destroy();
  await new SubsonicStreamHandler(subsonic.engine, content()).serve(
    req, gone as unknown as ServerResponse, 'tidal:track:1',
  );
  assert.equal(subsonic.state.created, 0);

  const dlna = fakeEngine(new PassThrough());
  const goneToo = fakeRes();
  goneToo.destroy();
  await new TrackStreamHandler(dlna.engine, content()).handle(
    req, goneToo as unknown as ServerResponse, `/dlna/track/${encodeURIComponent(encodeItemId('tidal:track:1'))}.mp3`,
  );
  assert.equal(dlna.state.created, 0);
});

test('subsonic: a transcoded body is exactly as long as its Content-Length', async () => {
  for (const produced of [10, 200_000]) {
    const source = new PassThrough();
    const { engine } = fakeEngine(source);
    const res = fakeRes();
    let bytes = 0;
    const ended = new Promise<void>((resolve) => {
      res.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
      });
      res.on('end', () => resolve());
    });
    await new SubsonicStreamHandler(engine, content(1)).serve(
      req, res as unknown as ServerResponse, 'tidal:track:1',
    );
    source.end(Buffer.alloc(produced, 1));
    await ended;
    assert.equal(bytes, res.headers!['Content-Length'], `produced ${produced}`);
  }
});

function dlnaProvider(browse: Browse, manager: Partial<Record<string, unknown>> = {}) {
  const def = { key: 'svc', service: 'svc', title: 'Service', rootFolderId: 'root', searchSource: 'svc', browse };
  return new MediaContentProvider(
    manager as unknown as ContentManager,
    () => [def, { ...def, key: 'two', title: 'Two' }] as any,
    () => 'http://host:7090',
  );
}

test('dlna: a large Browse is read in pages the providers accept', async () => {
  const all = Array.from({ length: 130 }, (_, n) => album(n));
  const provider = dlnaProvider(async (_id, offset, limit) =>
    limit > 50 ? null : page('Albums', all, offset, limit),
  );
  const result = await provider.browse(encodeDlnaContainer('svc', 'albums'), 0, 200);
  assert.equal(result.objects.length, 130);
  assert.equal(result.total, 130);
});

test('dlna: the root honours the requested page', async () => {
  const result = await dlnaProvider(async () => null).browse('0', 1, 1);
  assert.deepEqual(result.objects.map((o) => o.title), ['Two']);
  assert.equal(result.total, 2);
});

test('dlna: the second page of a search continues the first', async () => {
  const provider = dlnaProvider(async () => null, {
    globalSearch: async (source: string) => {
      const depth = Number(/track#(\d+)/.exec(source)?.[1] ?? 0);
      return {
        result: {
          tracks: Array.from({ length: Math.min(depth, 12) }, (_, n) => ({
            id: `t${n}`, name: `T${n}`, type: 2, kind: 'track', audiopath: `svc:track:${n}`,
          })),
        },
      };
    },
  });
  const second = await provider.search(encodeDlnaContainer('svc', 'root'), 'dc:title contains "x"', 5, 5);
  assert.deepEqual(second.objects.map((o) => o.title), ['T5', 'T6', 'T7', 'T8', 'T9']);
});
