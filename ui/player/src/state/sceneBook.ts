/**
 * The list of scenes: the server's, plus whatever only this browser still holds.
 *
 * Scenes used to live in each browser. Those are handed to the server the first time it is asked,
 * and only then forgotten here. One that cannot be handed over — the server predates scenes, its
 * list is full — stays usable from this browser, so an update never costs anybody a scene.
 *
 * A plain class so all of that is testable without React.
 */
import { ApiError, type ApiClient } from '@/api/client';
import type { ApiScene } from '@/api/types';

const STORAGE_KEY = 'audioserver.player.scenes';

export type SceneApi = Pick<
  ApiClient,
  'getScenes' | 'addScene' | 'deleteScene' | 'playScene' | 'setGroup' | 'ungroup' | 'setVolume' | 'play'
>;

type SceneStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export class SceneBook {
  /** Null until the server has answered, and for good when it does not know scenes. */
  private remote: ApiScene[] | null = null;
  private local: ApiScene[];
  private all: ApiScene[];
  private readonly listeners = new Set<() => void>();
  private refreshing: Promise<void> | null = null;
  /** Something changed while a read was under way, which may have missed it. */
  private stale = false;

  constructor(private readonly storage: () => SceneStorage) {
    this.local = this.load();
    this.all = this.local;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly snapshot = (): ApiScene[] => this.all;

  /** Reads the server's scenes. Calls that overlap share one read, and never miss a change. */
  refresh(api: SceneApi): Promise<void> {
    if (this.refreshing) {
      this.stale = true;
      return this.refreshing;
    }
    this.refreshing = (async () => {
      do {
        this.stale = false;
        await this.read(api);
      } while (this.stale);
    })().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  async save(api: SceneApi, scene: ApiScene): Promise<void> {
    try {
      await api.addScene(scene);
    } catch (error) {
      if (!isUnknownRoute(error)) {
        throw error;
      }
      this.keepLocal([...this.local, scene]);
      return;
    }
    await this.refresh(api);
  }

  async forget(api: SceneApi, id: string): Promise<void> {
    if (this.local.some((scene) => scene.id === id)) {
      this.keepLocal(this.local.filter((scene) => scene.id !== id));
      return;
    }
    try {
      await api.deleteScene(id);
    } catch (error) {
      // Somebody else was quicker; it is gone, which is what was asked for.
      if (!(error instanceof ApiError && error.status === 404)) {
        throw error;
      }
    }
    await this.refresh(api);
  }

  async recall(api: SceneApi, scene: ApiScene): Promise<void> {
    if (this.local.some((entry) => entry.id === scene.id)) {
      await recallFromHere(api, scene);
      return;
    }
    await api.playScene(scene.id);
  }

  private async read(api: SceneApi): Promise<void> {
    try {
      let remote = await api.getScenes();
      const left: ApiScene[] = [];
      for (const scene of this.local) {
        try {
          const stored = await api.addScene(scene);
          remote = [...remote.filter((entry) => entry.id !== stored.id), stored];
        } catch {
          left.push(scene);
        }
      }
      this.remote = remote;
      this.keepLocal(left);
    } catch {
      // Not reachable, or a server without scenes: what is shown stays what it was.
    }
  }

  private keepLocal(scenes: ApiScene[]): void {
    this.local = scenes;
    try {
      if (scenes.length > 0) {
        this.storage().setItem(STORAGE_KEY, JSON.stringify(scenes));
      } else {
        this.storage().removeItem(STORAGE_KEY);
      }
    } catch {
      // Not persisting only costs the list on the next load; this tab keeps working.
    }
    this.all = [...(this.remote ?? []), ...this.local];
    for (const notify of this.listeners) {
      notify();
    }
  }

  private load(): ApiScene[] {
    try {
      const raw = this.storage().getItem(STORAGE_KEY);
      const parsed: unknown = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(parsed)) {
        return [];
      }
      // A malformed entry is dropped rather than letting one bad row take the whole list down.
      return parsed.filter(
        (entry): entry is ApiScene =>
          typeof entry === 'object' &&
          entry !== null &&
          typeof (entry as ApiScene).id === 'string' &&
          typeof (entry as ApiScene).name === 'string' &&
          typeof (entry as ApiScene).uri === 'string' &&
          Array.isArray((entry as ApiScene).rooms) &&
          (entry as ApiScene).rooms.length > 0,
      );
    } catch {
      // Private-mode Safari throws; broken JSON parses like broken JSON. Either way: no scenes.
      return [];
    }
  }
}

/** The answer of a server that has no such route, as opposed to one that refuses this scene. */
function isUnknownRoute(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404;
}

/**
 * What the server does for its own scenes, for one it does not hold: group, then volumes, then
 * play, so the music lands in every room from its first note and nothing starts too loud.
 *
 * Only a failure to *play* is an error. A room that has left the house since fails its own call,
 * and the rest of the scene is still worth having.
 */
async function recallFromHere(api: SceneApi, scene: ApiScene): Promise<void> {
  const leader = scene.rooms[0];
  if (!leader) {
    return;
  }
  try {
    if (scene.rooms.length > 1) {
      await api.setGroup(leader.id, scene.rooms.map((room) => room.id));
    } else {
      // A solo scene means *alone*, so a group the room is in now is let go.
      await api.ungroup(leader.id);
    }
  } catch {
    // The grouping is the scene's shape, not its substance; keep going.
  }
  await Promise.allSettled(scene.rooms.map((room) => api.setVolume(room.id, room.volume)));
  await api.play(leader.id, scene.uri);
}
