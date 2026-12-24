import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { WebSocketServer } from 'ws';
import { Roles, sendspinCore, type SendspinSession, type SendspinSessionHooks } from '@audioserver/node-sendspin';
import { test } from './testHarness';
import { SendspinOutput } from '../src/adapters/outputs/sendspin/sendspinOutput';
import { SendspinClientConnector } from '../src/adapters/outputs/sendspin/sendspinClientConnector';
import { SendspinCastOutput } from '../src/adapters/outputs/googleCast/sendspinCastOutput';
import type { ConfigPort } from '../src/ports/ConfigPort';
import type { MdnsPort } from '../src/ports/MdnsPort';
import { makeOutputPortsFake } from './fakes/outputPorts';

type Call = [string, ...unknown[]];

/** Replaces every method of `sendspinCore` with a recorder for the length of `body`. */
async function withCore(body: (calls: Call[]) => Promise<void> | void): Promise<void> {
  const calls: Call[] = [];
  const core = sendspinCore as unknown as Record<string, unknown>;
  const names = Object.getOwnPropertyNames(Object.getPrototypeOf(core)).filter(
    (name) => name !== 'constructor' && typeof core[name] === 'function',
  );
  for (const name of names) {
    core[name] = (...args: unknown[]) => void calls.push([name, ...args]);
  }
  try {
    await body(calls);
  } finally {
    for (const name of names) delete core[name];
  }
}

function build(zoneId: number, clientId: string) {
  const ports = makeOutputPortsFake({} as ConfigPort) as Record<string, any>;
  // The fake hands out one shared object; these tests give each zone a session of its own.
  ports.audioManager = { ...ports.audioManager };
  let hooks: SendspinSessionHooks = {};
  const commands: unknown[][] = [];
  ports.sendspinHooks = {
    register: (_id: string, given: SendspinSessionHooks) => {
      hooks = given;
      return () => undefined;
    },
  };
  ports.zoneManager = {
    ...ports.zoneManager,
    handleCommand: (...args: unknown[]) => void commands.push(args),
  };
  const output = new SendspinOutput(zoneId, `Zone ${zoneId}`, { clientId } as never, {}, ports as never) as any;
  const session = {
    getClientId: () => clientId,
    getRoles: () => [Roles.PLAYER],
    getLastGoodbyeReason: () => null,
    getStreamFormat: () => ({ codec: 'pcm', sampleRate: 48000, channels: 2, bitDepth: 16 }),
    getPlayerPreferredFormat: () => null,
    sendServerCommand: () => {},
  } as unknown as SendspinSession;
  return { output, ports, commands, session, hooks: () => hooks };
}

test('a mute from a sendspin controller is a mute, not a volume of zero', () =>
  withCore(() => {
    const { hooks, session, commands, output } = build(41, 'audit-mute');
    hooks().onGroupCommand?.(session, { command: 'mute', mute: true } as never);
    hooks().onGroupCommand?.(session, { command: 'mute', mute: false } as never);
    assert.deepEqual(commands, [[41, 'mute', '1'], [41, 'mute', '0']]);
    output.teardown();
  }));

test('a track that started at an offset reports its position, not twice the offset', () =>
  withCore(() => {
    const { output } = build(42, 'audit-elapsed');
    const session = { state: 'playing', elapsed: 60, startedAt: Date.now() - 65_000 };
    assert.equal(Math.round(output.elapsedSeconds(session)), 65);
    output.teardown();
  }));

test('a sendspin stop while the source is being probed does not bring the stream up', () =>
  withCore(async () => {
    const { output, ports, session, hooks } = build(43, 'audit-probe');
    output.isOwner = () => true;
    hooks().onIdentified?.(session, null);
    ports.audioManager.getSession = () => ({
      state: 'playing',
      playbackSource: { kind: 'file' },
      metadata: {},
      stream: { id: 's' },
    });
    let opened = 0;
    ports.engine = {
      ...ports.engine,
      hasSession: () => true,
      createStream: () => {
        opened += 1;
        return new PassThrough();
      },
    };
    let probed = (): void => undefined;
    output.applyBitPerfectFormat = (format: unknown) =>
      new Promise((resolve) => (probed = () => resolve(format)));
    const starting = output.startStream();
    await output.stop(null);
    probed();
    await starting;
    assert.equal(opened, 0, 'nothing is read for a zone that was stopped');
    output.teardown();
  }));

test('a sendspin start asked for during another one is run after it', () =>
  withCore(async () => {
    const { output, ports, session, hooks } = build(44, 'audit-queue');
    output.isOwner = () => true;
    hooks().onIdentified?.(session, null);
    let track = 'first';
    ports.audioManager.getSession = () => ({
      state: 'playing', playbackSource: { kind: track }, metadata: {}, stream: { id: track },
    });
    const probes: string[] = [];
    let release = (): void => undefined;
    output.applyBitPerfectFormat = (format: unknown, source: { kind: string }) => {
      probes.push(source.kind);
      return new Promise((resolve) => {
        if (probes.length === 1) release = () => resolve(format);
        else resolve(format);
      });
    };
    const starting = output.startStream();
    track = 'second';
    await output.startStream();
    release();
    await starting;
    assert.deepEqual(probes, ['first', 'second']);
    output.teardown();
  }));

test('a Cast receiver running sendspin counts as natively grouped and can be woken by its group', () => {
  const ports = makeOutputPortsFake({} as ConfigPort);
  const output = new SendspinCastOutput(45, 'Hall', { host: '10.0.0.9' } as never, ports) as any;
  assert.equal(output.supportsNativeGrouping(), true);
  let woken = 0;
  output.ensureConnected = async () => void (woken += 1);
  output.startSendspinApp = async () => undefined;
  // The group controller only knows the wrapped output.
  void output.base.ensureClientReady();
  assert.equal(woken, 1);
  void output.dispose();
});

test('a sendspin client watched by two outputs stays watched when one lets go', async () => {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  let dials = 0;
  server.on('connection', () => (dials += 1));
  let announce = (_service: unknown): void => undefined;
  const connector = new SendspinClientConnector({
    browse: (_options: unknown, onService: (service: unknown) => void) => {
      announce = onService;
      return { stop: () => {} };
    },
    publish: () => ({ stop: () => {} }),
    shutdown: () => {},
  } as unknown as MdnsPort);
  const old = connector.watchClient('audit-shared');
  const replacement = connector.watchClient('audit-shared');
  try {
    old();
    old();
    announce({ name: 'audit-shared', addresses: ['127.0.0.1'], port, txt: {} });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(dials, 1, 'the zone that replaced the old output still gets its client');
  } finally {
    replacement();
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
