import { promises as fs } from 'node:fs';

/** Moves a folder, by copying when it lies on another file system (an image layer, a volume). */
export async function moveDir(sourceDir: string, targetDir: string): Promise<void> {
  try {
    await fs.rename(sourceDir, targetDir);
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== 'EXDEV') {
      throw err;
    }
  }

  await fs.rm(targetDir, { recursive: true, force: true });
  // Links as they are: rewritten to absolute ones they would point into the folder removed next.
  await fs.cp(sourceDir, targetDir, { recursive: true, verbatimSymlinks: true });
  await fs.rm(sourceDir, { recursive: true, force: true });
}

export async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}
