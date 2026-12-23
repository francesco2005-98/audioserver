import assert from 'node:assert/strict';
import { test } from './testHarness';
import { LoxoneConfigService } from '../src/adapters/loxone/services/loxoneConfigService';
import { changeAudioserverSerial } from '../src/adapters/loxone/services/loxoneConfigService';
import { ServerHeartbeat } from '../src/adapters/loxone/ws/serverHeartbeat';
import type { ConfigPort } from '../src/ports/ConfigPort';
import type { AudioServerConfig } from '../src/domain/config/types';

const BASE = '504F94A00001';

function setup(overrides: Record<string, unknown> = {}) {
  const config = {
    system: {
      miniserver: { ip: '', serial: '', port: 80, protocol: 'http' },
      audioserver: { macId: BASE, name: 'Unconfigured', uuid: '', paired: false, extensions: [], ...overrides },
    },
    rawAudioConfig: { raw: null, rawString: '', crc32: null },
    zones: [],
    inputs: {},
    groups: {},
  } as unknown as AudioServerConfig;
  const port = {
    getConfig: () => config,
    getSystemConfig: () => config.system,
    updateConfig: async (mutate: (cfg: AudioServerConfig) => void | Promise<void>) => {
      await mutate(config);
    },
  } as unknown as ConfigPort;
  const service = new LoxoneConfigService(
    { replaceAll: async () => undefined } as never,
    port,
    { refreshFromConfig: () => undefined } as never,
    {} as never,
  );
  const deploy = (section: Record<string, unknown>, serial = BASE): Promise<string | null> => {
    const raw = [{ [serial]: { name: 'Haus', uuid: 'u', players: [], ...section } }];
    return service.setRawAudioConfig({ raw, rawString: JSON.stringify(raw) });
  };
  const serials = (): string[] => config.system.audioserver.extensions.map((entry) => entry.mac);
  return { config, port, service, deploy, serials };
}

const player = (id: number, channel: string) => ({
  playerid: id,
  name: `Raum ${id}`,
  uuid: `p${id}`,
  outputs: [{ channels: [{ id: channel }] }],
});

test('an extension added here survives deploys until the project lists it', async () => {
  const { service, deploy, serials } = setup();
  const { mac } = await service.addExtension();
  await deploy({ extensions: [] });
  assert.deepEqual(serials(), [mac]);
  await deploy({ extensions: [{ serial: mac, name: 'Garten' }] });
  assert.deepEqual(service.getCurrentConfigInfo().extensions, [{ serial: mac, mac, name: 'Garten' }]);
});

test('an extension deleted in Loxone Config goes with the next deploy', async () => {
  const { service, deploy, serials } = setup();
  const { mac } = await service.addExtension();
  await deploy({ extensions: [{ serial: mac, name: 'Garten' }] });
  await deploy({ extensions: [] });
  assert.deepEqual(serials(), []);
});

test('an entry without a serial never takes the serial of a later one', async () => {
  const { config, deploy, serials } = setup();
  await deploy({
    extensions: [{ name: 'Ohne Serial' }, { serial: '504F94A00002', name: 'Bad' }, null],
    players: [player(4, '504F94A00002#1')],
  });
  assert.deepEqual(serials(), ['504F94A00003', '504F94A00002']);
  const names = new Map(config.system.audioserver.extensions.map((entry) => [entry.mac, entry.name]));
  assert.equal(names.get(config.zones[0]!.sourceMac), 'Bad');
});

test('serials with separators match the zones on that extension', async () => {
  const { config, deploy, serials } = setup();
  await deploy({
    extensions: [{ serial: '50:4f:94:a0:00:02', name: 'Bad' }],
    players: [player(1, '504f94a00002#2')],
  });
  assert.deepEqual(serials(), ['504F94A00002']);
  assert.equal(config.zones[0]!.sourceMac, '504F94A00002');
});

test('removing the first of two extensions does not give the next one a name that is taken', async () => {
  const { service, config } = setup();
  const first = await service.addExtension();
  await service.addExtension();
  await service.removeExtension(first.mac);
  await service.addExtension();
  const names = config.system.audioserver.extensions.map((entry) => entry.name).sort();
  assert.deepEqual(names, ['Stereo Extension 1', 'Stereo Extension 2']);
});

test('removing an unknown extension or one that carries zones is refused', async () => {
  const { service, deploy, serials } = setup();
  await deploy({
    extensions: [{ serial: '504F94A00002', name: 'Bad' }],
    players: [player(1, '504F94A00002#1')],
  });
  await assert.rejects(service.removeExtension('504F94A00002'), /extension-in-use/);
  await assert.rejects(service.removeExtension('504F94A000FF'), /extension-not-found/);
  assert.deepEqual(serials(), ['504F94A00002']);
});

test('a project for other servers leaves the stored one and its checksum alone', async () => {
  const { config, service } = setup();
  const raw = [{ '504F94B00001': { players: [] } }, { '504F94B00002': { players: [] } }];
  const crc = await service.setRawAudioConfig({ raw, rawString: JSON.stringify(raw) });
  assert.equal(crc, null);
  assert.equal(config.rawAudioConfig.crc32, null);
  assert.equal(config.system.audioserver.paired, false);
});

test('players without a usable id are skipped instead of becoming zone 0', async () => {
  const { config, deploy } = setup();
  await deploy({ players: [player(0, `${BASE}#1`), null, player(2, `${BASE}#1`), player(2, `${BASE}#2`)] });
  assert.deepEqual(config.zones.map((zone) => zone.id), [2]);
});

test('a new serial takes the own zones along and asks for the project again', async () => {
  const { config, service, deploy } = setup();
  const { mac } = await service.addExtension();
  await deploy({
    extensions: [{ serial: mac, name: 'Bad' }],
    players: [player(1, `${BASE}#1`), player(2, `${mac}#1`)],
  });
  assert.ok(config.rawAudioConfig.crc32);
  changeAudioserverSerial(config, '504F94C00001');
  assert.deepEqual(config.zones.map((zone) => zone.sourceMac), ['504F94C00001', mac]);
  assert.equal(config.rawAudioConfig.crc32, null);
});

test('both channels of every extension are announced once the server is paired', async () => {
  const { port, service, deploy } = setup();
  const { mac } = await service.addExtension();
  const sent: string[] = [];
  const heartbeat = new ServerHeartbeat({ broadcastMessage: (text: string) => sent.push(text) } as never);
  heartbeat.emit(port);
  assert.equal(sent.length, 0);
  await deploy({ extensions: [] });
  heartbeat.emit(port);
  const events = (JSON.parse(sent[0]!) as { hw_event: Array<{ client_id: string }> }).hw_event;
  const clients = new Set(events.map((event) => event.client_id));
  assert.deepEqual([...clients], [`${BASE}#1`, `${mac}#1`, `${mac}#2`]);
});

test('a changed miniserver address is not trusted for logins until it is confirmed', async () => {
  const { config, deploy } = setup();
  await deploy({ ip: '127.0.0.1', port: 1 });
  assert.equal(config.system.miniserver.loginHost, '127.0.0.1');
  await deploy({ ip: '127.0.0.2', port: 1 });
  assert.equal(config.system.miniserver.ip, '127.0.0.2');
  assert.equal(config.system.miniserver.loginHost, '127.0.0.1');
});
