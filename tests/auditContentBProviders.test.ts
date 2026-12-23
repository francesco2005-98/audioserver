import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from './testHarness';
import { TidalProvider } from '../src/adapters/content/providers/tidal/tidalProvider';
import { TidalStreamService } from '../src/adapters/content/providers/tidal/tidalStreamService';
import {
  classifyTidalPoll,
  readTidalLogin,
  startTidalDeviceLogin,
} from '../src/adapters/content/providers/tidal/tidalLogin';
import { DeezerProvider } from '../src/adapters/content/providers/deezer/deezerProvider';
import { createRetryStream } from '../src/adapters/content/providers/deezer/deezerStreamService';
import { SoundCloudProvider } from '../src/adapters/content/providers/soundcloud/soundcloudProvider';
import { YoutubeProvider } from '../src/adapters/content/providers/youtube/youtubeProvider';
import { YtMusicProvider } from '../src/adapters/content/providers/ytmusic/ytmusicProvider';
import { YtMusicInnertubeError } from '../src/adapters/content/providers/ytmusic/ytmusicInnertube';
import { getYtMusicAuthStatus } from '../src/adapters/content/providers/ytmusic/ytmusicAuthState';
import { AmazonMusicProvider } from '../src/adapters/content/providers/amazonmusic/amazonMusicProvider';
import { TuneInProvider } from '../src/adapters/content/providers/tunein/tuneinProvider';
import { CustomRadioStore } from '../src/adapters/content/providers/customRadioStore';
import type { ConfigPort } from '../src/ports/ConfigPort';

type FakeFetch = (url: string, init?: RequestInit) => Response | Promise<Response>;

async function withFetch<T>(fake: FakeFetch, run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => fake(String(input), init)) as typeof fetch;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });
const bearer = (init?: RequestInit): string =>
  String((init?.headers as Record<string, string> | undefined)?.Authorization ?? '');

/* ── Tidal ─────────────────────────────────────────────────────────────── */

function tidalSetup() {
  const bridge = {
    id: 'bridge-tidal-a',
    provider: 'tidal',
    tidalAccessToken: 'old',
    tidalRefreshToken: 'refresh-1',
    tidalClientId: 'id',
    tidalClientSecret: 'secret',
  } as any;
  const config = { content: { streamingServices: [bridge] } };
  const configPort = {
    getConfig: () => config,
    updateConfig: async (mutate: (cfg: unknown) => void) => mutate(config),
  } as unknown as ConfigPort;
  const service = new TidalStreamService(() => undefined, configPort);
  service.configureFromConfig();
  const provider = new TidalProvider({ providerId: `spotify@${bridge.id}`, accessToken: 'old' });
  return { bridge, provider };
}

test('tidal: browsing renews an expired token, once for parallel requests', async () => {
  const { bridge, provider } = tidalSetup();
  let refreshes = 0;
  await withFetch(
    async (url, init) => {
      if (url.includes('/oauth2/token')) {
        refreshes += 1;
        await new Promise((resolve) => setTimeout(resolve, 5));
        // Rotated: the old refresh token works exactly once.
        return refreshes === 1
          ? json({ access_token: 'new', refresh_token: 'refresh-2', expires_in: 60 })
          : json({ error: 'invalid_grant' }, 400);
      }
      if (bearer(init) !== 'Bearer new') return json({}, 401);
      return json({ items: [{ id: 1, title: 'T' }], totalNumberOfItems: 1 });
    },
    async () => {
      const folders = await Promise.all([
        provider.getFolder('album:1', 0, 50),
        provider.getFolder('album:2', 0, 50),
      ]);
      assert.deepEqual(folders.map((f) => f?.items.length), [1, 1]);
    },
  );
  assert.equal(refreshes, 1);
  assert.equal(bridge.tidalRefreshToken, 'refresh-2');
  assert.equal(bridge.tidal?.refreshError, undefined);
});

test('tidal: an outage of the token endpoint does not ask for a new sign-in', async () => {
  const { bridge, provider } = tidalSetup();
  await withFetch(
    (url) => json({}, url.includes('/oauth2/token') ? 503 : 401),
    async () => assert.equal(await provider.getFolder('album:1', 0, 50), null),
  );
  assert.equal(bridge.tidal?.refreshError, undefined);
});

test('tidal: a sign-in survives a busy token endpoint and overlapping polls', async () => {
  assert.equal(classifyTidalPoll(503, null).kind, 'pending');
  let polls = 0;
  await withFetch(
    async (url) => {
      if (url.includes('device_authorization')) return json({ deviceCode: 'd', userCode: 'u', interval: 1 });
      if (url.includes('/sessions')) return json({});
      polls += 1;
      if (polls > 1) return json({ error: 'invalid_grant' }, 400);
      await new Promise((resolve) => setTimeout(resolve, 1100));
      return json({ access_token: 'a', refresh_token: 'r', expires_in: 60 });
    },
    async () => {
      const login = await startTidalDeviceLogin({ clientId: 'i', clientSecret: 's' });
      assert.ok(login.ok);
      const first = readTidalLogin(login.loginId);
      await new Promise((resolve) => setTimeout(resolve, 1050));
      // The poll interval has passed while the first answer is still on its way.
      assert.equal((await readTidalLogin(login.loginId)).state, 'pending');
      assert.equal((await first).state, 'done');
      assert.equal((await readTidalLogin(login.loginId)).state, 'done');
    },
  );
});

/* ── Deezer ────────────────────────────────────────────────────────────── */

test('deezer: an error delivered as HTTP 200 is not a track or an empty folder', async () => {
  const provider = new DeezerProvider({ providerId: 'spotify@d' });
  await withFetch(
    () => json({ error: { type: 'DataException', message: 'no data', code: 800 } }),
    async () => {
      assert.equal(await provider.getTrack('1'), null);
      assert.equal(await provider.getFolder('playlist:1', 0, 50), null);
    },
  );
});

test('deezer: album tracks carry the title and cover of their album', async () => {
  const provider = new DeezerProvider({ providerId: 'spotify@d' });
  const folder = await withFetch(
    (url) =>
      url.includes('/tracks')
        ? json({ data: [{ id: 1, title: 'T', artist: { name: 'A' } }], total: 1 })
        : json({ id: 9, title: 'Kid A', cover_xl: 'http://c/x.jpg' }),
    () => provider.getFolder('album:9', 0, 50),
  );
  assert.equal(folder?.items[0]?.album, 'Kid A');
  assert.equal(folder?.items[0]?.coverurl, 'http://c/x.jpg');
});

test('deezer: a CDN that never answers is given up on and asked again', async () => {
  let calls = 0;
  await withFetch(
    (_url, init) => {
      calls += 1;
      if (calls > 1) return new Response(Buffer.alloc(2048), { status: 200 });
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    },
    async () => {
      const log = { debug: () => undefined, warn: () => undefined } as any;
      const controller = new AbortController();
      const guard = setTimeout(() => controller.abort(), 2000);
      const stream = createRetryStream(
        { urls: ['http://cdn/1'], headers: {}, estimatedSize: 2048 } as any,
        controller.signal,
        log,
        10,
      );
      let bytes = 0;
      await new Promise<void>((resolve) => {
        stream.on('data', (chunk: Buffer) => (bytes += chunk.length));
        stream.on('end', () => resolve());
        controller.signal.addEventListener('abort', () => resolve());
      });
      clearTimeout(guard);
      assert.equal(bytes, 2048);
    },
  );
});

/* ── Roots ─────────────────────────────────────────────────────────────── */

test('provider roots do not repeat themselves on the second page', async () => {
  const providers = [
    new DeezerProvider({ providerId: 'spotify@d' }),
    new YoutubeProvider({ providerId: 'spotify@y', bridge: {} as any }),
    new YtMusicProvider({ providerId: 'spotify@m', bridge: { id: 'm' } as any }),
  ];
  for (const provider of providers) {
    const first = await provider.getFolder('root', 0, 2);
    const last = await provider.getFolder('root', first!.totalitems, 2);
    assert.equal(first!.items.length, 2, provider.providerId);
    assert.equal(last!.items.length, 0, provider.providerId);
  }
});

/* ── SoundCloud ────────────────────────────────────────────────────────── */

function soundcloud(apiGet: (path: string, params?: any) => unknown): SoundCloudProvider {
  const provider = new SoundCloudProvider({ providerId: 'spotify@s', bridge: {} } as any);
  (provider as any).client = { apiGet: async (p: string, q: unknown) => apiGet(p, q), hasOauthToken: () => true };
  (provider as any).hasToken = true;
  return provider;
}

test('soundcloud: a removed track does not end the playlist', async () => {
  const entries = [1, 2, 3, 4].map((id) => ({ id }));
  const provider = soundcloud((p) => {
    if (p.startsWith('/playlists/')) return { id: 9, title: 'Mine', tracks: entries };
    return p.endsWith('/2') ? null : { id: Number(p.split('/').pop()), title: `T${p}` };
  });
  const folder = await provider.getFolder('playlist:9', 0, 2);
  assert.equal(folder?.items.length, 1);
  assert.equal(folder?.totalitems, 4);
  assert.equal(folder?.name, 'Mine');
});

test('soundcloud: an outage is not an empty folder, and merged playlists page cleanly', async () => {
  assert.equal(await soundcloud(() => null).getFolder('trending', 0, 50), null);
  assert.equal(await soundcloud(() => null).getFolder('likes', 0, 50), null);

  const own = [1, 2, 3].map((id) => ({ id, title: `P${id}` }));
  const saved = [4, 5].map((id) => ({ type: 'playlist-like', playlist: { id, title: `P${id}`, kind: 'playlist' } }));
  const provider = soundcloud((p, q) => {
    if (p === '/me') return { id: 7 };
    const list: unknown[] = p.includes('/library/') ? saved : own;
    return { collection: list.slice(q.offset, q.offset + q.limit) };
  });
  const names: string[] = [];
  for (let offset = 0; offset < 5; offset += 2) {
    names.push(...(await provider.getFolder('playlists', offset, 2))!.items.map((i) => i.name));
  }
  assert.deepEqual(names, ['P1', 'P2', 'P3', 'P4', 'P5']);
});

/* ── YouTube ───────────────────────────────────────────────────────────── */

test('youtube: an API playlist pages past its first fifty entries', async () => {
  const provider = new YoutubeProvider({ providerId: 'spotify@y', bridge: { youtubeApiKey: 'k' } as any });
  (provider as any).fetchPlaylistMetaCached = async () => ({ title: 'Mix', count: 70 });
  const all = Array.from({ length: 70 }, (_, n) => ({
    snippet: { title: `V${n}`, resourceId: { videoId: `video${String(n).padStart(6, '0')}` } },
  }));
  const page = await withFetch(
    (raw) => {
      const url = new URL(raw);
      assert.ok(Number(url.searchParams.get('maxResults')) <= 50);
      const from = Number(url.searchParams.get('pageToken') ?? 0);
      return json({ items: all.slice(from, from + 50), ...(from + 50 < 70 ? { nextPageToken: String(from + 50) } : {}) });
    },
    async () => {
      await provider.getFolder('playlist:PL1', 0, 50);
      return provider.getFolder('playlist:PL1', 50, 50);
    },
  );
  assert.equal(page?.items.length, 20);
  assert.equal(page?.items[0]?.name, 'V50');
  assert.equal(page?.totalitems, 70);
});

test('youtube: search-backed folders have a second page', async () => {
  const provider = new YoutubeProvider({ providerId: 'spotify@y', bridge: {} as any });
  (provider as any).fetchSearchViaYtDlp = async (_q: string, depth: number) =>
    Array.from({ length: Math.min(depth, 7) }, (_, n) => ({ id: `v${n}`, name: `V${n}` }));
  for (const id of ['genre:pop', 'new-releases', 'playlists', 'trending', 'search:jazz']) {
    const first = await provider.getFolder(id, 0, 5);
    assert.ok(first!.totalitems > 5, id);
    const second = await provider.getFolder(id, 5, 5);
    assert.deepEqual(second!.items.map((i) => i.name), ['V5', 'V6'], id);
    assert.equal(second!.totalitems, 7, id);
  }
});

/* ── YouTube Music ─────────────────────────────────────────────────────── */

function ytmusic(browse: () => Promise<any>): YtMusicProvider {
  return new YtMusicProvider({
    providerId: 'spotify@m',
    bridge: { id: 'audit-ytm', ytmusicCookie: 'SAPISID=x' } as any,
    browse,
  });
}

test('ytmusic: a failed library fetch is not an empty library, and a 401 is an expired cookie', async () => {
  const provider = ytmusic(async () => {
    throw new YtMusicInnertubeError('failed', { status: 401 });
  });
  for (const id of ['albums', 'artists', 'playlists']) {
    assert.equal(await provider.getFolder(id, 0, 50), null, id);
  }
  assert.equal(getYtMusicAuthStatus('audit-ytm').state, 'expired');
});

test('ytmusic: an id that happens to contain a keyword is still that id', () => {
  const provider = ytmusic(async () => ({})) as any;
  assert.deepEqual(provider.normalizeFolderId('ytmusic:playlist:VLPLaNewXyz'), { type: 'playlist', id: 'VLPLaNewXyz' });
  assert.deepEqual(provider.normalizeFolderId('new-releases'), { type: 'newReleases' });
});

/* ── Amazon Music ──────────────────────────────────────────────────────── */

test('amazon music: an outage is not an empty playlist or library', async () => {
  const provider = new AmazonMusicProvider({ providerId: 'spotify@a', bridge: {} } as any);
  const down = async (): Promise<never> => {
    throw new Error('down');
  };
  (provider as any).client = { ownedPlaylists: down, followedPlaylists: down, lookup: down, playlistsById: down };
  assert.equal(await provider.getFolder('playlists', 0, 50), null);
  assert.equal(await provider.getFolder('album:B0000000AA', 0, 50), null);
});

/* ── TuneIn ────────────────────────────────────────────────────────────── */

test('tunein: a failed stream lookup is retried after a minute, not after an hour', async () => {
  const provider = new TuneInProvider({ list: async () => [] } as any) as any;
  let up = false;
  provider.api = {
    tune: async () => {
      if (!up) throw new Error('offline');
      return [{ url: 'http://stream/' }];
    },
  };
  const realNow = Date.now;
  try {
    assert.equal(await provider.resolveStreamUrlCached('s1'), null);
    up = true;
    assert.equal(await provider.resolveStreamUrlCached('s1'), null);
    Date.now = () => realNow() + 61_000;
    assert.equal(await provider.resolveStreamUrlCached('s1'), 'http://stream/');
  } finally {
    Date.now = realNow;
  }
});

test('tunein: the search cache stays within its limit', () => {
  const provider = new TuneInProvider({ list: async () => [] } as any) as any;
  for (let round = 0; round < 5; round += 1) {
    provider.cacheStations(
      Array.from({ length: 100 }, (_, n) => ({ id: `${n}`, name: 'x', stream: `http://s/${round}/${n}` })),
    );
  }
  assert.equal(provider.searchCache.size, provider.searchCacheMaxSize);
});

/* ── Custom radio ──────────────────────────────────────────────────────── */

test('custom radio: stations added side by side right after start are all kept', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'audit-radio-'));
  const store = new CustomRadioStore();
  (store as any).filePath = path.join(dir, 'stations.json');
  try {
    await Promise.all(['a', 'b', 'c'].map((name) => store.add({ name, stream: `http://${name}/` })));
    assert.deepEqual((await store.list()).map((entry) => entry.name).sort(), ['a', 'b', 'c']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
