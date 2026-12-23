import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { test } from './testHarness';

const run = promisify(execFile);

let scenario: Promise<Record<string, unknown>> | null = null;

/** The scenario runs once, in its own process; every test below reads its results. */
function results(): Promise<Record<string, unknown>> {
  scenario ??= (async () => {
    const { stdout } = await run(
      process.execPath,
      [
        require.resolve('ts-node/dist/bin.js'),
        '--transpile-only',
        path.resolve(__dirname, 'auditHttpServiceScenario.ts'),
      ],
      { cwd: path.resolve(__dirname, '..'), timeout: 120_000 },
    );
    const parsed = JSON.parse(stdout.trim().split('\n').pop() ?? '{}') as Record<string, unknown>;
    assert.equal(parsed.error, undefined, stdout);
    return parsed;
  })();
  return scenario;
}

test('gateway: a malformed line-in upgrade path does not end the server', async () => {
  // The scenario reaching its end is the proof: the throw was an uncaught exception.
  assert.equal((await results()).malformedIngestStatus, 0);
});

test('gateway: snapcast websockets connect again after a soft restart', async () => {
  const { snapcastBefore, snapcastAfterRestart } = await results();
  assert.equal(snapcastBefore, 101);
  assert.equal(snapcastAfterRestart, 101);
});

test('gateway: stop does not wait for upgraded or silent sockets', async () => {
  assert.equal((await results()).stopIsPrompt, true);
});

test('gateway: a start that failed on a taken port can be repeated', async () => {
  const { startOnTakenPort, normalCommand } = await results();
  assert.equal(startOnTakenPort, 'failed');
  assert.equal(normalCommand, 200);
});

test('gateway: an oversized command body is refused and never executed', async () => {
  const { oversizedCommand, executedAfterOversized, executedAfterNormal } = await results();
  // The client may see the closed connection before it reads the answer.
  assert.ok(oversizedCommand === 413 || oversizedCommand === 'reset', String(oversizedCommand));
  assert.equal(executedAfterOversized, 0);
  assert.equal(executedAfterNormal, 1);
});

test('gateway: cors admits the client id header the player sends', async () => {
  assert.match(String((await results()).allowHeaders), /X-Audioserver-Client-Id/i);
});

test('admin sessions: the file is readable by its owner only, also when it existed before', async () => {
  assert.equal((await results()).sessionsMode, '600');
});

test('admin sessions: a session ends with the admin account behind it', async () => {
  const { demotedSession, loxoneSession, sessionSurvivesRestart } = await results();
  assert.equal(demotedSession, false);
  assert.equal(loxoneSession, true, 'a Miniserver admin needs no account here');
  assert.equal(sessionSurvivesRestart, true);
});

test('admin sessions: a password change ends the other sessions, not the one it was made in', async () => {
  const { ownSessionKept, otherSessionRevoked } = await results();
  assert.equal(ownSessionKept, true);
  assert.equal(otherSessionRevoked, true);
});
