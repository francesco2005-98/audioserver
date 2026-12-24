import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createLogger } from '@/shared/logging/logger';
import { bestEffort } from '@/shared/bestEffort';
import { ensureDir, readJson, resolveDataDir, writeJson } from '@/shared/utils/file';
import { explainMountFailure } from './mountDiagnostics';

export interface StorageConfig {
  id: string;
  name: string;
  server: string;
  folder: string;
  type: string;
  username?: string;
  password?: string;
  guest?: boolean;
  options?: string;
}

interface StorageFilePayload {
  storages: StorageConfig[];
}

const log = createLogger('Content', 'Storage');
const execFileAsync = promisify(execFile);
// Holds the share passwords, so it lives outside data/music: everything in there is
// served under /music and over the media shares.
const STORAGE_PATH = resolveDataDir('storage', 'storages.json');
const FORMER_STORAGE_PATH = resolveDataDir('music', 'nas', 'storage.json');
const CREDENTIALS_DIR = resolveDataDir('storage', 'credentials');
const NAS_DIR_TIMEOUT_MS = 3000;
const NAS_MOUNT_TIMEOUT_MS = 8000;
const NAS_CHECK_TIMEOUT_MS = 4000;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function loadStorageFile(): Promise<StorageFilePayload> {
  await ensureDir(path.dirname(STORAGE_PATH));

  // The former file was the leading copy, so while it exists it wins. Moving it takes the
  // passwords out of the publicly served music folder.
  const former = await readJson<StorageFilePayload>(FORMER_STORAGE_PATH);
  if (Array.isArray(former?.storages)) {
    await saveStorageFile(former.storages);
    await fsp.rm(FORMER_STORAGE_PATH, { force: true });
    log.info('storage settings moved out of the music folder', { storages: former.storages.length });
    return { storages: former.storages };
  }

  const current = await readJson<StorageFilePayload>(STORAGE_PATH);
  return { storages: Array.isArray(current?.storages) ? current.storages : [] };
}

async function saveStorageFile(storages: StorageConfig[]): Promise<void> {
  await ensureDir(path.dirname(STORAGE_PATH));
  await writeJson(STORAGE_PATH, { storages });
  await bestEffort(() => fsp.chmod(STORAGE_PATH, 0o600), {
    fallback: undefined,
    onError: 'debug',
    log,
    label: 'storage file chmod failed',
  });
}

const STORAGE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** The id names a folder that gets mounted on and cleaned up, so it must be a single plain name. */
export function isValidStorageId(id: unknown): id is string {
  return typeof id === 'string' && STORAGE_ID_PATTERN.test(id);
}

export function getStorageMountPath(id: string): string {
  if (!isValidStorageId(id)) {
    throw new Error('invalid storage id');
  }
  return path.join(resolveDataDir('music', 'nas'), id);
}

// Control characters would end a line of the credentials file or an argument.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/** Refuses values that would mean something else to `mount` than what the field says. */
function assertMountable(cfg: StorageConfig): void {
  for (const field of ['name', 'server', 'folder', 'username', 'password', 'options'] as const) {
    const value = cfg[field];
    if (value === undefined || value === null) {
      continue;
    }
    if (typeof value !== 'string' || CONTROL_CHARACTERS.test(value)) {
      throw new Error(`invalid storage ${field}`);
    }
  }
  if (!cfg.server || /[\s/\\,]/.test(cfg.server)) {
    throw new Error('invalid storage server');
  }
  if (!cfg.folder) {
    throw new Error('invalid storage folder');
  }
  // `credentials=` reads any local file and sends its login to the server named above.
  if (splitMountOptions(cfg.options).some((opt) => /^cred(entials)?\s*=/i.test(opt))) {
    throw new Error('invalid storage options');
  }
}

/** Whether a stored share from elsewhere, such as a backup, is one this server would have added. */
export function isUsableStorage(value: unknown): boolean {
  if (!value || typeof value !== 'object' || !isValidStorageId((value as StorageConfig).id)) {
    return false;
  }
  try {
    assertMountable(value as StorageConfig);
    return true;
  } catch {
    return false;
  }
}

/** Where the login is handed to mount.cifs. Never inside the music folder. */
function credentialsPathFor(id: string): string {
  return path.join(CREDENTIALS_DIR, `${id}.cifs`);
}

/**
 * Removes a mount folder without ever deleting what a share holds: only an empty
 * folder goes. A recursive delete here would run on the NAS itself when the
 * unmount did not take.
 */
async function removeMountFolder(id: string, mountPoint: string): Promise<void> {
  const cleanup = { fallback: undefined, onError: 'debug', log, context: { mountPoint } } as const;
  await bestEffort(() => fsp.rm(credentialsPathFor(id), { force: true }), {
    ...cleanup,
    label: 'credentials cleanup failed',
  });
  await bestEffort(() => fsp.rm(`${mountPoint}.mountsig`, { force: true }), {
    ...cleanup,
    label: 'mount signature cleanup failed',
  });
  if (await checkMount(mountPoint)) {
    return;
  }
  await bestEffort(() => fsp.rm(path.join(mountPoint, '.cifs-credentials'), { force: true }), {
    ...cleanup,
    label: 'former credentials cleanup failed',
  });
  await bestEffort(() => fsp.rmdir(mountPoint), { ...cleanup, label: 'mount point cleanup failed' });
}

function splitMountOptions(raw?: string): string[] {
  return (raw ?? '')
    .split(',')
    .map((opt) => opt.trim())
    .filter(Boolean);
}

/** `ro`/`rw` from the user win over the default `rw`. The rest is appended once. */
function mountAccess(userOpts: string[]): { access: 'ro' | 'rw'; rest: string[] } {
  const access = userOpts.find((opt) => opt === 'ro' || opt === 'rw') ?? 'rw';
  return { access, rest: userOpts.filter((opt) => opt !== 'ro' && opt !== 'rw') };
}

function redactMountOptions(optString: string): string {
  return optString.replace(/pass(word)?=[^,]+/gi, 'password=***');
}

/** Changes to server, path, credentials or options must remount. The file stores a hash, not the password. */
function mountSignature(cfg: StorageConfig): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        server: cfg.server,
        folder: cfg.folder,
        type: cfg.type,
        username: cfg.username ?? '',
        guest: !!cfg.guest,
        options: cfg.options ?? '',
        password: cfg.password ?? '',
      }),
    )
    .digest('hex');
}

export function storageForClients(storage: StorageConfig): Omit<StorageConfig, 'password'> {
  const copy: StorageConfig = { ...storage };
  delete copy.password;
  return copy;
}

async function mountStorage(cfg: StorageConfig, dir: string): Promise<void> {
  if (cfg.type.toLowerCase() !== 'cifs') {
    throw new Error(`Unsupported storage type "${cfg.type}" (only "cifs" is supported)`);
  }

  assertMountable(cfg);

  const unc = `//${cfg.server}/${cfg.folder}`;
  // No iocharset here: CIFS already defaults to UTF-8. Forcing iocharset=utf8
  // breaks mounts on Linux 6.6+, where nls_utf8 is built into the kernel instead
  // of a loadable module, so mount.cifs aborts with "iocharset utf8 not found"
  // before any SMB negotiation (#321). A share that needs a different charset can
  // still pass iocharset=… through the per-storage options field below.
  const userOpts = splitMountOptions(cfg.options);
  const { access, rest } = mountAccess(userOpts);
  const options: string[] = [access, 'file_mode=0644', 'dir_mode=0755'];
  const inlineCreds: string[] = [];
  let credentialsPath: string | undefined;

  if (cfg.guest) {
    options.push('guest');
  } else if (cfg.username) {
    if (cfg.password && cfg.password.trim()) {
      credentialsPath = credentialsPathFor(cfg.id);
      const credsPath = credentialsPath;
      const content = `username=${cfg.username}\npassword=${cfg.password}\n`;
      // Best-effort credentials file; mount will fall back to inline creds or fail later.
      await bestEffort(
        async () => {
          await fsp.mkdir(CREDENTIALS_DIR, { recursive: true, mode: 0o700 });
          await fsp.writeFile(credsPath, content, { encoding: 'utf8', mode: 0o600 });
        },
        {
          fallback: undefined,
          onError: 'debug',
          log,
          label: 'credentials file write failed',
          context: { dir },
        },
      );
      await bestEffort(() => fsp.chmod(credsPath, 0o600), {
        fallback: undefined,
        onError: 'debug',
        log,
        label: 'credentials chmod failed',
        context: { dir },
      });
      options.push(`credentials=${credsPath}`);
    } else {
      options.push(`username=${cfg.username}`);
    }
    // Inline options are comma-separated, so a login that contains one only works from the file.
    if (!cfg.username.includes(',') && !cfg.password?.includes(',')) {
      inlineCreds.push(`username=${cfg.username}`);
      if (cfg.password && cfg.password.trim()) {
        inlineCreds.push(`password=${cfg.password}`);
      }
    }
  }

  options.push(...rest);

  const attemptMount = async (opts: string[]): Promise<void> => {
    const optString = opts.join(',');
    const mountArgs = ['-t', 'cifs', unc, dir, '-o', optString];
    log.debug('mounting storage', { unc, dir, options: redactMountOptions(optString) });
    await execFileAsync('mount', mountArgs, { timeout: NAS_MOUNT_TIMEOUT_MS });
  };

  const tryMountWithFallback = async (opts: string[]): Promise<void> => {
    try {
      await attemptMount(opts);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/read-only/i.test(msg)) {
        const roOptions = opts.map((opt) => (opt === 'rw' ? 'ro' : opt));
        await attemptMount(roOptions);
        return;
      }
      throw err;
    }
  };

  try {
    await tryMountWithFallback(options);
    return;
  } catch (primaryErr) {
    // If credentials file was used, try inline username/password as a fallback (matches simple CLI mount).
    if (inlineCreds.length) {
      const inlineOptions = [access, 'file_mode=0644', 'dir_mode=0755', ...inlineCreds, ...rest];
      try {
        await tryMountWithFallback(inlineOptions);
        return;
      } catch (inlineErr) {
        if (credentialsPath) {
          // Best-effort cleanup; a missing credentials file is harmless.
          await bestEffort(() => fsp.rm(credentialsPath, { force: true }), {
            fallback: undefined,
            onError: 'debug',
            log,
            label: 'credentials cleanup failed',
            context: { dir },
          });
        }
        const msg = inlineErr instanceof Error ? inlineErr.message : String(inlineErr);
        log.error('mount failed (inline fallback)', { unc, dir, message: msg });
        throw new Error(await explainMountFailure(msg));
      }
    }

    if (credentialsPath) {
      // Best-effort cleanup; missing credentials file is harmless.
      await bestEffort(() => fsp.rm(credentialsPath, { force: true }), {
        fallback: undefined,
        onError: 'debug',
        log,
        label: 'credentials cleanup failed',
        context: { dir },
      });
    }
    const msg = primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
    log.error('mount failed', { unc, dir, message: msg });
    throw new Error(await explainMountFailure(msg));
  }
}

async function checkMount(dir: string): Promise<boolean> {
  // Best-effort check; if mount output can't be read, treat as not mounted.
  return bestEffort(
    async () => {
      const { stdout } = await execFileAsync('mount', [], { timeout: NAS_CHECK_TIMEOUT_MS });
      const output = typeof stdout === 'string' ? stdout : String(stdout ?? '');
      return output.includes(` ${dir} `);
    },
    {
      fallback: false,
      onError: 'debug',
      log,
      label: 'mount check failed',
      context: { dir },
    },
  );
}

async function probeMount(dir: string): Promise<boolean> {
  // fsp.access on a stale CIFS mount throws ESTALE immediately; timeout guards against hangs.
  return bestEffort(
    async () => {
      await withTimeout(fsp.access(dir), NAS_CHECK_TIMEOUT_MS, 'probe nas mount');
      return true;
    },
    { fallback: false, onError: 'debug', log, label: 'mount probe failed', context: { dir } },
  );
}

export async function listStorages(): Promise<StorageConfig[]> {
  const file = await loadStorageFile();
  return file.storages;
}

export async function addStorage(
  config: Omit<StorageConfig, 'id'> & { id?: string },
): Promise<StorageConfig> {
  const id = config.id || `storage-${Date.now()}`;
  if (!isValidStorageId(id)) {
    throw new Error('invalid storage id');
  }
  const file = await loadStorageFile();
  const existing = file.storages.find((entry) => entry.id === id);
  if (existing) {
    // This path is open to the LAN. Pointing a share at another server must not take the
    // stored login along, or that server receives it.
    const moved = existing.server.trim().toLowerCase() !== String(config.server ?? '').trim().toLowerCase();
    if (moved && !config.guest && !config.password?.trim()) {
      throw new Error('invalid storage password');
    }
    return updateStorage(id, config);
  }
  const storage: StorageConfig = { ...config, id };

  assertMountable(storage);
  const mountPoint = getStorageMountPath(storage.id);
  await ensureDir(mountPoint);

  try {
    await mountStorage(storage, mountPoint);
  } catch (err) {
    await removeMountFolder(storage.id, mountPoint);
    throw err;
  }

  await bestEffort(() => fsp.writeFile(`${mountPoint}.mountsig`, mountSignature(storage)), {
    fallback: undefined,
    onError: 'debug',
    log,
    label: 'mount signature write failed',
    context: { id: storage.id },
  });

  const updated = [...file.storages, storage];
  await saveStorageFile(updated);
  log.info('mounted storage', { id: storage.id, name: storage.name, mountPoint });
  return storage;
}

export async function updateStorage(
  id: string,
  patch: Partial<Omit<StorageConfig, 'id'>>,
): Promise<StorageConfig> {
  const file = await loadStorageFile();
  const idx = file.storages.findIndex((storage) => storage.id === id);
  if (idx === -1) {
    throw new Error(`Unknown storage "${id}"`);
  }
  const previous = file.storages[idx]!;
  const password =
    typeof patch.password === 'string' && patch.password.trim() ? patch.password : previous.password;
  const next: StorageConfig = { ...previous, ...patch, id, password };
  // Checked before the working mount is taken down.
  assertMountable(next);
  const mountPoint = getStorageMountPath(id);
  await ensureDir(mountPoint);
  try {
    await execFileAsync('umount', [mountPoint]);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.debug('storage unmount before update failed', { mountPoint, message });
  }
  try {
    await mountStorage(next, mountPoint);
  } catch (err) {
    await bestEffort(() => mountStorage(previous, mountPoint), {
      fallback: undefined,
      onError: 'debug',
      log,
      label: 'remount of previous storage failed',
      context: { id },
    });
    throw err;
  }
  const updated = file.storages.slice();
  updated[idx] = next;
  await saveStorageFile(updated);
  await bestEffort(() => fsp.writeFile(`${mountPoint}.mountsig`, mountSignature(next)), {
    fallback: undefined,
    onError: 'debug',
    log,
    label: 'mount signature write failed',
    context: { id },
  });
  log.info('updated storage', { id, name: next.name });
  return next;
}

export async function deleteStorage(id: string): Promise<void> {
  const file = await loadStorageFile();
  const idx = file.storages.findIndex((storage) => storage.id === id);
  if (idx === -1) {
    return;
  }

  const storage = file.storages[idx]!;
  const mountPoint = getStorageMountPath(storage.id);

  try {
    await execFileAsync('umount', [mountPoint]);
  } catch (error) {
    // Best-effort unmount; proceed with cleanup even if already unmounted.
    const message = error instanceof Error ? error.message : String(error);
    log.debug('storage unmount failed', { mountPoint, message });
  }

  // A file still playing from the share keeps a plain umount busy.
  if (await checkMount(mountPoint)) {
    await bestEffort(() => execFileAsync('umount', ['-l', mountPoint], { timeout: NAS_CHECK_TIMEOUT_MS }), {
      fallback: undefined,
      onError: 'debug',
      log,
      label: 'lazy umount failed',
      context: { mountPoint },
    });
  }
  await removeMountFolder(storage.id, mountPoint);

  const updated = file.storages.filter((entry) => entry.id !== id);
  await saveStorageFile(updated);
  log.info('deleted storage', { id: storage.id, name: storage.name });
}

export async function ensureNasMounts(baseDir: string): Promise<void> {
  // Best-effort listing; if storage config is unreadable, skip mounting.
  const storages = await bestEffort(() => listStorages(), {
    fallback: [],
    onError: 'debug',
    log,
    label: 'list storages failed',
  });

  for (const storage of storages) {
    if (!isValidStorageId(storage.id)) {
      log.warn('skipping storage with an unusable id', { id: storage.id, name: storage.name });
      continue;
    }
    const mountRoot = path.join(baseDir, 'nas', String(storage.id));
    const meta = { id: storage.id, name: storage.name, mountRoot };
    try {
      await withTimeout(ensureDir(mountRoot), NAS_DIR_TIMEOUT_MS, 'ensure nas mount dir');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.warn('nas mount dir unavailable; skipping', { ...meta, message });
      continue;
    }

    const sigPath = `${mountRoot}.mountsig`;
    const expected = mountSignature(storage);
    const recorded = await bestEffort(() => fsp.readFile(sigPath, 'utf8'), {
      fallback: '',
      onError: 'debug',
      log,
      label: 'mount signature read failed',
      context: { id: storage.id },
    });
    const mounted = await checkMount(mountRoot);
    if (mounted) {
      const healthy = await probeMount(mountRoot);
      if (healthy && recorded.trim() === expected) {
        log.info('storage already mounted', { id: storage.id, name: storage.name });
        continue;
      }
      log.warn('NAS mount out of date; remounting', { id: storage.id, name: storage.name });
      await bestEffort(() => execFileAsync('umount', ['-l', mountRoot], { timeout: NAS_CHECK_TIMEOUT_MS }), {
        fallback: undefined,
        onError: 'debug',
        log,
        label: 'lazy umount failed',
        context: { mountRoot },
      });
    } else {
      log.warn('mounting NAS storage', { id: storage.id, name: storage.name });
    }

    try {
      await mountStorage(storage, mountRoot);
      await bestEffort(() => fsp.writeFile(sigPath, expected), {
        fallback: undefined,
        onError: 'debug',
        log,
        label: 'mount signature write failed',
        context: { id: storage.id },
      });
      log.info('mounted NAS storage', { id: storage.id, name: storage.name, mountRoot });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.error('failed to mount NAS storage', { id: storage.id, name: storage.name, message });
    }
  }
}
