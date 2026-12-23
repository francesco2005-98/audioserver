import assert from 'node:assert/strict';
import net, { type AddressInfo } from 'node:net';
import { generate, parser as createParser, type Packet } from 'mqtt-packet';
import { test } from './testHarness';
import { MqttPublisher } from '../src/adapters/mqtt/mqttPublisher';
import { ApiEventHub } from '../src/adapters/http/api/apiEventHub';

type Message = { topic: string; payload: string; retain: boolean };

/** Just enough of a broker: it answers, remembers what was published and echoes to subscribers. */
class FakeBroker {
  readonly messages: Message[] = [];
  readonly sockets = new Set<net.Socket>();
  /** Delivered to every subscriber as a stored message, as a real broker does. */
  retained: Message[] = [];
  mute = false;
  private readonly server = net.createServer((socket) => this.serve(socket));

  async listen(port = 0): Promise<number> {
    await new Promise<void>((resolve) => this.server.listen(port, '127.0.0.1', resolve));
    return (this.server.address() as AddressInfo).port;
  }

  async close(): Promise<void> {
    this.sockets.forEach((socket) => socket.destroy());
    if (this.server.listening) {
      await new Promise((resolve) => this.server.close(resolve));
    }
  }

  last(topic: string): string | undefined {
    return this.messages.filter((message) => message.topic === topic).at(-1)?.payload;
  }

  private serve(socket: net.Socket): void {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => undefined);
    if (this.mute) {
      socket.resume();
      return;
    }
    let subscribed = false;
    const put = (packet: Packet): void => {
      socket.write(generate(packet));
    };
    const deliver = (message: Message, retain: boolean): void =>
      put({ cmd: 'publish', topic: message.topic, payload: message.payload, qos: 0, dup: false, retain });
    const parser = createParser();
    parser.on('packet', (packet: Packet) => {
      if (packet.cmd === 'connect') {
        put({ cmd: 'connack', returnCode: 0, sessionPresent: false });
      } else if (packet.cmd === 'subscribe') {
        put({ cmd: 'suback', messageId: packet.messageId, granted: [0] });
        if (!subscribed) {
          subscribed = true;
          this.retained.forEach((message) => deliver(message, true));
        }
      } else if (packet.cmd === 'pingreq') {
        put({ cmd: 'pingresp' });
      } else if (packet.cmd === 'publish') {
        const message = { topic: packet.topic, payload: packet.payload.toString(), retain: packet.retain };
        this.messages.push(message);
        if (subscribed && /\/(cmd|set\/\w+)$/.test(message.topic)) {
          deliver(message, false);
        }
      }
    });
    socket.on('data', (chunk) => parser.parse(chunk));
  }
}

async function until(check: () => boolean, what: string, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out waiting for: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function build(port: number): {
  publisher: MqttPublisher;
  mqtt: { enabled: boolean; host: string; port: number; topicPrefix: string };
  hub: ApiEventHub;
  commands: string[];
} {
  const mqtt = { enabled: true, host: '127.0.0.1', port, topicPrefix: 'house' };
  const commands: string[] = [];
  const hub = new ApiEventHub();
  const publisher = new MqttPublisher(
    { getConfig: () => ({ mqtt }) } as never,
    hub,
    () => [],
    {
      handleCommand: (zoneId, command, payload) => commands.push(`${zoneId}:${command}:${payload ?? ''}`),
      playContent: () => Promise.resolve(),
      hasZone: () => true,
    },
  );
  const internals = publisher as unknown as { options: (...args: unknown[]) => Record<string, unknown> };
  const options = internals.options.bind(publisher);
  internals.options = (...args) => ({ ...options(...args), reconnectPeriod: 40 });
  return { publisher, mqtt, hub, commands };
}

async function freePort(): Promise<number> {
  const probe = new FakeBroker();
  const port = await probe.listen();
  await probe.close();
  return port;
}

test('mqtt: a broker that comes up after the server is found', async () => {
  const port = await freePort();
  const { publisher } = build(port);
  await publisher.start();
  assert.equal(publisher.status().connected, false);
  assert.match(publisher.status().lastError ?? '', /ECONNREFUSED/);

  const broker = new FakeBroker();
  await broker.listen(port);
  await until(() => broker.last('house/server/online') === '1', 'the snapshot');
  await until(() => publisher.status().lastError === null, 'the error to clear');
  await publisher.stop();
  await broker.close();
});

test('mqtt: switching it off while the broker is unreachable returns and stays off', async () => {
  const broker = new FakeBroker();
  broker.mute = true;
  const port = await broker.listen();
  const { publisher, mqtt } = build(port);
  const starting = publisher.start();
  await until(() => broker.sockets.size === 1, 'the connection');
  mqtt.enabled = false;
  const began = Date.now();
  await publisher.sync();
  await starting;
  assert.ok(Date.now() - began < 1500);
  broker.mute = false;
  await until(() => broker.sockets.size === 0, 'the client to let go');
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(broker.sockets.size, 0, 'it came back after being switched off');
  await broker.close();
});

test('mqtt: a changed prefix says goodbye under the old one', async () => {
  const broker = new FakeBroker();
  const { publisher, mqtt } = build(await broker.listen());
  await publisher.start();
  mqtt.topicPrefix = 'home';
  await publisher.sync();
  assert.equal(broker.last('house/server/online'), '0');
  assert.equal(broker.last('home/server/online'), '1');
  await publisher.stop();
  await until(() => broker.last('home/server/online') === '0', 'the goodbye');
  await broker.close();
});

test('mqtt: clearing a stored command does not carry it out', async () => {
  const broker = new FakeBroker();
  broker.retained = [
    { topic: 'house/zones/3/set/muted', payload: '1', retain: true },
    { topic: 'house/zones/3/set/volume', payload: '40', retain: true },
  ];
  const { publisher, commands } = build(await broker.listen());
  await publisher.start();
  await until(() => broker.last('house/zones/3/set/volume') === '', 'the clearing');
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(commands, []);
  await publisher.stop();
  await broker.close();
});

test('mqtt: a value that goes away and back ends up back', async () => {
  const { publisher } = build(1);
  const internals = publisher as unknown as {
    client: unknown;
    send: (messages: Message[]) => Promise<void>;
  };
  const written: string[] = [];
  internals.client = {
    connected: true,
    publishAsync: async (_topic: string, payload: string) => {
      written.push(payload);
      await new Promise((resolve) => setTimeout(resolve, 5 * written.length));
    },
  };
  const put = (payload: string): Promise<void> => internals.send([{ topic: 't', payload, retain: true }]);
  const ten = put('10');
  const eleven = put('11');
  await ten;
  await Promise.all([eleven, put('10')]);
  assert.deepEqual(written, ['10', '11', '10']);
});
