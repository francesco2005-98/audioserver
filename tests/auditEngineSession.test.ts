import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from './testHarness';
import { zoneSessionKey } from '../src/ports/types/SessionKey';
import { AudioSession, type OutputProfile, type PlaybackSource } from '../src/engine/audioSession';
import { AudioStreamEngine } from '../src/engine/audioStreamEngine';
import { FirstChunkBarrier } from '../src/engine/firstChunkBarrier';
import { SubscriberFanout } from '../src/engine/subscriberFanout';
import { FfmpegArgBuilder } from '../src/engine/ffmpegArgs';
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
const FILE: PlaybackSource = { kind: 'file', path: '/music/a.flac' };
const KEY = zoneSessionKey(1);

/** An ffmpeg whose exit and output the test decides. Reports its exit the way Node does. */
class FakeFfmpeg extends EventEmitter {
  public readonly pid = 4242;
  public exitCode: number | null = null;
  public signalCode: string | null = null;
  public readonly stdin = new PassThrough();
  public readonly stdout = new PassThrough();
  public readonly stderr = new PassThrough();
  public readonly signals: string[] = [];

  constructor(public readonly args: string[]) {
    super();
  }

  public get alive(): boolean {
    return this.exitCode === null && this.signalCode === null;
  }

  public kill(signal: string): boolean {
    this.signals.push(signal);
    if (this.alive) {
      this.signalCode = signal;
      setImmediate(() => this.emit('exit', null, signal));
    }
    return true;
  }

  public exit(code: number): void {
    this.exitCode = code;
    this.emit('exit', code, null);
  }
}

async function withFfmpeg(run: (spawned: FakeFfmpeg[]) => Promise<void>): Promise<void> {
  const previous = childProcess.spawn;
  const spawned: FakeFfmpeg[] = [];
  childProcess.spawn = ((_command: string, args: string[]) => {
    const proc = new FakeFfmpeg(args);
    spawned.push(proc);
    return proc;
  }) as never;
  try {
    await run(spawned);
  } finally {
    childProcess.spawn = previous;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function makeSession(
  source: PlaybackSource,
  profile: OutputProfile,
  crossfade: boolean,
  onTerminated: () => void = () => {},
  output: AudioOutputSettings = OUTPUT,
): AudioSession {
  return new AudioSession(KEY, source, profile, onTerminated, output, null, crossfade);
}

test('a session stopped during its restart backoff does not come back', async () => {
  await withFfmpeg(async (spawned) => {
    const session = makeSession({ kind: 'pipe', path: '/run/fifo' } as PlaybackSource, 'mp3', false);
    session.start();
    spawned[0]!.exit(1);
    session.stop(true);
    await sleep(250);
    assert.equal(spawned.length, 1, 'the queued restart must find the session ended');
  });
});

test('an encoder that dies takes its decoder with it', async () => {
  await withFfmpeg(async (spawned) => {
    let terminated = 0;
    const session = makeSession(FILE, 'mp3', true, () => { terminated += 1; });
    session.start();
    const [decoder, encoder] = spawned;
    encoder!.exit(1);
    await sleep(20);
    assert.equal(terminated, 1);
    assert.equal(decoder!.alive, false, 'nobody reads the decoder any more');
  });
});

test('the output still in the pipe when ffmpeg exits reaches the subscriber', async () => {
  await withFfmpeg(async (spawned) => {
    let terminated = 0;
    const session = makeSession(FILE, 'mp3', false, () => { terminated += 1; });
    session.start();
    const subscriber = session.createSubscriber({ primeWithBuffer: false })!;
    let bytes = 0;
    subscriber.on('data', (chunk: Buffer) => { bytes += chunk.length; });
    const proc = spawned[0]!;
    proc.stdout.write(Buffer.alloc(1000));
    await sleep(5);
    proc.exit(0);
    assert.equal(terminated, 0, 'exit is not the end of the output');
    proc.stdout.end(Buffer.alloc(500));
    await sleep(5);
    proc.emit('close', 0, null);
    await sleep(5);
    assert.equal(bytes, 1500);
    assert.equal(terminated, 1);
  });
});

test('stopping while the last output drains ends the session at once', async () => {
  await withFfmpeg(async (spawned) => {
    let terminated = 0;
    const session = makeSession(FILE, 'mp3', false, () => { terminated += 1; });
    session.start();
    spawned[0]!.exit(0);
    assert.equal(terminated, 0);
    session.stop(true);
    assert.equal(terminated, 1, 'no further exit will come to do it');
  });
});

test('the decoder ends the encoder only after its last output has passed', async () => {
  await withFfmpeg(async (spawned) => {
    const session = makeSession(FILE, 'mp3', true);
    session.start();
    const [decoder, encoder] = spawned;
    let received = 0;
    let ended = false;
    encoder!.stdin.on('data', (chunk: Buffer) => { received += chunk.length; });
    encoder!.stdin.on('end', () => { ended = true; });
    decoder!.exit(0);
    await sleep(5);
    assert.equal(ended, false);
    decoder!.stdout.end(Buffer.alloc(4096));
    await sleep(20);
    assert.equal(received, 4096, 'the tail is not a write after end');
    assert.equal(ended, true);
    session.stop(true);
  });
});

test('a 24-bit prebuffer starts on a frame boundary', async () => {
  const session = makeSession(FILE, 'pcm', false, () => {}, {
    ...OUTPUT, pcmBitDepth: 24, prebufferBytes: 8192,
  });
  assert.equal(session.buffer.capacity % 6, 0);
});

test('files and urls do not have their opening thrown away by nobuffer', () => {
  for (const source of [FILE, { kind: 'url', url: 'http://host/a.mp3' } as PlaybackSource]) {
    const args = new FfmpegArgBuilder(source, 'mp3', OUTPUT, false, undefined, undefined);
    assert.ok(!args.buildInputArgs().includes('nobuffer'));
    assert.ok(!args.buildPcmDecoderArgs().includes('nobuffer'));
  }
});

test('a stop during a pending handoff also stops the session that was playing on', async () => {
  await withFfmpeg(async (spawned) => {
    const engine = new AudioStreamEngine(() => false);
    engine.start(KEY, FILE, ['pcm']);
    spawned[0]!.stdout.write(Buffer.alloc(4096));
    await sleep(5);
    engine.startWithHandoff(KEY, { kind: 'file', path: '/music/b.flac' }, ['pcm'], undefined, { timeoutMs: 200 });
    engine.stop(KEY);
    await sleep(250);
    assert.deepEqual(spawned.map((proc) => proc.alive), [false, false]);
    assert.equal(engine.hasSession(KEY), false);
  });
});

test('a replacement that dies before delivering leaves the playing session in charge', async () => {
  await withFfmpeg(async (spawned) => {
    const engine = new AudioStreamEngine(() => false);
    let terminated = 0;
    engine.setSessionTerminationHandler(() => { terminated += 1; });
    engine.start(KEY, FILE, ['pcm']);
    spawned[0]!.stdout.write(Buffer.alloc(4096));
    await sleep(5);
    engine.startWithHandoff(KEY, { kind: 'file', path: '/music/b.flac' }, ['pcm'], undefined, { timeoutMs: 200 });
    spawned[1]!.exit(1);
    await sleep(20);
    assert.equal(terminated, 0, 'the zone is still playing');
    assert.equal(engine.hasSession(KEY), true);
    engine.stop(KEY);
    await sleep(20);
    assert.equal(spawned[0]!.alive, false, 'and it can still be stopped');
  });
});

test('waiters carried over a restart are answered when the session stops instead', async () => {
  const barrier = new FirstChunkBarrier();
  barrier.arm();
  const waiting = barrier.wait(5_000);
  barrier.chainRestart();
  barrier.abort();
  const answer = await Promise.race([waiting, sleep(100).then(() => 'still waiting')]);
  assert.equal(answer, false);
});

test('a fanout that evicts its last subscriber stops the producer and forgets the label', () => {
  let paused = 0;
  const fanout = new SubscriberFanout(
    { pause: () => { paused += 1; }, resume: () => {} },
    { debug: () => {}, warn: () => {}, info: () => {}, spam: () => {} } as never,
    1024,
  );
  const stream = fanout.attach({
    zoneId: KEY, profile: 'mp3', primeWithBuffer: false, label: 'slow', codecHeader: null,
    pcmFrameRate: null, sessionBufferedBytes: 0,
  } as never);
  stream!.on('error', () => {});
  stream!.end();
  fanout.write(Buffer.alloc(16));
  assert.equal(fanout.size, 0);
  assert.deepEqual(fanout.labels(), []);
  assert.ok(paused > 0);
});
