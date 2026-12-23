import assert from 'node:assert/strict';
import { test } from './testHarness';
import { CrossfadeController } from '../src/application/zones/playback/crossfadeController';
import { PlaybackQueueNavigator } from '../src/application/playback/PlaybackQueueNavigator';
import { AlertsCoordinator } from '../src/application/zones/AlertsCoordinator';
import { handleZoneCommand } from '../src/application/zones/playback/commandHandlers';
import { buildInitialState } from '../src/application/zones/helpers/stateHelpers';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const log = { debug: () => {}, info: () => {}, warn: () => {}, spam: () => {} } as any;
const row = (name: string) =>
  ({
    title: name,
    artist: '',
    album: '',
    coverurl: '',
    audiopath: `/music/${name}.flac`,
    unique_id: `id-${name}`,
    duration: 200,
    qindex: 0,
  }) as any;
const zoneConfig = { id: 1, name: 'Living', volumes: { default: 20, maxVolume: 100 } } as any;

/** A zone eight seconds before the end of track `a`, with a blend the test decides about. */
function fadingZone(options: { native?: boolean; startResult?: unknown } = {}) {
  const queue = {
    items: [row('a'), row('b'), row('c')],
    shuffle: false,
    repeat: 0,
    currentIndex: 0,
    authority: 'local',
  } as any;
  const session: any = {
    playbackSource: { kind: 'file', path: '/music/a.flac' },
    metadata: { title: 'a', duration: 200 },
    startedAt: Date.now() - 192_000,
    elapsed: 192,
  };
  let finishBlend: (result: unknown) => void = () => {};
  const started: string[] = [];
  const recorded: string[] = [];
  let ended = 0;
  const blends: string[] = [];
  const player: any = {
    state: { mode: 'playing', time: 192, duration: 200, metadata: { title: 'a' } },
    getState: () => player.state,
    updateStateForCrossfade: () => {
      player.state = { mode: 'playing', time: 0, duration: 200, metadata: { title: 'b' } };
    },
    updateMetadata: (metadata: unknown) => (player.state.metadata = metadata),
    updateTiming: (time: number, duration: number) => {
      player.state.time = time;
      player.state.duration = duration;
      if (time >= duration) ended += 1;
    },
    setEndGuardMs: () => undefined,
  };
  const ctx: any = {
    id: 1,
    name: 'Living',
    config: zoneConfig,
    state: {
      ...buildInitialState(zoneConfig),
      mode: 'play',
      title: 'a',
      audiopath: '/music/a.flac',
      qindex: 0,
      qid: 'id-a',
      time: 192,
      duration: 200,
    },
    metadata: {},
    queue,
    queueController: new PlaybackQueueNavigator(queue),
    outputs: options.native ? [{ supportsCrossfade: () => true }] : [],
    player,
    inputMode: 'queue',
  };
  const controller = new CrossfadeController({
    zoneRepo: { get: () => ctx },
    audioManager: {
      getSession: () => session,
      softStopPlayback: () => undefined,
      rotateStreamId: () => null,
      inlineCrossfadePlayback: (_zone: number, _fadeIn: unknown, _sec: number, _source: unknown, meta: any) => {
        blends.push(meta.title);
        return new Promise((resolve) => (finishBlend = resolve));
      },
    },
    audioHelpers: {
      isRadioAudiopath: () => false,
      isMusicAssistantAudiopath: () => false,
      isSpotifyAudiopath: () => false,
      providerForAudiopath: () => 'library',
      getStateAudiotype: () => null,
      resolveSourceName: () => null,
      getStateFileType: () => 3,
    },
    contentPort: {
      resolvePlaybackSource: async () => ({ playbackSource: { kind: 'file', path: '/music/b.flac' } }),
    },
    configPort: { getSystemConfig: () => ({ audioserver: { crossfadeSec: 10 } }) },
    inputsPort: {},
    recentsManager: { record: async (_zone: number, item: any) => recorded.push(item.title) },
    log,
    applyPatch: (_zone: number, patch: any) => Object.assign(ctx.state, patch),
    isLocalQueueAuthority: () => true,
    dispatchOutputs: () => undefined,
    startQueuePlayback: async (_ctx: unknown, audiopath: string) => {
      controller.clear(1);
      started.push(audiopath);
      return 'startResult' in options ? options.startResult : session;
    },
  } as any);
  return {
    ctx,
    controller,
    started,
    recorded,
    finish: (result: unknown) => finishBlend(result === 'ok' ? session : result),
    ended: () => ended,
    blends,
    begin: async () => {
      controller.onPosition(1, 192, 200);
      await wait(5);
    },
  };
}

test('a blend that fails puts the queue and the display back on the track still playing', async () => {
  const zone = fadingZone();
  await zone.begin();
  assert.equal(zone.ctx.queue.currentIndex, 1);
  assert.equal(zone.ctx.state.title, 'b');
  zone.ctx.player.state.time = 3;
  zone.finish(null);
  await wait(5);
  assert.equal(zone.ctx.queue.currentIndex, 0);
  assert.equal(zone.ctx.state.title, 'a');
  assert.equal(zone.ctx.state.qid, 'id-a');
  assert.equal(zone.ctx.state.time, 195);
  assert.deepEqual([zone.ctx.player.state.time, zone.ctx.player.state.duration], [195, 200]);
  assert.deepEqual(zone.recorded, [], 'a track nobody heard is not a recent one');

  await zone.begin();
  assert.deepEqual(zone.blends, ['b'], 'the same fade is not tried again on the next tick');
  assert.equal(zone.controller.consumeRecentTrigger(1, 15_000), false, 'the end of a counts again');
});

test('a blend that fails after the old track ended starts the next one', async () => {
  const zone = fadingZone();
  await zone.begin();
  assert.equal(zone.controller.consumeRecentTrigger(1, 15_000), true);
  zone.finish(null);
  await wait(5);
  assert.deepEqual(zone.started, ['/music/b.flac']);
  assert.equal(zone.ctx.queue.currentIndex, 1);
});

test('a failed blend leaves alone what was chosen or stopped meanwhile', async () => {
  const chosen = fadingZone();
  await chosen.begin();
  chosen.controller.clear(1);
  chosen.ctx.queueController.setCurrentIndex(2);
  chosen.finish(null);
  await wait(5);
  assert.equal(chosen.ctx.queue.currentIndex, 2);
  assert.deepEqual(chosen.started, []);

  const stopped = fadingZone();
  await stopped.begin();
  stopped.ctx.state.mode = 'stop';
  stopped.ctx.state.time = 0;
  stopped.finish(null);
  await wait(5);
  assert.equal(stopped.ctx.state.time, 0);
  assert.deepEqual(stopped.started, []);
});

test('a blend that succeeds stays on the next track and records it', async () => {
  const zone = fadingZone();
  await zone.begin();
  zone.finish('ok');
  await wait(5);
  assert.equal(zone.ctx.queue.currentIndex, 1);
  assert.equal(zone.ctx.state.title, 'b');
  assert.deepEqual(zone.recorded, ['b']);
});

test('a native crossfade into a track that will not start ends that track at once', async () => {
  const zone = fadingZone({ native: true, startResult: null });
  await zone.begin();
  assert.deepEqual(zone.started, ['/music/b.flac']);
  assert.equal(zone.ended(), 1);
});

test('a crossfade resolved for a row that was removed is not blended in', async () => {
  const zone = fadingZone();
  zone.controller.onPosition(1, 185, 200);
  zone.ctx.queue.items.splice(1, 1);
  await wait(5);
  zone.controller.onPosition(1, 192, 200);
  await wait(5);
  assert.deepEqual(zone.blends, ['c'], 'what the queue holds now is blended in, not the old row');
});

test('a zone paused before an alert resumes at the same position', async () => {
  const queue = { items: [row('a')], shuffle: false, repeat: 0, currentIndex: 0, authority: 'local' } as any;
  const ctx: any = {
    id: 1,
    name: 'Living',
    config: zoneConfig,
    state: {
      ...buildInitialState(zoneConfig),
      mode: 'pause',
      title: 'a',
      audiopath: '/music/a.flac',
      time: 77,
      duration: 200,
    },
    metadata: {},
    queue,
    queueController: Object.assign(new PlaybackQueueNavigator(queue)),
    outputs: [],
    activeOutputTypes: new Set(),
    inputMode: 'queue',
  };
  const patch = (_zone: number, change: any) => Object.assign(ctx.state, change);
  ctx.player = {
    playUri: () => ({}),
    setVolume: () => undefined,
    // What the real player's listeners do on a stop, and that its session is gone afterwards.
    stop: () => patch(1, { mode: 'stop', time: 0, duration: 0 }),
    resume: () => null,
    getSession: () => null,
    getState: () => ({ mode: 'stopped', time: 0, duration: 0 }),
  };
  const alerts = new AlertsCoordinator({
    zones: { get: () => ctx },
    configPort: { getSystemConfig: () => ({ audioserver: { ip: '127.0.0.1' } }) },
    playbackCoordinator: {
      setInputMode: (target: any, mode: any) => (target.inputMode = mode),
      alignOutputFormat: () => undefined,
      applyOutputEndGuard: () => undefined,
      waitForFirstAudioMs: async () => null,
    },
    applyPatch: patch,
    log,
    audioHelpers: { resolveAlertEventType: () => 0 },
    zoneAudioPrefs: { setTransientGainDb: () => undefined, setAlertPreDelayFloorMs: () => undefined },
  } as any);
  await alerts.startAlert(1, 'bell', { title: 'bell', url: 'alerts://b.mp3', duration: 4 } as any, 50);
  patch(1, { time: 2 });
  await alerts.stopAlert(1);
  assert.deepEqual([ctx.state.mode, ctx.state.time], ['pause', 77]);

  const starts: unknown[] = [];
  handleZoneCommand({
    coordinator: {
      log,
      isLocalQueueAuthority: () => true,
      audioHelpers: { isRadioAudiopath: () => false, isSpotifyAudiopath: () => false },
      startQueuePlayback: async (_ctx: unknown, audiopath: string, _meta: unknown, opts: any) => {
        starts.push([audiopath, opts.startAtSec]);
        return {};
      },
    } as any,
    ctx,
    zoneId: 1,
    command: 'play',
  });
  await wait(5);
  assert.deepEqual(starts, [['/music/a.flac', 77]]);
});
