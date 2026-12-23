import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { test } from './testHarness';
import { LoginThrottle } from '../src/adapters/http/adminApi/auth/loginThrottle';
import { buildAuthRoutes } from '../src/adapters/http/adminApi/auth/authHandlers';
import { isPublicAdminApiRoute } from '../src/adapters/http/adminApi/auth/adminSessionStore';
import { MiniserverAuthClient } from '../src/adapters/http/adminApi/auth/miniserverAuthClient';
import { MiniserverAuthError } from '../src/adapters/http/adminApi/auth/types';
import { buildUsersRoutes } from '../src/adapters/http/adminApi/users/usersHandlers';
import { encryptSecret } from '../src/application/auth/secretStore';
import { hasAdminUser, listUsers, verifyUser } from '../src/application/auth/localUsers';
import type { AudioServerConfig, UserAccount } from '../src/domain/config/types';
import type { ConfigPort } from '../src/ports/ConfigPort';

const silentLog = { debug() {}, info() {}, warn() {}, error() {}, spam() {} } as never;

function makePort(users: UserAccount[], loxoneEnabled = false): ConfigPort {
  const cfg = {
    system: {
      users,
      audioserver: { loxoneEnabled },
      miniserver: { ip: '192.0.2.1', port: 80, protocol: 'http' },
    },
  } as unknown as AudioServerConfig;
  return {
    getConfig: () => cfg,
    updateConfig: async (mutator: (config: AudioServerConfig) => void | Promise<void>) => {
      await mutator(cfg);
      return cfg;
    },
  } as unknown as ConfigPort;
}

type Answer = { status: number; body: Record<string, unknown>; headers: Record<string, string> };

function makeApi(
  port: ConfigPort,
  verify: () => Promise<{ tokenRights: number | null }> = async () => ({ tokenRights: 1 }),
) {
  const revoked: Array<{ username: string; kept: boolean }> = [];
  const sessionStore = {
    create: (username: string) => ({ id: 'id', username, createdAt: 1, expiresAt: 2 }),
    buildCookie: () => 'cookie',
    revokeUser: (username: string, keep?: unknown) => revoked.push({ username, kept: keep !== undefined }),
  } as never;
  const shared = {
    configPort: port,
    sessionStore,
    log: silentLog,
    readJsonBody: async (req: unknown) => {
      const { body } = req as { body: () => Promise<unknown> };
      return body();
    },
    sendJson: (res: unknown, status: number, body: unknown) => {
      Object.assign(res as object, { status, body });
    },
  };
  const routes = [
    ...buildAuthRoutes({
      ...shared,
      miniserverAuthClient: { verifyAdminCredentials: verify } as never,
    }),
    ...buildUsersRoutes(shared),
  ];
  const call = async (
    method: string,
    path: string,
    body: unknown = null,
    options: { address?: string; bodyReady?: Promise<void> } = {},
  ): Promise<Answer> => {
    const answer: Answer = { status: 0, body: {}, headers: {} };
    const res = Object.assign(answer, {
      setHeader: (name: string, value: string) => (answer.headers[name] = value),
    });
    const req = {
      socket: { remoteAddress: options.address ?? '192.0.2.50' },
      body: async () => {
        await options.bodyReady;
        return body;
      },
    };
    const route = routes.find((entry) => entry.method === method && entry.pattern.test(path));
    assert.ok(route, `no route for ${method} ${path}`);
    await route.handler(req as never, res as never, route.pattern.exec(path) as RegExpExecArray, path);
    return answer;
  };
  return { call, revoked };
}

const admin = (username: string, password = 'secret'): UserAccount => ({
  username,
  password: encryptSecret(password),
  admin: true,
});

// ── Throttling ──

test('login throttle: ten free failures, then a block that doubles up to its cap', () => {
  let now = 1_000_000;
  const throttle = new LoginThrottle(() => now);
  for (let i = 0; i < 10; i += 1) {
    assert.equal(throttle.begin('a'), 0, `attempt ${i + 1}`);
  }
  assert.equal(throttle.begin('a'), 30_000);
  assert.equal(throttle.begin('b'), 0, 'another address is not affected');
  const waits: number[] = [];
  for (let i = 0; i < 6; i += 1) {
    now += throttle.begin('a');
    assert.equal(throttle.begin('a'), 0);
    waits.push(throttle.begin('a'));
  }
  assert.deepEqual(waits, [60_000, 120_000, 240_000, 300_000, 300_000, 300_000]);
});

test('login throttle: a success clears the address and a refund takes the attempt back', () => {
  const throttle = new LoginThrottle(() => 5);
  for (let i = 0; i < 10; i += 1) throttle.begin('a');
  throttle.refund('a');
  assert.equal(throttle.begin('a'), 0);
  throttle.succeeded('a');
  for (let i = 0; i < 10; i += 1) assert.equal(throttle.begin('a'), 0);
});

test('login: guessing is answered 429 after ten wrong passwords, even with the right one', async () => {
  const { call } = makeApi(makePort([admin('anna')]));
  for (let i = 0; i < 10; i += 1) {
    const { status } = await call('POST', '/auth/login', { username: 'anna', password: `no-${i}` });
    assert.equal(status, 401);
  }
  const blocked = await call('POST', '/auth/login', { username: 'anna', password: 'secret' });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.error, 'too-many-attempts');
  assert.equal(blocked.headers['Retry-After'], '30');
  const elsewhere = await call(
    'POST',
    '/auth/login',
    { username: 'anna', password: 'secret' },
    { address: '192.0.2.51' },
  );
  assert.equal(elsewhere.status, 200);
});

test('login: an unreachable miniserver does not count as a wrong password', async () => {
  const { call } = makeApi(makePort([admin('anna')], true), async () => {
    throw new MiniserverAuthError('miniserver-unreachable', 'down');
  });
  for (let i = 0; i < 15; i += 1) {
    const { status } = await call('POST', '/auth/login', { username: 'lox', password: 'pw' });
    assert.equal(status, 502);
  }
});

test('login and setup: a username that is not text is a bad request, not a server error', async () => {
  const login = await makeApi(makePort([admin('anna')])).call('POST', '/auth/login', {
    username: 5,
    password: 'x',
  });
  assert.equal(login.status, 400);
  const setup = await makeApi(makePort([])).call('POST', '/auth/setup', { username: {}, password: 'x' });
  assert.equal(setup.status, 400);
});

// ── First-run setup ──

test('setup: of two setups in flight only the first creates an admin', async () => {
  const port = makePort([]);
  const { call } = makeApi(port);
  let release = (): void => {};
  const slowBody = new Promise<void>((resolve) => (release = resolve));
  const slow = call(
    'POST',
    '/auth/setup',
    { username: 'anna', password: 'attacker' },
    { bodyReady: slowBody },
  );
  const quick = await call('POST', '/auth/setup', { username: 'anna', password: 'owner' });
  assert.equal(quick.status, 200);
  release();
  assert.equal((await slow).status, 409);
  assert.ok(verifyUser(port, 'anna', 'owner'), 'the first password stays');
  assert.equal(listUsers(port).length, 1);
});

test('setup: accepts every username the users api accepts', async () => {
  const { status } = await makeApi(makePort([])).call('POST', '/auth/setup', {
    username: 'anna@example.com',
    password: 'pw',
  });
  assert.equal(status, 200);
});

// ── Accounts ──

test('users api: the last admin cannot be demoted', async () => {
  const port = makePort([admin('anna'), { username: 'guest', password: 'pw' }]);
  const { call } = makeApi(port);
  const refused = await call('POST', '/users', { username: 'anna', admin: false });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.error, 'last-admin');
  assert.equal(hasAdminUser(port), true);

  await call('POST', '/users', { username: 'ben', password: 'pw', admin: true });
  assert.equal((await call('POST', '/users', { username: 'anna', admin: false })).status, 200);
});

test('users api: an empty password is refused instead of failing', async () => {
  const { call } = makeApi(makePort([admin('anna')]));
  const { status, body } = await call('POST', '/users', { username: 'anna', password: '' });
  assert.equal(status, 400);
  assert.equal(body.error, 'password-required');
});

test('users api: deletion, demotion and a new password end the sessions of that user', async () => {
  const { call, revoked } = makeApi(makePort([admin('anna'), admin('ben'), admin('cleo')]));
  await call('POST', '/users', { username: 'anna', label: 'Anna' });
  assert.deepEqual(revoked, [], 'a new label changes nothing about access');
  await call('POST', '/users', { username: 'anna', password: 'new' });
  await call('POST', '/users', { username: 'ben', admin: false });
  await call('DELETE', '/users/cleo');
  assert.deepEqual(revoked, [
    { username: 'anna', kept: true },
    { username: 'ben', kept: false },
    { username: 'cleo', kept: false },
  ]);
});

test('admin api: only the exact spotify callback path is public', () => {
  assert.equal(isPublicAdminApiRoute('/spotify/auth/callback', 'GET'), true);
  assert.equal(isPublicAdminApiRoute('/spotify/auth/callback-other', 'GET'), false);
  assert.equal(isPublicAdminApiRoute('/spotify/auth/callback/x', 'GET'), false);
});

test('miniserver auth: a miniserver that stops mid-answer is unreachable, not a hang', async () => {
  const realFetch = globalThis.fetch;
  mock.timers.enable({ apis: ['setTimeout'] });
  // The headers arrive and the body never does, until the request is aborted.
  globalThis.fetch = (async (_url: unknown, init: RequestInit) =>
    new Response(
      new ReadableStream({
        start(controller) {
          init.signal?.addEventListener('abort', () => controller.error(new Error('aborted')));
        },
      }),
    )) as typeof fetch;
  try {
    const outcome = new MiniserverAuthClient()
      .verifyCredentials('http://192.0.2.1', 'a', 'b')
      .then(() => 'verified', (error: MiniserverAuthError) => error.code);
    await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(8000);
    const hung = new Promise((resolve) => setImmediate(() => setImmediate(() => resolve('hung'))));
    assert.equal(await Promise.race([outcome, hung]), 'miniserver-unreachable');
  } finally {
    globalThis.fetch = realFetch;
    mock.timers.reset();
  }
});
