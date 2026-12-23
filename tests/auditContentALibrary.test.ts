import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from './testHarness';
import { LocalLibraryProvider } from '../src/adapters/content/providers/localLibraryProvider';
import { LocalLibraryStore } from '../src/adapters/content/providers/localLibraryStore';
import type { ConfigPort } from '../src/ports/ConfigPort';
import type { NotifierPort } from '../src/ports/NotifierPort';

const configPort = {
  getSystemConfig: () => ({ audioserver: { ip: '192.0.2.1' } }),
} as unknown as ConfigPort;

type Internals = {
  store: LocalLibraryStore;
  rescanStorage: (storageId: string, relRoot: string) => Promise<void>;
  fetchMissingArtistCovers: () => Promise<void>;
  fetchAndStoreArtistImage: (artist: string, dir: string) => Promise<string | null>;
  artistArtMisses: Set<string>;
  scanning: boolean;
};

async function withLibrary(
  run: (ctx: {
    provider: LocalLibraryProvider;
    inner: Internals;
    music: string;
    statuses: number[];
  }) => Promise<void>,
): Promise<void> {
  const originalCwd = process.cwd();
  const originalFetch = global.fetch;
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-content-a-'));
  // The scan looks for missing artwork online; these tests stay off the network.
  global.fetch = (async () => new Response('', { status: 404 })) as typeof fetch;
  try {
    process.chdir(tempDir);
    const statuses: number[] = [];
    const notifier = {
      notifyRescan: (status: number) => statuses.push(status),
    } as unknown as NotifierPort;
    const provider = new LocalLibraryProvider(notifier, configPort);
    const inner = provider as unknown as Internals;
    await inner.store.init();
    await fs.mkdir(path.join(tempDir, 'data', 'music', 'local'), { recursive: true });
    await run({ provider, inner, music: path.join(tempDir, 'data', 'music'), statuses });
  } finally {
    global.fetch = originalFetch;
    process.chdir(originalCwd);
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

function insert(
  store: LocalLibraryStore,
  relPath: string,
  extra: { artist?: string; album?: string; storageId?: string; cover?: string } = {},
): void {
  store.insertTrack({
    storageId: extra.storageId ?? 'local',
    relPath,
    title: path.basename(relPath),
    album: extra.album ?? 'Album',
    artist: extra.artist ?? 'Artist',
    audiopath: `library:local:track:b64_${Buffer.from(relPath).toString('base64')}`,
    cover: extra.cover,
    mtime: 1,
    size: 1,
    duration: 1,
  });
}

/** The settle timer does not hold the process open, so something else has to. */
async function settled(provider: LocalLibraryProvider): Promise<void> {
  const hold = setInterval(() => undefined, 50);
  await provider.waitForPathSyncs();
  clearInterval(hold);
}

async function writeTrack(music: string, relPath: string): Promise<void> {
  await fs.mkdir(path.dirname(path.join(music, relPath)), { recursive: true });
  await fs.writeFile(path.join(music, relPath), '');
}

test('playlist items can be moved both ways, again and again, and removed', async () => {
  await withLibrary(async ({ inner }) => {
    const { store } = inner;
    const id = store.createPlaylist('Mix').id;
    store.appendPlaylistItems(id, ['a', 'b', 'c', 'd'].map((audiopath) => ({ audiopath })));
    const order = (): string =>
      store.getAllPlaylistItems(id).map((row) => `${row.position}${row.audiopath}`).join(' ');

    assert.equal(store.movePlaylistItem(id, 3, 0), true);
    assert.equal(order(), '0d 1a 2b 3c');
    assert.equal(store.movePlaylistItem(id, 0, 2), true);
    assert.equal(order(), '0a 1b 2d 3c');
    assert.equal(store.movePlaylistItem(id, 0, 99), true);
    assert.equal(order(), '0b 1d 2c 3a');
    assert.equal(store.removePlaylistItem(id, 0), true);
    assert.equal(order(), '0d 1c 2a');
  });
});

test('the playlists folder pages past its first page', async () => {
  await withLibrary(async ({ provider }) => {
    for (const name of ['A', 'B', 'C']) {
      provider.createPlaylist(name);
    }
    const first = await provider.getMediaFolder('library-local-playlists', 0, 2);
    assert.deepEqual(first?.items.map((item) => item.name), ['A', 'B']);
    assert.equal(first?.totalitems, 3);
    const second = await provider.getMediaFolder('library-local-playlists', 2, 2);
    assert.deepEqual(second?.items.map((item) => item.name), ['C']);
  });
});

test('an album added to a playlist keeps its cover', async () => {
  await withLibrary(async ({ provider, inner }) => {
    insert(inner.store, 'local/Artist/Album/1.mp3', { cover: 'cover.jpg' });
    const albumId = (await provider.getMediaFolder('library-local-albums', 0, 10))!.items[0]!.id;
    const playlist = provider.createPlaylist('Mix');
    assert.equal(await provider.addItemsToPlaylist(Number(playlist.id), albumId), 1);
    const items = await provider.getPlaylistItemsFolder(Number(playlist.id), 0, 10);
    assert.match(items?.items[0]?.coverurl ?? '', /Album\/cover\.jpg$/);
  });
});

test('a folder the scan cannot read keeps its tracks, a deleted one does not', async () => {
  await withLibrary(async ({ inner, music }) => {
    insert(inner.store, 'local/Flaky/Album/1.mp3');
    insert(inner.store, 'local/Gone/Album/1.mp3');
    await fs.mkdir(path.join(music, 'local', 'Flaky'), { recursive: true });
    const original = fs.readdir;
    (fs as { readdir: unknown }).readdir = async (dir: string, ...rest: unknown[]) => {
      if (String(dir).endsWith('Flaky')) {
        throw Object.assign(new Error('i/o error'), { code: 'EIO' });
      }
      return (original as (...args: unknown[]) => Promise<unknown>)(dir, ...rest);
    };
    try {
      await inner.rescanStorage('local', 'local');
    } finally {
      (fs as { readdir: unknown }).readdir = original;
    }
    assert.deepEqual(
      inner.store.getTracks('local', 0, 10).items.map((row) => row.rel_path),
      ['local/Flaky/Album/1.mp3'],
    );
  });
});

test('a share that is not mounted keeps its index', async () => {
  await withLibrary(async ({ inner, music }) => {
    insert(inner.store, 'nas/7/Artist/Album/1.mp3', { storageId: '7' });
    // What a failed mount leaves behind: the directory it was meant to go into.
    await fs.mkdir(path.join(music, 'nas', '7'), { recursive: true });
    await inner.rescanStorage('7', 'nas/7');
    assert.equal(inner.store.getStatsForStorage('7').tracks, 1);
  });
});

test('a file indexed while a scan runs is not pruned by it', async () => {
  await withLibrary(async ({ provider, inner, music, statuses }) => {
    await writeTrack(music, 'local/A/Album/1.mp3');
    await writeTrack(music, 'local/B/Album/1.mp3');
    const { store } = inner;
    // The upload lands in A while the walk is already looking into B.
    const rescanStorage = inner.rescanStorage.bind(provider);
    inner.rescanStorage = async (storageId, relRoot) => {
      const readdir = fs.readdir;
      let done = false;
      (fs as { readdir: unknown }).readdir = async (dir: string, ...rest: unknown[]) => {
        if (!done && String(dir).endsWith(path.join('B', 'Album'))) {
          done = true;
          await writeTrack(music, 'local/A/Album/2.mp3');
          provider.queuePathSync('local/A/Album/2.mp3', 0);
          await settled(provider);
        }
        return (readdir as (...args: unknown[]) => Promise<unknown>)(dir, ...rest);
      };
      try {
        await rescanStorage(storageId, relRoot);
      } finally {
        (fs as { readdir: unknown }).readdir = readdir;
      }
    };
    await provider.rescan();
    const paths = store.getTracks('local', 0, 10).items.map((row) => row.rel_path).sort();
    assert.deepEqual(paths, ['local/A/Album/1.mp3', 'local/A/Album/2.mp3', 'local/B/Album/1.mp3']);
    assert.equal(statuses.indexOf(0), statuses.length - 1, 'idle is announced once, at the end');
  });
});

test('a rescan asked for during a scan runs afterwards', async () => {
  await withLibrary(async ({ provider, inner }) => {
    let passes = 0;
    const rescanStorage = inner.rescanStorage.bind(provider);
    inner.rescanStorage = async (storageId, relRoot) => {
      passes += 1;
      if (passes === 1) {
        await provider.rescan();
        await provider.rescan();
      }
      await rescanStorage(storageId, relRoot);
    };
    await provider.rescan();
    assert.equal(passes, 2);
  });
});

test('artist art leaves an existing picture alone and moves past known misses', async () => {
  await withLibrary(async ({ inner, music }) => {
    await writeTrack(music, 'local/Mine/Album/1.mp3');
    await fs.writeFile(path.join(music, 'local', 'Mine', 'artist.jpg'), 'users own');
    insert(inner.store, 'local/Mine/Album/1.mp3', { artist: 'Mine' });
    insert(inner.store, 'local/Mine/Album/2.mp3', { artist: 'Guest' });
    insert(inner.store, 'local/loose.mp3', { artist: 'Loose' });
    for (let i = 0; i < 60; i += 1) {
      insert(inner.store, `local/A${i}/Album/1.mp3`, { artist: `A${i}` });
    }
    const asked: string[] = [];
    inner.fetchAndStoreArtistImage = async (artist) => {
      asked.push(artist);
      return null;
    };
    await inner.fetchMissingArtistCovers();
    await inner.fetchMissingArtistCovers();
    assert.equal(asked.filter((name) => /^A\d+$/.test(name)).length, 60);
    assert.ok(!asked.includes('Guest') && !asked.includes('Mine') && !asked.includes('Loose'));
    assert.equal(inner.store.getArtist('local', 'Mine')?.cover, 'artist.jpg');
    assert.equal(inner.store.getArtist('local', 'Guest')?.cover, null);
  });
});

test('files that went before a failed delete leave the index', async () => {
  await withLibrary(async ({ provider, inner, music }) => {
    await writeTrack(music, 'local/Artist/Album/1.mp3');
    // A directory where a file is expected: unlink refuses it.
    await fs.mkdir(path.join(music, 'local/Artist/Album/2.mp3'), { recursive: true });
    insert(inner.store, 'local/Artist/Album/1.mp3');
    insert(inner.store, 'local/Artist/Album/2.mp3');
    const albumId = (await provider.getMediaFolder('library-local-albums', 0, 10))!.items[0]!.id;
    await assert.rejects(provider.deleteAlbumByFolderId(albumId));
    await settled(provider);
    assert.equal(inner.store.findByStoragePath('local', 'local/Artist/Album/1.mp3'), null);
  });
});
