/**
 * The same recording, as a catalogue names it twice.
 */

const letters = (text: string): string => text.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/**
 * A name without the edition behind it: `Yellow (Live)`, `Yellow [Remastered]` and `Yellow - Remaster`
 * are all `yellow`.
 *
 * Only what stands *behind* the name is an edition. A dash inside a word is part of it (`Anti-Hero`),
 * and so is a bracket the name opens with (`(I Can't Get No) Satisfaction`).
 */
function bare(text: string): string {
  const lower = text.toLowerCase();
  return letters(lower.replace(/(\S)(?:\s*[([]|\s+[-–—]\s).*$/, '$1')) || letters(lower);
}

/** The title and the artist, lower-cased, an edition aside. */
export function recordingKey(item: { name: string; artist?: string | undefined }): string {
  return `${bare(item.name)}|${bare(item.artist ?? '')}`;
}
