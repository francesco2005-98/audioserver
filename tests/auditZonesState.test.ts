import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from './testHarness';
import { BeoLinkStateController } from '../src/application/zones/state/BeoLinkStateController';
import { MusicAssistantStateController } from '../src/application/zones/state/MusicAssistantStateController';
import { SonosStateController } from '../src/application/zones/state/SonosStateController';
import { StateControllerManager } from '../src/application/zones/state/StateControllerManager';
import { mapRepeatMode } from '../src/application/zones/state/musicassistant/maHelpers';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function beolink(maxVolume = 100): any {
  return new BeoLinkStateController({
    zone: {
      id: 1,
      name: 'Living',
      volumes: { maxVolume },
      output: { host: '127.0.0.1' },
    } as any,
    onStatePatch: () => undefined,
  });
}

async function withSpeaker(
  answer: (res: ServerResponse) => void,
  fn: (url: string, closed: () => number) => Promise<void>,
): Promise<void> {
  let closed = 0;
  const server = createServer((_req, res) => {
    res.on('close', () => {
      closed += 1;
    });
    answer(res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, () => closed);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('a BeoLink controller stopped while connecting does not come alive afterwards', async () => {
  await withSpeaker(
    (res) => {
      setTimeout(() => {
        res.writeHead(200);
        res.write('\n');
      }, 60);
    },
    async (url, closed) => {
      const controller = beolink();
      controller.notifyUrl = url;
      const connecting = controller.connect();
      await wait(30);
      await controller.stop();
      await connecting;
      await wait(80);
      assert.equal(controller.stream, null);
      assert.equal(closed(), 1, 'the request is given up as well');
    },
  );
});

test('stopping a connected BeoLink controller closes its connection', async () => {
  await withSpeaker(
    (res) => {
      res.writeHead(200);
      res.write('\n');
    },
    async (url, closed) => {
      const controller = beolink();
      controller.notifyUrl = url;
      await controller.connect();
      assert.notEqual(controller.stream, null);
      await controller.stop();
      await wait(40);
      assert.equal(closed(), 1);
    },
  );
});

test('a BeoLink speaker that drops the connection is reconnected, not fatal', async () => {
  await withSpeaker(
    (res) => {
      res.writeHead(200);
      res.write('\n');
      setTimeout(() => res.destroy(), 20);
    },
    async (url) => {
      const uncaught: unknown[] = [];
      const listeners = process.listeners('uncaughtException');
      const onUncaught = (error: unknown) => uncaught.push(error);
      process.removeAllListeners('uncaughtException');
      process.on('uncaughtException', onUncaught);
      const controller = beolink();
      let reconnects = 0;
      controller.scheduleReconnect = () => {
        reconnects += 1;
      };
      controller.notifyUrl = url;
      try {
        await controller.connect();
        await wait(80);
        assert.deepEqual(uncaught, []);
        assert.ok(reconnects >= 1);
      } finally {
        await controller.stop();
        process.off('uncaughtException', onUncaught);
        listeners.forEach((listener) => process.on('uncaughtException', listener));
      }
    },
  );
});

test('a BeoLink volume stays under the maximum of the zone', async () => {
  const controller = beolink(40);
  controller.coverBaseOrigin = 'http://127.0.0.1:8080';
  controller.lastKnownVolumeMax = 90;
  const bodies: string[] = [];
  controller.sendSingleRequest = async (_command: string, request: { body?: string }) => {
    bodies.push(request.body ?? '');
    return true;
  };
  controller.handleCommand('volume', '80');
  await wait(5);
  assert.match(bodies[0] ?? '', /\b40\b/);
});

function musicAssistant(maxVolume = 100) {
  const mirrored: number[] = [];
  const controller = new MusicAssistantStateController({
    zone: { id: 1, name: 'Living', volumes: { maxVolume } } as any,
    configPort: {} as any,
    onStatePatch: () => undefined,
    onQueueMirror: (_zone: number, items: any[]) => mirrored.push(items.length),
  } as any) as any;
  return { controller, mirrored };
}

test('a Music Assistant controller stopped while connecting stays stopped', async () => {
  const { controller } = musicAssistant();
  let connected = () => {};
  const used: string[] = [];
  const api = new Proxy(
    {},
    {
      get: (_target, name) => {
        if (name === 'connect') {
          return () => new Promise<void>((resolve) => (connected = resolve));
        }
        return () => {
          used.push(String(name));
          return () => undefined;
        };
      },
    },
  );
  controller.resolvePlayer = () => ({ api, playerId: 'p1' });
  const starting = controller.start();
  await wait(5);
  controller.stop();
  connected();
  await starting;
  assert.deepEqual(used, ['release']);
  assert.equal(controller.timeTicker, null);
  assert.equal(controller.heartbeatTimer, null);
});

test('a queue change during a Music Assistant fetch is fetched too', async () => {
  const { controller, mirrored } = musicAssistant();
  const row = (name: string) => ({
    queue_item_id: name,
    name,
    media_item: { uri: `library://track/${name}`, name, media_type: 'track' },
  });
  const answers = [
    [row('a'), row('b'), row('d')],
    [row('a'), row('c'), row('d')],
    [],
    [row('a'), row('c'), row('d')],
  ];
  let fetches = 0;
  controller.api = {
    getQueueItems: async () => {
      const answer = answers[fetches];
      fetches += 1;
      await wait(10);
      return answer;
    },
    release: () => undefined,
  };
  controller.queueId = 'q1';
  const first = controller.refreshQueueItems();
  void controller.refreshQueueItems();
  void controller.refreshQueueItems();
  await first;
  await wait(30);
  assert.equal(fetches, 2, 'one more fetch, however many changes came in');
  assert.deepEqual(mirrored, [3, 3], 'a swap in the middle of the queue is a change');
  await controller.refreshQueueItems();
  await controller.refreshQueueItems();
  assert.deepEqual(mirrored, [3, 3, 0, 3], 'the same queue after an empty one is news');
  controller.stop();
});

test('a Music Assistant volume stays under the maximum of the zone', async () => {
  const { controller } = musicAssistant(35);
  const calls: unknown[][] = [];
  controller.playerId = 'p1';
  controller.effectivePlayerId = 'p1';
  controller.api = new Proxy(
    {},
    {
      get: (_target, name) => async (...args: unknown[]) => {
        calls.push([name, ...args]);
      },
    },
  );
  controller.handleCommand('volume_set', '80');
  await wait(5);
  const sent = JSON.stringify(calls);
  assert.match(sent, /\b35\b/);
  assert.doesNotMatch(sent, /\b80\b/);
});

test('Music Assistant repeat modes arrive as the numbers Loxone uses', () => {
  assert.deepEqual(['off', 'all', 'one'].map((mode) => mapRepeatMode(mode)), [0, 1, 3]);
});

test('a Sonos client that never says goodbye does not hold up a config push', async () => {
  const controller = new SonosStateController({
    zone: { id: 5, name: 'Office', output: { host: '127.0.0.1' } } as any,
    configPort: { getSystemConfig: () => ({ audioserver: { ip: '127.0.0.1' } }) } as any,
    onStatePatch: () => undefined,
  } as any) as any;
  controller.client = { disconnect: () => new Promise(() => undefined) };
  const outcome = await Promise.race([
    Promise.resolve(controller.stop()).then(() => 'stopped'),
    wait(12_000).then(() => 'hung'),
  ]);
  assert.equal(outcome, 'stopped');
});

test('a state controller that failed to start is stopped, and a newer one is left in place', async () => {
  const manager = new StateControllerManager({
    onStatePatch: () => undefined,
    configPort: {} as any,
  }) as any;
  let stops = 0;
  const replacement = { start: async () => undefined, stop: () => undefined };
  manager.createController = () => ({
    start: async () => {
      manager.controllers.set(1, replacement);
      throw new Error('no player');
    },
    stop: () => {
      stops += 1;
    },
  });
  await manager.startForZone({ id: 1, name: 'Living' });
  assert.equal(stops, 1);
  assert.equal(manager.controllers.get(1), replacement);
});
