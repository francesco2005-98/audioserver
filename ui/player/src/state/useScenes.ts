/**
 * Scenes: a moment in the house, saved and replayed in one press.
 *
 * "Dinner" is not a track — it is the kitchen and the living room in step, that playlist, at
 * *that* volume. The server keeps them, so one saved on the kitchen panel is on every phone, and
 * a wall switch can start it too (`POST /scenes/{id}/play`).
 *
 * What a scene deliberately does not save: repeat, shuffle, EQ, power. Those are settings of a
 * room, not of a moment — a scene that silently rewrote the equalizer would be doing more than
 * anyone pressing "save this moment" meant by it.
 */
import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { useServer } from '@/state/ServerContext';
import { SceneBook } from '@/state/sceneBook';
import type { ApiScene, ApiZoneState } from '@/api/types';

export type Scene = ApiScene;

// Module-level: the list is read from more than one component (the rooms sheet, the quiet-house
// welcome), and per-component copies would disagree the moment one of them saved.
const book = new SceneBook(() => window.localStorage);

/**
 * Whether this moment can be a scene at all: the leader must carry a `source.id`, because that
 * id is the only thing the contract lets a client store and replay. A line-in or an AirPlay
 * stream has none — there is nothing to start again later.
 */
export function sceneable(leader: ApiZoneState | null): boolean {
  return Boolean(leader?.source?.id);
}

/** The moment, read off the live zones. Null when the leader has nothing replayable. */
function captureFrom(leader: ApiZoneState, zones: ApiZoneState[], name: string): Scene | null {
  const uri = leader.source?.id;
  if (!uri) {
    return null;
  }
  const byId = new Map(zones.map((zone) => [zone.id, zone]));
  const memberIds = leader.group?.members ?? [leader.id];
  const rooms = memberIds
    .map((id) => byId.get(id))
    .filter((zone): zone is ApiZoneState => Boolean(zone))
    .map((zone) => ({ id: zone.id, name: zone.name, volume: zone.volume }));
  if (rooms.length === 0) {
    return null;
  }
  const track = leader.track;
  return {
    id:
      typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    name,
    // The sub-line: the track when there is one, else the source's own name (a station that
    // has not sent metadata yet is still worth naming).
    what: track
      ? [track.title, track.artist].filter(Boolean).join(' — ')
      : (leader.source?.name ?? ''),
    uri,
    coverUrl: track?.coverUrl ?? '',
    rooms,
  };
}

export function useScenes(): {
  scenes: Scene[];
  /** Saves the leader's current moment under `name`. Rejects when it could not be stored. */
  save: (leader: ApiZoneState, zones: ApiZoneState[], name: string) => Promise<void>;
  recall: (scene: Scene) => Promise<void>;
  forget: (id: string) => Promise<void>;
} {
  const { api, store, status } = useServer();
  const list = useSyncExternalStore(book.subscribe, book.snapshot, book.snapshot);

  // On every (re)connect, since a change made while the stream was down announced itself to nobody.
  useEffect(() => {
    if (status === 'open') {
      void book.refresh(api);
    }
  }, [api, status]);
  useEffect(() => store.subscribeScenes(() => void book.refresh(api)), [api, store]);

  const save = useCallback(
    async (leader: ApiZoneState, zones: ApiZoneState[], name: string) => {
      const scene = captureFrom(leader, zones, name);
      if (scene) {
        await book.save(api, scene);
      }
    },
    [api],
  );
  const recall = useCallback((scene: Scene) => book.recall(api, scene), [api]);
  const forget = useCallback((id: string) => book.forget(api, id), [api]);

  return { scenes: list, save, recall, forget };
}
