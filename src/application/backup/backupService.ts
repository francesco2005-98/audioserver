import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';
import { isEncrypted } from '@/application/auth/secretStore';
import { isImportableConfig } from '@/application/config/importableConfig';
import type { AudioServerConfig } from '@/domain/config/types';
import { parseSceneList } from '@/domain/scenes/scene';
import type { AlertFilesPort } from '@/ports/AlertFilesPort';
import {
  BackupError,
  MAX_BACKUP_BYTES,
  type BackupPort,
  type PlaylistBackup,
} from '@/ports/BackupPort';
import { createLogger } from '@/shared/logging/logger';
import { ensureDir, resolveDataDir } from '@/shared/utils/file';

const zip = promisify(gzip);
const unzip = promisify(gunzip);

const FORMAT = 'audioserver-backup';
const VERSION = 1;
/** A small file can unpack to any size; past this it is not one of ours. */
const MAX_UNPACKED_BYTES = 256 * 1024 * 1024;

/** Waits here for the next start of the services. */
const STAGED_FILE = 'restore-pending.json.gz';
/** What the server held before the last restore, to go back to. */
const PREVIOUS_FILE = 'before-restore.json.gz';

const CONFIG = 'config.json';
const SECRET_KEY = 'secret.key';
const SENDSPIN_KEY = 'sendspin-identity.key';

/** A stored file: the text of a key, or the content of a JSON file. */
type FileContent = unknown;
type Files = Record<string, FileContent>;

type Backup = {
  files: Files;
  playlists: PlaylistBackup[];
  /** Replaced alert sounds: file name to base64. */
  alerts: Record<string, string>;
};

export type BackupServiceDeps = {
  getConfig: () => AudioServerConfig;
  serverVersion: string;
  alertFiles: AlertFilesPort;
  readAlertFile: (filename: string) => Promise<Buffer>;
  exportPlaylists: () => PlaylistBackup[];
  replacePlaylists: (playlists: PlaylistBackup[]) => void;
  /** Whether a stored network share is one this server would mount. */
  isUsableStorage: (value: unknown) => boolean;
  /** Called once files were replaced, for everything that keeps them in memory. */
  onFilesReplaced: () => void;
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const hasItems = (value: unknown): boolean =>
  isObject(value) && Array.isArray(value.items) && value.items.every(isObject);

/**
 * The files that make up a backup, each with the check it has to pass.
 *
 * A list of what belongs in it rather than of what does not: a file written into a backup lands on
 * the disk of another server, so nothing gets there that is not named here. Left out on purpose are
 * admin sessions, music, caches and everything that is found again by itself. The programs and
 * logins of Spotify Soloist are bound to their machine and are signed in again.
 */
function fileCheck(
  name: string,
  isUsableStorage: (value: unknown) => boolean,
): ((value: FileContent) => boolean) | null {
  switch (name) {
    case CONFIG:
      // Every config has these two; without them the server would start as a fresh one.
      return (value) =>
        isImportableConfig(value) && isObject(value.system) && isObject(value.content);
    case SECRET_KEY:
      return (value) => typeof value === 'string' && Buffer.from(value, 'base64').length === 32;
    case SENDSPIN_KEY:
      return (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
    case 'scenes.json':
      return (value) => Array.isArray(value) && parseSceneList(value).length === value.length;
    case 'customradio/stations.json':
      return (value) =>
        Array.isArray(value) &&
        value.every(
          (entry) =>
            isObject(entry) &&
            typeof entry.id === 'string' &&
            typeof entry.name === 'string' &&
            typeof entry.stream === 'string',
        );
    case 'storage/storages.json':
      return (value) =>
        isObject(value) && Array.isArray(value.storages) && value.storages.every(isUsableStorage);
    default:
      return /^(favorites|recents)\/(\d{1,10}|browser)\.json$/.test(name) ? hasItems : null;
  }
}

const FIXED_FILES = [
  CONFIG,
  SECRET_KEY,
  SENDSPIN_KEY,
  'scenes.json',
  'customradio/stations.json',
  'storage/storages.json',
];

function isPlaylist(value: unknown): value is PlaylistBackup {
  if (!isObject(value) || !Array.isArray(value.items)) {
    return false;
  }
  const textOrNull = (entry: unknown): boolean => entry === null || typeof entry === 'string';
  return (
    Number.isSafeInteger(value.id) &&
    (value.id as number) > 0 &&
    typeof value.name === 'string' &&
    Number.isFinite(value.created_at) &&
    Number.isFinite(value.updated_at) &&
    value.items.every(
      (item) =>
        isObject(item) &&
        typeof item.audiopath === 'string' &&
        [item.title, item.artist, item.album, item.cover, item.rel_path].every(textOrNull) &&
        (item.duration === null || Number.isFinite(item.duration)),
    )
  );
}

/**
 * Makes and restores complete backups.
 *
 * A restore is applied while the services are down, by the start that follows: running services
 * keep their state in memory and would write it over the restored files.
 */
export class BackupService implements BackupPort {
  private readonly log = createLogger('Core', 'Backup');
  /** Read from the staged backup, waiting for the library to be open. */
  private pending: Pick<Backup, 'playlists' | 'alerts'> | null = null;

  public constructor(private readonly deps: BackupServiceDeps) {}

  public async create(): Promise<Buffer> {
    const files = await this.readFiles();
    // The running config, since the file can be a moment behind it.
    files[CONFIG] = this.deps.getConfig();
    for (const [name, content] of Object.entries(files)) {
      // One damaged file must not make the whole backup one that cannot be restored.
      if (!fileCheck(name, this.deps.isUsableStorage)?.(content)) {
        if (name === CONFIG) {
          throw new BackupError('incomplete', name);
        }
        this.log.warn('left out of the backup because it is damaged', { name });
        delete files[name];
      }
    }
    this.requireKey(files);
    const packed = await zip(
      JSON.stringify({
        format: FORMAT,
        version: VERSION,
        createdAt: new Date().toISOString(),
        serverVersion: this.deps.serverVersion,
        files,
        playlists: this.deps.exportPlaylists(),
        alerts: await this.readAlerts(),
      }),
    );
    if (packed.length > MAX_BACKUP_BYTES) {
      throw new BackupError('too-large');
    }
    return packed;
  }

  public async stage(file: Buffer): Promise<void> {
    await this.parse(file);
    try {
      await writePrivate(resolveDataDir(PREVIOUS_FILE), await this.create());
    } catch (error) {
      // A server whose own state is damaged is the one that needs a restore most.
      if (!(error instanceof BackupError)) {
        throw error;
      }
      this.log.warn('no copy of the present state could be kept', { message: error.message });
    }
    await writePrivate(resolveDataDir(STAGED_FILE), file);
    this.log.info('backup accepted; applying it with the next start');
  }

  public async discardStaged(): Promise<void> {
    await fs.rm(resolveDataDir(STAGED_FILE), { force: true });
  }

  /**
   * Puts a staged backup's files in place. Has to run before anything reads its settings.
   *
   * Never throws: a server that cannot restore still has to start, with what it had before.
   */
  public async applyStagedFiles(): Promise<void> {
    const staged = resolveDataDir(STAGED_FILE);
    let backup: Backup;
    try {
      backup = await this.parse(await fs.readFile(staged));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.log.error('staged backup is unusable; ignoring it', { message: messageOf(error) });
        await this.discardStaged().catch(() => undefined);
      }
      return;
    }
    let before: Files | null = null;
    try {
      before = await this.readFiles();
      await this.replaceFiles(before, backup.files);
      this.pending = { playlists: backup.playlists, alerts: backup.alerts };
      // Sessions belong to the accounts that were there before.
      await fs.rm(resolveDataDir('sessions.json'), { force: true });
      this.log.info('backup restored', { files: Object.keys(backup.files).length });
    } catch (error) {
      this.log.error('restore failed; going back to the previous files', { message: messageOf(error) });
      if (before) {
        await this.undo(backup.files, before);
      }
    }
    this.deps.onFilesReplaced();
    await this.discardStaged().catch((error: unknown) => {
      this.log.warn('staged backup could not be removed', { message: messageOf(error) });
    });
  }

  /**
   * The rest of a restore, for once the library is open. True when there was something to do, so
   * the library should be read again.
   */
  public async applyStagedContent(): Promise<boolean> {
    const pending = this.pending;
    this.pending = null;
    if (!pending) {
      return false;
    }
    try {
      this.deps.replacePlaylists(pending.playlists);
    } catch (error) {
      this.log.error('playlists could not be restored', { message: messageOf(error) });
    }
    for (const alert of await this.deps.alertFiles.list().catch(() => [])) {
      const sound = Object.hasOwn(pending.alerts, alert.filename)
        ? pending.alerts[alert.filename]
        : undefined;
      try {
        if (sound) {
          await this.deps.alertFiles.update(alert.id, sound);
        } else if (alert.hasBackup) {
          await this.deps.alertFiles.revert(alert.id);
        }
      } catch (error) {
        // Several ids share one file, so the second revert finds nothing left to do.
        if (messageOf(error) !== 'no-alert-backup') {
          this.log.warn('alert sound could not be restored', {
            filename: alert.filename,
            message: messageOf(error),
          });
        }
      }
    }
    return true;
  }

  private async parse(file: Buffer): Promise<Backup> {
    let content: unknown;
    try {
      const unpacked = await unzip(file, { maxOutputLength: MAX_UNPACKED_BYTES });
      content = JSON.parse(unpacked.toString('utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') {
        throw new BackupError('too-large');
      }
      throw new BackupError('not-a-backup');
    }
    if (!isObject(content) || content.format !== FORMAT || typeof content.version !== 'number') {
      throw new BackupError('not-a-backup');
    }
    if (content.version > VERSION) {
      throw new BackupError('newer-version');
    }
    const { files, playlists, alerts } = content;
    if (!isObject(files) || !Object.hasOwn(files, CONFIG)) {
      throw new BackupError('incomplete', CONFIG);
    }
    for (const [name, value] of Object.entries(files)) {
      if (!fileCheck(name, this.deps.isUsableStorage)?.(value)) {
        throw new BackupError('incomplete', name);
      }
    }
    this.requireKey(files);
    if (!Array.isArray(playlists) || !playlists.every(isPlaylist)) {
      throw new BackupError('incomplete', 'playlists');
    }
    if (!isObject(alerts) || !Object.values(alerts).every((sound) => typeof sound === 'string')) {
      throw new BackupError('incomplete', 'alerts');
    }
    return { files, playlists, alerts: alerts as Record<string, string> };
  }

  /** Passwords without the key that opens them would lock everyone out of the restored server. */
  private requireKey(files: Files): void {
    const users = (files[CONFIG] as Partial<AudioServerConfig>).system?.users;
    const encrypted =
      Array.isArray(users) &&
      users.some((user) => typeof user?.password === 'string' && isEncrypted(user.password));
    if (encrypted && !Object.hasOwn(files, SECRET_KEY)) {
      throw new BackupError('incomplete', SECRET_KEY);
    }
  }

  /** The files on disk that belong in a backup. A damaged one is kept as its text. */
  private async readFiles(): Promise<Files> {
    const names = [...FIXED_FILES];
    for (const folder of ['favorites', 'recents']) {
      const entries = await fs.readdir(resolveDataDir(folder)).catch(() => []);
      names.push(
        ...entries
          .map((entry) => `${folder}/${entry}`)
          .filter((name) => fileCheck(name, this.deps.isUsableStorage) !== null),
      );
    }
    const files: Files = {};
    for (const name of names) {
      let raw: string;
      try {
        raw = await fs.readFile(resolveDataDir(name), 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          continue;
        }
        throw error;
      }
      files[name] = name.endsWith('.json') ? parseOrText(raw) : raw.trim();
    }
    return files;
  }

  /**
   * Makes `next` the files on disk where `current` was. A file `next` lacks is removed, except the
   * keys: without its own the server would only make up a new one.
   */
  private async replaceFiles(current: Files, next: Files): Promise<void> {
    for (const name of Object.keys(current)) {
      if (!Object.hasOwn(next, name) && name !== SECRET_KEY && name !== SENDSPIN_KEY) {
        await fs.rm(resolveDataDir(name), { force: true });
      }
    }
    // The config last: it is what the start reads first.
    const names = Object.keys(next).filter((name) => name !== CONFIG);
    if (Object.hasOwn(next, CONFIG)) {
      names.push(CONFIG);
    }
    for (const name of names) {
      const content = next[name];
      await writePrivate(
        resolveDataDir(name),
        typeof content === 'string' ? content : JSON.stringify(content, null, 2),
      );
    }
  }

  /** Brings back as much as can be: one file that resists must not keep the others changed. */
  private async undo(changed: Files, before: Files): Promise<void> {
    for (const name of new Set([...Object.keys(before), ...Object.keys(changed)])) {
      const file = Object.hasOwn(before, name) ? { [name]: before[name] } : {};
      await this.replaceFiles({ [name]: null }, file).catch((error: unknown) => {
        this.log.error('a file could not be brought back; the previous state is in the data folder', {
          name,
          copy: PREVIOUS_FILE,
          message: messageOf(error),
        });
      });
    }
  }

  private async readAlerts(): Promise<Record<string, string>> {
    const sounds: Record<string, string> = {};
    for (const alert of await this.deps.alertFiles.list()) {
      // Only a replaced sound has its original kept beside it; the others ship with the server.
      if (alert.hasBackup && !Object.hasOwn(sounds, alert.filename)) {
        sounds[alert.filename] = (await this.deps.readAlertFile(alert.filename)).toString('base64');
      }
    }
    return sounds;
  }
}

function parseOrText(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Written beside and moved into place, readable by this server only: backups hold logins. */
async function writePrivate(filePath: string, content: Buffer | string): Promise<void> {
  await ensureDir(path.dirname(filePath));
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, content, { mode: 0o600 });
    try {
      await fs.rename(temporary, filePath);
    } catch {
      // A bind-mounted file cannot be replaced, but it can be written over.
      await fs.copyFile(temporary, filePath);
    }
  } finally {
    await fs.rm(temporary, { force: true });
  }
}
