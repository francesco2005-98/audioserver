/**
 * Reading a queue far enough to be useful.
 */
import type { ApiQueue } from '@/api/types';

/** The most entries the server hands over in one answer. */
const MAX_LIMIT = 500;

/**
 * The queue from its start to one page past the entry that is playing.
 *
 * The first page alone is enough until playback walks out of it. Sixty tracks into a playlist of a
 * hundred, everything drawn from *after* the current entry was looking past the end of what had been
 * read, and the player said nothing followed.
 */
export async function readQueueAhead(
  read: (start: number, limit: number) => Promise<ApiQueue>,
  page: number,
): Promise<ApiQueue> {
  const first = await read(0, page);
  const wanted = first.currentIndex === null ? 0 : Math.min(first.total, first.currentIndex + 1 + page);
  const items = [...first.items];
  while (items.length < wanted) {
    const next = await read(items.length, Math.min(MAX_LIMIT, wanted - items.length));
    if (next.items.length === 0) {
      break;
    }
    items.push(...next.items);
  }
  return { ...first, items };
}
