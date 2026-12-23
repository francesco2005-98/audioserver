import type { ContentFolder } from '@/ports/ContentTypes';

type CacheEntry = {
  data: ContentFolder | null;
  expiresAt: number;
  refreshPromise?: Promise<ContentFolder | null>;
};

/**
 * Lightweight stale-while-revalidate cache for content folders.
 * Keeps responses in memory for a short TTL and deduplicates concurrent refreshes.
 */
export class ContentCacheManager {
  private readonly store = new Map<string, CacheEntry>();
  // modest ttl; folders change infrequently but keep short to avoid stale data
  private readonly ttlMs = 5 * 60 * 1000;
  /** Pages kept. Every folder, offset and page size is an entry of its own, so it needs an end. */
  private readonly maxEntries = 500;

  public key(service: string, user: string, folderId: string, offset: number, limit: number): string {
    return `${service}|${user}|${folderId}|${offset}|${limit}`;
  }

  public get(key: string): ContentFolder | null | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    // Most recently used pages sit at the tail; `trim` drops from the head.
    this.store.delete(key);
    this.store.set(key, entry);
    if (Date.now() > entry.expiresAt) {
      return entry.data; // stale allowed; background refresh will run
    }
    return entry.data;
  }

  public async refresh(
    key: string,
    fetcher: () => Promise<ContentFolder | null>,
  ): Promise<ContentFolder | null> {
    const existing = this.store.get(key);
    if (existing?.refreshPromise) {
      return existing.refreshPromise;
    }
    const entry: CacheEntry = {
      data: existing?.data ?? null,
      expiresAt: existing?.expiresAt ?? 0,
    };
    // Results are written to this entry only. If the cache was cleared while the fetch was
    // running, the entry is no longer in the store and the outdated answer goes with it.
    const refreshPromise = (async () => {
      try {
        const data = await fetcher();
        entry.data = data;
        entry.expiresAt = Date.now() + this.ttlMs;
        return data;
      } finally {
        delete entry.refreshPromise;
      }
    })();
    entry.refreshPromise = refreshPromise;
    this.store.delete(key);
    this.store.set(key, entry);
    this.trim();
    return refreshPromise;
  }

  /**
   * Refresh behind an answer that was already served. A failure keeps the stored page, and there
   * is nobody left to report it to.
   */
  public refreshInBackground(key: string, fetcher: () => Promise<ContentFolder | null>): void {
    this.refresh(key, fetcher).catch(() => undefined);
  }

  private trim(): void {
    for (const key of this.store.keys()) {
      if (this.store.size <= this.maxEntries) {
        return;
      }
      this.store.delete(key);
    }
  }

  public clearAll(): void {
    this.store.clear();
  }
}
