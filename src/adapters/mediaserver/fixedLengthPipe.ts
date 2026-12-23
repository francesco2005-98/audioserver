import type { ServerResponse } from 'node:http';

/**
 * Pipe the live transcode into a response that advertised a fixed Content-Length
 * for the audio portion. The encoder's real byte count rarely equals the
 * estimate, so we truncate any overshoot and zero-pad a short tail (trailing
 * zeros after the last MP3 frame are ignored by decoders) to end at exactly the
 * advertised length. Backpressure is honoured so the engine paces to the client.
 */
export function pipeWithContentLength(
  res: ServerResponse,
  subscriber: NodeJS.ReadableStream & { destroy?: (error?: Error) => void; pause?: () => void; resume?: () => void },
  audioLength: number,
): void {
  let written = 0;
  let finished = false;
  const MAX_PAD_BYTES = 2 * 1024 * 1024;

  const finish = () => {
    if (finished) {
      return;
    }
    finished = true;
    subscriber.off?.('data', onData);
    if (res.writableEnded || res.destroyed || !res.writable) {
      return;
    }
    const remaining = audioLength - written;
    try {
      if (remaining > 0 && remaining <= MAX_PAD_BYTES) {
        res.end(Buffer.alloc(remaining));
      } else {
        res.end();
      }
    } catch {
      /* socket gone */
    }
  };

  const onData = (chunk: Buffer) => {
    if (finished) {
      return;
    }
    const remaining = audioLength - written;
    if (remaining <= 0) {
      subscriber.destroy?.();
      finish();
      return;
    }
    const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
    written += slice.length;
    const ok = res.write(slice);
    if (written >= audioLength) {
      subscriber.destroy?.();
      finish();
      return;
    }
    if (!ok) {
      subscriber.pause?.();
    }
  };

  res.on('drain', () => {
    if (!finished) {
      subscriber.resume?.();
    }
  });
  subscriber.on('data', onData);
  subscriber.on('end', finish);
  subscriber.on('close', finish);
}
