/**
 * Decodes a base64 segment that may contain URL-safe characters.
 */
export function decodeBase64Segment(segment: string): string {
  const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padded =
    normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  return Buffer.from(padded, 'base64').toString('utf-8');
}

/**
 * Parses a JSON string and returns null if parsing fails.
 */
export function safeJsonParse<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/**
 * Reads the encoded JSON that follows `segmentIndex` path segments.
 *
 * Standard base64 has '/' in its alphabet, so the payload can span several segments. The
 * single segment is the fallback for a command that carries something after it.
 */
export function parseEncodedPayload<T>(command: string, segmentIndex: number): T | null {
  const segments = command.split('/').slice(segmentIndex);
  const candidates = [segments.join('/').split('?')[0] ?? '', segments[0] ?? ''];
  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }
    let raw = candidate;
    try {
      raw = decodeURIComponent(candidate);
    } catch {
      // not URL-encoded
    }
    const parsed = safeJsonParse<T>(decodeBase64Segment(raw));
    if (parsed !== null) {
      return parsed;
    }
  }
  return null;
}
