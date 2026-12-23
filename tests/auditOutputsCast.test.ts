import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from './testHarness';
import * as loader from '../src/adapters/outputs/googleCast/googlecastLoader';
import { GoogleCastOutput } from '../src/adapters/outputs/googleCast/googleCastOutput';
import { SnapcastCastOutput } from '../src/adapters/outputs/googleCast/snapcastCastOutput';
import type { ConfigPort } from '../src/ports/ConfigPort';
import type { PlaybackSession } from '../src/ports/types/playback';
import { makeOutputPortsFake } from './fakes/outputPorts';

type Loader = { loadGoogleCastModule: typeof loader.loadGoogleCastModule };

const configPort = {
  getSystemConfig: () => ({ audioserver: { ip: '10.0.0.2' } }),
  getConfig: () => ({ zones: [] }),
} as unknown as ConfigPort;

const session = {
  zoneId: 2,
  playbackSource: { kind: 'pipe' },
  stream: { id: 's', url: '/streams/2/current.flac' },
  metadata: { title: 'x' },
} as unknown as PlaybackSession;

type Device = EventEmitter & Record<string, any> & { calls: string[] };

function fakeDevice(): Device {
  const device = new EventEmitter() as Device;
  device.calls = [];
  const record = (name: string) => async () => {
    device.calls.push(name);
  };
  device.getSession = () => ({ appId: 'CC1AD845' });
  device.media = {
    load: async () => {
      device.calls.push('load');
      return { status: [{ mediaSessionId: 1 }] };
    },
    getStatusModel: async () => ({ playerState: 'PLAYING' }),
    stopCurrent: record('stop'),
    pauseCurrent: record('pause'),
    playCurrent: record('play'),
  };
  device.volume = { setVolume: async (v: number) => void device.calls.push(`volume ${v}`) };
  device.launchApp = record('launch');
  device.disconnect = record('disconnect');
  return device;
}

/** Runs `body` with a Cast module whose `connect` waits for `open()` and hands out new devices. */
async function withCast(
  body: (env: { devices: Device[]; open: () => void }) => Promise<void>,
): Promise<void> {
  const original = (loader as Loader).loadGoogleCastModule;
  const devices: Device[] = [];
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  class BaseController extends EventEmitter {}
  (loader as Loader).loadGoogleCastModule = (async () => ({
    BaseController,
    connect: async () => {
      const device = fakeDevice();
      devices.push(device);
      await opened;
      return device;
    },
  })) as unknown as typeof loader.loadGoogleCastModule;
  try {
    await body({ devices, open });
  } finally {
    (loader as Loader).loadGoogleCastModule = original;
  }
}

function cast(): { output: GoogleCastOutput; commands: string[][] } {
  const commands: string[][] = [];
  const ports = makeOutputPortsFake(configPort);
  ports.zoneManager = {
    ...ports.zoneManager,
    handleCommand: (_zone: number, ...command: string[]) => void commands.push(command),
  } as never;
  return { output: new GoogleCastOutput(2, 'Kitchen', { host: '10.0.0.9' }, ports), commands };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));

test('a Cast stop while the speaker is being dialled is not followed by the load', () =>
  withCast(async ({ devices, open }) => {
    const { output } = cast();
    const playing = output.play(session);
    await settle();
    await output.stop(null);
    open();
    await playing;
    assert.deepEqual(devices[0]!.calls, []);
  }));

test('two Cast plays at once share one connection', () =>
  withCast(async ({ devices, open }) => {
    const { output } = cast();
    const plays = [output.play(session), output.play(session)];
    await settle();
    open();
    await Promise.all(plays);
    assert.equal(devices.length, 1);
  }));

test('a Cast connection that comes up after the zone was replaced is closed', () =>
  withCast(async ({ devices, open }) => {
    const { output } = cast();
    const playing = output.play(session);
    await settle();
    await output.dispose();
    open();
    await playing;
    assert.deepEqual(devices[0]!.calls, ['disconnect']);
    assert.equal(output.isReady(), false);
  }));

test('a late event of a replaced Cast client leaves the new connection alone', () =>
  withCast(async ({ devices, open }) => {
    open();
    const { output } = cast();
    await output.play(session);
    devices[0]!.emit('disconnected');
    assert.equal(output.isReady(), false);
    await output.play(session);
    devices[0]!.emit('disconnected');
    assert.equal(output.isReady(), true);
  }));

test('a cancelled Cast load does not cost the device its lossless stream, a refused one does', () =>
  withCast(async ({ devices, open }) => {
    open();
    const { output } = cast();
    await output.play(session);
    devices[0]!.media.load = async () => {
      throw new Error('Load cancelled');
    };
    await output.stop(null);
    await output.play(session);
    assert.equal(output.getPreferredOutput().profile, 'flac');
    devices[0]!.media.load = async () => {
      throw new Error('Load failed');
    };
    await output.stop(null);
    await output.play(session);
    assert.equal(output.getPreferredOutput().profile, 'mp3');
  }));

test('turning a Cast device back to its earlier level is seen as a change', () =>
  withCast(async ({ devices, open }) => {
    open();
    const { output, commands } = cast();
    await output.play(session);
    await output.setVolume(30);
    devices[0]!.emit('volumeChanged', { level: 0.3 });
    assert.deepEqual(commands, [], 'our own echo');
    devices[0]!.emit('volumeChanged', { level: 0.5 });
    assert.deepEqual(commands, [['volume_set', '50']]);
  }));

test('a volume set before the Cast speaker is connected is applied, not overruled by it', () =>
  withCast(async ({ devices, open }) => {
    open();
    const { output, commands } = cast();
    await output.setVolume(20);
    await output.play(session);
    assert.ok(devices[0]!.calls.includes('volume 0.2'));
    assert.deepEqual(commands, []);
  }));

test('a Snapcast Cast receiver is set up again after a stop', () =>
  withCast(async ({ devices, open }) => {
    open();
    const sent: unknown[] = [];
    const output = new SnapcastCastOutput(2, 'Kitchen', { host: '10.0.0.9' }, makeOutputPortsFake(configPort)) as any;
    const launch = output.startApp.bind(output);
    output.startApp = async () => {
      output.castDevice.addAppController = () => ({
        sendMessage: async (payload: { type: string }) => void sent.push(payload.type),
      });
      await launch();
    };
    output.ensurePcmStream = async () => undefined;
    await output.play(session);
    await output.stop(null);
    await output.play(session);
    assert.equal(devices.length, 2);
    assert.deepEqual(sent, ['setup', 'setup'], 'the fresh receiver is told which stream to play');
  }));
