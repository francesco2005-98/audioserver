import assert from 'node:assert/strict';
import { test } from './testHarness';
import { hookRunner, loadUi } from './auditUiLoader';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
};

test('player UI: the queue is read past the entry that is playing', async () => {
  const { readQueueAhead } = loadUi<{
    readQueueAhead: (
      read: (start: number, limit: number) => Promise<unknown>,
      page: number,
    ) => Promise<{ items: number[] }>;
  }>('player', 'lib/queue.ts');
  const queue = Array.from({ length: 100 }, (_, index) => index);
  const reader = (currentIndex: number | null) => async (start: number, limit: number) => ({
    zoneId: 1,
    items: queue.slice(start, start + limit),
    start,
    total: queue.length,
    currentIndex,
  });
  assert.equal((await readQueueAhead(reader(60), 50)).items.length, 100);
  assert.equal((await readQueueAhead(reader(10), 50)).items.length, 61);
  assert.equal((await readQueueAhead(reader(null), 50)).items.length, 50);
  assert.equal((await readQueueAhead(async () => ({ items: [], total: 9, currentIndex: 5 }), 50)).items.length, 0);
});

test('player UI: only an edition is folded under a song, never another song', () => {
  const { recordingKey } = loadUi<{ recordingKey: (item: { name: string; artist?: string }) => string }>(
    'player',
    'lib/recording.ts',
  );
  const key = (name: string): string => recordingKey({ name, artist: 'A' });
  for (const edition of ['Yellow (Live)', 'Yellow [Remastered]', 'Yellow - Radio Edit', 'yellow']) {
    assert.equal(key(edition), key('Yellow'));
  }
  assert.notEqual(key('Anti-Hero'), key('Anti-Matter'));
  assert.notEqual(key("(I Can't Get No) Satisfaction"), key('(Walkin’ Thru The) Sleepy City'));
});

class FakeDocument {
  public readonly listeners = new Map<string, (event: unknown) => void>();
  public under: { zoneId: number; kind: string } | null = null;
  public addEventListener(type: string, fn: (event: unknown) => void): void {
    this.listeners.set(type, fn);
  }
  public removeEventListener(type: string): void {
    this.listeners.delete(type);
  }
  public elementFromPoint(): unknown {
    const under = this.under;
    return under && { closest: () => ({ dataset: { roomDrop: String(under.zoneId), roomDropKind: under.kind } }) };
  }
  public fire(type: string, clientX: number): void {
    this.listeners.get(type)?.({ type, clientX, clientY: 0 });
  }
}

test('player UI: a press after a finished drag counts, and a cancelled drag drops nothing', () => {
  const { react, render } = hookRunner();
  const document = new FakeDocument();
  const { useRoomDrag } = loadUi<{
    useRoomDrag: (onDrop: (...args: unknown[]) => void) => {
      begin: (payload: unknown, event: unknown) => void;
      consumed: () => boolean;
    };
  }>('player', 'art/useRoomDrag.ts', { react }, { document });
  let drops = 0;
  const drag = render(() => useRoomDrag(() => (drops += 1)));
  const press = { pointerType: 'touch', button: 0, clientX: 0, clientY: 0, preventDefault: () => undefined };
  const payload = { kind: 'room', zoneId: 1, cover: undefined, name: 'Kitchen' };
  document.under = { zoneId: 2, kind: 'desk' };

  // Released over another room: no click reaches the element the drag came from.
  drag.begin(payload, press);
  document.fire('pointermove', 40);
  document.fire('pointerup', 40);
  assert.equal(drops, 1);
  drag.begin(payload, press);
  document.fire('pointerup', 0);
  assert.equal(drag.consumed(), false);

  // The browser took the touch over for a scroll.
  drag.begin(payload, press);
  document.fire('pointermove', 40);
  document.fire('pointercancel', 40);
  assert.equal(drops, 1);
});

test('player UI: a room resumes where it was paused', () => {
  const { react, render } = hookRunner();
  let now = 0;
  let tick: () => void = () => undefined;
  const { useLiveProgress } = loadUi<{ useLiveProgress: (zone: unknown) => number }>(
    'player',
    'state/useLiveProgress.ts',
    { react },
    {
      performance: { now: () => now },
      setInterval: (fn: () => void) => {
        tick = fn;
        return 1;
      },
      clearInterval: () => undefined,
    },
  );
  const zone = (state: string) => ({ id: 1, state, position: 30, duration: 300 });
  render(() => useLiveProgress(zone('paused')));
  now = 60_000;
  render(() => useLiveProgress(zone('playing')));
  now = 60_500;
  tick();
  assert.equal(render(() => useLiveProgress(zone('playing'))), 30.5);
});

test("player UI: a room never shows another room's list, and re-reads after the stream was down", async () => {
  const { react, render } = hookRunner();
  const server = { status: 'open', store: { subscribeCollections: () => () => undefined } };
  const { useZoneCollection } = loadUi<{
    useZoneCollection: (
      load: (id: number) => Promise<string>,
      zoneId: number | null,
      kind: string,
    ) => { data: string | null; loading: boolean };
  }>('player', 'state/useZoneCollection.ts', {
    react,
    '@/api/client': { ApiError: class extends Error {} },
    '@/state/ServerContext': { useServer: () => server },
  });
  let reads = 0;
  const show = (zoneId: number | null, fail = false) =>
    render(() =>
      useZoneCollection(
        async (id) => {
          reads += 1;
          if (fail) throw new Error('down');
          return `list ${id}`;
        },
        zoneId,
        'favorites',
      ),
    );
  show(1);
  await flush();
  assert.equal(show(1).data, 'list 1');
  assert.equal(show(2, true).data, null);
  await flush();
  assert.equal(show(2, true).data, null);

  assert.equal(show(null).data, null);
  assert.equal(show(null).loading, false);

  show(1);
  await flush();
  const before = reads;
  server.status = 'connecting';
  show(1);
  server.status = 'open';
  show(1);
  show(1);
  assert.equal(reads, before + 1);
});

class FakeEventSource {
  public static readonly CLOSED = 2;
  public static made: FakeEventSource[] = [];
  public readyState = 1;
  public onmessage: ((message: { data: string }) => void) | null = null;
  public onerror: (() => void) | null = null;
  constructor(public readonly url: string) {
    FakeEventSource.made.push(this);
  }
  public close(): void {
    this.readyState = FakeEventSource.CLOSED;
  }
  public send(event: unknown): void {
    this.onmessage?.({ data: JSON.stringify(event) });
  }
}

function analysis() {
  FakeEventSource.made = [];
  const clock = { now: 0 };
  let frame: (now: number) => void = () => undefined;
  const timers: Array<() => void> = [];
  const { react, render, unmount } = hookRunner();
  const { useAnalysis } = loadUi<{
    useAnalysis: (zoneId: number, active: boolean) => { loudness: number; bins: number[] };
  }>(
    'player',
    'state/useAnalysis.ts',
    { react, '@/state/ServerContext': { useApi: () => ({ base: '/api/v1' }) } },
    {
      EventSource: FakeEventSource,
      performance: { now: () => clock.now },
      requestAnimationFrame: (fn: (now: number) => void) => {
        frame = fn;
        return 1;
      },
      cancelAnimationFrame: () => undefined,
      setTimeout: (fn: () => void) => timers.push(fn),
      clearTimeout: () => timers.splice(0),
    },
  );
  const read = () => render(() => useAnalysis(1, true));
  read();
  return {
    clock,
    timers,
    read,
    unmount,
    paint: (now: number) => {
      clock.now = now;
      frame(now);
      return read();
    },
  };
}

test('player UI: an analysis stream the browser gave up on is opened again', () => {
  const rig = analysis();
  const first = FakeEventSource.made[0]!;
  // A dropped connection is the browser's to reopen.
  first.readyState = 0;
  first.onerror?.();
  assert.equal(rig.timers.length, 0);
  first.readyState = FakeEventSource.CLOSED;
  first.onerror?.();
  rig.timers.shift()?.();
  assert.equal(FakeEventSource.made.length, 2);
  FakeEventSource.made[1]!.send({ type: 'loudness', value: 65535 });
  assert.ok(rig.paint(16).loudness > 0);
  FakeEventSource.made[1]!.onerror?.();
  rig.unmount();
  assert.equal(rig.timers.length, 0);
});

test('player UI: the meters follow a client clock that runs faster than the server', () => {
  const rig = analysis();
  const source = FakeEventSource.made[0]!;
  source.send({ type: 'analysis.ready', timeline: 'presentation', serverNowUs: 0, floorDb: -60, fullScale: 65535 });
  // Every 25 s the client has gained 100 ms, for an hour's worth of readings.
  for (let i = 1; i <= 20; i += 1) {
    rig.clock.now = i * 25_100;
    source.send({ type: 'analysis.clock', serverNowUs: i * 25_000_000 });
  }
  // Due 2 s of drift from now on the server's clock plus 100 ms: later than the first reading says.
  source.send({ type: 'loudness', value: 65535, timestampUs: (20 * 25_000 + 1000) * 1000 });
  assert.equal(rig.paint(rig.clock.now + 50).loudness, 0);
  assert.ok(rig.paint(rig.clock.now + 1000).loudness > 0);
  rig.unmount();
});

function sceneSetup(own: unknown[], server: unknown[] | null) {
  class ApiError extends Error {
    constructor(readonly status: number) {
      super(String(status));
    }
  }
  const storage = new Map([['audioserver.player.scenes', JSON.stringify(own)]]);
  const calls: string[] = [];
  let remote = server as Array<{ id: string }> | null;
  const known = () => {
    if (!remote) throw new ApiError(404);
    return remote;
  };
  const api = {
    getScenes: async () => [...known()],
    addScene: async (scene: { id: string }) => {
      const list = known();
      if (scene.id === 'refused') throw new ApiError(400);
      remote = [...list, scene];
      return scene;
    },
    deleteScene: async (id: string) => {
      remote = known().filter((scene) => scene.id !== id);
    },
    playScene: async (id: string) => void calls.push(`server ${id}`),
    setGroup: async () => void calls.push('group'),
    ungroup: async () => void calls.push('ungroup'),
    setVolume: async (id: number, volume: number) => void calls.push(`volume ${id} ${volume}`),
    play: async (id: number, uri: string) => void calls.push(`play ${id} ${uri}`),
  };
  const { SceneBook } = loadUi<{ SceneBook: new (storage: () => unknown) => any }>(
    'player',
    'state/sceneBook.ts',
    { '@/api/client': { ApiError } },
  );
  const book = new SceneBook(() => ({
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  }));
  return { book, api, calls, storage, ids: () => [...book.snapshot()].map((s: { id: string }) => s.id) };
}

const savedScene = (id: string) => ({ id, name: id, what: '', uri: 'x:1', coverUrl: '', rooms: [{ id: 3, name: 'K', volume: 30 }] });

test('player UI: scenes of this browser move to the server, and one it refuses stays usable', async () => {
  const { book, api, calls, storage, ids } = sceneSetup([savedScene('mine'), savedScene('refused')], [savedScene('theirs')]);
  await book.refresh(api);
  assert.deepEqual(ids(), ['theirs', 'mine', 'refused']);
  assert.deepEqual(JSON.parse(storage.get('audioserver.player.scenes')!).map((s: { id: string }) => s.id), ['refused']);
  await book.recall(api, savedScene('mine'));
  await book.recall(api, savedScene('refused'));
  assert.deepEqual(calls, ['server mine', 'ungroup', 'volume 3 30', 'play 3 x:1']);
  await book.forget(api, 'refused');
  await book.forget(api, 'mine');
  assert.deepEqual(ids(), ['theirs']);
  assert.equal(storage.has('audioserver.player.scenes'), false);
});

test('player UI: a server without scenes keeps them in the browser, as before', async () => {
  const { book, api, ids, storage } = sceneSetup([savedScene('mine')], null);
  await book.refresh(api);
  await book.save(api, savedScene('new'));
  assert.deepEqual(ids(), ['mine', 'new']);
  assert.equal(JSON.parse(storage.get('audioserver.player.scenes')!).length, 2);
});
