import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from './testHarness';
import {
  PowerManager,
  SystemPowerManagerExecutor,
  type PowerManagerExecutor,
} from '../src/application/zones/services/powerManager';
import { SharedPowerGroupManager } from '../src/application/zones/services/sharedPowerGroupManager';
import { AlertsCoordinator } from '../src/application/zones/AlertsCoordinator';

// Every config push from the Miniserver rebuilds the zones while rooms are playing. A relay that is
// on at that moment has to stay known to somebody, or the amp behind it stays on for good.

class FakeExecutor implements PowerManagerExecutor {
  public signals: Array<0 | 1> = [];
  public targets: string[] = [];

  public async execute(action: any, signal: 0 | 1): Promise<void> {
    this.signals.push(signal);
    this.targets.push(JSON.stringify(action));
  }
}

const log = {
  debug: () => {},
  spam: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  isEnabled: () => false,
} as any;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const playing = { mode: 'play' } as any;
const stopped = { mode: 'stop' } as any;

function zone(id: number, onUrl: string | null): any {
  return {
    id,
    name: `Zone ${id}`,
    volumes: {},
    powerManager: onUrl
      ? { offDelayMs: 0, url: { enabled: true, onUrl, offUrl: 'http://amp/off' } }
      : undefined,
  };
}

test('a config push that drops a playing zone switches its relay off', async () => {
  const executor = new FakeExecutor();
  const pm = new PowerManager(log, executor);
  pm.onStatePatch(1, zone(1, 'http://amp/on'), playing, playing);
  await wait(10);
  pm.clearForReconfigure([zone(2, null)]);
  await wait(10);
  assert.deepEqual(executor.signals, [1, 0]);
});

test('a config push that changes what a playing zone switches releases the old relay', async () => {
  const executor = new FakeExecutor();
  const pm = new PowerManager(log, executor);
  pm.onStatePatch(1, zone(1, 'http://amp/on'), playing, playing);
  await wait(10);
  pm.clearForReconfigure([zone(1, 'http://other/on')]);
  await wait(10);
  assert.deepEqual(executor.signals, [1, 0]);
  assert.equal(executor.targets[1], executor.targets[0]);
});

test('a config push that leaves the relay alone does not click it', async () => {
  const executor = new FakeExecutor();
  const pm = new PowerManager(log, executor);
  pm.onStatePatch(1, zone(1, 'http://amp/on'), playing, playing);
  await wait(10);
  pm.clearForReconfigure([zone(1, 'http://amp/on')]);
  await wait(10);
  assert.deepEqual(executor.signals, [1]);
});

const group = (pin: number) =>
  [{ id: 'amp', powerManager: { offDelayMs: 0, gpio: { enabled: true, pin } } }] as any;
const member = (id: number) =>
  ({ id, name: `Zone ${id}`, volumes: {}, powerManager: { powerGroupId: 'amp' } }) as any;

test('a shared amp still goes off when the last room stops after a config push', async () => {
  const executor = new FakeExecutor();
  const manager = new SharedPowerGroupManager(log, executor);
  manager.configure(group(22), [member(1), member(2)]);
  manager.onStatePatch(1, playing, playing);
  await wait(10);
  manager.configure(group(22), [member(1), member(2)]);
  await wait(10);
  assert.deepEqual(executor.signals, [1]);
  manager.onStatePatch(1, stopped, stopped);
  await wait(10);
  assert.deepEqual(executor.signals, [1, 0]);
});

test('a shared amp goes off when its group, or its only playing room, leaves the configuration', async () => {
  for (const next of [
    { groups: [], zones: [member(1)] },
    { groups: group(22), zones: [member(2)] },
  ]) {
    const executor = new FakeExecutor();
    const manager = new SharedPowerGroupManager(log, executor);
    manager.configure(group(22), [member(1), member(2)]);
    manager.onStatePatch(1, playing, playing);
    await wait(10);
    manager.configure(next.groups, next.zones);
    await wait(10);
    assert.deepEqual(executor.signals, [1, 0]);
  }
});

test('an unusable redirect from a power URL fails the switch instead of the process', async () => {
  const server = createServer((_req, res) => {
    res.writeHead(302, { Location: 'http://[broken' });
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/on`;
    await assert.rejects(
      new SystemPowerManagerExecutor().execute({ type: 'url', config: { onUrl: url, offUrl: url } } as any, 1),
      /redirect/,
    );
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('an alert cut off by a config push leaves no gain or timer behind', async () => {
  const gains: Array<number | null> = [];
  const floors: Array<number | null> = [];
  const coordinator = new AlertsCoordinator({
    zones: { get: () => undefined },
    log,
    zoneAudioPrefs: {
      setTransientGainDb: (_zone: number, gain: number | null) => gains.push(gain),
      setAlertPreDelayFloorMs: (_zone: number, floor: number | null) => floors.push(floor),
    },
  } as any);
  let fired = false;
  const ctx = {
    id: 1,
    alert: {
      stopTimer: setTimeout(() => {
        fired = true;
      }, 10),
    },
  } as any;
  coordinator.discardAlert(ctx);
  await wait(25);
  assert.equal(fired, false);
  assert.equal(ctx.alert, undefined);
  assert.deepEqual([gains, floors], [[null], [null]]);
});
