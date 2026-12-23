import net from 'node:net';
import { createLogger } from '@/shared/logging/logger';
import type { SnapcastCore } from '@/adapters/outputs/snapcast/snapcastCore';

const DEFAULT_TCP_PORT = 1704;

export class SnapcastTcpServer {
  private readonly log = createLogger('Http', 'SnapcastTcp');
  private server?: net.Server;
  private port: number | null = null;
  private readonly sockets = new Set<net.Socket>();

  constructor(private readonly core: SnapcastCore) {}

  public async start(): Promise<void> {
    if (this.server) {
      return;
    }
    const port = this.resolvePort();
    const host = this.resolveHost();
    const server = net.createServer((socket) => {
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
      this.core.handleTcpConnection(socket);
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server
        .listen(port, host, () => {
          this.log.info('snapcast tcp listening', { host, port });
          this.port = port;
          resolve();
        })
        .on('error', (error) => {
          // A server that never listened must not count as started, or a later start is skipped.
          if (this.port === null && this.server === server) this.server = undefined;
          reject(error);
        });
    });
  }

  public async stop(): Promise<void> {
    if (!this.server) {
      return;
    }
    const server = this.server;
    this.server = undefined;
    this.port = null;
    // `close` waits for every open connection, and a snapclient stays connected for good.
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    for (const socket of this.sockets) {
      socket.destroy();
    }
    await closed;
  }

  public getAdvertisePort(): number | null {
    return this.port;
  }

  private resolvePort(): number {
    return DEFAULT_TCP_PORT;
  }

  private resolveHost(): string {
    return '0.0.0.0';
  }
}
