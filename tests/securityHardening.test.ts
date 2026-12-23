import assert from 'node:assert/strict';
import { test } from './testHarness';
import {
  redactConfigSecrets,
  REDACTED_PLACEHOLDER,
} from '../src/adapters/loxone/commands/handlers/configHandlers';
import { hasAllowedAlertExtension } from '../src/adapters/loxone/commands/handlers/alertHandlers';

test('diagnosis redaction strips credential-shaped fields but keeps topology', () => {
  const cfg = {
    system: {
      audioserver: { name: 'Living', macId: '504F94FF1BB3', ip: '192.168.1.5' },
      users: [
        { username: 'admin', password: 'enc:v1:aaa:bbb:ccc', admin: true },
      ],
      miniserver: { ip: '192.168.1.1', serial: 'ABCDEF' },
    },
    content: {
      spotify: {
        clientId: 'public-client-id',
        accounts: [{ id: 'u1', refreshToken: 'secret-refresh', accessToken: 'secret-access' }],
      },
    },
  };
  const out = redactConfigSecrets(cfg) as typeof cfg;

  // Secrets gone.
  assert.equal(out.system.users[0]!.password, REDACTED_PLACEHOLDER);
  assert.equal(out.content.spotify.accounts[0]!.refreshToken, REDACTED_PLACEHOLDER);
  assert.equal((out.content.spotify.accounts[0] as { accessToken: string }).accessToken, REDACTED_PLACEHOLDER);
  // Non-secret identifiers and topology preserved.
  assert.equal(out.system.audioserver.macId, '504F94FF1BB3');
  assert.equal(out.system.miniserver.ip, '192.168.1.1');
  assert.equal(out.content.spotify.clientId, 'public-client-id');
  assert.equal(out.system.users[0]!.username, 'admin');
  assert.equal(out.system.users[0]!.admin, true);
  // Input is not mutated.
  assert.equal(cfg.system.users[0]!.password, 'enc:v1:aaa:bbb:ccc');
});

test('diagnosis redaction leaves empty/absent secret values legible and survives cycles', () => {
  const cfg: Record<string, unknown> = { password: '', token: null, nested: {} };
  (cfg.nested as Record<string, unknown>).back = cfg; // cycle
  const out = redactConfigSecrets(cfg) as Record<string, unknown>;
  assert.equal(out.password, '');
  assert.equal(out.token, null);
});

test('alert upload accepts audio extensions only', () => {
  for (const ok of ['alarm.mp3', 'x.FLAC', 'a/b/chime.wav', 'song.opus', 'book.m4b']) {
    assert.equal(hasAllowedAlertExtension(ok), true, ok);
  }
  for (const bad of ['x.html', 'x.svg', 'evil.js', 'page.htm', 'noext', 'x.mp3.html', 'shell.sh']) {
    assert.equal(hasAllowedAlertExtension(bad), false, bad);
  }
});
