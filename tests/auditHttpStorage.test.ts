import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from './testHarness';
import { ConfigRepository } from '../src/application/config/configRepository';
import { StorageAdapter } from '../src/adapters/storage/StorageAdapter';
import { writeJson } from '../src/shared/utils/file';
import type { AudioServerConfig } from '../src/domain/config/types';
import type { StoragePort } from '../src/ports/StoragePort';

async function inTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-storage-'));
  try {
    await run(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('storage: a config that is not valid json is set aside, not overwritten', async () => {
  await inTempDir(async (dir) => {
    const file = path.join(dir, 'config.json');
    const broken = '{ "zones": [ { "id": 1, } ] }';
    await fs.writeFile(file, broken);
    const loaded = await new StorageAdapter().readJson(file, { fresh: true }, { writeIfMissing: true });
    assert.deepEqual(loaded, { fresh: true });
    const kept = (await fs.readdir(dir)).filter((name) => name.startsWith('config.json.invalid-'));
    assert.equal(kept.length, 1);
    assert.equal(await fs.readFile(path.join(dir, kept[0]!), 'utf8'), broken);
    assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), { fresh: true });
  });
});

test('storage: a missing file gets the fallback and leaves nothing else behind', async () => {
  await inTempDir(async (dir) => {
    const file = path.join(dir, 'config.json');
    await new StorageAdapter().readJson(file, { fresh: true }, { writeIfMissing: true });
    assert.deepEqual(await fs.readdir(dir), ['config.json']);
  });
});

test('storage: the config is readable by its owner only, also when it was not before', async () => {
  await inTempDir(async (dir) => {
    const file = path.join(dir, 'config.json');
    await fs.writeFile(file, '{}', { mode: 0o644 });
    await new StorageAdapter().writeJson(file, { a: 1 });
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  });
});

test('writeJson: a destination that cannot be replaced survives, and no temp file stays', async () => {
  await inTempDir(async (dir) => {
    // A non-empty folder refuses both the rename and the copy.
    const target = path.join(dir, 'taken');
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, 'inside'), 'x');
    await assert.rejects(writeJson(target, { a: 1 }));
    assert.deepEqual(await fs.readdir(dir), ['taken']);
    assert.equal(await fs.readFile(path.join(target, 'inside'), 'utf8'), 'x');
  });
});

test('config: a reload waits for the update in progress and does not drop it', async () => {
  // Storage that hands out copies, the way a file does.
  let stored: string | null = null;
  const storage: StoragePort = {
    readJson: async <T,>(_path: string, fallback: T) => {
      if (stored === null) stored = JSON.stringify(fallback);
      return JSON.parse(stored) as T;
    },
    writeJson: async (_path, data) => {
      stored = JSON.stringify(data);
    },
    list: async () => [],
    remove: async () => undefined,
  };
  const repository = new ConfigRepository(storage);
  await repository.load();

  let release = (): void => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const update = repository.update(async (cfg: AudioServerConfig) => {
    await held;
    cfg.system.audioserver.name = 'Renamed';
  });
  const reload = repository.load();
  await new Promise((resolve) => setImmediate(resolve));
  release();
  await Promise.all([update, reload]);
  assert.equal(repository.get().system.audioserver.name, 'Renamed');
});
