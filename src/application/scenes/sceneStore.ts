import { randomUUID } from 'node:crypto';
import { MAX_SCENES, parseSceneList, type Scene } from '@/domain/scenes/scene';
import { readJson, resolveDataDir, writeJson } from '@/shared/utils/file';

/** The scenes of this server, in `data/scenes.json`. One list for every player on it. */
export class SceneStore {
  private loading: Promise<Scene[]> | null = null;
  /** Changes run one after another, so two of them cannot each save a list without the other's. */
  private changes: Promise<unknown> = Promise.resolve();

  public constructor(private readonly filePath: string = resolveDataDir('scenes.json')) {}

  public async list(): Promise<Scene[]> {
    return [...(await this.load())];
  }

  public async get(id: string): Promise<Scene | null> {
    return (await this.load()).find((scene) => scene.id === id) ?? null;
  }

  /**
   * Stores a scene. With an id that is already there, the stored scene is returned unchanged:
   * a player sending its own old scenes may be interrupted and send them again.
   *
   * Null when the list is full.
   */
  public add(
    scene: Omit<Scene, 'id'>,
    id: string = randomUUID(),
  ): Promise<{ scene: Scene; created: boolean } | null> {
    return this.change(async (scenes) => {
      const existing = scenes.find((entry) => entry.id === id);
      if (existing) {
        return { scene: existing, created: false };
      }
      if (scenes.length >= MAX_SCENES) {
        return null;
      }
      const stored: Scene = { id, ...scene };
      await this.save([...scenes, stored]);
      return { scene: stored, created: true };
    });
  }

  /** Null when there is no such scene. */
  public rename(id: string, name: string): Promise<Scene | null> {
    return this.change(async (scenes) => {
      const existing = scenes.find((entry) => entry.id === id);
      if (!existing) {
        return null;
      }
      const renamed: Scene = { ...existing, name };
      await this.save(scenes.map((entry) => (entry.id === id ? renamed : entry)));
      return renamed;
    });
  }

  public remove(id: string): Promise<boolean> {
    return this.change(async (scenes) => {
      const rest = scenes.filter((entry) => entry.id !== id);
      if (rest.length === scenes.length) {
        return false;
      }
      await this.save(rest);
      return true;
    });
  }

  /** Reads the file again next time, after something else replaced it. */
  public reload(): void {
    this.loading = null;
  }

  private load(): Promise<Scene[]> {
    this.loading ??= readJson<unknown>(this.filePath).then(parseSceneList);
    return this.loading;
  }

  private async save(scenes: Scene[]): Promise<void> {
    await writeJson(this.filePath, scenes);
    this.loading = Promise.resolve(scenes);
  }

  private change<T>(edit: (scenes: Scene[]) => Promise<T>): Promise<T> {
    const result = this.changes.then(async () => edit(await this.load()));
    this.changes = result.catch(() => undefined);
    return result;
  }
}
