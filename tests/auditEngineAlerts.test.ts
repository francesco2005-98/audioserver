import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { rm } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from './testHarness';
import { probeAlertDurationSeconds, setDurationDecoderForTests } from '../src/application/alerts/alertClipDuration';
import { updateAlertFile } from '../src/application/alerts/alertFileManager';
import { FileAlertProvider } from '../src/application/alerts/fileAlertProvider';
import { GoogleTtsProvider } from '../src/application/alerts/googleTtsProvider';
import { storeTtsClip, ttsClipFilename } from '../src/application/alerts/ttsClipStore';
import { ArtworkService } from '../src/application/artwork/artworkService';
import { ZoneArtworkColorService } from '../src/application/artwork/zoneArtworkColorService';
import { WaveformService } from '../src/application/audio/waveformService';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

test('every alert name the API and the Loxone routes accept has a sound', async () => {
  const restore = setDurationDecoderForTests(async () => 1);
  try {
    const provider = new FileAlertProvider();
    const fire = await provider.resolve('fire');
    assert.equal(fire?.relativePath, 'firealarm.mp3');
    assert.equal(fire?.loop, true);
    assert.equal((await provider.resolve('alarmclock'))?.relativePath, 'buzzer.mp3');
    assert.equal(await provider.resolve('constructor'), undefined);
  } finally {
    restore();
  }
});

test('an upload that decodes to nothing does not replace the sound', async () => {
  await assert.rejects(updateAlertFile('bell', '===='), /missing-alert-data/);
  await assert.rejects(updateAlertFile('constructor', 'AAAA'), /unknown-alert-id/);
});

test('the duration probe reads the total that arrives after ffmpeg has exited', async () => {
  const childProcess = require('node:child_process') as typeof import('node:child_process');
  const previous = childProcess.spawn;
  const child = Object.assign(new EventEmitter(), { stderr: new PassThrough(), kill: () => true });
  childProcess.spawn = (() => {
    setImmediate(() => {
      child.emit('exit', 0, null);
      child.stderr.write('size=N/A time=00:00:03.48 bitrate=N/A');
      setImmediate(() => child.emit('close', 0, null));
    });
    return child;
  }) as never;
  try {
    assert.equal(await probeAlertDurationSeconds('/nowhere/bell.mp3'), 3.48);
  } finally {
    childProcess.spawn = previous;
  }
});

test('an empty clip is refused, and is not cached', async () => {
  const request = {
    prefix: 'tts-audit', extension: 'mp3', cacheKey: ['audit-engine'], text: 'x',
    probeDuration: async () => 1,
  };
  const file = path.resolve('public', 'alerts', 'cache', ttsClipFilename('tts-audit', 'mp3', ['audit-engine']));
  try {
    await assert.rejects(storeTtsClip({ ...request, produce: async () => Buffer.alloc(0) }));
    let produced = 0;
    const produce = async (): Promise<Buffer> => { produced += 1; return Buffer.from('audio'); };
    await storeTtsClip({ ...request, produce });
    await storeTtsClip({ ...request, produce });
    assert.equal(produced, 1);
  } finally {
    await rm(file, { force: true });
  }
});

test('the speech request gives up on a server that never answers', async () => {
  const previous = globalThis.fetch;
  let signal: AbortSignal | null | undefined;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    signal = init?.signal;
    throw new Error('offline');
  }) as never;
  try {
    assert.equal(await new GoogleTtsProvider().generate(`audit ${Date.now()}`, 'de'), undefined);
    assert.ok(signal);
  } finally {
    globalThis.fetch = previous;
  }
});

test('a silent cover server does not hold the url for good', async () => {
  const server = http.createServer(() => { /* accepts, never answers */ });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const timeout = AbortSignal.timeout;
  AbortSignal.timeout = () => timeout.call(AbortSignal, 30);
  try {
    const port = (server.address() as { port: number }).port;
    const answer = await Promise.race([
      new ArtworkService().getPalette(`http://127.0.0.1:${port}/cover.jpg`),
      sleep(1000).then(() => 'still waiting'),
    ]);
    assert.equal(answer, null);
  } finally {
    AbortSignal.timeout = timeout;
    server.closeAllConnections();
    server.close();
  }
});

test('a cover url that cannot be requested yields no palette', async () => {
  assert.equal(await new ArtworkService().getPalette('http://host:99999/cover.jpg'), null);
  const patches: unknown[] = [];
  const service = new ZoneArtworkColorService({
    getPalette: async () => { throw new Error('unreadable'); },
    applyPatch: (_zoneId, patch) => { patches.push(patch); },
  });
  service.onStatePatch(1, { coverurl: 'http://host/cover.jpg' });
  await sleep(5);
  assert.deepEqual(patches, [{ artworkColors: null }]);
});

test('a stored waveform is checked against the file, and a failing store is not an unhandled rejection', async () => {
  let lookups = 0;
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    const service = new WaveformService({
      getWaveform: () => {
        lookups += 1;
        if (lookups > 1) throw new Error('database is closed');
        return { buckets: new Uint8Array([1]), durationMs: 1 };
      },
      upsertWaveform: () => {},
    });
    assert.deepEqual(service.get('library://local/audit-missing.flac')?.buckets, [1]);
    await sleep(30);
    assert.equal(lookups, 2);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});
