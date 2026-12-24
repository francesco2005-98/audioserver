import assert from 'node:assert/strict';
import { test } from './testHarness';
import { BrowserZoneRegistry } from '../src/application/zones/browserZoneRegistry';
import { SendspinGateway } from '../src/adapters/http/sendspin/sendspinGateway';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function setup() {
  const removed: number[] = [];
  const registry = new BrowserZoneRegistry({
    replaceZones: async () => undefined,
    removeZone: async (zoneId: number) => {
      await wait(15);
      removed.push(zoneId);
    },
  } as any);
  return { registry, removed };
}

test('a tab that comes back while its old zone is taken down gets a zone that stays', async () => {
  const { registry, removed } = setup();
  const old = await registry.register({ serial: 'browser-a' });
  const removal = registry.unregister(old.zoneId);
  const again = await registry.register({ serial: 'browser-a' });
  await removal;
  assert.notEqual(again.zoneId, old.zoneId);
  assert.deepEqual(registry.list().map((record) => record.zoneId), [again.zoneId]);
  assert.deepEqual(removed, [old.zoneId]);
});

test('a zone taken down twice at once is removed once', async () => {
  const { registry, removed } = setup();
  const { zoneId } = await registry.register({ serial: 'browser-a' });
  await Promise.all([registry.unregister(zoneId), registry.unregister(zoneId)]);
  assert.deepEqual(removed, [zoneId]);
});

test('the zone of an abandoned tab expires, a connected one never does', async () => {
  const { registry } = setup();
  const gateway = new SendspinGateway(registry) as any;
  const realNow = Date.now;
  try {
    await registry.register({ serial: 'browser-gone' });
    const live = await registry.register({ serial: 'browser-live' });
    // Registered through the API under an id without the browser prefix, and connected as well.
    const own = await registry.register({ serial: 'my-own-player' });
    const connected = new Map([['browser-live', 'Tab']]);
    gateway.reconcileBrowserZones(connected, new Set([...connected.keys(), 'my-own-player']));
    await wait(25);
    assert.equal(registry.list().length, 3, 'a reload has time to reconnect');
    Date.now = () => realNow() + 31_000;
    gateway.reconcileBrowserZones(connected, new Set([...connected.keys(), 'my-own-player']));
    await wait(25);
    assert.deepEqual(registry.list().map((record) => record.zoneId), [live.zoneId, own.zoneId]);
  } finally {
    Date.now = realNow;
    gateway.close();
  }
});
