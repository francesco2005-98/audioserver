/** A room, as far as this screen needs to know one. */
export type ZoneRef = { id: number; name: string };

/**
 * What the rest of the configuration already points at.
 *
 * The ids on this screen are stable, opaque strings — `audioserver-beosound9000-a01ec20a` — because a
 * zone's output holds one and renaming a room must not move the audio. Useful, and unreadable: so
 * every place a device is spoken for is resolved back to the name of the thing that spoke for it.
 */
export type Usage = {
  /** Speaker client id → the room whose output it is. */
  players: Record<string, ZoneRef>;
  /** Input client id → the name of the line-in it feeds. */
  sources: Record<string, string>;
  /** Device id → the room using its Bluetooth radio. */
  bluetooth: Record<string, ZoneRef>;
  /** Device id → the room its Beoremote drives. */
  remotes: Record<string, ZoneRef>;
  /** Every room by id, so a number stored on a device can still be named. */
  zones: Record<number, string>;
};

export const EMPTY_USAGE: Usage = { players: {}, sources: {}, bluetooth: {}, remotes: {}, zones: {} };

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Read every reference to a Sendspin client or a Audioserver Client device out of the server config.
 *
 * Mirrors what the server itself checks before letting a device be forgotten, so the screen and the
 * refusal agree on what "in use" means.
 */
export function readUsage(raw: unknown): Usage {
  const config = asRecord(asRecord(raw).config);
  const usage: Usage = { players: {}, sources: {}, bluetooth: {}, remotes: {}, zones: {} };

  const clientConfig = asRecord(config.audioserverClients);
  const devices = (Array.isArray(clientConfig.devices) ? clientConfig.devices : []).map(asRecord);
  /**
   * The device a room means: the one it names, else the one that says it is this room, else the box
   * that plays it. Most rooms name none, so reading only the name would show their radio as unused.
   */
  const deviceOf = (zoneId: number, outputs: unknown[], named: string): string => {
    if (named) return named;
    const claimed = devices.find((device) => device.zoneId === zoneId);
    if (claimed) return text(claimed.deviceId);
    const output = outputs.map(asRecord).find((candidate) => candidate.id === 'sendspin');
    const clientId = text(output?.clientId);
    if (!clientId) return '';
    const owner = devices.find((device) =>
      (Array.isArray(device.players) ? device.players : []).some(
        (player) => text(asRecord(player).clientId) === clientId,
      ),
    );
    return text(owner?.deviceId);
  };

  const zones = Array.isArray(config.zones) ? config.zones : [];
  for (const entry of zones) {
    const zone = asRecord(entry);
    const id = Number(zone.id);
    if (!Number.isFinite(id)) continue;
    const ref: ZoneRef = { id, name: text(zone.name) || `Zone ${id}` };
    usage.zones[id] = ref.name;

    const outputs = [zone.output, ...(Array.isArray(zone.transports) ? zone.transports : [])];
    for (const candidate of outputs) {
      const output = asRecord(candidate);
      const clientId = text(output.clientId);
      if (clientId) usage.players[clientId] = ref;
      // Satellites are either bare client ids or objects carrying one.
      for (const satellite of Array.isArray(output.satellites) ? output.satellites : []) {
        const satelliteId =
          typeof satellite === 'string' ? satellite.trim() : text(asRecord(satellite).clientId);
        if (satelliteId) usage.players[satelliteId] = ref;
      }
    }

    // First room wins, as on the server: a device has one radio and serves one room with it.
    const inputs = asRecord(zone.inputs);
    const bluetooth = asRecord(inputs.bluetooth);
    if (bluetooth.enabled === true) {
      const deviceId = deviceOf(id, outputs, text(bluetooth.deviceId));
      if (deviceId) usage.bluetooth[deviceId] ??= ref;
    }
    const remote = asRecord(inputs.beoremote);
    if (remote.enabled !== false) {
      const deviceId = deviceOf(id, outputs, text(remote.deviceId));
      if (deviceId) usage.remotes[deviceId] ??= ref;
    }
  }

  const lineIns = asRecord(asRecord(config.inputs).lineIn);
  for (const entry of Array.isArray(lineIns.inputs) ? lineIns.inputs : []) {
    const input = asRecord(entry);
    const source = asRecord(input.source);
    if (text(source.type).toLowerCase() !== 'sendspin') continue;
    const clientId = text(source.clientId) || text(source.client_id);
    if (clientId) usage.sources[clientId] = text(input.name) || clientId;
  }

  return usage;
}
