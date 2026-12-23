import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from './testHarness';
import { zoneSessionKey } from '../src/ports/types/SessionKey';
import { AudioSession, type OutputProfile, type PlaybackSource } from '../src/engine/audioSession';
import type { AudioOutputSettings } from '../src/engine/audioFormat';

const childProcess = require('node:child_process') as typeof import('node:child_process');

const OUTPUT: AudioOutputSettings = {
  sampleRate: 44100,
  channels: 2,
  pcmBitDepth: 16,
  mp3Bitrate: '256k',
  prebufferBytes: 0,
  httpProfile: 'default',
  httpFallbackSeconds: 12 * 3600,
  fixedGainDb: 0,
  httpIcyEnabled: false,
  httpIcyInterval: 16384,
  httpIcyName: 'test',
};
const FADE_SEC = 0.1;
const ENOUGH_PCM = Buffer.alloc(44100 * 4);

class FakeFfmpeg extends EventEmitter {
  public readonly pid = 4242;
  public exitCode: number | null = null;
  public signalCode: string | null = null;
  public readonly stdin = new PassThrough();
  public readonly stdout = new PassThrough({ highWaterMark: 1 << 20 });
  public readonly stderr = new PassThrough();

  constructor(public readonly args: string[]) {
    super();
  }

  public get alive(): boolean {
    return this.exitCode === null && this.signalCode === null;
  }

  public kill(signal: string): boolean {
    if (this.alive) {
      this.signalCode = signal;
      setImmediate(() => this.emit('exit', null, signal));
    }
    return true;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function withSession(
  source: PlaybackSource,
  profile: OutputProfile,
  run: (session: AudioSession, spawned: FakeFfmpeg[], terminations: () => number) => Promise<void>,
): Promise<void> {
  const previous = childProcess.spawn;
  const spawned: FakeFfmpeg[] = [];
  let terminated = 0;
  childProcess.spawn = ((_command: string, args: string[]) => {
    const proc = new FakeFfmpeg(args);
    spawned.push(proc);
    return proc;
  }) as never;
  const session = new AudioSession(
    zoneSessionKey(1), source, profile, () => { terminated += 1; }, OUTPUT, null, true,
  );
  try {
    session.start();
    await run(session, spawned, () => terminated);
  } finally {
    session.stop(true);
    childProcess.spawn = previous;
  }
}

const FILE: PlaybackSource = { kind: 'file', path: '/music/old.flac' };
const NEXT = { kind: 'file' as const, path: '/music/next.flac' };

function livePipe(format: 's16le' | 's24le'): { source: PlaybackSource; stream: PassThrough } {
  const stream = new PassThrough({ highWaterMark: 1 << 20 });
  return {
    stream,
    source: { kind: 'pipe', path: 'live', stream, format, sampleRate: 44100, channels: 2 } as PlaybackSource,
  };
}

test('after a crossfade the session plays, and restarts, the new track', async () => {
  await withSession(FILE, 'mp3', async (session, spawned) => {
    spawned[1]!.stdin.resume();
    const blend = session.inlineCrossfade(NEXT, FADE_SEC);
    const incoming = spawned[2]!;
    incoming.stderr.write('  Duration: 00:03:20.00, start: 0.000000, bitrate: 900 kb/s\n');
    spawned[0]!.stdout.write(ENOUGH_PCM);
    incoming.stdout.write(ENOUGH_PCM);
    assert.equal(await blend, true);
    assert.equal(spawned[0]!.alive, false, 'the old decoder is gone');
    assert.equal(session.getStats().sourceDurationSec, 200, 'described by the new decoder');
    session.restartForEqualizer([0, 3, 0, 0, 0, 0, 0, 0, 0, 0], 12);
    await sleep(30);
    assert.equal(incoming.alive, false);
    assert.ok(spawned[3]!.args.includes(NEXT.path), spawned[3]!.args.join(' '));
  });
});

test('a crossfade into a source that cannot be opened still ends the session', async () => {
  await withSession(FILE, 'mp3', async (session, spawned) => {
    let inputEnded = false;
    spawned[1]!.stdin.on('end', () => { inputEnded = true; }).resume();
    const blend = session.inlineCrossfade(NEXT, FADE_SEC);
    const incoming = spawned[2]!;
    incoming.exitCode = -2;
    incoming.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
    incoming.stdout.destroy();
    spawned[0]!.stdout.write(ENOUGH_PCM);
    await blend;
    await sleep(20);
    assert.equal(inputEnded, true, 'otherwise the encoder waits forever');
  });
});

test('stopping during the blend leaves no decoder behind', async () => {
  await withSession(FILE, 'mp3', async (session, spawned, terminations) => {
    const blend = session.inlineCrossfade(NEXT, 5);
    spawned[0]!.stdout.write(ENOUGH_PCM);
    spawned[2]!.stdout.write(ENOUGH_PCM);
    await sleep(30);
    session.stop(true);
    assert.equal(await blend, false);
    await sleep(20);
    assert.deepEqual(spawned.map((proc) => proc.alive), [false, false, false]);
    assert.equal(terminations(), 1);
  });
});

test('an equalizer restart during the blend abandons it', async () => {
  await withSession(FILE, 'mp3', async (session, spawned) => {
    const blend = session.inlineCrossfade(NEXT, 5);
    await sleep(20);
    session.restartForEqualizer([0, 3, 0, 0, 0, 0, 0, 0, 0, 0], 12);
    assert.equal(await blend, false);
    await sleep(30);
    assert.deepEqual(spawned.map((proc) => proc.alive), [false, false, false, true, true]);
  });
});

test('a crossfade behind a live pipe is decoded into the format the encoder reads', async () => {
  const { source, stream } = livePipe('s24le');
  await withSession(source, 'mp3', async (session, spawned) => {
    spawned[0]!.stdin.resume();
    const blend = session.inlineCrossfade(NEXT, FADE_SEC);
    assert.ok(spawned[1]!.args.includes('s24le'), spawned[1]!.args.join(' '));
    stream.write(ENOUGH_PCM);
    spawned[1]!.stdout.write(ENOUGH_PCM);
    assert.equal(await blend, true);
  });
});

test('a producer failing during the blend does not raise an unhandled error', async () => {
  const { source, stream } = livePipe('s16le');
  await withSession(source, 'pcm', async (session, spawned) => {
    const blend = session.inlineCrossfade(NEXT, FADE_SEC);
    stream.write(Buffer.alloc(4096));
    spawned[0]!.stdout.write(ENOUGH_PCM);
    await sleep(10);
    stream.destroy(new Error('producer gone'));
    assert.equal(await blend, true);
  });
});

test('after a crossfade out of a passthrough new subscribers are still served', async () => {
  const { source, stream } = livePipe('s16le');
  await withSession(source, 'pcm', async (session, spawned, terminations) => {
    // Three bytes over a frame: the fade-out has to start with them.
    stream.write(Buffer.alloc(4099));
    await sleep(5);
    const blend = session.inlineCrossfade(NEXT, FADE_SEC);
    stream.write(ENOUGH_PCM);
    spawned[0]!.stdout.write(ENOUGH_PCM);
    assert.equal(await blend, true);
    const late = session.createSubscriber({ primeWithBuffer: false, label: 'late' });
    assert.ok(late);
    let bytes = 0;
    late!.on('data', (chunk: Buffer) => { bytes += chunk.length; });
    spawned[0]!.stdout.write(Buffer.alloc(4096));
    await sleep(20);
    assert.ok(bytes >= 4096);
    spawned[0]!.exitCode = 0;
    spawned[0]!.emit('exit', 0, null);
    spawned[0]!.stdout.end();
    await sleep(20);
    assert.equal(terminations(), 1, 'and the end of the track ends the session');
  });
});
