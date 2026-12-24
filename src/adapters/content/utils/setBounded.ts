/**
 * Store a value in a cache `Map` without letting the map grow for ever.
 *
 * The caches here drop an expired entry when the same key is asked for again, which never happens
 * for a search term or a track nobody comes back to. The oldest entries go first.
 */
export function setBounded<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  map.delete(key);
  map.set(key, value);
  for (const oldest of map.keys()) {
    if (map.size <= maxEntries) {
      return;
    }
    map.delete(oldest);
  }
}
