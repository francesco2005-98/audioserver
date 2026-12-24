import { promises as fs } from 'node:fs';
import type { StoragePort } from '@/ports/StoragePort';
import { createLogger } from '@/shared/logging/logger';
import { readJson, writeJson } from '@/shared/utils/file';

/** What this adapter stores holds account secrets and service tokens (the config file). */
const OWNER_ONLY = { mode: 0o600 };

export class StorageAdapter implements StoragePort {
  private readonly log = createLogger('Core', 'Storage');

  public async readJson<T>(
    filePath: string,
    fallback: T,
    options?: { writeIfMissing?: boolean },
  ): Promise<T> {
    const data = await readJson<T>(filePath);
    if (data !== undefined) {
      return data;
    }
    if (options?.writeIfMissing) {
      await this.setAsideUnusable(filePath);
      await writeJson(filePath, fallback, OWNER_ONLY);
    }
    return fallback;
  }

  public async writeJson(filePath: string, data: unknown): Promise<void> {
    await writeJson(filePath, data, OWNER_ONLY);
  }

  /**
   * The file is there but could not be read as JSON. The fallback is about to take its place, so
   * keep the original beside it: a typo in a hand-edited config must not cost the whole config.
   * Throws when that fails, because writing the fallback would then destroy the only copy.
   */
  private async setAsideUnusable(filePath: string): Promise<void> {
    try {
      await fs.access(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return;
      }
      throw error;
    }
    const keptPath = `${filePath}.invalid-${Date.now()}`;
    try {
      await fs.rename(filePath, keptPath);
    } catch {
      // A bind-mounted file cannot be renamed, but it can be copied.
      await fs.copyFile(filePath, keptPath);
    }
    this.log.error('file is not valid JSON; kept a copy and starting from defaults', {
      filePath,
      keptPath,
    });
  }

  public async list(dirPath: string): Promise<string[]> {
    try {
      return await fs.readdir(dirPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return [];
      }
      throw error;
    }
  }

  public async remove(filePath: string): Promise<void> {
    try {
      await fs.rm(filePath, { force: true });
    } catch {
      /* ignore */
    }
  }
}
