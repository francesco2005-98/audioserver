import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from './testHarness';
import { AudioserverClientApiHandler } from '../src/adapters/http/audioserverClientApi/audioserverClientApiHandler';
import { BeoremoteApiHandler } from '../src/adapters/http/beoremote/beoremoteApiHandler';

function mapFor(beoremote: unknown): Record<string, unknown> | undefined {
  const device = { deviceId: 'kitchen-pi', zoneId: 12 };
  const config = {
    zones: [{ id: 12, name: 'Kitchen', inputs: beoremote === undefined ? {} : { beoremote } }],
    audioserverClients: { devices: [device] },
  };
  const handler = new AudioserverClientApiHandler({ getConfig: () => config } as never, 7090, {} as never);
  return (
    handler as unknown as {
      mapBeoremote: (entry: unknown) => Record<string, unknown> | undefined;
    }
  ).mapBeoremote(device);
}

test('client config: a room that never set up a remote does not switch one on', () => {
  assert.equal(mapFor(undefined), undefined);
  assert.equal(mapFor({ enabled: false }), undefined);
  assert.equal(mapFor({ enabled: true })?.zone_id, 12);
});

test('beoremote api: an empty body is answered instead of left hanging', async () => {
  const config = { zones: [{ id: 12, name: 'Kitchen', inputs: { beoremote: { enabled: true } } }] };
  const handler = new BeoremoteApiHandler({
    configPort: { getConfig: () => config },
    zoneManager: { getZoneState: () => ({ id: 12 }), getState: () => ({ id: 12 }) },
  } as never);
  for (const action of ['select', 'key']) {
    const req = Object.assign(new PassThrough(), { method: 'POST', headers: {} });
    const res = {
      status: 0,
      writableEnded: false,
      writeHead(status: number) {
        this.status = status;
        return this;
      },
      end() {
        this.writableEnded = true;
      },
    };
    const done = handler.handle(req as never, res as never, `/api/beoremote/zones/12/${action}`);
    req.end();
    await done;
    assert.equal(res.status, 400, action);
  }
});
