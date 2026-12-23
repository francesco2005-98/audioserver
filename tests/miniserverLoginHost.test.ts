import assert from 'node:assert/strict';
import { test } from './testHarness';
import { readMiniserverBaseUrlFromConfig } from '../src/adapters/http/adminApi/auth/miniserverAuthClient';
import { buildAuthRoutes } from '../src/adapters/http/adminApi/auth/authHandlers';

const withMiniserver = (miniserver: Record<string, unknown>) =>
  ({ system: { miniserver: { port: 80, ...miniserver }, audioserver: { loxoneEnabled: true } } }) as never;

test('logins are only checked at the Miniserver address an admin accepted', () => {
  assert.equal(readMiniserverBaseUrlFromConfig(withMiniserver({ ip: '192.0.2.5' })), 'http://192.0.2.5');
  assert.equal(
    readMiniserverBaseUrlFromConfig(withMiniserver({ ip: '192.0.2.5', loginHost: '192.0.2.5' })),
    'http://192.0.2.5',
  );
  assert.equal(readMiniserverBaseUrlFromConfig(withMiniserver({ ip: '192.0.2.6', loginHost: '192.0.2.5' })), '');
});

test('a login while the address is unconfirmed is refused without asking the Miniserver', async () => {
  let asked = 0;
  const answers: Array<[number, unknown]> = [];
  const routes = buildAuthRoutes({
    configPort: { getConfig: () => withMiniserver({ ip: '192.0.2.6', loginHost: '192.0.2.5' }) },
    sessionStore: {},
    miniserverAuthClient: {
      verifyAdminCredentials: async () => {
        asked += 1;
        return { tokenRights: 4 };
      },
    },
    log: { warn: () => undefined, info: () => undefined },
    readJsonBody: async () => ({ username: 'someone', password: 'secret' }),
    sendJson: (_res: unknown, status: number, payload: unknown) => void answers.push([status, payload]),
  } as never);
  const login = routes.find((route) => String(route.pattern).includes('login'));
  await login?.handler({ socket: {} } as never, { setHeader: () => undefined } as never, [] as never, '/auth/login');
  assert.equal(asked, 0);
  assert.deepEqual(answers, [[409, { error: 'miniserver-changed' }]]);
});
