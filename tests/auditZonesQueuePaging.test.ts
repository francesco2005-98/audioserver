import assert from 'node:assert/strict';
import { test } from './testHarness';
import { QueueController } from '../src/application/zones/QueueController';
import type { ContentFolder, ContentFolderItem } from '../src/ports/ContentTypes';

/**
 * A playlist upstream, served the way a provider does: a page is cut by upstream position and the
 * withdrawn tracks are dropped from it afterwards.
 */
function build(args: { total: number; withdrawn?: (n: number) => boolean; totalKnown?: boolean }) {
  const offsets: number[] = [];
  const contentPort = {
    getDefaultSpotifyAccountId: () => null,
    getServiceTrack: async () => null,
    getServiceFolder: async (
      _service: string,
      _user: string,
      _folder: string,
      offset: number,
      limit: number,
    ): Promise<ContentFolder> => {
      offsets.push(offset);
      const items: ContentFolderItem[] = [];
      for (let n = offset; n < Math.min(args.total, offset + limit); n += 1) {
        if (!args.withdrawn?.(n)) {
          items.push({ id: `t${n}`, name: `t${n}`, type: 2, audiopath: `spotify:track:t${n}` });
        }
      }
      return {
        id: 'p', name: 'P', start: offset, items, totalitems: args.total,
        ...(args.totalKnown === undefined ? {} : { totalKnown: args.totalKnown }),
      };
    },
  };
  const qc = new QueueController({} as any, {
    log: { debug: () => {}, warn: () => {}, info: () => {}, spam: () => {} },
    contentPort,
    resolveBridgeProvider: () => null,
    isMusicAssistantAudiopath: () => false,
    getMusicAssistantUserId: () => '',
  } as any);
  const run = (maxItems?: number) =>
    qc.buildQueueForUri('spotify:playlist:p', 'Zone', undefined, 'spotify:playlist:p', { maxItems });
  return { run, offsets };
}

test('a playlist with withdrawn tracks is queued to its end, without repeats', async () => {
  const { run } = build({ total: 120, withdrawn: (n) => n === 3 || n === 60, totalKnown: true });
  const queue = await run();
  assert.equal(queue.length, 118);
  assert.equal(new Set(queue.map((item) => item.audiopath)).size, 118);
  assert.equal(queue.at(-1)?.title, 't119');
});

test('a page of nothing but withdrawn tracks does not end the playlist', async () => {
  const { run } = build({ total: 150, withdrawn: (n) => n >= 50 && n < 100, totalKnown: true });
  assert.equal((await run()).length, 100);
});

test('a known total nothing comes back for does not keep the queue paging', async () => {
  const { run, offsets } = build({ total: 100_000, withdrawn: (n) => n >= 10, totalKnown: true });
  assert.equal((await run()).length, 10);
  assert.deepEqual(offsets, [0, 50, 100]);
});

test('a short page still ends a folder whose total is not known', async () => {
  const { run, offsets } = build({ total: 120, withdrawn: (n) => n === 3, totalKnown: false });
  assert.equal((await run()).length, 49);
  assert.deepEqual(offsets, [0]);
});
