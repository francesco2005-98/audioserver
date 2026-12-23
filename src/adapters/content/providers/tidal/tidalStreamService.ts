import { createLogger } from '@/shared/logging/logger';
import type { ConfigPort } from '@/ports/ConfigPort';
import type { StreamingServiceConfig } from '@/domain/config/types';
import type { PlaybackSource } from '@/ports/EngineTypes';
import { parseTrackAudiopath } from '@/domain/zones/audiopath';
import { findBridgeForProviderKey } from '@/adapters/content/providers/bridgeLookup';
import { slugFromBridgeId } from '@/domain/media/serviceIdentity';
import { type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { resolveProxyHost, resolveProxyPort } from '@/shared/urlProxy';
import { pruneExpiredSessions, type StreamProxyRoute } from '@/shared/streamProxyRoute';
import { refreshTidalAccessToken } from '@/adapters/content/providers/tidal/tidalLogin';
import { registerTidalTokenRenewer } from '@/adapters/content/providers/tidal/tidalTokenRenewal';

const TIDAL_API_BASE = 'https://api.tidal.com/v1';
const REQUEST_TIMEOUT_MS = 10_000;

type TidalPlaybackResult = {
  playbackSource: PlaybackSource | null;
  outputOnly?: boolean;
};

type TidalTrackRequest = {
  providerId: string;
  trackId: string;
  bridge: StreamingServiceConfig;
};

type OutputErrorHandler = (zoneId: number, reason?: string) => void;

type TidalProxySession = {
  id: string;
  manifest: string;
  mimeType: string;
  createdAt: number;
};

export class TidalStreamService {
  private readonly log = createLogger('Content', 'TidalStream');
  private readonly bridgesByProvider = new Map<string, StreamingServiceConfig>();
  private readonly bridgesById = new Map<string, StreamingServiceConfig>();
  private readonly proxySessions = new Map<string, TidalProxySession>();
  private readonly configPort: ConfigPort;
  /** One renewal per account at a time: Tidal may rotate the refresh token it is given. */
  private readonly refreshInFlight = new Map<string, Promise<boolean>>();

  constructor(private readonly notifyOutputError: OutputErrorHandler, configPort: ConfigPort) {
    this.configPort = configPort;
    registerTidalTokenRenewer((providerId, staleToken) => this.renewToken(providerId, staleToken));
  }

  public configureFromConfig(): void {
    this.bridgesByProvider.clear();
    this.bridgesById.clear();
    const bridges = this.configPort.getConfig().content?.streamingServices ?? [];
    const tidalBridges = bridges.filter((b) => (b.provider || '').toLowerCase() === 'tidal');
    const single = tidalBridges.length <= 1;
    for (const bridge of tidalBridges) {
      const providerId = `spotify@${bridge.id}`;
      this.bridgesByProvider.set(providerId, bridge);
      this.bridgesById.set(bridge.id, bridge);
      // Also index under the SERVICE-NATIVE prefix the provider now emits, so a
      // `tidal[:<slug>]:track:...` audiopath resolves to its bridge.
      const slug = slugFromBridgeId(bridge.id, 'tidal');
      this.bridgesByProvider.set(`tidal:${slug}`, bridge);
      if (single) {
        this.bridgesByProvider.set('tidal', bridge);
      }
    }
  }

  public isTidalProvider(providerId: string): boolean {
    if (!providerId) return false;
    if (this.bridgesByProvider.has(providerId)) return true;
    const id = providerId.split('@')[1] ?? providerId;
    if (this.bridgesById.has(id)) return true;
    return providerId.toLowerCase().includes('tidal');
  }

  public async startStreamForAudiopath(
    zoneId: number | undefined,
    audiopath: string,
    options?: { suppressErrors?: boolean },
  ): Promise<TidalPlaybackResult> {
    const suppressErrors = options?.suppressErrors === true;
    const request = this.parseTrackRequest(audiopath);
    if (!request) {
      this.log.warn('tidal stream request unresolved', { zoneId, audiopath });
      this.reportPlaybackError(zoneId, 'tidal invalid request', suppressErrors);
      return { playbackSource: null };
    }

    const playback = await this.fetchPlaybackInfo(request);
    if (!playback) {
      this.reportPlaybackError(zoneId, 'tidal playback info unavailable', suppressErrors);
      return { playbackSource: null };
    }

    const manifest = decodeManifest(playback.manifest);
    if (!manifest) {
      this.reportPlaybackError(zoneId, 'tidal manifest decode failed', suppressErrors);
      return { playbackSource: null };
    }

    const directUrl = extractDirectUrlFromManifest(manifest);
    if (directUrl) {
      return { playbackSource: { kind: 'url', url: directUrl } };
    }

    if (!manifest.trim().startsWith('<?xml')) {
      this.log.warn('tidal manifest format not supported', { zoneId });
      this.reportPlaybackError(zoneId, 'tidal manifest unsupported', suppressErrors);
      return { playbackSource: null };
    }

    if (/widevine|cenc|dashif/i.test(manifest)) {
      this.log.warn('tidal manifest appears DRM protected', { zoneId });
    }

    const sessionId = randomUUID();
    pruneExpiredSessions(this.proxySessions);
    this.proxySessions.set(sessionId, {
      id: sessionId,
      manifest,
      mimeType: playback.manifestMimeType || 'application/dash+xml',
      createdAt: Date.now(),
    });
    const url = `http://${resolveProxyHost()}:${resolveProxyPort()}/tidal/${sessionId}/manifest.mpd`;
    return {
      playbackSource: {
        kind: 'url',
        url,
        inputFormat: 'dash',
      },
    };
  }

  private reportPlaybackError(zoneId: number | undefined, reason: string, suppressErrors = false): void {
    if (suppressErrors) return;
    // No zone to route the error to (ephemeral/non-zone requester) — stay silent.
    if (zoneId == null) return;
    const trimmed = reason.trim();
    if (!trimmed) return;
    this.notifyOutputError(zoneId, trimmed);
  }

  private parseTrackRequest(audiopath: string): TidalTrackRequest | null {
    const parsed = parseTrackAudiopath(audiopath);
    if (!parsed || parsed.kind !== 'track') return null;
    const bridge = findBridgeForProviderKey(
      parsed.providerKey,
      this.bridgesByProvider,
      this.bridgesById,
    );
    if (!bridge) return null;
    return { providerId: parsed.providerKey, trackId: parsed.id, bridge };
  }

  /** A working access token for the catalogue side, or null when the session is over. */
  private async renewToken(providerId: string, staleToken: string): Promise<string | null> {
    const bridge = findBridgeForProviderKey(providerId, this.bridgesByProvider, this.bridgesById);
    if (!bridge) return null;
    return (await this.renewStaleToken(bridge, staleToken))
      ? (bridge.tidalAccessToken?.trim() ?? null)
      : null;
  }

  private async renewStaleToken(
    bridge: StreamingServiceConfig,
    staleToken: string,
  ): Promise<boolean> {
    const current = bridge.tidalAccessToken?.trim();
    // Someone else renewed it since this caller read it.
    if (current && current !== staleToken) return true;
    let inFlight = this.refreshInFlight.get(bridge.id);
    if (!inFlight) {
      inFlight = this.refreshBridgeToken(bridge).finally(() => {
        this.refreshInFlight.delete(bridge.id);
      });
      this.refreshInFlight.set(bridge.id, inFlight);
    }
    return inFlight;
  }

  private async refreshBridgeToken(bridge: StreamingServiceConfig): Promise<boolean> {
    const refreshToken = bridge.tidalRefreshToken?.trim();
    const clientId = bridge.tidalClientId?.trim();
    const clientSecret = bridge.tidalClientSecret?.trim();
    if (!refreshToken || !clientId || !clientSecret) return false;
    let next: Awaited<ReturnType<typeof refreshTidalAccessToken>>;
    try {
      next = await refreshTidalAccessToken({ clientId, clientSecret, refreshToken });
    } catch (err) {
      this.log.warn('tidal token renewal failed', {
        bridgeId: bridge.id,
        message: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
    if (!next) {
      bridge.tidal = { ...bridge.tidal, refreshError: 'Tidal did not renew the session. Sign in again.' };
      return false;
    }
    bridge.tidalAccessToken = next.accessToken;
    if (next.refreshToken) bridge.tidalRefreshToken = next.refreshToken;
    bridge.tidalTokenExpiresAt = Date.now() + next.expiresIn * 1000;
    if (bridge.tidal) delete bridge.tidal.refreshError;
    await this.configPort.updateConfig((cfg) => {
      const found = cfg.content?.streamingServices?.find((service) => service.id === bridge.id);
      if (!found) return;
      found.tidalAccessToken = bridge.tidalAccessToken;
      found.tidalRefreshToken = bridge.tidalRefreshToken;
      found.tidalTokenExpiresAt = bridge.tidalTokenExpiresAt;
      found.tidal = bridge.tidal;
    });
    return true;
  }

  private buildHeaders(bridge: StreamingServiceConfig): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    const token = bridge.tidalAccessToken?.trim();
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    return headers;
  }

  private async fetchPlaybackInfo(request: TidalTrackRequest): Promise<any | null> {
    const token = request.bridge.tidalAccessToken?.trim();
    if (!token) {
      return null;
    }
    const url = new URL(`${TIDAL_API_BASE}/tracks/${encodeURIComponent(request.trackId)}/playbackinfopostpaywall`);
    url.searchParams.set('audioquality', request.bridge.tidalQuality || 'LOSSLESS');
    url.searchParams.set('playbackmode', 'STREAM');
    url.searchParams.set('assetpresentation', 'FULL');
    if (request.bridge.tidalCountryCode) {
      url.searchParams.set('countryCode', request.bridge.tidalCountryCode);
    }
    try {
      const attempt = (): Promise<Response> =>
        fetch(url.toString(), {
          headers: this.buildHeaders(request.bridge),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      let res = await attempt();
      if (res.status === 401 && (await this.renewStaleToken(request.bridge, token))) {
        res = await attempt();
      }
      if (!res.ok) {
        this.log.warn('tidal playback info failed', { status: res.status, trackId: request.trackId });
        return null;
      }
      return await res.json();
    } catch (err) {
      this.log.warn('tidal playback info failed', { trackId: request.trackId, message: err instanceof Error ? err.message : String(err) });
      return null;
    }
  }

  /**
   * Route served on the shared HTTP gateway (:7090) instead of a per-service
   * ephemeral server. Hosts decoded DASH manifests for ffmpeg to pull.
   */
  public getProxyRoute(): StreamProxyRoute {
    return {
      matches: (pathname) => pathname.startsWith('/tidal/'),
      handle: (req, res) => this.handleProxyRequest(req, res),
    };
  }

  private async handleProxyRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = String(req.url || '');
    const match = url.match(/^\/tidal\/([^/]+)\/manifest\.mpd/i);
    if (!match) {
      res.writeHead(404);
      res.end();
      return;
    }
    const sessionId = match[1] ?? '';
    const session = this.proxySessions.get(sessionId);
    if (!session) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': session.mimeType });
    res.end(session.manifest);
  }
}

function decodeManifest(encoded: string | null | undefined): string | null {
  if (!encoded) return null;
  try {
    return Buffer.from(encoded, 'base64').toString('utf8');
  } catch {
    return null;
  }
}

function extractDirectUrlFromManifest(manifest: string): string | null {
  const trimmed = manifest.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as { urls?: unknown; url?: unknown };
      const urls = parsed?.urls;
      if (Array.isArray(urls) && typeof urls[0] === 'string') {
        return urls[0];
      }
      if (typeof parsed?.url === 'string') {
        return parsed.url;
      }
    } catch {
      return null;
    }
  }
  return null;
}
