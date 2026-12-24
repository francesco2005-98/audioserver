import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Route } from '@/adapters/http/adminApi/routeTypes';
import {
  BackupError,
  MAX_BACKUP_BYTES,
  type BackupPort,
  type BackupProblem,
} from '@/ports/BackupPort';
import type { ComponentLogger } from '@/shared/logging/logger';

export type BackupHandlerDeps = {
  log: ComponentLogger;
  backup: BackupPort;
  onSoftRestart?: () => Promise<boolean>;
  readBinaryBody: (req: IncomingMessage, res: ServerResponse, max: number) => Promise<Buffer | null>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
};

const PROBLEMS: Record<BackupProblem, string> = {
  'not-a-backup': 'This file is not a complete backup of an audioserver.',
  'newer-version': 'This backup comes from a newer version. Update this server first.',
  incomplete: 'This backup is damaged and was not restored.',
  'too-large': 'This backup is too large.',
};

export function buildBackupRoutes(deps: BackupHandlerDeps): Route[] {
  return [
    { method: 'GET', pattern: /^\/backup$/, handler: (_req, res) => handleDownload(res, deps) },
    {
      method: 'POST',
      pattern: /^\/backup\/restore$/,
      handler: (req, res) => handleRestore(req, res, deps),
    },
  ];
}

async function handleDownload(res: ServerResponse, deps: BackupHandlerDeps): Promise<void> {
  let file: Buffer;
  try {
    file = await deps.backup.create();
  } catch (error) {
    refuse(error, 500, res, deps);
    return;
  }
  const day = new Date().toISOString().slice(0, 10);
  res.writeHead(200, {
    // Not declared as gzip-encoded: a browser would unpack it and save something else.
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="audioserver-backup-${day}.json.gz"`,
    'Content-Length': file.length,
    'Cache-Control': 'no-store',
  });
  res.end(file);
}

/** Answers first and restarts after, because the restart takes this connection with it. */
async function handleRestore(
  req: IncomingMessage,
  res: ServerResponse,
  deps: BackupHandlerDeps,
): Promise<void> {
  const restart = deps.onSoftRestart;
  if (!restart) {
    deps.sendJson(res, 501, { error: 'restart-not-supported' });
    return;
  }
  const file = await deps.readBinaryBody(req, res, MAX_BACKUP_BYTES);
  if (res.writableEnded) {
    return;
  }
  try {
    await deps.backup.stage(file ?? Buffer.alloc(0));
  } catch (error) {
    refuse(error, 400, res, deps);
    return;
  }
  deps.sendJson(res, 202, { ok: true, restarting: true });
  setTimeout(() => {
    void (async () => {
      const restarted = await restart().catch(() => false);
      if (!restarted) {
        // Otherwise it would come into effect at some later restart nobody connects with it.
        deps.log.error('restart after a restore did not complete');
        await deps.backup.discardStaged();
      }
    })().catch((error: unknown) => deps.log.error('discarding the backup failed', { error }));
  }, 100);
}

function refuse(error: unknown, status: number, res: ServerResponse, deps: BackupHandlerDeps): void {
  if (!(error instanceof BackupError)) {
    throw error;
  }
  deps.log.warn('backup refused', { problem: error.problem, part: error.part });
  deps.sendJson(res, status, { error: error.problem, message: PROBLEMS[error.problem] });
}
