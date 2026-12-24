const FREE_FAILURES = 10;
const FIRST_BLOCK_MS = 30_000;
const MAX_BLOCK_MS = 5 * 60_000;
const FORGET_AFTER_MS = 15 * 60_000;
const MAX_ADDRESSES = 1000;

type Entry = { failures: number; blockedUntil: number; lastAt: number };

/**
 * Slows down password guessing against the login route, per client address.
 *
 * Ten attempts in a row may fail; after that every further failure closes the route to that
 * address for a while, doubling from 30 seconds up to five minutes. The block stays short on
 * purpose: behind a reverse proxy every client shares one address.
 */
export class LoginThrottle {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * Admits an attempt, or answers how many milliseconds the caller has to wait.
   *
   * The attempt counts as failed until {@link succeeded} or {@link refund} says otherwise, so
   * a burst of parallel guesses cannot all pass before the first one has been judged.
   */
  public begin(address: string): number {
    const now = this.now();
    const known = this.entries.get(address);
    const entry =
      known && now - known.lastAt < FORGET_AFTER_MS
        ? known
        : { failures: 0, blockedUntil: 0, lastAt: now };
    if (entry.blockedUntil > now) {
      return entry.blockedUntil - now;
    }
    entry.failures += 1;
    entry.lastAt = now;
    if (entry.failures >= FREE_FAILURES) {
      const doublings = Math.min(entry.failures - FREE_FAILURES, 10);
      entry.blockedUntil = now + Math.min(FIRST_BLOCK_MS * 2 ** doublings, MAX_BLOCK_MS);
    }
    // Re-inserted, so the map stays ordered by last use and the oldest entry is dropped first.
    this.entries.delete(address);
    this.entries.set(address, entry);
    if (this.entries.size > MAX_ADDRESSES) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    return 0;
  }

  /** The credentials were right: the address starts over. */
  public succeeded(address: string): void {
    this.entries.delete(address);
  }

  /** The attempt said nothing about the password (an unreachable Miniserver, say). */
  public refund(address: string): void {
    const entry = this.entries.get(address);
    if (!entry) return;
    entry.failures = Math.max(0, entry.failures - 1);
    entry.blockedUntil = 0;
  }
}
