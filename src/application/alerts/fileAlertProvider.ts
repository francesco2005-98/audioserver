import path from 'node:path';
import { alertFilename } from '@/application/alerts/alertFileManager';
import { probeAlertDurationSeconds } from '@/application/alerts/alertClipDuration';
import type { AlertMediaResource } from '@/application/alerts/types';

const ALERTS_DIR = path.resolve(process.cwd(), 'public', 'alerts');
/** Names the API and the Loxone routes also accept for a sound that is filed under another id. */
const ALERT_TYPE_ALIASES = new Map([
  ['fire', 'firealarm'],
  ['alarmclock', 'buzzer'],
  ['alarm-clock', 'buzzer'],
]);
const LOOPING_ALERT_TYPES = new Set(['alarm', 'firealarm']);

export class FileAlertProvider {
  public async resolve(type: string): Promise<AlertMediaResource | undefined> {
    const id = ALERT_TYPE_ALIASES.get(type) ?? type;
    const filename = alertFilename(id);
    if (!filename) {
      return undefined;
    }
    const shouldLoop = LOOPING_ALERT_TYPES.has(id.toLowerCase());
    return this.buildResource(filename, type, shouldLoop);
  }

  public async resolveUploaded(filename: string): Promise<AlertMediaResource | undefined> {
    if (!filename) {
      return undefined;
    }
    const relativePath = normalizeAlertRelativePath(`cache/${filename}`);
    if (!relativePath) {
      return undefined;
    }
    return this.buildResource(relativePath, filename);
  }

  public async resolveRelative(relativePath: string, title?: string): Promise<AlertMediaResource | undefined> {
    const normalized = normalizeAlertRelativePath(relativePath);
    if (!normalized) {
      return undefined;
    }
    const fallbackTitle = normalized.split('/').pop() ?? normalized;
    return this.buildResource(normalized, title ?? fallbackTitle);
  }

  private async buildResource(
    relativePath: string,
    title: string,
    loop = false,
  ): Promise<AlertMediaResource | undefined> {
    const encodedPath = encodeAlertPath(relativePath);
    const url = `${loop ? 'alerts-loop' : 'alerts'}://${encodedPath}`;
    const duration = loop ? undefined : await this.resolveDuration(relativePath);

    return {
      title,
      relativePath,
      url,
      loop: loop || undefined,
      duration,
    };
  }

  private async resolveDuration(relativePath: string): Promise<number | undefined> {
    const parts = relativePath.split('/').map((p) => {
      try {
        return decodeURIComponent(p);
      } catch {
        return p;
      }
    });
    const abs = path.resolve(ALERTS_DIR, ...parts);
    if (!abs.startsWith(ALERTS_DIR + path.sep)) {
      return undefined;
    }
    return probeAlertDurationSeconds(abs);
  }
}

function encodeAlertPath(relative: string): string {
  return relative
    .split(/[\\/]/)
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function normalizeAlertRelativePath(input: string): string | null {
  if (!input?.trim()) {
    return null;
  }
  const parts = input
    .split(/[\\/]/)
    .map((segment) => segment.trim())
    .filter(Boolean);
  if (!parts.length) {
    return null;
  }
  if (parts.some((segment) => segment === '.' || segment === '..')) {
    return null;
  }
  return parts.join('/');
}
