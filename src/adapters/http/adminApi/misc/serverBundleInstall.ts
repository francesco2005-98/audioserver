import { createHash } from 'node:crypto';
import { constants, promises as fs, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ComponentLogger } from '@/shared/logging/logger';
import { compareVersions } from '@/shared/semver';
import { moveDir, pathExists } from '@/adapters/http/adminApi/misc/bundleFiles';

const MANIFESTS = ['package.json', 'package-lock.json'] as const;

/** The version an unpacked server bundle carries, or null when it does not say. */
export function readStagedServerVersion(stagingDir: string): string | null {
  try {
    const parsed = JSON.parse(readFileSync(join(stagingDir, 'package.json'), 'utf8')) as {
      version?: unknown;
    };
    return typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Whether a release the channel picked would take this server backwards.
 *
 * "Latest" is whatever was published last, which is older than the code here on a beta switched
 * to stable, for instance. A dev build carries the version of the release it comes after, so for
 * one of those the same number is already a step back.
 */
export function isServerDowngrade(running: string, staged: string | null, devBuild: boolean): boolean {
  if (!staged) return false;
  const order = compareVersions(staged, running);
  return order < 0 || (devBuild && order === 0);
}

export type InstallServerBundleOptions = {
  /** The installation: holds dist/, packages/, node_modules/ and the manifests. */
  root: string;
  /** The unpacked bundle, on the same terms. It is taken apart. */
  stagingDir: string;
  /** Brings node_modules in line with the lockfile; rejects when it could not. */
  installDependencies: () => Promise<void>;
  log: ComponentLogger;
};

/**
 * Puts an unpacked server bundle in place of the installed one, or changes nothing.
 *
 * dist/, packages/ and the manifests belong together: the lockfile links into packages/, and dist/
 * requires what is linked there. Whatever fails, all of them go back, and so does node_modules
 * when an install had started on it, since npm that died halfway leaves neither the old set nor
 * the new one. The running process keeps its code in memory until it is restarted.
 */
export async function installServerBundle(
  options: InstallServerBundleOptions,
): Promise<{ depsChanged: boolean }> {
  const { root, stagingDir, log } = options;
  if (!(await pathExists(join(stagingDir, 'dist')))) {
    throw new Error('server bundle missing dist/ directory');
  }

  const stagedLock = fileSha256(join(stagingDir, 'package-lock.json'));
  const depsChanged = stagedLock !== null && stagedLock !== fileSha256(join(root, 'package-lock.json'));

  const backupDir = join(root, `server-backup-${Date.now()}`);
  const undo: Array<() => Promise<void>> = [];
  await fs.mkdir(backupDir, { recursive: true });

  try {
    const modules = join(root, 'node_modules');
    const modulesBackup = join(backupDir, 'node_modules');
    const restoreModules = depsChanged && (await pathExists(modules));
    if (restoreModules) {
      // A copy, taken before anything else changes: npm works on the original, and downloading
      // everything again as the way back would need the very network that may have failed.
      await copyDir(modules, modulesBackup);
    }

    // Bundles from before packages/ was part of them leave the installed one alone.
    for (const name of ['dist', 'packages']) {
      const staged = join(stagingDir, name);
      if (!(await pathExists(staged))) continue;
      const current = join(root, name);
      const backup = join(backupDir, name);
      if (await pathExists(current)) {
        if (name === 'packages') await carryNestedModules(current, staged);
        await moveDir(current, backup);
        undo.push(async () => {
          await fs.rm(current, { recursive: true, force: true });
          await moveDir(backup, current);
        });
      } else {
        undo.push(() => fs.rm(current, { recursive: true, force: true }));
      }
      await moveDir(staged, current);
    }

    for (const name of MANIFESTS) {
      const staged = join(stagingDir, name);
      if (!(await pathExists(staged))) continue;
      const current = join(root, name);
      const backup = join(backupDir, name);
      if (await pathExists(current)) {
        await fs.copyFile(current, backup);
        undo.push(() => fs.copyFile(backup, current));
      } else {
        undo.push(() => fs.rm(current, { force: true }));
      }
      await fs.copyFile(staged, current);
    }

    if (depsChanged) {
      if (restoreModules) {
        undo.push(async () => {
          await fs.rm(modules, { recursive: true, force: true });
          await moveDir(modulesBackup, modules);
        });
      }
      await options.installDependencies();
    }
  } catch (error) {
    let restored = true;
    // Each step on its own, so one that fails does not keep the others from their files.
    for (const step of undo.reverse()) {
      try {
        await step();
      } catch (rollbackError) {
        restored = false;
        log.error('server update rollback failed; the previous files are in the backup folder', {
          backupDir,
          message: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
        });
      }
    }
    if (restored) await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});
  return { depsChanged };
}

/**
 * Copies `packages/<name>/node_modules` into the staged packages, which come without.
 *
 * npm puts a dependency there when its version clashes with the one at the top. With an unchanged
 * lockfile nothing would install it again; with a changed one npm corrects what is outdated.
 */
async function carryNestedModules(packagesDir: string, stagedPackagesDir: string): Promise<void> {
  for (const name of await fs.readdir(stagedPackagesDir)) {
    const nested = join(packagesDir, name, 'node_modules');
    const target = join(stagedPackagesDir, name, 'node_modules');
    if ((await pathExists(nested)) && !(await pathExists(target))) {
      await copyDir(nested, target);
    }
  }
}

/** Links are copied as they are: the ones in node_modules are relative and must stay so. */
async function copyDir(source: string, target: string): Promise<void> {
  await fs.cp(source, target, {
    recursive: true,
    verbatimSymlinks: true,
    mode: constants.COPYFILE_FICLONE,
  });
}

function fileSha256(file: string): string | null {
  try {
    return createHash('sha256').update(readFileSync(file)).digest('hex');
  } catch {
    return null;
  }
}
