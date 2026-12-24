import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from './testHarness';
import { AirplayLaneSender } from '../src/adapters/outputs/airplay/laneSender';
import { Ap2Sender } from '../src/adapters/outputs/airplay/ap2Sender';
import { AirPlayOutput } from '../src/adapters/outputs/airplay/airplayOutput';
import { PcmRing } from '../src/adapters/outputs/airplay/pcmRing';
import { MusicAssistantOutput } from '../src/adapters/outputs/musicassistant/musicAssistantOutput';
import type { ConfigPort } from '../src/ports/ConfigPort';
import type { PlaybackSession } from '../src/ports/types/playback';
import { makeOutputPortsFake } from './fakes/outputPorts';

const context = { zoneId: 3, zoneName: 'Bath' };

test('an AirPlay stop during the handshake ends the session that handshake opens', async () => {
  const lane = new AirplayLaneSender({ host: '10.0.0.5' }, context) as any;
  const calls: string[] = [];
  let answer = (_ok: boolean): void => undefined;
  lane.ap2.start = () => new Promise<boolean>((resolve) => (answer = resolve));
  lane.ap2.stop = () => calls.push('ap2 stop');
  lane.raop.start = async () => {
    calls.push('raop start');
    return true;
  };
  const starting = lane.start(new PassThrough(), 20);
  lane.stop();
  calls.length = 0;
  answer(true);
  assert.equal(await starting, false);
  assert.deepEqual(calls, ['ap2 stop']);
  assert.equal(lane.isRunning(), false);
});

test('AirPlay 2 giving up before RAOP was tried does not stop the zone', () => {
  const reasons: string[] = [];
  const lane = new AirplayLaneSender(
    { host: '10.0.0.5', onUnavailable: (reason) => reasons.push(reason) },
    context,
  ) as any;
  lane.ap2.config.onUnavailable('PTP timing unavailable');
  assert.deepEqual(reasons, []);
  lane.active = lane.ap2;
  lane.ap2.config.onUnavailable('receiver closed the control channel');
  assert.deepEqual(reasons, ['receiver closed the control channel']);
});

test('a track picked while an AirPlay 2 zone is paused is sent', () => {
  const sender = new Ap2Sender({ host: '10.0.0.5' }, context) as any;
  sender.sender = {};
  sender.pump = () => undefined;
  try {
    sender.startSendLoop();
    sender.pause();
    sender.rebind(new PassThrough());
    assert.equal(sender.paused, false);
    assert.notEqual(sender.sendTimer, null, 'the send loop runs again');
  } finally {
    sender.stopSendLoop();
  }
});

test('priming ends as soon as the source is taken away', async () => {
  const ring = new PcmRing();
  ring.attach(new PassThrough());
  const primed = ring.waitForPrime(400, 5_000);
  const startedAt = Date.now();
  ring.detach();
  assert.equal(await primed, false);
  assert.ok(Date.now() - startedAt < 1_000);
});

test('an AirPlay pause during the start holds the device once it is up', async () => {
  const ports = makeOutputPortsFake({} as ConfigPort);
  const stream = new PassThrough();
  stream.write(Buffer.alloc(64));
  ports.engine = { ...ports.engine, hasSession: () => true, createStream: () => stream } as never;
  const output = new AirPlayOutput(3, 'Bath', { host: '10.0.0.5' }, ports, 20) as any;
  const calls: string[] = [];
  let answer = (_ok: boolean): void => undefined;
  output.sender = {
    isRunning: () => false,
    start: () => new Promise<boolean>((resolve) => (answer = resolve)),
    pause: () => calls.push('pause'),
    stop: () => undefined,
    setVolume: async () => undefined,
    updateMetadata: () => undefined,
  };
  output.streamSession.getStream = () => stream;
  const playing = output.play({
    playbackSource: { kind: 'pipe' },
    stream: { id: 's' },
    metadata: {},
  } as unknown as PlaybackSession);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await output.pause(null);
  calls.length = 0;
  answer(true);
  await playing;
  assert.deepEqual(calls, ['pause']);
  assert.equal(output.isRunning(), false);
  await output.dispose();
});

test('Music Assistant commands follow the player the stream went to', async () => {
  const output = new MusicAssistantOutput(3, 'Bath', { bridgeId: 'b', playerId: 'ap001122334455' }, {
    getConfig: () => ({}),
    getSystemConfig: () => ({ audioserver: { ip: '10.0.0.2' } }),
  } as unknown as ConfigPort) as any;
  const commands: string[][] = [];
  let released = 0;
  output.api = {
    connect: async () => undefined,
    getAllPlayers: async () => [{ player_id: 'up001122334455' }],
    playMedia: async () => true,
    playerCommand: async (id: string, command: string) => void commands.push([id, command]),
    release: () => (released += 1),
  };
  await output.play({ stream: { id: 's' } } as unknown as PlaybackSession);
  await output.pause(null);
  await output.setVolume(10);
  assert.deepEqual(commands, [
    ['up001122334455', 'pause'],
    ['up001122334455', 'volume_set'],
  ]);

  output.dispose();
  output.acquireApi = () => assert.fail('a disposed output takes no new hold on the bridge');
  await output.setVolume(20);
  assert.equal(released, 1);
});
