import assert from 'node:assert/strict';
import { test } from './testHarness';
import { ZoneRepository } from '../src/application/zones/ZoneRepository';
import { QueueController } from '../src/application/zones/QueueController';
import { PlaybackQueueNavigator } from '../src/application/playback/PlaybackQueueNavigator';
import { handleEndOfTrack, stepQueueAsync } from '../src/application/zones/playback/queueTransitions';
import { updateOutputState } from '../src/application/zones/playback/outputStateUpdater';
import { PlayRequestService } from '../src/application/zones/playback/playRequestService';
import type { QueueItem, QueueState, ZoneContext } from '../src/application/zones/internal/zoneTypes';

const log = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, spam: () => {} } as any;
const audioHelpers = {
  isRadioAudiopath: () => false,
  isSpotifyAudiopath: () => false,
  isMusicAssistantAudiopath: () => false,
  isLikelyHostLabel: () => false,
  providerForAudiopath: () => null,
  parseLineInInputId: () => null,
  deriveRadioStationLabel: () => undefined,
  getStateAudiotype: () => null,
  getStateFileType: () => 0,
  resolveSourceName: () => undefined,
} as any;

function item(id: string): QueueItem {
  return {
    album: '', artist: '', audiopath: `library:track:${id}`, audiotype: 2, coverurl: '', duration: 120,
    qindex: 0, station: '', title: id, unique_id: `u-${id}`, user: '',
  };
}

function setup(ids: string[], startIndex = 0) {
  const zones = new ZoneRepository();
  const built = new Map<string, QueueItem[]>();
  const applyPatch = (_id: number, patch: any) => Object.assign((ctx as any).state, patch);
  const qc = new QueueController(zones, {
    log,
    contentPort: {
      getBridgeRegistry: () => ({ resolve: () => null }),
      getDefaultSpotifyAccountId: () => null,
    } as any,
    applyPatch,
    ...audioHelpers,
    resolveBridgeProvider: () => null,
    getMusicAssistantUserId: () => '',
    notifier: { notifyQueueUpdated: () => {}, notifyZoneStateChanged: () => {} } as any,
  });
  // Content lookups are not under test; hand the edits the rows they would have resolved.
  (qc as any).toCoreAudiopath = (value: string) => value;
  qc.buildQueueForUri = async (uri: string) => built.get(uri) ?? [];
  const queue: QueueState = { items: [], shuffle: false, repeat: 0, currentIndex: 0, authority: 'local' };
  const navigator = new PlaybackQueueNavigator(queue);
  navigator.setItems(ids.map(item), startIndex);
  const played: string[] = [];
  let stops = 0;
  const ctx = {
    id: 1,
    name: 'Zone 1',
    queue,
    queueController: navigator,
    metadata: {},
    outputs: [],
    state: { mode: 'play', qid: navigator.current()?.unique_id, qindex: startIndex, audiopath: '' },
    player: {
      stop: () => { stops += 1; return null; },
      getSession: () => null,
      getState: () => ({ mode: 'playing', time: 0 }),
    },
  } as unknown as ZoneContext;
  zones.set(1, ctx);
  const coordinator = {
    getZone: () => ctx,
    isLocalQueueAuthority: () => true,
    startQueuePlayback: async (_ctx: ZoneContext, path: string) => { played.push(path.split(':')[2]!); return {} as any; },
    applyPatch,
    dispatchOutputs: () => {},
    recentsRecord: async () => {},
    audioHelpers,
  };
  return { zones, qc, ctx, navigator, built, played, coordinator, stops: () => stops };
}

const order = (ctx: ZoneContext) => ctx.queue.items.map((i) => i.title).join('');

test('switching shuffle on and off keeps an earlier move in place', () => {
  const { qc, ctx } = setup(['a', 'b', 'c', 'd']);
  qc.moveBeforeUniqueId(1, 'u-d', 'u-b');
  assert.equal(order(ctx), 'adbc');
  qc.setShuffle(1, true);
  qc.setShuffle(1, false);
  assert.equal(order(ctx), 'adbc');
});

test('switching shuffle on and off keeps appended and inserted tracks where they were put', async () => {
  const { qc, ctx, built } = setup(['a', 'b', 'c']);
  built.set('x', [item('x'), item('y')]);
  built.set('z', [item('z')]);
  await qc.insertUriAfterCurrent(1, 'x');
  await qc.appendUri(1, 'z');
  assert.equal(order(ctx), 'axybcz');
  qc.setShuffle(1, true);
  qc.setShuffle(1, false);
  assert.equal(order(ctx), 'axybcz');
});

test('tracks added to a shuffled queue keep their place when it is un-shuffled', async () => {
  const { qc, ctx, built } = setup(['a', 'b', 'c', 'd']);
  built.set('x', [item('x'), item('y')]);
  built.set('z', [item('z')]);
  qc.setShuffle(1, true);
  await qc.insertUriAfterCurrent(1, 'x');
  await qc.appendUri(1, 'z');
  qc.setShuffle(1, false);
  assert.equal(order(ctx), 'axybcdz');
});

test('removing the playing track does not skip the one after it', async () => {
  const { qc, ctx, played, coordinator } = setup(['a', 'b', 'c', 'd'], 1);
  qc.removeByUniqueId(1, 'u-b');
  await handleEndOfTrack({ coordinator, ctx });
  await handleEndOfTrack({ coordinator, ctx });
  assert.deepEqual(played, ['c', 'd']);
});

test('next after removing the playing track goes to the one after it', async () => {
  const { qc, played, coordinator } = setup(['a', 'b', 'c', 'd'], 1);
  qc.removeByUniqueId(1, 'u-b');
  await stepQueueAsync({ coordinator, zoneId: 1, delta: 1 });
  assert.deepEqual(played, ['c']);
});

test('removing the playing track at the end of the queue ends playback', async () => {
  const { qc, ctx, played, coordinator, stops } = setup(['a', 'b'], 1);
  qc.removeByUniqueId(1, 'u-b');
  await handleEndOfTrack({ coordinator, ctx });
  assert.deepEqual(played, []);
  assert.equal(stops(), 1);
});

test('queue edits keep the reported index on the playing track', () => {
  const { qc, ctx } = setup(['a', 'b', 'c', 'd'], 2);
  qc.removeByUniqueId(1, 'u-a');
  assert.equal(ctx.state.qindex, 1);
  qc.moveBeforeUniqueId(1, 'u-d', 'u-b');
  assert.equal(ctx.state.qindex, 2);
  qc.undo(1);
  assert.equal(ctx.state.qindex, 1);
});

test('undo keeps the track that is playing now selected', () => {
  const { qc, navigator } = setup(['a', 'b', 'c', 'd'], 0);
  qc.removeByUniqueId(1, 'u-d');
  navigator.setCurrentIndex(2);
  qc.undo(1);
  assert.equal(navigator.current()?.title, 'c');
});

test('undo after shuffle was switched off gives the list back in order', () => {
  const { qc, ctx } = setup(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'], 0);
  qc.setShuffle(1, true);
  qc.removeByUniqueId(1, 'u-h');
  qc.setShuffle(1, false);
  qc.undo(1);
  assert.equal(order(ctx), 'abcdefgh');
});

test('next on the last track wraps when repeat-all is on', async () => {
  const { ctx, played, coordinator } = setup(['a', 'b'], 1);
  ctx.queue.repeat = 1;
  await stepQueueAsync({ coordinator, zoneId: 1, delta: 1 });
  assert.deepEqual(played, ['a']);
  assert.equal(ctx.queueController.currentIndex(), 0);
});

test('a failed queue advance leaves a selection made meanwhile alone', async () => {
  const { ctx, navigator, coordinator, stops } = setup(['a', 'b', 'c', 'd'], 0);
  const tried: string[] = [];
  await handleEndOfTrack({
    ctx,
    coordinator: {
      ...coordinator,
      startQueuePlayback: async (_ctx: ZoneContext, path: string) => {
        tried.push(path);
        navigator.setCurrentIndex(3);
        return null;
      },
    },
  });
  assert.equal(tried.length, 1);
  assert.equal(navigator.currentIndex(), 3);
  assert.equal(stops(), 0);
});

test('an output reporting the current track does not rewind to its first occurrence', () => {
  const { ctx, navigator, coordinator } = setup(['a', 'b'], 0);
  navigator.setItems([item('a'), item('b'), { ...item('a'), unique_id: 'u-a2' }], 2);
  updateOutputState({ coordinator, zoneId: 1, state: { status: 'playing', uri: 'library:track:a' } });
  assert.equal(navigator.currentIndex(), 2);
  updateOutputState({ coordinator, zoneId: 1, state: { status: 'playing', uri: 'library:track:b' } });
  assert.equal(ctx.queueController.currentIndex(), 1);
});

test('a background fill finds the playing occurrence of a repeated track', async () => {
  const { qc, ctx, navigator } = setup(['a', 'b', 'a2'], 2);
  const dup = { ...item('a'), unique_id: 'u-dup' };
  navigator.setItems([item('a'), item('b'), dup], 2);
  ctx.state.qid = 'u-dup';
  ctx.metadata.queueFillToken = 't';
  qc.buildQueueForUri = async () =>
    ['a', 'b', 'a', 'c'].map((id, idx) => ({ ...item(id), unique_id: `n${idx}` }));
  await qc.fillQueueInBackground(ctx, 'album', 'Zone 1', undefined, undefined, 't');
  assert.equal(navigator.currentIndex(), 2);
  assert.equal(ctx.state.qid, 'n2');
});

function playRequests(slowMs: Record<string, number>, unplayable: string[] = []) {
  const s = setup([]);
  s.ctx.state.mode = 'stop';
  s.qc.buildQueueForUri = async (uri: string) => {
    const id = uri.split(':')[2]!;
    await new Promise((resolve) => setTimeout(resolve, slowMs[id] ?? 0));
    return [item(id), item(`${id}2`)];
  };
  const service = new PlayRequestService({
    zoneRepo: s.zones,
    queueController: s.qc,
    audioManager: { markPlayRequest: () => {}, clearPlayRequest: () => {} } as any,
    audioHelpers,
    contentPort: { providerForAudiopath: () => null, resolveMetadata: async () => null } as any,
    notifier: { notifyQueueUpdated: () => {}, notifyZoneStateChanged: () => {} } as any,
    recentsManager: { record: async () => {} } as any,
    log,
    applyPatch: s.coordinator.applyPatch,
    startQueuePlayback: async (_ctx, path) => {
      const id = path.split(':')[2]!;
      s.played.push(id);
      return unplayable.includes(id) ? null : ({} as any);
    },
    stopExternalInputSessions: () => {},
    prefetchNextQueueItem: () => {},
    dispatchOutputs: () => {},
    consumeMissingOutputFlag: () => false,
  });
  return { ...s, service };
}

test('the last play request wins when an earlier one takes longer to resolve', async () => {
  const { service, played, ctx } = playRequests({ slow: 40, fast: 1 });
  const first = service.play(1, 'library:album:slow', 'serviceplay');
  const second = service.play(1, 'library:album:fast', 'serviceplay');
  await Promise.all([first, second]);
  assert.deepEqual(played, ['fast']);
  assert.equal(order(ctx), 'fastfast2');
});

test('stopping a zone while its queue is being built keeps it stopped', async () => {
  const { service, played, ctx } = playRequests({ slow: 20 });
  const pending = service.play(1, 'library:album:slow', 'serviceplay');
  service.abortStart(1);
  await pending;
  assert.deepEqual(played, []);
  assert.equal(ctx.queue.items.length, 2);
  await service.play(1, 'library:album:next', 'serviceplay');
  assert.deepEqual(played, ['next']);
});

test('an unplayable first track still advances to the next one', async () => {
  const { service, played } = playRequests({}, ['bad']);
  await service.play(1, 'library:album:bad', 'serviceplay');
  assert.deepEqual(played, ['bad', 'bad2']);
});

test('a new queue cannot be undone into the previous one', async () => {
  const { service, qc, ctx } = playRequests({});
  await service.play(1, 'library:album:one', 'serviceplay');
  qc.removeByUniqueId(1, 'u-one2');
  await service.play(1, 'library:album:two', 'serviceplay');
  assert.equal(qc.undo(1), false);
  assert.equal(order(ctx), 'twotwo2');
});
