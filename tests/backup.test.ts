import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { test } from './testHarness';
import { BackupService } from '../src/application/backup/backupService';
import { decryptSecret, encryptSecret, resetKeyCache } from '../src/application/auth/secretStore';
import { isUsableStorage } from '../src/adapters/content/storage/storageManager';
import { buildBackupRoutes } from '../src/adapters/http/adminApi/backup/backupHandlers';
import { LocalLibraryStore } from '../src/adapters/content/providers/localLibraryStore';
import type { PlaylistBackup } from '../src/ports/BackupPort';

const playlist: PlaylistBackup = {
  id: 7,
  name: 'Abend',
  created_at: 1,
  updated_at: 2,
  items: [
    { audiopath: 'library://1', title: 'A', artist: null, album: null, duration: 3, cover: null, rel_path: null },
  ],
};

/** A server's data folder of its own, with a service on it. */
async function onServer(run: (server: ReturnType<typeof makeServer>) => Promise<void>): Promise<void> {
  const cwd = process.cwd();
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'backup-')));
  process.chdir(dir);
  resetKeyCache();
  try {
    await run(makeServer(dir));
  } finally {
    process.chdir(cwd);
    resetKeyCache();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function makeServer(dir: string) {
  const file = (name: string): string => path.join(dir, 'data', name);
  const write = (name: string, content: unknown): void => {
    fs.mkdirSync(path.dirname(file(name)), { recursive: true });
    fs.writeFileSync(file(name), typeof content === 'string' ? content : JSON.stringify(content));
  };
  const read = (name: string): any => JSON.parse(fs.readFileSync(file(name), 'utf8'));
  const state = { playlists: [] as PlaylistBackup[], sounds: {} as Record<string, string>, resets: 0 };
  const service = new BackupService({
    getConfig: () => read('config.json'),
    serverVersion: 'test',
    alertFiles: {
      list: async () =>
        ['bell.mp3', 'alarm.mp3'].map((filename) => ({
          id: filename.slice(0, -4),
          filename,
          url: '',
          hasBackup: filename in state.sounds,
        })),
      update: async (id, data) => void (state.sounds[`${id}.mp3`] = data),
      revert: async (id) => void delete state.sounds[`${id}.mp3`],
    },
    readAlertFile: async (filename) => Buffer.from(state.sounds[filename]!, 'base64'),
    exportPlaylists: () => state.playlists,
    replacePlaylists: (playlists) => void (state.playlists = playlists),
    isUsableStorage,
    onFilesReplaced: () => {
      state.resets += 1;
      resetKeyCache();
    },
  });
  const restart = async (): Promise<boolean> => {
    await service.applyStagedFiles();
    return service.applyStagedContent();
  };
  return { file, write, read, state, service, restart, exists: (name: string) => fs.existsSync(file(name)) };
}

const config = (extra: Record<string, unknown> = {}) => ({
  system: { audioserver: { name: 'Old', ...extra }, users: [] as unknown[] },
  content: {},
  zones: [],
});
const storages = {
  storages: [{ id: 'nas1', name: 'NAS', server: '192.0.2.4', folder: 'music', type: 'cifs', username: 'u', password: 'p' }],
};

const repack = (file: Buffer, edit: (content: any) => void): Buffer => {
  const content = JSON.parse(gunzipSync(file).toString('utf8'));
  edit(content);
  return gzipSync(JSON.stringify(content));
};

test('a backup brings a new server everything, logins included, and nothing of the old state stays', async () => {
  let backup: Buffer = Buffer.alloc(0);
  await onServer(async (old) => {
    old.write('config.json', { ...config(), system: { ...config().system, users: [{ username: 'anna', admin: true, password: encryptSecret('geheim') }] } });
    old.write('favorites/3.json', { id: 3, items: [{ id: 1, name: 'Radio' }] });
    old.write('recents/browser.json', { ts: 1, items: [] });
    old.write('customradio/stations.json', [{ id: 'a', name: 'S', stream: 'http://s' }]);
    old.write('storage/storages.json', storages);
    old.write('sessions.json', [{ id: 'session-secret' }]);
    old.write('favorites/9.json', '{broken');
    old.write('favorites/notes.txt', 'no');
    old.state.playlists = [playlist];
    old.state.sounds = { 'bell.mp3': 'QUJD' };
    backup = await old.service.create();
  });
  const text = gunzipSync(backup).toString('utf8');
  assert.doesNotMatch(text, /session-secret|notes\.txt|favorites\/9/);

  await onServer(async (fresh) => {
    fresh.write('config.json', config({ name: 'Fresh' }));
    encryptSecret('creates a key of its own');
    fresh.write('favorites/5.json', { items: [] });
    fresh.write('sessions.json', []);
    fresh.state.sounds = { 'alarm.mp3': 'REVG' };
    await fresh.service.stage(backup);
    assert.equal(fresh.read('config.json').system.audioserver.name, 'Fresh', 'nothing changes before the restart');
    assert.equal(await fresh.restart(), true);

    const [anna] = fresh.read('config.json').system.users;
    assert.equal(decryptSecret(anna.password), 'geheim');
    assert.equal(fresh.read('favorites/3.json').items[0].name, 'Radio');
    assert.deepEqual(fresh.read('storage/storages.json'), storages);
    assert.equal(fs.statSync(fresh.file('secret.key')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(fresh.file('storage/storages.json')).mode & 0o777, 0o600);
    assert.deepEqual(fresh.state.playlists, [playlist]);
    assert.deepEqual(fresh.state.sounds, { 'bell.mp3': 'QUJD' });
    for (const gone of ['favorites/5.json', 'sessions.json', 'restore-pending.json.gz']) {
      assert.equal(fresh.exists(gone), false, gone);
    }
    assert.equal(await fresh.restart(), false, 'a later restart changes nothing');

    // And back again, with what was kept.
    await fresh.service.stage(fs.readFileSync(fresh.file('before-restore.json.gz')));
    await fresh.restart();
    assert.equal(fresh.read('config.json').system.audioserver.name, 'Fresh');
    assert.equal(fresh.exists('favorites/3.json'), false);
  });
});

test('a file that is no usable backup is refused and changes nothing', async () => {
  await onServer(async (server) => {
    server.write('config.json', config());
    server.write('storage/storages.json', storages);
    const good = await server.service.create();
    const refused: Array<[Buffer, string]> = [
      [Buffer.from('nonsense'), 'not-a-backup'],
      [Buffer.alloc(0), 'not-a-backup'],
      [gzipSync(JSON.stringify(config())), 'not-a-backup'],
      [repack(good, (c) => (c.version = 99)), 'newer-version'],
      [repack(good, (c) => delete c.files['config.json']), 'incomplete'],
      [repack(good, (c) => (c.files['config.json'].zones = 'x')), 'incomplete'],
      [repack(good, (c) => (c.files['../../etc/passwd'] = 'x')), 'incomplete'],
      [repack(good, (c) => (c.files['favorites/../sessions.json'] = { items: [] })), 'incomplete'],
      [repack(good, (c) => (c.files['bin/yt-dlp'] = 'x')), 'incomplete'],
      [repack(good, (c) => (c.files['storage/storages.json'].storages[0].id = '../x')), 'incomplete'],
      [repack(good, (c) => (c.files['storage/storages.json'].storages[0].options = 'credentials=/etc/shadow')), 'incomplete'],
      [repack(good, (c) => (c.playlists = [{ id: 1 }])), 'incomplete'],
      // Without the key nobody could log in any more.
      [repack(good, (c) => (c.files['config.json'].system.users = [{ username: 'a', password: 'enc:v1:a:b:c' }])), 'incomplete'],
    ];
    for (const [file, problem] of refused) {
      await assert.rejects(server.service.stage(file), { problem });
    }
    assert.equal(server.exists('restore-pending.json.gz'), false);
    assert.equal(await server.restart(), false);
    assert.equal(server.read('config.json').system.audioserver.name, 'Old');
  });
});

test('a restore that fails halfway goes back to the previous files', async () => {
  await onServer(async (server) => {
    server.write('config.json', config({ name: 'Before' }));
    server.write('favorites/3.json', { items: [{ name: 'Mine' }] });
    const good = await server.service.create();
    await server.service.stage(
      repack(good, (c) => {
        c.files['config.json'].system.audioserver.name = 'Restored';
        c.files['favorites/3.json'].items = [];
        c.files['scenes.json'] = [];
      }),
    );
    // A folder where a file belongs: writing it fails after the favourites are in place.
    fs.mkdirSync(server.file('scenes.json/x'), { recursive: true });
    const { readFile } = fs.promises;
    fs.promises.readFile = (async (name: any, ...rest: any[]) => {
      if (String(name).endsWith('scenes.json')) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      return (readFile as any)(name, ...rest);
    }) as never;
    try {
      assert.equal(await server.restart(), false);
    } finally {
      fs.promises.readFile = readFile;
    }
    assert.equal(server.read('config.json').system.audioserver.name, 'Before');
    assert.equal(server.read('favorites/3.json').items[0].name, 'Mine');
    assert.equal(server.exists('restore-pending.json.gz'), false);
    assert.equal(server.state.resets, 1);
  });
});

test('playlists survive export and restore with their ids', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'playlists-'));
  const store = new LocalLibraryStore({ dbPath: path.join(dir, 'library.db') });
  await store.init();
  store.createPlaylist('Vorher');
  store.replacePlaylists([playlist, { ...playlist, id: 9, items: [] }]);
  assert.deepEqual(store.exportPlaylists(), [playlist, { ...playlist, id: 9, items: [] }]);
  assert.equal(store.createPlaylist('Neu').id, 10);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a restore answers before it restarts, and gives up when the restart does not happen', async () => {
  const log = { warn: () => undefined, error: () => undefined } as never;
  let discarded = 0;
  const answers: Array<[number, any]> = [];
  const routes = (restart: () => Promise<boolean>) =>
    buildBackupRoutes({
      log,
      backup: { create: async () => Buffer.from('x'), stage: async () => undefined, discardStaged: async () => void (discarded += 1) },
      onSoftRestart: restart,
      readBinaryBody: async () => Buffer.from('x'),
      sendJson: (_res, status, body) => void answers.push([status, body]),
    }).find((route) => route.method === 'POST')!;
  let answeredFirst = false;
  await routes(async () => {
    answeredFirst = answers.length === 1;
    return false;
  }).handler({} as never, {} as never, [] as never, '');
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(answers[0]![0], 202);
  assert.equal(answeredFirst, true);
  assert.equal(discarded, 1);
});
