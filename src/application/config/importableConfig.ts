import type { AudioServerConfig } from '@/domain/config/types';

/** Sections of the wrong shape would be saved and then break every start that reads them. */
export function isImportableConfig(body: unknown): body is Partial<AudioServerConfig> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return false;
  }
  const config = body as Record<string, unknown>;
  const isObject = (value: unknown): boolean =>
    Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  if (config.zones !== undefined && !(Array.isArray(config.zones) && config.zones.every(isObject))) {
    return false;
  }
  if (config.system !== undefined) {
    const system = config.system as Record<string, unknown> | null;
    if (!isObject(system) || !isObject(system?.audioserver)) {
      return false;
    }
  }
  return ['content', 'inputs', 'groups', 'rawAudioConfig'].every(
    (key) => config[key] === undefined || isObject(config[key]),
  );
}
