import assert from 'node:assert/strict';
import { test } from './testHarness';
import { executePlaybackPlan } from '../src/application/playback/executePlaybackPlan';
import { PlaybackQueueNavigator } from '../src/application/playback/PlaybackQueueNavigator';
import { beginStart, noteStop, watchForStop } from '../src/application/playback/startOrder';

test('a stop or a newer start overtakes one that is still being resolved', () => {
  const zone = {};
  const first = beginStart(zone);
  const second = beginStart(zone);
  assert.deepEqual([first(), second()], [false, true]);
  const unstopped = watchForStop(zone);
  beginStart({});
  assert.equal(second(), true, 'another zone does not matter');
  noteStop(zone);
  assert.deepEqual([second(), unstopped()], [false, false]);
  assert.equal(beginStart(zone)(), true);
});

test('a source that resolves after the zone was stopped is not played', async () => {
  for (const stopMeanwhile of [true, false]) {
    let played = 0;
    const ctx = {
      id: 1,
      player: {
        playExternal: () => {
          played += 1;
          return {};
        },
      },
    };
    const isCurrent = beginStart(ctx);
    await executePlaybackPlan({
      ctx,
      plan: {
        kind: 'provider-stream',
        playExternalLabel: 'deezer',
        audiopath: 'deezer:track:1',
        zoneId: 1,
        metadata: {},
        preferredSettings: { outputOverride: null },
      },
      content: {
        resolvePlaybackSource: async () => {
          if (stopMeanwhile) noteStop(ctx);
          return { playbackSource: { kind: 'url', url: 'http://192.0.2.1/a' } };
        },
      },
      inputs: {},
      log: { debug: () => undefined, warn: () => undefined },
      zoneAudioPrefs: { setPreferredOutputSettings: () => undefined },
      isCurrent,
    } as never);
    assert.equal(played, stopMeanwhile ? 0 : 1);
  }
});

test('a shuffled queue is played in its order and has an end', () => {
  const items = ['a', 'b', 'c'].map((id) => ({ unique_id: id })) as never[];
  const queue = { items, shuffle: true, repeat: 0, currentIndex: 0 };
  const navigator = new PlaybackQueueNavigator(queue);
  const seen: number[] = [];
  for (let next = navigator.nextIndex(); next >= 0; next = navigator.nextIndex()) {
    seen.push(next);
    navigator.setCurrentIndex(next);
  }
  assert.deepEqual(seen, [1, 2]);
});
