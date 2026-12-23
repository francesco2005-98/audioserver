import net from 'node:net';
import { PassThrough } from 'node:stream';
import { createLogger } from '@/shared/logging/logger';
import type { LineInIngestRegistry } from '@/adapters/inputs/linein/lineInIngestRegistry';
import { LINEIN_INGEST_HIGH_WATER_MARK } from '@/domain/config/lineIn';

const DEFAULT_TCP_PORT = 7080;
const MAX_ID_BYTES = 256;
const ID_TIMEOUT_MS = 2000;
/** When to ask a silent sender whether it is still there; one that lost power never says so. */
const KEEPALIVE_DELAY_MS = 30_000;
/** 16-bit stereo, which is what arrives here: this protocol has no way to say anything else. */
const FRAME_BYTES = 4;
/** About two seconds at 48 kHz: enough to ride out a stall, not enough to be heard as a delay. */
const MAX_BACKLOG_BYTES = 384 * 1024;

export class LineInIngestTcp {
  private readonly log = createLogger('Http', 'LineInIngestTcp');
  private server?: net.Server;
  private readonly sockets = new Set<net.Socket>();

  constructor(private readonly registry: LineInIngestRegistry) {}

  public async start(): Promise<void> {
    if (this.server) {
      return;
    }
    const port = this.resolvePort();
    const host = this.resolveHost();
    const server = net.createServer((socket) => {
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
      socket.setKeepAlive(true, KEEPALIVE_DELAY_MS);
      this.handleConnection(socket);
    });
    this.server = server;
    try {
      await new Promise<void>((resolve, reject) => {
        server
          .listen(port, host, () => {
            this.log.info('line-in ingest tcp listening', { host, port });
            resolve();
          })
          .on('error', reject);
      });
    } catch (error) {
      // Left standing, this would make the next start() believe it is already listening.
      this.server = undefined;
      throw error;
    }
  }

  public async stop(): Promise<void> {
    if (!this.server) {
      return;
    }
    const server = this.server;
    this.server = undefined;
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    // close() waits for every connection to end, and a line-in never ends by itself.
    this.sockets.forEach((socket) => socket.destroy());
    await closed;
  }

  private handleConnection(socket: net.Socket): void {
    const defaultId = this.resolveDefaultId();
    if (defaultId) {
      this.pipeSocket(socket, defaultId, Buffer.alloc(0));
      return;
    }

    let buffer = Buffer.alloc(0);
    let resolved = false;
    const timeout = setTimeout(() => {
      if (!resolved) {
        socket.destroy();
      }
    }, ID_TIMEOUT_MS);

    // A probe that hangs up again is not a reason to keep a timer.
    socket.on('close', () => clearTimeout(timeout));

    const onIdData = (chunk: Buffer | string): void => {
      const data = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      buffer = Buffer.concat([buffer, data]);
      const newline = buffer.indexOf(0x0a);
      // Only the id is bounded: a sender that starts straight away has audio in the same packet.
      if (newline > MAX_ID_BYTES || (newline === -1 && buffer.length > MAX_ID_BYTES)) {
        socket.destroy();
        return;
      }
      if (newline === -1) {
        return;
      }
      const idRaw = buffer.slice(0, newline).toString('utf8').trim();
      const inputId = normalizeLineInInputId(idRaw);
      const remainder = buffer.slice(newline + 1);
      resolved = true;
      clearTimeout(timeout);
      socket.off('data', onIdData);
      if (!inputId) {
        socket.destroy();
        return;
      }
      this.pipeSocket(socket, inputId, remainder);
    };
    socket.on('data', onIdData);

    socket.on('error', (error) => {
      const message = error instanceof Error ? error.message : String(error);
      this.log.warn('line-in ingest tcp socket error', { message });
    });
  }

  private pipeSocket(socket: net.Socket, inputId: string, initial: Buffer): void {
    const source = new PassThrough({ highWaterMark: LINEIN_INGEST_HIGH_WATER_MARK });
    this.registry.start(inputId, source);
    this.log.info('line-in ingest tcp connected', { inputId });

    // A live input nobody reads has to lose audio, not store it: this backlog used to grow for as
    // long as the turntable was on. Lost in whole frames, or every sample after the gap is noise.
    let dropped = 0;
    const push = (data: Buffer): void => {
      if (source.writableLength + data.length > MAX_BACKLOG_BYTES) {
        dropped += data.length;
        return;
      }
      const skip = Math.min(data.length, (FRAME_BYTES - (dropped % FRAME_BYTES)) % FRAME_BYTES);
      dropped = skip === data.length ? dropped + skip : 0;
      if (skip < data.length) {
        source.write(data.subarray(skip));
      }
    };

    if (initial.length) {
      push(initial);
    }

    socket.on('data', (chunk) => {
      if (!chunk?.length) return;
      push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });

    socket.on('close', () => {
      source.end();
      this.log.info('line-in ingest tcp ended', { inputId });
    });

    socket.on('error', (error) => {
      const message = error instanceof Error ? error.message : String(error);
      this.log.warn('line-in ingest tcp error', { inputId, message });
      source.end();
    });
  }

  private resolvePort(): number {
    return DEFAULT_TCP_PORT;
  }

  private resolveHost(): string {
    return '0.0.0.0';
  }

  private resolveDefaultId(): string | null {
    return null;
  }
}

function normalizeLineInInputId(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  return trimmed;
}
