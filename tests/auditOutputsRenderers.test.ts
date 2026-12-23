import assert from 'node:assert/strict';
import { test } from './testHarness';
import { SonosOutput } from '../src/adapters/outputs/sonos/sonosOutput';
import { DlnaOutput } from '../src/adapters/outputs/dlna/dlnaOutput';
import type { ConfigPort } from '../src/ports/ConfigPort';
import type { PlaybackSession } from '../src/ports/types/playback';
import { makeOutputPortsFake } from './fakes/outputPorts';

const configPort = {
  getSystemConfig: () => ({ audioserver: { ip: '127.0.0.1' } }),
  getConfig: () => ({ zones: [] }),
} as unknown as ConfigPort;

const session = {
  zoneId: 5,
  source: 'library://track/1',
  playbackSource: { kind: 'pipe' },
  duration: 100,
  stream: { id: 's1', url: '/streams/5/current.mp3' },
  metadata: { title: 'Song' },
} as unknown as PlaybackSession;

function gate(): { promise: Promise<void>; open: () => void } {
  let open = (): void => undefined;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

function sonos(config: Record<string, unknown>): Record<string, any> {
  const output = new SonosOutput(5, 'Office', config as never, makeOutputPortsFake(configPort)) as any;
  // No websocket API: everything below goes over SOAP.
  output.ensureS2Client = async () => null;
  return output;
}

test('a Sonos stop during a slow start is not followed by the Play of that start', async () => {
  const output = sonos({ controlUrl: 'http://10.0.0.1:1400/MediaRenderer/AVTransport/Control' });
  const accepted = gate();
  const actions: string[] = [];
  output.invokeAction = async (action: string) => {
    actions.push(action);
    if (action === 'SetAVTransportURI') await accepted.promise;
    return true;
  };
  const playing = output.play(session);
  await new Promise((resolve) => setTimeout(resolve, 10));
  await output.stop(session);
  accepted.open();
  await playing;
  assert.deepEqual(actions, ['SetAVTransportURI', 'Stop']);
});

test('a Sonos speaker that stopped answering at its address is looked up again', async () => {
  const output = sonos({ host: 'sonos.test' });
  const original = globalThis.fetch;
  let reachable = false;
  globalThis.fetch = (async () => {
    if (!reachable) throw new TypeError('fetch failed');
    return new Response('', { status: 200 });
  }) as typeof fetch;
  let lookups = 0;
  output.resolveCoordinatorHost = async (host: string) => host;
  output.resolveEndpoints = async () => {
    lookups += 1;
    return { controlUrl: `http://10.0.0.${lookups}:1400/c`, renderingControlUrl: 'http://10.0.0.1/r' };
  };
  try {
    await output.stop(session);
    assert.equal(lookups, 1);
    reachable = true;
    await output.stop(session);
    assert.equal(lookups, 2, 'the address that did not answer is not used again');
    await output.stop(session);
    assert.equal(lookups, 2, 'and one that does is kept');
  } finally {
    globalThis.fetch = original;
  }
});

function dlna(config: Record<string, unknown> = { autoDiscover: false }): {
  output: Record<string, any>;
  calls: string[];
  cp: Record<string, any>;
} {
  const output = new DlnaOutput(5, 'Office', config as never, makeOutputPortsFake(configPort)) as any;
  const calls: string[] = [];
  const cp: Record<string, any> = {
    setUri: async () => {
      calls.push('setUri');
      return true;
    },
    stop: async () => {
      calls.push('stop');
      return true;
    },
    subscribeEvents: async () => undefined,
    getSinkContentTypes: async () => null,
    dispose: () => calls.push('dispose'),
  };
  output.cp = cp;
  return { output, calls, cp };
}

test('a DLNA stop while the renderer is still being looked up wins over the play', async () => {
  const { output, calls, cp } = dlna();
  const found = gate();
  cp.subscribeEvents = () => found.promise;
  const playing = output.play(session);
  await output.stop(session);
  found.open();
  await playing;
  assert.deepEqual(calls, ['stop']);
});

test('a DLNA renderer that was off at startup is asked for its formats again', async () => {
  const { output, cp } = dlna();
  await output.play(session);
  assert.equal(output.getPreferredOutput().profile, 'mp3');
  cp.getSinkContentTypes = async () => ['audio/flac'];
  await output.play({ ...session, stream: { ...session.stream, id: 's2' } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(output.getPreferredOutput().profile, 'flac');
});

test('a DLNA renderer that cannot be started gets a fresh lookup', async () => {
  const { output, calls, cp } = dlna();
  cp.setUri = async () => false;
  await output.play(session);
  assert.deepEqual(calls, ['dispose']);
  assert.notEqual(output.cp, cp, 'the control point that kept the old address is gone');
});

test('a disposed DLNA output ends a subscription that only started afterwards', async () => {
  const { output, calls, cp } = dlna();
  const found = gate();
  cp.subscribeEvents = () => found.promise;
  const playing = output.play(session);
  output.dispose();
  await new Promise((resolve) => setImmediate(resolve));
  calls.length = 0;
  found.open();
  await playing;
  assert.deepEqual(calls, ['dispose']);
});
