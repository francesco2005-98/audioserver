import { API_BASE, serverOrigin } from '../config/apiConfig';
import { requestBlob, requestOk } from './http';

export async function downloadBackup(): Promise<Blob> {
  return requestBlob(`${API_BASE}/backup`, { errorMessage: 'Failed to create the backup' });
}

/** Resolves once the server has accepted the file; it then restarts by itself. */
export async function restoreBackup(file: Blob): Promise<void> {
  await requestOk(`${API_BASE}/backup/restore`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: file,
    errorMessage: 'Failed to restore the backup',
  });
}

/**
 * Waits for the restart that follows a restore. False when the server is not back in time.
 *
 * The first look comes late enough for the restart to have begun, or the answer would still be
 * from before it.
 */
export async function waitForRestart(timeoutMs = 120_000, stepMs = 1_500): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    await new Promise((resolve) => window.setTimeout(resolve, stepMs));
    try {
      const res = await fetch(`${serverOrigin()}/api/v1/ready`, { cache: 'no-store' });
      if (res.ok) return true;
    } catch {
      // The server is down for a moment, which is what is being waited for.
    }
  }
  return false;
}
