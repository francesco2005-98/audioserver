import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from './testHarness';
import { AudioManager } from '../src/application/playback/audioManager';
import { ZoneAudioPreferences } from '../src/application/playback/ZoneAudioPreferences';
import { PlaybackService } from '../src/application/playback/PlaybackService';
import { resolvePlaybackSource } from '../src/application/playback/sourceResolver';
import { openStreamPreview } from '../src/application/playback/streamPreview';
import { resolveDataDir } from '../src/shared/utils/file';
import { zoneSessionKey } from '../src/ports/types/SessionKey';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function buildManager() {
  let terminate: (key: number, stats: unknown, reason?: string) => void = () => {};
  const engine = {
    starts: 0,
    start: () => { engine.starts += 1; },
    startWithHandoff: () => {},
    stop: () => {},
    createStream: () => null,
    waitForFirstChunk: async () => false,
    hasSession: () => false,
    getSessionStats: () => [],
    setSessionTerminationHandler: (handler: typeof terminate) => { terminate = handler; },
    restartZoneForEqualizer: () => false,
    inlineCrossfade: async () => false,
  };
  const manager = new AudioManager(
    new PlaybackService(engine as never),
    { notifyOutputError: () => {}, notifyOutputState: () => {}, notifySourceDuration: () => {} },
    new ZoneAudioPreferences(),
  );
  const play = (source: unknown): void => {
    manager.startExternalPlayback(1, 'track', source as never, undefined, true);
  };
  return { manager, engine, play, crash: () => terminate(zoneSessionKey(1), { lastExitCode: 1 }) };
}

const pipe = () => ({ kind: 'pipe', path: 'live', stream: new PassThrough() });

test('an encoded separator cannot reach a directory that merely shares the root as prefix', () => {
  for (const [scheme, root] of [
    ['library', path.resolve(resolveDataDir('music'))],
    ['alerts', path.resolve(process.cwd(), 'public', 'alerts')],
    ['alerts-loop', path.resolve(process.cwd(), 'public', 'alerts')],
  ] as const) {
    const sibling = `${path.basename(root)}-xyz`;
    assert.equal(resolvePlaybackSource(`${scheme}://%2e%2e%2f${sibling}%2fsecret.mp3`), null, scheme);
    assert.deepEqual(
      (resolvePlaybackSource(`${scheme}://sub/song.mp3`) as { path: string }).path,
      path.join(root, 'sub', 'song.mp3'),
    );
  }
});

test('a crashed pipe session is not brought back after the user stopped the zone', async () => {
  const { manager, engine, play, crash } = buildManager();
  play(pipe());
  crash();
  manager.stopPlayback(1);
  await sleep(300);
  assert.equal(engine.starts, 1);
  assert.equal(manager.getSession(1), null);
});

test('nor over something the user started in the meantime', async () => {
  const { manager, engine, play, crash } = buildManager();
  play(pipe());
  crash();
  play({ kind: 'file', path: '/tmp/other.mp3' });
  await sleep(300);
  assert.equal(engine.starts, 2);
  assert.equal(manager.getSession(1)?.playbackSource?.kind, 'file');
});

test('a pipe session that keeps dying is restarted once, not forever', async () => {
  const { engine, play, crash } = buildManager();
  play(pipe());
  crash();
  await sleep(300);
  assert.equal(engine.starts, 2, 'the one recovery');
  crash();
  await sleep(300);
  assert.equal(engine.starts, 2);
});

test('a crossfade that does not happen leaves the session describing the old track', async () => {
  const { manager, play } = buildManager();
  play({ kind: 'file', path: '/tmp/old.mp3' });
  const next = { kind: 'file' as const, path: '/tmp/next.mp3' };
  const result = await manager.inlineCrossfadePlayback(1, next, 1, next, { title: 'Next' } as never);
  assert.equal(result, null);
  assert.equal((manager.getSession(1)?.playbackSource as { path: string }).path, '/tmp/old.mp3');
  assert.notEqual(manager.getSession(1)?.metadata?.title, 'Next');
});

test('an output override without a profile drops the profile of the one before', () => {
  const prefs = new ZoneAudioPreferences();
  prefs.setPreferredOutputSettings(1, { profile: 'flac', sampleRate: 48000 });
  prefs.setPreferredOutputSettings(1, { sampleRate: 44100 });
  assert.equal(prefs.getProfileOverride(1) ?? null, null);
});

test('stopping a preview while ffmpeg still has output raises nothing', async () => {
  const childProcess = require('node:child_process') as typeof import('node:child_process');
  const previous = childProcess.spawn;
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), killed: false, kill: () => true,
  });
  childProcess.spawn = (() => child) as never;
  try {
    const opening = openStreamPreview('http://127.0.0.1:1/radio');
    child.stdout.write('one');
    const preview = await opening;
    assert.ok(preview.ok);
    const errors: Error[] = [];
    preview.body.on('error', (err: Error) => errors.push(err));
    preview.stop('client disconnected');
    child.stdout.write('late');
    await sleep(10);
    assert.deepEqual(errors, []);
  } finally {
    childProcess.spawn = previous;
  }
});
