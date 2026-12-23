import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from './testHarness';
import { loadUi, plain } from './auditUiLoader';

const adminSrc = path.join(__dirname, '..', 'ui', 'admin', 'src', 'admin');
const readJson = (file: string): Record<string, unknown> =>
  JSON.parse(fs.readFileSync(path.join(adminSrc, file), 'utf8')) as Record<string, unknown>;

function leaves(value: unknown, prefix = ''): Map<string, string> {
  const found = new Map<string, string>();
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const name = prefix ? `${prefix}.${key}` : key;
    if (child && typeof child === 'object') {
      for (const [inner, text] of leaves(child, name)) found.set(inner, text);
    } else {
      found.set(name, String(child));
    }
  }
  return found;
}

test('admin UI: both languages hold the same keys and placeholders', () => {
  const en = leaves(readJson('i18n/locales/en.json'));
  const de = leaves(readJson('i18n/locales/de.json'));
  assert.deepEqual([...en.keys()].filter((key) => !de.has(key)), []);
  assert.deepEqual([...de.keys()].filter((key) => !en.has(key)), []);
  const slots = (text: string): string[] => [...new Set(text.match(/\{\{\s*\w+/g) ?? [])].sort();
  assert.deepEqual([...en].filter(([key, text]) => String(slots(text)) !== String(slots(de.get(key)!))), []);
});

test('admin UI: every fallback error of a service has a German sentence', () => {
  const german = readJson('i18n/serviceErrors.de.json');
  const dir = path.join(adminSrc, 'services');
  const missing: string[] = [];
  for (const file of fs.readdirSync(dir).filter((name) => name.endsWith('.ts'))) {
    const source = fs.readFileSync(path.join(dir, file), 'utf8');
    for (const match of source.matchAll(/errorMessage:\s*(?:'([^']+)'|"([^"]+)")/g)) {
      const sentence = match[1] ?? match[2]!;
      if (!(sentence in german)) missing.push(`${file}: ${sentence}`);
    }
  }
  assert.deepEqual(missing, []);
});

type Http = { requestJson: (url: string, options?: Record<string, unknown>) => Promise<unknown> };

function browser(language: string, response: { status: number; body: string }, base?: string) {
  const events: string[] = [];
  const urls: string[] = [];
  const store = new Map(base ? [['lox.admin.apiBase', base]] : []);
  const window = {
    localStorage: { getItem: (key: string) => store.get(key) ?? null, setItem: () => undefined, removeItem: () => undefined },
    location: { origin: 'http://own.test', hostname: 'own.test' },
    dispatchEvent: (event: Event) => events.push(event.type),
  };
  const globals = {
    window,
    Event,
    fetch: async (url: string) => {
      urls.push(url);
      return {
        ok: response.status < 400,
        status: response.status,
        text: async () => response.body,
        json: async () => JSON.parse(response.body) as unknown,
      };
    },
  };
  return { events, urls, globals, stubs: { '../i18n': { __esModule: true, default: { language } } } };
}

test('admin UI: a failed request shows a sentence, never the raw JSON', async () => {
  const cases: Array<[string, string, string]> = [
    ['de', '{"error":"invalid-zone"}', 'Die Zone konnte nicht gelöscht werden (invalid-zone)'],
    ['de', '', 'Die Zone konnte nicht gelöscht werden'],
    ['en', '{"error":"x","message":"That room is busy."}', 'That room is busy.'],
  ];
  for (const [language, body, expected] of cases) {
    const { globals, stubs } = browser(language, { status: 400, body });
    const http = loadUi<Http>('admin', 'admin/services/http.ts', stubs, globals);
    await assert.rejects(http.requestJson('/x', { errorMessage: 'Failed to delete zone' }), { message: expected });
  }
});

test('admin UI: Music Assistant players are asked of the administered server', async () => {
  const { globals, stubs, urls } = browser('en', { status: 200, body: '{"items":[],"players":[]}' }, 'http://peer.test:7090/admin/api');
  const api = loadUi<{ discoverMusicAssistantPlayers: (id?: string) => Promise<unknown> }>(
    'admin',
    'admin/services/transportsApi.ts',
    stubs,
    globals,
  );
  await api.discoverMusicAssistantPlayers('main bridge');
  assert.equal(new URL(urls[0]!).host, 'peer.test:7090');
  assert.equal(new URL(urls[0]!).searchParams.get('bridgeId'), 'main bridge');
});

test('admin UI: an expired session on the client list leads back to the login', async () => {
  const { globals, stubs, events } = browser('en', { status: 401, body: '' });
  const api = loadUi<Record<string, (...args: unknown[]) => Promise<unknown>>>(
    'admin',
    'admin/services/audioserverClientsApi.ts',
    stubs,
    globals,
  );
  await assert.rejects(api.forgetAudioserverClient!('box-a'));
  assert.deepEqual(events, ['lox:auth-reset']);
});

test('admin UI: a room that names no device is shown on the one the server uses for it', () => {
  const { readUsage } = loadUi<{ readUsage: (raw: unknown) => Record<string, unknown> }>(
    'admin',
    'admin/utils/audioserverClientUsage.ts',
  );
  const usage = plain(
    readUsage({
      config: {
        audioserverClients: {
          devices: [
            { deviceId: 'box-a', zoneId: 1, players: [] },
            { deviceId: 'box-b', players: [{ clientId: 'player-b' }] },
          ],
        },
        zones: [
          { id: 1, name: 'Kitchen', inputs: { bluetooth: { enabled: true } } },
          {
            id: 2,
            name: 'Study',
            output: { id: 'sendspin', clientId: 'player-b' },
            inputs: { bluetooth: { enabled: true }, beoremote: {} },
          },
          { id: 3, name: 'Hall', inputs: { bluetooth: { enabled: false, deviceId: 'box-c' } } },
        ],
      },
    }),
  );
  assert.deepEqual(usage.bluetooth, { 'box-a': { id: 1, name: 'Kitchen' }, 'box-b': { id: 2, name: 'Study' } });
  assert.deepEqual((usage.remotes as Record<string, unknown>)['box-b'], { id: 2, name: 'Study' });
});
