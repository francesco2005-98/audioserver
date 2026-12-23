import assert from 'node:assert/strict';
import { test } from './testHarness';
import { LoxoneRouter } from '../src/adapters/loxone/commands/router/loxoneRouter';
import { registerRoutes } from '../src/adapters/loxone/commands/router/routeRegistry';
import { redactConfigSecrets, REDACTED_PLACEHOLDER } from '../src/adapters/loxone/commands/handlers/configHandlers';
import { createAlertHandlers } from '../src/adapters/loxone/commands/handlers/alertHandlers';
import { parseEncodedPayload } from '../src/adapters/loxone/commands/utils/payload';

function buildRouter(overrides: Record<string, unknown> = {}): LoxoneRouter {
  const router = new LoxoneRouter();
  registerRoutes(router, {
    config: { macAddress: '504F94FF1BB3', servers: [], mdns: {} },
    notifier: {},
    loxoneNotifier: { projectForLoxone: (state: { id: number }) => ({ playerid: state.id }) },
    configService: {},
    configPort: {},
    zoneManager: { getState: (id: number) => (id === 5 ? { id } : undefined) },
    recentsManager: {},
    favoritesManager: {},
    groupManager: {},
    groupTracker: {},
    contentManager: {},
    alerts: {},
    ...overrides,
  } as never);
  return router;
}

test('a zone status has the shape of the events, with and without cfg/', async () => {
  const router = buildRouter();
  for (const command of ['audio/5/status', 'audio/cfg/5/status']) {
    const result = await router.dispatch(command);
    assert.deepEqual(result.payload, [{ playerid: 5 }], command);
    assert.equal(result.command, command);
  }
});

test('clearing the recently played list really clears it', async () => {
  const cleared: number[] = [];
  const router = buildRouter({
    recentsManager: {
      clear: async (id: number) => void cleared.push(id),
      get: async () => ({ items: [] }),
    },
  });
  await router.dispatch('audio/5/recent/clear');
  await router.dispatch('audio/5/recent/50');
  assert.deepEqual(cleared, [5]);
});

test('a command that fails is not run again through another route', async () => {
  const router = new LoxoneRouter();
  let runs = 0;
  router.registerPrefix('audio', 'audio/x/deep', () => {
    runs += 1;
    throw new Error('boom');
  });
  router.registerPrefix('audio', 'audio/x', () => {
    throw new Error('must not be reached');
  });
  const result = await router.dispatch('audio/x/deep');
  assert.equal(runs, 1);
  assert.deepEqual(result.payload, []);
});

test('a command without an implementation says so under its own name', async () => {
  const result = await buildRouter().dispatch('audio/cfg/speakertype/abc123');
  assert.equal(result.name, 'speakertype');
  assert.equal(result.command, 'audio/cfg/speakertype/abc123');
  assert.deepEqual(result.payload, { error: 'not-implemented' });
});

test('an encoded payload may contain a slash', () => {
  const payload = { players: [{ playerid: 1, name: '???>>>' }] };
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64');
  assert.ok(encoded.includes('/'), 'the sample must exercise the case');
  assert.deepEqual(parseEncodedPayload(`audio/cfg/volumes/${encoded}`, 3), payload);
  const plain = Buffer.from('{"a":1}').toString('base64');
  assert.deepEqual(parseEncodedPayload(`audio/cfg/volumes/${plain}/extra`, 3), { a: 1 });
});

test('announcing the word stop does not count as switching off', async () => {
  const calls: unknown[][] = [];
  const handlers = createAlertHandlers({
    handleGroupedAlert: async (...args: unknown[]) => {
      calls.push(args);
      return { success: true };
    },
  } as never);
  await handlers.audioGroupedAlert('audio/grouped/tts/1,2/stop');
  assert.deepEqual(calls[0], [1, 'tts', 'on', [1, 2], 'stop', undefined]);
  await handlers.audioGroupedAlert('audio/grouped/alarm/off/1,2');
  assert.deepEqual(calls[1]?.slice(0, 4), [1, 'alarm', 'off', [1, 2]]);
});

test('diagnosis leaves out the project, shared objects and logins in addresses', () => {
  const shared = { refreshToken: 'plain-token' };
  const out = redactConfigSecrets({
    rawAudioConfig: { crc32: 'abc', raw: [{ secret: 'x' }], rawString: 'whole project' },
    first: shared,
    second: shared,
    stream: 'http://user:pw@radio.example/live?key=123',
    pin: '1234',
  }) as Record<string, unknown>;
  const text = JSON.stringify(out);
  for (const secret of ['whole project', 'plain-token', 'user:pw', 'key=123', '1234']) {
    assert.ok(!text.includes(secret), secret);
  }
  assert.deepEqual(out.rawAudioConfig, { crc32: 'abc' });
  assert.deepEqual(out.second, { refreshToken: REDACTED_PLACEHOLDER });
});
