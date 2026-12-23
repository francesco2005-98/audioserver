import WebSocket from 'ws';
import { createLogger } from '@/shared/logging/logger';
import { bestEffort } from '@/shared/bestEffort';

type EventCallback = (evt: Record<string, unknown>) => void;

interface PendingEntry {
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
  accumulate?: boolean;
  buffer?: unknown[];
}

/** How long a host that accepts the TCP connection may take to become a websocket. */
const HANDSHAKE_TIMEOUT_MS = 10_000;
const RPC_TIMEOUT_MS = 15_000;

/**
 * Minimal websocket RPC client for Music Assistant.
 */
export class MusicAssistantClient {
  private readonly log = createLogger('Content', 'MusicAssistantClient');
  private ws?: WebSocket;
  /** The newest socket, from the moment it is dialled; `ws` only follows once it is open. */
  private socket?: WebSocket;
  /** Set by {@link cleanup}: nothing may dial again after the last user let go. */
  private closed = false;
  private connecting = false;
  private authenticated = false;
  private authInFlight: Promise<void> | null = null;
  private connectPromise: Promise<void> | null = null;
  private pending = new Map<string, PendingEntry>();
  private nextMsgId = 0;
  private reconnectTimer?: NodeJS.Timeout;
  private heartbeatTimer?: NodeJS.Timeout;
  private lastPong = Date.now();
  private eventHandlers = new Set<EventCallback>();
  private reconnectAttempts = 0;
  private nextLogAt = 0;

  constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly authToken?: string,
  ) {}

  public async connect(): Promise<void> {
    if (this.closed) {
      throw new Error('music assistant client closed');
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      return;
    }
    if (this.connecting && this.connectPromise) {
      await this.connectPromise;
      return;
    }
    if (this.connecting) return;
    this.connecting = true;

    const url = `ws://${this.host}:${this.port}/ws`;
    this.connectPromise = new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url, { handshakeTimeout: HANDSHAKE_TIMEOUT_MS });
      this.socket = ws;
      let resolved = false;

      ws.on('open', () => {
        this.ws = ws;
        this.connecting = false;
        this.authenticated = false;
        resolved = true;
        this.log.info('music assistant socket connected', { url });
        this.lastPong = Date.now();
        ws.on('pong', () => (this.lastPong = Date.now()));
        this.heartbeatTimer = setInterval(() => {
          if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
          try {
            if (Date.now() - this.lastPong > 30000) {
              this.log.warn('music assistant heartbeat lost, reconnecting', { url });
              this.forceReconnect();
              return;
            }
            ws.ping();
          } catch {
            /* ignore */
          }
        }, 10000);
        // Authenticate if token is provided and wait before resolving.
        if (this.authToken) {
          const auth = this.authenticate().catch((err) => {
            this.log.warn('music assistant auth failed', { message: err instanceof Error ? err.message : String(err) });
            throw err;
          });
          this.authInFlight = auth;
          auth
            .then(() => {
              // Only now is the connection good: counting the bare open as success kept a
              // rejected token redialling at the shortest delay forever.
              this.reconnectAttempts = 0;
              resolve();
            })
            .catch((err) => {
              try {
                ws.terminate();
              } catch {
                /* ignore */
              }
              this.connecting = false;
              reject(err);
            })
            .finally(() => {
              if (this.authInFlight === auth) this.authInFlight = null;
            });
        } else {
          this.reconnectAttempts = 0;
          resolve();
        }
      });

      ws.on('message', (buf) => this.handleMessage(buf));
      ws.on('close', () => {
        if (!resolved) reject(new Error('socket closed'));
        // Let go on purpose, or already replaced: not an outage to recover from.
        if (this.closed || this.socket !== ws) return;
        this.logConnectionIssue('music assistant socket closed', url, 'warn');
        this.teardown();
        this.scheduleReconnect();
      });
      ws.on('error', (err) => {
        if (!this.closed && this.socket === ws) {
          this.logConnectionIssue('music assistant socket error', url, 'error', String(err));
          this.connecting = false;
        }
        if (!resolved) reject(err);
      });
    });
    try {
      await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  public cleanup(): void {
    this.closed = true;
    this.teardown();
    try {
      this.socket?.terminate();
    } catch {
      /* ignore */
    }
    this.ws = undefined;
    this.socket = undefined;
    this.authenticated = false;
    this.authInFlight = null;
    this.connectPromise = null;
  }

  public onEvent(cb: EventCallback): () => void {
    this.eventHandlers.add(cb);
    return () => this.eventHandlers.delete(cb);
  }

  /**
   * @param timeoutMs how long the answer may take, for the few commands MA only answers once
   *   the thing itself is over.
   */
  public async rpc(
    command: string,
    args?: Record<string, unknown>,
    timeoutMs = RPC_TIMEOUT_MS,
  ): Promise<unknown> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      await this.connect();
    }
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('music assistant socket not connected');
    }

    if (this.authToken && !this.authenticated && command !== 'auth' && command !== 'auth/login') {
      const auth = this.authInFlight ?? this.authenticate();
      this.authInFlight = auth;
      await auth.catch((err) => {
        this.log.warn('music assistant auth before rpc failed', { command, message: err instanceof Error ? err.message : String(err) });
      });
      if (this.authInFlight === auth) this.authInFlight = null;
    }

    const messageId = ++this.nextMsgId;
    const payload: Record<string, unknown> = { command, message_id: messageId };
    if (args && Object.keys(args).length > 0) {
      payload.args = args;
    }

    return new Promise((resolve, reject) => {
      const key = String(messageId);
      const timeout = setTimeout(() => {
        this.pending.delete(key);
        reject(new Error(`RPC timeout for ${command}`));
      }, timeoutMs);

      this.pending.set(key, {
        resolve: (val) => {
          clearTimeout(timeout);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timeout);
          reject(err);
        },
        accumulate: true,
        buffer: [],
      });

      try {
        this.ws!.send(JSON.stringify(payload));
      } catch (err) {
        clearTimeout(timeout);
        this.pending.delete(key);
        reject(err);
      }
    });
  }

  private handleMessage(buf: WebSocket.RawData): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(buf.toString());
    } catch {
      return;
    }
    const msg = parsed as Record<string, unknown> & {
      event?: string;
      message_id?: string | number;
      error_code?: unknown;
      error_message?: unknown;
      message?: unknown;
      error?: unknown;
      reason?: unknown;
      details?: unknown;
      partial?: boolean;
      result?: unknown;
    };
    if (msg?.event === 'auth_required') {
      this.authenticated = false;
    }
    if (msg?.event === 'auth_ok') {
      this.authenticated = true;
    }
    const messageId = msg?.message_id;
    if (messageId && this.pending.has(String(messageId))) {
      const key = String(messageId);
      const entry = this.pending.get(key);
      if (!entry) return;

      if ('error_code' in msg) {
        this.pending.delete(key);
        const errorCode = msg.error_code ?? 'rpc error';
        const errorMessage =
          msg.details ??
          msg.error_message ??
          msg.message ??
          msg.error ??
          msg.reason ??
          '';
        const detail = errorMessage ? `${errorCode}: ${errorMessage}` : String(errorCode);
        entry.reject(new Error(detail));
        return;
      }

      // partial result handling
      if (entry.accumulate && msg?.partial) {
        if (!entry.buffer) entry.buffer = [];
        entry.buffer.push(...((msg.result as unknown[] | undefined) ?? []));
        return;
      }

      this.pending.delete(key);
      if (entry.buffer && entry.buffer.length) {
        entry.resolve([...entry.buffer, ...((msg.result as unknown[] | undefined) ?? [])]);
      } else {
        entry.resolve(msg.result ?? msg);
      }
      return;
    }

    if (msg?.event) {
      for (const cb of this.eventHandlers) {
        try {
          cb(msg);
        } catch {
          /* ignore */
        }
      }
    }
  }

  private forceReconnect(): void {
    this.teardown();
    try {
      this.ws?.terminate();
    } catch {
      /* ignore */
    }
    this.scheduleReconnect();
  }

  private async authenticate(): Promise<void> {
    if (!this.authToken) return;
    try {
      await this.rpc('auth', { token: this.authToken, device_name: 'audioserver' });
      this.authenticated = true;
    } catch (err) {
      this.authenticated = false;
      throw err;
    }
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    const baseDelay = 2000;
    const maxDelay = 30000;
    const attempt = Math.min(this.reconnectAttempts, 6);
    const backoff = Math.min(maxDelay, baseDelay * 2 ** attempt);
    const delay = backoff + Math.round(Math.random() * 2000);
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      // Best-effort reconnect; failures keep retrying with backoff.
      void bestEffort(() => this.connect(), { fallback: undefined });
    }, delay);
  }

  private logConnectionIssue(
    message: string,
    url: string,
    level: 'warn' | 'error',
    detail?: string,
  ): void {
    const now = Date.now();
    const shouldLog = this.nextLogAt <= now;
    if (shouldLog) {
      this.nextLogAt = now + 15000;
      const payload = detail ? { url, message: detail } : { url };
      if (level === 'error') {
        this.log.error(message, payload);
      } else {
        this.log.warn(message, payload);
      }
    }
  }

  private teardown(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.pending.forEach((p) => p.reject(new Error('connection lost')));
    this.pending.clear();
    this.connecting = false;
  }
}
