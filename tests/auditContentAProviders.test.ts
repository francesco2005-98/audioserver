import assert from 'node:assert/strict';
import { test } from './testHarness';
import { ContentCacheManager } from '../src/adapters/content/utils/contentCacheManager';
import { setBounded } from '../src/adapters/content/utils/setBounded';
import { fetchArtistStory } from '../src/adapters/content/enrichment/aboutSource';
import { AppleMusicProvider } from '../src/adapters/content/providers/applemusic/appleMusicProvider';
import { usableDeveloperToken } from '../src/adapters/content/providers/applemusic/appleMusicAuth';
import { AppleMusicStreamService } from '../src/adapters/content/providers/applemusic/appleMusicStreamService';
import { SpotifyAccountProvider } from '../src/adapters/content/providers/spotify/spotifyAccountProvider';
import {
  fetchAlbumTracks,
  type PathfinderSession,
} from '../src/adapters/content/providers/spotify/spotifyPathfinder';
import { SpotifyServiceManager } from '../src/adapters/content/providers/spotifyServiceManager';
import { ContentManager } from '../src/adapters/content/contentManager';
import type { ContentFolder } from '../src/ports/ContentTypes';
import type { ConfigPort } from '../src/ports/ConfigPort';

const folder = (name: string): ContentFolder => ({ id: name, name, start: 0, totalitems: 0, items: [] });

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

async function withFetch(
  fake: (url: URL, init?: RequestInit) => Response | Promise<Response>,
  run: () => Promise<void>,
): Promise<void> {
  const original = global.fetch;
  global.fetch = (async (input: string | URL, init?: RequestInit) =>
    fake(new URL(String(input)), init)) as typeof fetch;
  try {
    await run();
  } finally {
    global.fetch = original;
  }
}

function spotify(persistAccount: () => Promise<null> = async () => null): SpotifyAccountProvider {
  const provider = new SpotifyAccountProvider({
    providerId: 'spotify@ada',
    account: { id: 'ada', user: 'ada', refreshToken: 'refresh-1', clientId: 'client' },
    persistAccount,
  });
  Object.assign(provider, { accessToken: 'token', tokenExpiresAt: Date.now() + 600_000 });
  return provider;
}

test('a folder fetched across a cache clear does not come back', async () => {
  const cache = new ContentCacheManager();
  let release = (_: ContentFolder): void => undefined;
  const pending = cache.refresh('k', () => new Promise((resolve) => { release = resolve; }));
  cache.clearAll();
  release(folder('old'));
  assert.equal((await pending)?.name, 'old');
  assert.equal(cache.get('k'), undefined);
});

test('a failed background refresh keeps the page and rejects nowhere', async () => {
  const cache = new ContentCacheManager();
  await cache.refresh('k', async () => folder('good'));
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown): void => { rejections.push(reason); };
  process.on('unhandledRejection', onRejection);
  cache.refreshInBackground('k', async () => { throw new Error('upstream down'); });
  await new Promise((resolve) => setTimeout(resolve, 10));
  process.off('unhandledRejection', onRejection);
  assert.deepEqual(rejections, []);
  assert.equal(cache.get('k')?.name, 'good');
});

test('the caches have an end and keep what was used last', async () => {
  const cache = new ContentCacheManager();
  for (let i = 0; i < 700; i += 1) {
    await cache.refresh(`k${i}`, async () => folder(`f${i}`));
    cache.get('k0');
  }
  assert.equal(cache.get('k0')?.name, 'f0');
  assert.equal(cache.get('k1'), undefined);
  assert.equal(cache.get('k699')?.name, 'f699');

  const map = new Map([['a', 1], ['b', 2]]);
  setBounded(map, 'c', 3, 2);
  assert.deepEqual([...map.keys()], ['b', 'c']);
});

test('an artist named in another script is not matched to the first other one', async () => {
  const asked: string[] = [];
  await withFetch((url) => {
    asked.push(url.pathname);
    if (url.pathname.endsWith('/artist')) {
      return json({ artists: [{ id: 'wrong', name: 'Аквариум' }, { id: 'right', name: 'Кино' }] });
    }
    return json({ relations: [] });
  }, async () => {
    await fetchArtistStory('Кино');
  });
  assert.ok(asked.includes('/ws/2/artist/right'), asked.join(' '));
  assert.ok(!asked.includes('/ws/2/artist/wrong'));
});

test('a described artist or playlist is not called an album', async () => {
  const configPort = { getConfig: () => ({ content: {} }) } as unknown as ConfigPort;
  const manager = new ContentManager({} as never, configPort, {} as never, {} as never);
  Object.assign(manager, {
    resolveMetadata: async () => ({ title: 'Name', artist: '', album: '', coverurl: '' }),
  });
  assert.equal((await manager.resolveFolder('library', '', 'library:artist:x'))?.kind, 'artist');
  assert.equal((await manager.resolveFolder('applemusic', '', 'applemusic:library-playlist:x'))?.kind, 'playlist');
  assert.equal((await manager.resolveFolder('applemusic', '', 'applemusic:p0:album:x'))?.kind, 'album');
});

test('spotify pages wide windows of liked songs, saved episodes and show episodes', async () => {
  const total = 130;
  await withFetch((url) => {
    const offset = Number(url.searchParams.get('offset'));
    const limit = Number(url.searchParams.get('limit'));
    assert.ok(limit <= 50);
    const items = Array.from({ length: Math.max(0, Math.min(limit, total - offset)) }, (_, i) => {
      const entry = { id: `i${offset + i}`, name: `n${offset + i}` };
      if (url.pathname.endsWith('/me/tracks')) return { track: entry };
      if (url.pathname.endsWith('/me/episodes')) return { episode: entry };
      return entry;
    });
    return json({ items, total });
  }, async () => {
    const provider = spotify();
    for (const id of ['liked', 'podcasts', 'show:s1']) {
      const first = await provider.getFolder(id, 0, 120);
      assert.equal(first?.items.length, 120, id);
      const second = await provider.getFolder(id, 120, 120);
      assert.deepEqual(second?.items.map((item) => item.name)[0], 'n120', id);
      assert.equal(second?.items.length, 10, id);
    }
    assert.deepEqual((await provider.getFolder('podcasts', 130, 50))?.items, []);
  });
});

test('a service-native spotify track is looked up by its id alone', async () => {
  const paths: string[] = [];
  await withFetch((url) => {
    paths.push(url.pathname);
    return json({ id: 't1', name: 'Song' });
  }, async () => {
    assert.equal((await spotify().getTrack('track:t1'))?.name, 'Song');
  });
  assert.deepEqual(paths, ['/v1/tracks/t1']);
});

test('a rotated refresh token survives a failed save', async () => {
  const used: string[] = [];
  await withFetch((_url, init) => {
    used.push(new URLSearchParams(String(init?.body)).get('refresh_token') ?? '');
    return json({ access_token: `access-${used.length}`, expires_in: 3600, refresh_token: `refresh-${used.length + 1}` });
  }, async () => {
    const provider = spotify(async () => { throw new Error('ENOSPC'); });
    assert.equal(await provider.fetchAccessToken(true), 'access-1');
    assert.equal(await provider.fetchAccessToken(true), 'access-2');
  });
  assert.deepEqual(used, ['refresh-1', 'refresh-2']);
});

test('a token refresh that ends after the account was removed does not bring it back', async () => {
  const accounts = [{ id: 'ada', refreshToken: 'refresh-1' }];
  const cfg = { content: { spotify: { accounts: [...accounts] } } };
  const configPort = {
    getConfig: () => cfg,
    updateConfig: async (mutate: (value: typeof cfg) => void) => { mutate(cfg); },
  } as unknown as ConfigPort;
  const manager = new SpotifyServiceManager(configPort, accounts, 'client');
  await withFetch(() => {
    cfg.content.spotify.accounts = [];
    return json({ access_token: 'access', expires_in: 3600, refresh_token: 'refresh-2' });
  }, async () => {
    assert.equal(await manager.getAccessTokenForAccount('ada'), 'access');
  });
  assert.deepEqual(cfg.content.spotify.accounts, []);
});

const jwt = (payload: unknown): string =>
  `x.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.y`;

test('an expired account token makes room for the next source', () => {
  assert.equal(usableDeveloperToken(jwt({ exp: 1 })), null);
  assert.equal(usableDeveloperToken(''), null);
  assert.equal(usableDeveloperToken('opaque'), 'opaque');
  const valid = jwt({ exp: Math.floor(Date.now() / 1000) + 600 });
  assert.equal(usableDeveloperToken(valid), valid);
});

test('an apple catalogue playlist without a stated total can be paged on', async () => {
  await withFetch((url) => {
    const offset = Number(url.searchParams.get('offset'));
    const data = Array.from({ length: Math.max(0, Math.min(50, 70 - offset)) }, (_, i) => ({ id: String(offset + i) }));
    return json({ data });
  }, async () => {
    const provider = new AppleMusicProvider({ providerId: 'spotify@am', developerToken: 'opaque' });
    const first = await provider.getFolder('playlist:pl.1', 0, 50);
    assert.ok((first?.totalitems ?? 0) > 50);
    assert.equal(first?.totalKnown, false);
    const second = await provider.getFolder('playlist:pl.1', 50, 50);
    assert.equal(second?.totalitems, 70);
  });
});

test('apple asks for the storefront again after a failed answer', async () => {
  let accountStatus = 404;
  const catalogue: string[] = [];
  await withFetch((url) => {
    if (url.pathname.endsWith('/me/account')) {
      return json({ meta: { subscription: { storefront: 'de' } } }, accountStatus);
    }
    catalogue.push(url.pathname.split('/')[3] ?? '');
    return json({ data: [{ id: '1', attributes: { name: 'Song' } }] });
  }, async () => {
    const provider = new AppleMusicProvider({ providerId: 'spotify@am', developerToken: 'opaque', userToken: 'user' });
    await provider.getTrack('track:1');
    accountStatus = 200;
    await provider.getTrack('track:1');
    Object.assign(provider, { storefrontRetryAt: 0 });
    await provider.getTrack('track:1');
  });
  assert.deepEqual(catalogue, ['us', 'us', 'de']);
});

test('an apple proxy session that is being read does not age', async () => {
  const configPort = { getConfig: () => ({ content: {} }) } as unknown as ConfigPort;
  const service = new AppleMusicStreamService(() => undefined, configPort);
  const sessions = (service as unknown as { proxySessions: Map<string, { createdAt: number; keyBytes: Buffer }> }).proxySessions;
  sessions.set('s', { createdAt: 1, keyBytes: Buffer.from('k') });
  const res = { writeHead: () => undefined, end: () => undefined };
  await service.getProxyRoute().handle({ url: '/applemusic/s/key', headers: {} } as never, res as never);
  assert.ok(sessions.get('s')!.createdAt > Date.now() - 5000);
});

/** What the web player serves for the persisted-query hashes. */
function webPlayerPage(url: URL): Response | null {
  if (url.hostname === 'open.spotify.com') {
    return new Response('<script src="https://cdn.test/web-player/web-player.abc123.js"></script>');
  }
  if (url.hostname === 'cdn.test') {
    return new Response(`"getAlbum","query","${'a'.repeat(64)}"`);
  }
  return null;
}

test('rejected pathfinder tokens are minted again, once', async () => {
  let minted = 0;
  let invalidated = 0;
  let accepted = 'token-2';
  const session: PathfinderSession = {
    getTokens: async () => ({
      accessToken: `token-${(minted += 1)}`,
      tokenType: 'Bearer',
      clientToken: 'client',
      expiresInMs: 3_600_000,
    }),
    invalidate: () => { invalidated += 1; },
  };
  await withFetch((url, init) => {
    const page = webPlayerPage(url);
    if (page) return page;
    if (new Headers(init?.headers).get('authorization') !== `Bearer ${accepted}`) {
      return json({ error: 'expired' }, 401);
    }
    return json({ data: { albumUnion: { tracksV2: { totalCount: 1, items: [{ track: { uri: 'spotify:track:1' } }] } } } });
  }, async () => {
    assert.equal((await fetchAlbumTracks(session, 'spotify:album:1', 0, 10))?.items.length, 1);
    assert.deepEqual([minted, invalidated], [2, 1]);
    accepted = 'none';
    assert.equal(await fetchAlbumTracks(session, 'spotify:album:1', 0, 10), null);
    assert.deepEqual([minted, invalidated], [3, 2]);
  });
});

test('a withdrawn track in a playlist does not become an empty row', async () => {
  await withFetch((url) => (url.hostname === 'api.spotify.com'
    ? json({ items: [{ track: null }, { track: { id: 't1', name: 'Song' } }, { item: { id: 't2', name: 'Other' } }], total: 3 })
    : new Response('', { status: 404 })), async () => {
    const page = await spotify().getFolder('playlist:p1', 0, 50);
    assert.deepEqual(page?.items.map((item) => item.name), ['Song', 'Other']);
  });
});

test('paging on in an artist page does not repeat its first tracks', async () => {
  const tracks = Array.from({ length: 10 }, (_, i) => ({ id: `t${i}`, name: `n${i}` }));
  await withFetch((url) => (url.pathname.endsWith('/top-tracks')
    ? json({ tracks })
    : new Response('', { status: 404 })), async () => {
    const page = await spotify().getFolder('artist:a1', 8, 5);
    assert.deepEqual(page?.items.map((item) => item.name), ['n8', 'n9']);
  });
});
