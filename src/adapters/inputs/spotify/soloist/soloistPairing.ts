import type { SoloistPairingState } from '@/ports/SoloistAdminPort';
import { createLogger } from '@/shared/logging/logger';
import fsp from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import {
  accountPairingStore,
  hasStoredSession,
  ifaceFilterActive,
  promotePairedStore,
  signedInSpotifyId,
  startPairing,
} from '@/adapters/inputs/spotify/soloist/soloistProcess';

const log = createLogger('Content', 'SoloistPairing');

/** Long enough to find the room in the app and tap it, short enough not to advertise all day. */
const DEFAULT_TIMEOUT_MS = 120_000;
/**
 * How long a finished attempt is still reported.
 *
 * It is feedback on something somebody just did, not a state the account is in: kept for the screen
 * that asked, then gone. Left standing for ever, a re-pairing nobody completed would go on calling
 * a working account broken — the old session survives a failed attempt, so it plays perfectly well.
 */
const SETTLED_TTL_MS = 120_000;
const MIN_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 300_000;

type Entry = SoloistPairingState & {
  handle?: { stop: () => void };
  /** Set when this server ended the wait, so the process going is not reported as a failure. */
  cancelled?: boolean;
  /** When the attempt finished, for the TTL above. */
  settledAt?: number;
  /** Resolves once the attempt holds nothing any more: no process, and no hands on the directory. */
  finished?: Promise<void>;
};

const pairingByAccount = new Map<string, Entry>();

export function pairingSnapshot(accountId: string): SoloistPairingState | null {
  const entry = pairingByAccount.get(accountId);
  if (!entry) {
    return null;
  }
  if (entry.state !== 'pairing' && Date.now() - (entry.settledAt ?? 0) > SETTLED_TTL_MS) {
    pairingByAccount.delete(accountId);
    return null;
  }
  const { handle: _handle, cancelled: _cancelled, settledAt: _settledAt, finished: _finished, ...state } = entry;
  return state;
}

/** Record when an attempt finished, which is what the TTL above is counted from. */
function settle(entry: Entry, state: SoloistPairingState['state']): void {
  entry.state = state;
  entry.settledAt = Date.now();
}

/**
 * Sign one account's playback store in, by asking someone to pick it in their Spotify app.
 *
 * The same handshake a room goes through, done on purpose and once: `--pair` advertises a device
 * under a name, waits for somebody to connect to it, keeps what that hands over and exits. What it
 * leaves behind is what every `--single-track` run of this account restores — those advertise
 * nothing, so there is nobody to ask at the moment a track has to start.
 *
 * Returns at once. Whether anyone has picked it yet is what {@link pairingSnapshot} is for.
 */
export async function startAccountPairing(params: {
  accountId: string;
  apiKey: string;
  deviceName: string;
  /**
   * Who this store is supposed to end up signed in as, when it is known.
   *
   * Nothing stops somebody signing the device in from the wrong Spotify app, and the result plays
   * perfectly — as the wrong account. A store that browses as one person and plays as another is
   * worse than one that is not signed in at all, because nothing about it looks wrong.
   */
  expectedSpotifyId?: string;
  timeoutMs?: number;
}): Promise<SoloistPairingState> {
  const { accountId, apiKey, deviceName } = params;
  const existing = pairingByAccount.get(accountId);
  if (existing?.state === 'pairing' && (existing.expiresAt ?? 0) > Date.now()) {
    return pairingSnapshot(accountId) as SoloistPairingState;
  }
  const timeoutMs = Math.max(
    MIN_TIMEOUT_MS,
    Math.min(MAX_TIMEOUT_MS, params.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  );
  // Signed in beside the store that plays, never into it: `--pair` clears whatever session it
  // finds before it starts advertising, so a re-pairing nobody completes would otherwise sign the
  // account out of a room that was playing perfectly well.
  const store = accountPairingStore(accountId);
  const entry: Entry = {
    state: 'pairing',
    deviceName,
    expiresAt: Date.now() + timeoutMs,
  };
  let finish = (): void => undefined;
  entry.finished = new Promise((resolve) => {
    finish = resolve;
  });
  pairingByAccount.set(accountId, entry);
  log.info('soloist account pairing started', { accountId, deviceName, timeoutMs });

  // The image filters container addresses out. Warn only when that filter is not
  // there, because then Soloist really can announce the bridge instead of the LAN.
  if (pairingSeesVirtualNetworks() && !ifaceFilterActive()) {
    entry.notice = 'virtual_networks';
    log.warn('soloist may announce a container address instead of the LAN', { accountId });
  }

  // Both attempts sign in to the same directory, and the last thing an attempt does is throw that
  // directory away — which, a moment later, would be this one's.
  await existing?.finished;
  // A directory left behind by an attempt nobody finished has a device identity of its own and a
  // lock that may still be held; the next attempt starts from nothing.
  await fsp.rm(path.dirname(store.data), { recursive: true, force: true }).catch(() => undefined);
  if (entry.cancelled) {
    // Called off before there was a process to stop. Starting one now would leave a device in the
    // app that nobody is waiting behind and nothing would ever take down.
    finish();
    return pairingSnapshot(accountId) ?? { state: 'idle' };
  }
  // This server already listens on UDP 5353 for its own discovery, with the
  // socket shared. Probing that port exclusively reports it taken and would
  // refuse a pairing Soloist can still announce. Soloist itself says when the
  // port is actually closed to it.
  let mdnsReady = false;
  let mdnsGaveUp = false;
  let mdnsTimer: ReturnType<typeof setTimeout> | undefined;
  const handle = startPairing({
    store,
    apiKey,
    deviceName,
    onLine: (line) => {
      const verdict = soloistMdnsLine(line);
      if (verdict === 'ready') {
        mdnsReady = true;
        if (mdnsTimer) clearTimeout(mdnsTimer);
        mdnsTimer = undefined;
        return;
      }
      if (verdict !== 'blocked' || mdnsReady || mdnsTimer) return;
      mdnsTimer = setTimeout(() => {
        if (entry.state !== 'pairing' || mdnsReady) return;
        mdnsGaveUp = true;
        log.warn('soloist cannot advertise: mdns init failed', { accountId });
        entry.handle?.stop();
      }, 3_000);
      mdnsTimer.unref?.();
    },
  });
  entry.handle = handle;
  const giveUp = setTimeout(() => {
    if (entry.state !== 'pairing') {
      return;
    }
    // Nobody came. Ended here rather than left advertising: a device in the app that nothing is
    // waiting behind is worse than no device at all.
    handle.stop();
  }, timeoutMs);
  giveUp.unref?.();

  const conclude = async (code: number | null): Promise<void> => {
    clearTimeout(giveUp);
    if (mdnsTimer) clearTimeout(mdnsTimer);
    entry.handle = undefined;
    // The exit code is not the answer — a run told to stop exits the same way a paired one does.
    // What settles it is whether a session is there now, which is the thing being asked for.
    if (await hasStoredSession(store)) {
      const signedIn = (await signedInSpotifyId(store)) ?? '';
      const expected = params.expectedSpotifyId;
      if (expected && signedIn && !sameSpotifyUser(signedIn, expected)) {
        settle(entry, 'failed');
        entry.username = signedIn;
        entry.error = 'wrong_account';
        log.warn('soloist was signed in as somebody else', { accountId, signedIn, expected });
        return;
      }
      try {
        await promotePairedStore(accountId);
      } catch (error) {
        settle(entry, 'failed');
        entry.error = 'store_not_replaced';
        log.warn('soloist pairing could not replace the account store', {
          accountId,
          message: error instanceof Error ? error.message : String(error),
        });
        return;
      }
      settle(entry, 'paired');
      entry.username = signedIn || undefined;
      log.info('soloist account paired', { accountId, username: signedIn });
      return;
    }
    // Nobody is going to finish this one, so the directory it was signing in to goes: it holds a
    // device identity of its own, and a lock that would have to be waited out.
    await fsp.rm(path.dirname(store.data), { recursive: true, force: true }).catch(() => undefined);
    if (entry.cancelled) {
      // Somebody pressed stop. Nothing went wrong, so nothing is reported as having gone wrong.
      settle(entry, 'idle');
      return;
    }
    if (mdnsGaveUp) {
      settle(entry, 'failed');
      entry.error = 'discovery_busy';
      return;
    }
    settle(entry, 'failed');
    entry.error = handle.fault() ?? (code === null ? 'not_started' : 'no_session');
    log.warn('soloist account pairing produced no session', { accountId, code, error: entry.error });
  };
  void handle.done
    .then(conclude)
    .catch((error) => {
      settle(entry, 'failed');
      entry.error = 'no_session';
      log.warn('soloist account pairing could not be concluded', {
        accountId,
        message: error instanceof Error ? error.message : String(error),
      });
    })
    .finally(finish);

  return pairingSnapshot(accountId) as SoloistPairingState;
}

// Same set the serial resolver skips: bridges and container links, plus the
// link-local p2p interfaces Soloist has been seen to announce instead of the LAN.
const VIRTUAL_INTERFACE =
  /^(docker|br-|veth|virbr|cni|flannel|cali|vxlan|tun|tap|wg|zt|tailscale|lxc|podman|p2p)/i;

/** True when this machine has a container or bridge interface Soloist might announce. */
export function pairingSeesVirtualNetworks(): boolean {
  try {
    return Object.keys(networkInterfaces()).some((name) => VIRTUAL_INTERFACE.test(name));
  } catch {
    return false;
  }
}

/** What Soloist just said about its own announcement, if this line is about that. */
export function soloistMdnsLine(line: string): 'ready' | 'blocked' | null {
  if (/mdns created successfully/i.test(line)) return 'ready';
  if (/Failed to initialize mdns/i.test(line)) return 'blocked';
  return null;
}

/** Spotify ids are matched without regard to case, and `ü` is `ü` however it was composed. */
function sameSpotifyUser(a: string, b: string): boolean {
  return a.normalize('NFC').toLowerCase() === b.normalize('NFC').toLowerCase();
}

/** Give up on a pairing nobody is going to complete, so the device stops being offered. */
export function cancelAccountPairing(accountId: string): void {
  const entry = pairingByAccount.get(accountId);
  if (entry?.state !== 'pairing') {
    return;
  }
  entry.cancelled = true;
  entry.handle?.stop();
  entry.handle = undefined;
  settle(entry, 'idle');
  log.info('soloist account pairing cancelled', { accountId });
}

/** Take every device down that is still waiting to be picked. Nothing else would when we stop. */
export async function cancelAllPairings(): Promise<void> {
  const leaving = [...pairingByAccount.values()].map((entry) => entry.finished);
  for (const accountId of pairingByAccount.keys()) {
    cancelAccountPairing(accountId);
  }
  await Promise.all(leaving);
}
