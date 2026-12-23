import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { PassThrough } from 'node:stream';
import {
  blendPcmStreams,
  processStdoutChunkSource,
  streamChunkSource,
  type PcmChunkSource,
} from '@/engine/pcmCrossfade';
import type { AudioOutputSettings } from '@/engine/audioFormat';
import type { AudioSession, PlaybackSource } from '@/engine/audioSession';
import { hasExited, terminateDecoderProcess } from '@/engine/twoStagePipeline';

export type FadeInSource =
  | { kind: 'file'; path: string }
  | { kind: 'url'; url: string; headers?: Record<string, string>; decryptionKey?: string }
  | { kind: 'pipe'; stream: NodeJS.ReadableStream; sampleRate: number; channels: number };

/** The incoming track while it is being blended in: a decoder of ours, or a live producer's stream. */
interface FadeInFeed {
  source: PcmChunkSource;
  decoder?: ChildProcessWithoutNullStreams;
  stream?: NodeJS.ReadableStream;
  /** The blend is over and this is the playing track now: describe the session from it. */
  adopt(): void;
  /** The blend was abandoned: leave nothing of ours running. */
  discard(): void;
}

/**
 * Orchestrates inline PCM crossfade for the three live pipeline topologies:
 *   1. Two-stage decoder (file/URL): swap decoderProc, replace pcmPipe, encoder stays.
 *   2. Pipe-with-ffmpeg (a live producer through the encoder): swap upstream pipe source,
 *      replace pcmPipe, encoder stays.
 *   3. Direct passthrough (Spotify pcm, no encoder): blend straight to subscribers,
 *      then wire a pseudo-two-stage pipeline so the next crossfade has somewhere to go.
 *
 * The blend loop itself is in pcmCrossfade.ts; this class wires the per-topology
 * source/dest plumbing around it.
 *
 * A blend lasts seconds, and the session can be stopped, crash or be respawned for an equalizer change
 * in the meantime. Each topology therefore checks on the way out that the pipeline it started on is
 * still the one running, and otherwise takes the incoming decoder down instead of wiring it into a
 * session nobody owns any more.
 */
export class Crossfader {
  constructor(private readonly session: AudioSession) {}

  public async inlineCrossfade(fadeIn: FadeInSource, durationSec: number): Promise<boolean> {
    const s = this.session;
    if (s.ending || s.crossfadeActive) return false;
    const bus = s.busSettings;
    if (!bus) return false;
    if (
      fadeIn.kind === 'pipe' &&
      (bus.pcmBitDepth !== 16 ||
        fadeIn.sampleRate !== bus.sampleRate ||
        fadeIn.channels !== bus.channels)
    ) {
      // A live stream is blended as it comes; one in another format would come out as noise.
      return false;
    }
    const activePipe = s.pipeSource.current();
    if (s.directPipeMode && activePipe) {
      return this.crossfadeFromDirectPipe(activePipe, fadeIn, durationSec, bus);
    }
    const { pcmPipe, encoderInput, decoder } = s.pipeline;
    // An input that has been ended takes no more audio: the track ran out before the fade began.
    if (!pcmPipe || !encoderInput || encoderInput.writableEnded || encoderInput.destroyed) return false;
    if (activePipe && !decoder) {
      return this.crossfadeFromPipeFFmpeg(activePipe, pcmPipe, encoderInput, fadeIn, durationSec, bus);
    }
    if (!decoder || hasExited(decoder)) return false;
    if (fadeIn.kind === 'pipe') return false; // pipe fade-in requires pipe fade-out path
    return this.crossfadeFromTwoStageDecoder(decoder, pcmPipe, encoderInput, fadeIn, durationSec, bus);
  }

  /**
   * PCM crossfade for sources using the two-stage pipeline (decoder ffmpeg →
   * pcmPipe → encoderInput → encoder ffmpeg). The running decoder continues
   * naturally; a new decoder is spawned for the fade-in source. Both PCM
   * streams are blended frame-by-frame and written directly to encoderInput
   * (which stays connected to the encoder FFmpeg throughout).
   */
  private async crossfadeFromTwoStageDecoder(
    oldDecoder: ChildProcessWithoutNullStreams,
    pcmPipe: PassThrough,
    encoderInput: PassThrough,
    fadeIn: Exclude<FadeInSource, { kind: 'pipe' }>,
    durationSec: number,
    bus: AudioOutputSettings,
  ): Promise<boolean> {
    const feed = this.openFeed(fadeIn, bus);

    // Old PCM arrives on pcmPipe but the *end* signal must come from the decoder's
    // process exit (decoder→pcmPipe uses { end: false }, so pcmPipe never emits 'end').
    const oldSource = processStdoutChunkSource(oldDecoder, pcmPipe);
    const newRem = await this.blend(oldSource, feed, durationSec, bus, {
      prepare: () => {
        // Keep decoder→pcmPipe intact (avoids OS-pipe stall from unpipe+resume).
        // Only disconnect pcmPipe→encoderInput so we can write blended PCM directly.
        pcmPipe.unpipe(encoderInput);
        // Explicitly resume the backpressure chain: unpiping from encoderInput may have
        // left pcmPipe and decoder.stdout in a paused state.
        pcmPipe.resume();
        oldDecoder.stdout.resume();
      },
      write: (chunk) => encoderInput.write(chunk),
    });
    if (!newRem) return false;

    if (newRem.length) encoderInput.write(newRem);
    // Replaces pcmPipe first, so the old decoder's exit no longer reaches encoderInput.
    this.attachFeed(feed, encoderInput);
    terminateDecoderProcess(oldDecoder);
    this.finish(feed, fadeIn);
    return true;
  }

  /**
   * PCM crossfade for pipe sources in FFmpeg mode (pipeSource → pcmPipe →
   * encoderInput → FFmpeg). Supports file/URL (spawns a decoder) and pipe
   * (uses stream directly) as fade-in.
   */
  private async crossfadeFromPipeFFmpeg(
    oldStream: NodeJS.ReadableStream,
    pcmPipe: PassThrough,
    encoderInput: PassThrough,
    fadeIn: FadeInSource,
    durationSec: number,
    bus: AudioOutputSettings,
  ): Promise<boolean> {
    const s = this.session;
    const feed = this.openFeed(fadeIn, bus);

    // Read off the producer's own stream rather than pcmPipe: only the former says when it is over.
    const newRem = await this.blend(streamChunkSource(oldStream), feed, durationSec, bus, {
      prepare: () => {
        pcmPipe.unpipe(encoderInput);
        pcmPipe.resume();
      },
      write: (chunk) => encoderInput.write(chunk),
    });
    if (!newRem) return false;

    s.pipeSource.detach(pcmPipe);
    if (newRem.length) encoderInput.write(newRem);
    this.attachFeed(feed, encoderInput);
    this.finish(feed, fadeIn);
    return true;
  }

  /**
   * PCM crossfade for pipe sources in direct-passthrough mode (profile=pcm,
   * no FFmpeg). Blended PCM is written directly to subscribers. Afterwards a
   * pseudo-two-stage pipeline is wired so future crossfades on the new track
   * work normally.
   */
  private async crossfadeFromDirectPipe(
    oldStream: NodeJS.ReadableStream,
    fadeIn: FadeInSource,
    durationSec: number,
    bus: AudioOutputSettings,
  ): Promise<boolean> {
    const s = this.session;
    const feed = this.openFeed(fadeIn, bus);
    const collector = streamChunkSource(oldStream);
    const newRem = await this.blend(
      {
        ...collector,
        attach: (chunks) => {
          // The bytes held back for alignment are the start of the next frame; without them every
          // sample of the fade-out would be read across a boundary.
          const held = s.pcmAligner?.takeRemainder();
          if (held) chunks.push(held);
          collector.attach(chunks);
        },
      },
      feed,
      durationSec,
      bus,
      {
        prepare: () => {
          // Strip the session-level data listener so the old stream goes silent for the
          // session; the blend has its own collector on it.
          s.pipeSource.detach();
          oldStream.resume();
        },
        write: (chunk) => s.emitOutputChunk(chunk),
      },
    );
    if (!newRem) return false;

    s.directPipeMode = false;
    if (newRem.length) s.emitOutputChunk(newRem);

    // Wire a pseudo-two-stage pipeline so future inlineCrossfade calls work on the new track.
    const encoderInput = new PassThrough();
    // Nothing else marks this topology as running: subscribers attach, and get their backpressure
    // honoured, through it.
    s.outputReadable = encoderInput;
    encoderInput.on('data', (chunk: Buffer) => {
      if (s.outputReadable === encoderInput) s.emitOutputChunk(chunk);
    });
    encoderInput.on('end', () => {
      if (s.outputReadable === encoderInput) s.handleProducerEnded();
    });
    this.attachFeed(feed, encoderInput);
    this.finish(feed, fadeIn);
    return true;
  }

  /**
   * Run the blend. Returns what the incoming track had delivered beyond it, or null when the session's
   * pipeline went away in the meantime — in which case the incoming feed is already torn down.
   */
  private async blend(
    oldSource: PcmChunkSource,
    feed: FadeInFeed,
    durationSec: number,
    bus: AudioOutputSettings,
    wiring: { prepare: () => void; write: (chunk: Buffer) => void },
  ): Promise<Buffer | null> {
    const s = this.session;
    const totalFrames = Math.round(durationSec * bus.sampleRate);
    const generation = s.generation;
    const isAborted = (): boolean => s.ending || s.generation !== generation;

    s.crossfadeActive = true;
    s.log.info('PCM crossfade blend starting', { zoneId: s.zoneId, durationSec, totalFrames });
    // If the encoder's stdout was paused (subscriber count dropped to 0 mid-song),
    // resume it now so the blend loop can write PCM without hitting backpressure.
    if (s.stdoutPaused) s.resumeStdout();
    wiring.prepare();

    const { framesProcessed, newRem } = await blendPcmStreams(oldSource, feed.source, {
      channels: bus.channels,
      bytesPerSample: bus.pcmBitDepth / 8,
      totalFrames,
      isAborted,
      onBlendedFrame: wiring.write,
      log: s.log,
      logContext: { zoneId: s.zoneId },
    });

    if (isAborted()) {
      // `crossfadeActive` was cleared by the cleanup, and may be a later run's by now.
      feed.discard();
      s.log.info('PCM crossfade abandoned; session changed during the blend', {
        zoneId: s.zoneId, framesProcessed, totalFrames,
      });
      return null;
    }
    s.crossfadeActive = false;
    s.log.info('PCM crossfade blend complete', {
      zoneId: s.zoneId, framesProcessed, totalFrames, durationSec,
    });
    return newRem;
  }

  private openFeed(fadeIn: FadeInSource, bus: AudioOutputSettings): FadeInFeed {
    const s = this.session;
    if (fadeIn.kind === 'pipe') {
      return {
        source: streamChunkSource(fadeIn.stream),
        stream: fadeIn.stream,
        adopt: () => undefined,
        discard: () => undefined,
      };
    }

    const decoder = spawn(s.ffmpegPath, s.args.buildPcmDecoderArgsForSource(fadeIn, bus), {
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams;
    // Until the blend is over the banner describes a track that is not the playing one yet.
    let pendingBanner: string[] | null = [];
    decoder.stderr?.on('data', (c: Buffer) => {
      const message = c.toString().trim();
      if (!message) return;
      s.log.debug('new decoder stderr', { zoneId: s.zoneId, message });
      if (pendingBanner) pendingBanner.push(message);
      else if (s.pipeline.decoder === decoder) s.observeBanner(message);
    });
    let failed = false;
    decoder.on('error', (err: NodeJS.ErrnoException) => {
      failed = true;
      s.log.warn('new decoder error', { zoneId: s.zoneId, message: err.message });
    });
    decoder.on('exit', (code, signal) => {
      s.log.debug('new decoder exited', { zoneId: s.zoneId, code, signal });
    });
    const stdoutSource = processStdoutChunkSource(decoder);
    return {
      source: { ...stdoutSource, isEnded: () => failed || stdoutSource.isEnded() },
      decoder,
      adopt: () => {
        const banner = pendingBanner ?? [];
        pendingBanner = null;
        banner.forEach((message) => s.observeBanner(message));
      },
      discard: () => {
        pendingBanner = null;
        terminateDecoderProcess(decoder);
      },
    };
  }

  /** Make the incoming track the one feeding `encoderInput`. */
  private attachFeed(feed: FadeInFeed, encoderInput: PassThrough): void {
    const s = this.session;
    if (feed.decoder) {
      s.pipeline.attachDecoder(feed.decoder, encoderInput, () => s.crossfadeActive);
      return;
    }
    const stream = feed.stream!;
    const pcmPipe = new PassThrough();
    s.pipeline.decoder = undefined;
    s.pipeline.pcmPipe = pcmPipe;
    s.pipeline.encoderInput = encoderInput;
    s.pipeSource.adopt(stream);
    stream.pipe(pcmPipe, { end: false });
    pcmPipe.pipe(encoderInput, { end: false });
    const endInput = (): void => {
      if (!s.crossfadeActive && !s.ending) encoderInput.end();
    };
    s.pipeSource.onEndOrClose(endInput);
    s.pipeSource.onError((err: unknown) => {
      s.log.warn('crossfade pipe stream error', {
        zoneId: s.zoneId,
        message: err instanceof Error ? err.message : String(err),
      });
      endInput();
    });
    if (feed.source.isEnded()) endInput();
  }

  private finish(feed: FadeInFeed, fadeIn: FadeInSource): void {
    this.session.adoptSource(toPlaybackSource(fadeIn));
    feed.adopt();
  }
}

function toPlaybackSource(fadeIn: FadeInSource): PlaybackSource {
  if (fadeIn.kind === 'pipe') {
    return {
      kind: 'pipe',
      path: 'crossfade',
      stream: fadeIn.stream,
      format: 's16le',
      sampleRate: fadeIn.sampleRate,
      channels: fadeIn.channels,
    } as PlaybackSource;
  }
  return fadeIn;
}
