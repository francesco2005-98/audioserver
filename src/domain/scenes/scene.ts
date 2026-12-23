/**
 * A scene: what played, in which rooms, at which volumes.
 *
 * The public API's shape and the stored shape are the same thing, so there is one definition.
 */
export interface SceneRoom {
  /** Zone id. */
  id: number;
  /** The room's name when the scene was saved, to show even if the room is gone. */
  name: string;
  volume: number;
}

export interface Scene {
  id: string;
  name: string;
  /** What played, for a second line. May be empty. */
  what: string;
  /** What `play` starts: a `source.id` this API gave out, or a stream url. */
  uri: string;
  /** The artwork when the scene was saved. May be empty. */
  coverUrl: string;
  /** The leading room first, then the rooms playing along. */
  rooms: SceneRoom[];
}

export const MAX_SCENES = 200;
const MAX_ROOMS = 64;
const MAX_NAME = 120;
const MAX_WHAT = 300;
const MAX_URI = 4096;
const SCENE_ID = /^[A-Za-z0-9-]{8,64}$/;

/** The scene id a caller may choose, so that sending the same scene twice stores it once. */
export function isSceneId(value: unknown): value is string {
  return typeof value === 'string' && SCENE_ID.test(value);
}

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

/**
 * Artwork ends up in a style rule of every player, and anyone on the network can store a scene.
 * So only an http(s) address or a path on this server is kept, without anything that ends a quote.
 */
function coverUrl(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > MAX_URI) {
    return '';
  }
  if (value.startsWith('/') && !value.startsWith('//')) {
    return /["'\\\s()<>]/.test(value) ? '' : value;
  }
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return '';
    }
    return url.href.replace(/["'\\()]/g, (char) => `%${char.charCodeAt(0).toString(16)}`);
  } catch {
    return '';
  }
}

function room(value: unknown): SceneRoom | null {
  if (!value || typeof value !== 'object') {
    return null;
  }
  const { id, name, volume } = value as Record<string, unknown>;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
    return null;
  }
  if (typeof volume !== 'number' || !Number.isFinite(volume)) {
    return null;
  }
  return { id, name: text(name, MAX_NAME), volume: Math.min(100, Math.max(0, Math.round(volume))) };
}

/** The scene in `value`, cleaned, or the name of the field that makes it unusable. */
export function parseScene(
  value: Record<string, unknown>,
): { scene: Omit<Scene, 'id'> } | { invalid: 'name' | 'uri' | 'rooms' } {
  const name = text(value.name, MAX_NAME);
  if (!name) {
    return { invalid: 'name' };
  }
  const uri = typeof value.uri === 'string' ? value.uri.trim() : '';
  if (!uri || uri.length > MAX_URI) {
    return { invalid: 'uri' };
  }
  if (!Array.isArray(value.rooms) || value.rooms.length === 0 || value.rooms.length > MAX_ROOMS) {
    return { invalid: 'rooms' };
  }
  const rooms = value.rooms.map(room).filter((entry): entry is SceneRoom => entry !== null);
  if (rooms.length !== value.rooms.length || new Set(rooms.map((r) => r.id)).size !== rooms.length) {
    return { invalid: 'rooms' };
  }
  return {
    scene: { name, what: text(value.what, MAX_WHAT), uri, coverUrl: coverUrl(value.coverUrl), rooms },
  };
}

/** The usable scenes in a stored list. One broken entry must not cost the others. */
export function parseSceneList(value: unknown): Scene[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const byId = new Map<string, Scene>();
  for (const entry of value as unknown[]) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const record = entry as Record<string, unknown>;
    const parsed = parseScene(record);
    if (isSceneId(record.id) && 'scene' in parsed && byId.size < MAX_SCENES) {
      byId.set(record.id, { id: record.id, ...parsed.scene });
    }
  }
  return [...byId.values()];
}
