import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from './testHarness';
import { InputSourceConfigurator } from '../src/application/zones/services/InputSourceConfigurator';
import { fadeController } from '../src/application/zones/fadeController';
import { createRecentsManager } from '../src/application/zones/recents/recentsManager';
import { createFavoritesManager } from '../src/application/zones/favorites/favoritesManager';
import { buildBridgeRegistry } from '../src/domain/zones/bridgeIdentity';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function withTempCwd(fn: () => Promise<void>): Promise<void> {
  const originalCwd = process.cwd();
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zones-misc-test-'));
  process.chdir(tempDir);
  try {
    await fn();
  } finally {
    process.chdir(originalCwd);
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

test('an input that lost the zone no longer moves its clock, pauses or stops it', () => {
  const calls: string[] = [];
  const controllers: Record<string, any> = {};
  const zone: any = { activeInput: 'spotify' };
  const track = (name: string) => () => calls.push(name);
  const configurator = new InputSourceConfigurator({
    inputsPort: new Proxy(
      {},
      { get: (_target, name) => (controller: unknown) => (controllers[String(name)] = controller) },
    ),
    zoneRepo: { get: () => zone },
    playback: {
      updateInputTiming: track('timing'),
      pauseInputSource: track('pause'),
      resumeInputSource: track('resume'),
      stopInputSource: track('stop'),
    },
  } as any);
  configurator.configure();
  const drive = (controller: any) => {
    controller.updateTiming(1, 10, 100);
    controller.pausePlayback(1);
    controller.resumePlayback(1);
    controller.stopPlayback(1);
  };
  for (const name of ['configureAirplay', 'configureDlna', 'configureBluetooth']) {
    drive(controllers[name]);
  }
  assert.deepEqual(calls, []);
  zone.activeInput = 'dlna';
  drive(controllers.configureDlna);
  assert.deepEqual(calls, ['timing', 'pause', 'resume', 'stop']);
});

test('a gentle wake ends when the zone is stopped and does not fight a volume set by hand', async () => {
  const run = async (interfere: (state: any) => void) => {
    const state = { mode: 'play', volume: 0 };
    const sent: number[] = [];
    const controller = new (Object.getPrototypeOf(fadeController).constructor)();
    controller.initOnce({
      zoneManager: {
        getZoneVolumes: () => ({ default: 30, buzzer: 30 }),
        getZoneState: () => state,
        keepVolumeOnNextStart: () => undefined,
        handleCommand: (_zone: number, _command: string, payload: string) => {
          state.volume = Number(payload);
          sent.push(state.volume);
        },
      },
    });
    void controller.fadeIn(10, 6000);
    await wait(2300);
    interfere(state);
    await wait(2100);
    controller.cancel(10);
    return sent;
  };
  const [stopped, turnedDown] = await Promise.all([
    run((state) => (state.mode = 'stop')),
    run((state) => (state.volume = 3)),
  ]);
  assert.deepEqual(stopped, [0, 10]);
  assert.deepEqual(turnedDown, [0, 10]);
});

test('a recent takes the cover the provider knows when the queue row has an empty one', async () => {
  await withTempCwd(async () => {
    const recents = createRecentsManager({
      notifier: { notifyRecentlyPlayedChanged: () => {} } as any,
      contentPort: {
        getDefaultSpotifyAccountId: () => null,
        getBridgeRegistry: () => buildBridgeRegistry([]),
        resolveMetadata: async () => ({ coverurl: 'http://covers/a.jpg', album: 'Album', artist: 'Artist' }),
      } as any,
    });
    await recents.record(3, {
      audiopath: 'spotify:track:4uLU6hMCjMI75M1A2tKUQC',
      title: 'Song',
      coverurl: '',
      album: '',
      artist: '',
    } as any);
    const [item] = (await recents.get(3)).items;
    assert.equal(item?.album, 'Album');
    assert.equal(item?.artist, 'Artist');
    assert.equal(item?.coverurl, 'http://covers/a.jpg');
  });
});

test('two favourites added at the same time are both kept', async () => {
  await withTempCwd(async () => {
    const favorites = createFavoritesManager({
      notifier: { notifyRoomFavoritesChanged: () => {} } as any,
      contentPort: { resolveMetadata: async () => null } as any,
    });
    favorites.initOnce({ zoneManager: { getState: () => undefined } as any });
    await Promise.all([
      favorites.add(4, 'One', 'library:local:track:b64_b25l'),
      favorites.add(4, 'Two', 'library:local:track:b64_dHdv'),
    ]);
    const { items } = await favorites.get(4);
    assert.deepEqual(items.map((item) => item.name).sort(), ['One', 'Two']);
  });
});
