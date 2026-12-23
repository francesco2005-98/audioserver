import assert from 'node:assert/strict';
import { test } from './testHarness';
import {
  addStorage,
  getStorageMountPath,
  isValidStorageId,
} from '../src/adapters/content/storage/storageManager';

const share = { name: 'NAS', server: '192.0.2.10', folder: 'music', type: 'cifs' };

test('a storage id that is not a plain name is refused', async () => {
  for (const id of ['../../data', '..', '.', 'a/b', 'a\\b', '/etc', 'x\n', '']) {
    assert.equal(isValidStorageId(id), false, JSON.stringify(id));
    assert.throws(() => getStorageMountPath(id), /invalid storage id/);
  }
  for (const id of ['storage-1700000000000', 'nas.keller', 'NAS_1']) {
    assert.equal(isValidStorageId(id), true, id);
  }
  await assert.rejects(addStorage({ ...share, id: '../../data' }), /invalid storage id/);
});

test('values that would reach mount as something else are refused', async () => {
  const bad = [
    { server: 'nas/other' },
    { server: 'nas,credentials=x' },
    { username: 'a\npassword=b' },
    { password: 'a\nusername=b' },
    { options: 'ro,credentials=/etc/secret' },
    { folder: '' },
  ];
  for (const patch of bad) {
    await assert.rejects(addStorage({ ...share, id: 'audit-test', ...patch }), /invalid storage/, JSON.stringify(patch));
  }
});
