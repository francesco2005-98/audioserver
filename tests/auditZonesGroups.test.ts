import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from './testHarness';
import { PlayerState } from '@audioserver/node-slimproto';
import {
  getGroupByLeader,
  getGroupByZone,
  onGroupChanged,
  removeGroupByLeader,
  upsertGroup,
} from '../src/application/groups/groupTracker';
import { GroupManager } from '../src/application/groups/groupManager';
import { createMixedGroupController } from '../src/application/groups/mixedGroupController';
import {
  sonosGroupController,
  type SonosGroupParticipant,
} from '../src/application/outputs/sonosGroupController';
import { createSqueezeliteGroupController } from '../src/application/outputs/squeezeliteGroupController';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const save = (leader: number, members: number[]) =>
  upsertGroup({ leader, members, backend: 'Unknown', source: 'manual', externalId: `g-${leader}` });

test('a zone that moves to another group leaves the one it was in', () => {
  try {
    save(9201, [9201, 9203, 9204]);
    save(9202, [9202, 9203]);
    assert.deepEqual(getGroupByLeader(9201)?.members, [9201, 9204]);
    assert.equal(getGroupByZone(9203)?.leader, 9202);
    removeGroupByLeader(9201);
    assert.equal(getGroupByZone(9203)?.leader, 9202, 'ending the old group leaves the new one whole');
  } finally {
    removeGroupByLeader(9201);
    removeGroupByLeader(9202);
  }
});

test('a member that becomes the leader replaces the old group', () => {
  const events: string[] = [];
  const off = onGroupChanged((event, leader) => events.push(`${event}:${leader}`));
  try {
    save(9211, [9211, 9212]);
    save(9212, [9211, 9212]);
    assert.equal(getGroupByLeader(9211), undefined);
    assert.equal(getGroupByZone(9211)?.leader, 9212);
    assert.deepEqual(events, ['new:9211', 'remove:9211', 'new:9212']);
  } finally {
    off();
    removeGroupByLeader(9211);
    removeGroupByLeader(9212);
  }
});

function groupManager(volumes: Record<number, number>, config: any = {}) {
  const syncs: string[] = [];
  const manager = new GroupManager(
    { notifyAudioSyncEvent: () => undefined } as any,
    {
      syncCurrentGroup: async (leader: number) => {
        syncs.push(getGroupByLeader(leader)?.members.join(',') ?? '');
      },
      stopGroupMembers: async () => undefined,
    } as any,
    {
      updateConfig: async (change: (cfg: any) => void) => {
        change(config);
        return config;
      },
    } as any,
  );
  manager.initOnce({
    zoneManager: {
      getState: (id: number) => (id in volumes ? { name: `Zone ${id}`, volume: volumes[id] } : undefined),
      handleCommand: (id: number, command: string, payload?: string) => {
        if (command === 'volume_set') volumes[id] = Number(payload);
      },
      syncGroupMembersToLeader: () => undefined,
      applyPatch: () => undefined,
    } as any,
  });
  return { manager, syncs, config };
}

test('group volume hands what a full speaker cannot take to the others only', () => {
  const volumes: Record<number, number> = { 9221: 100, 9222: 0 };
  const { manager } = groupManager(volumes);
  save(9221, [9221, 9222]);
  try {
    manager.applySpecGroupVolume(9221, 75);
    assert.deepEqual(volumes, { 9221: 100, 9222: 50 });
    manager.applySpecGroupVolume(9221, 0);
    assert.deepEqual(volumes, { 9221: 0, 9222: 0 });
  } finally {
    removeGroupByLeader(9221);
  }
});

test('the last of two quick group changes still reaches the AirPlay senders', async () => {
  const { syncs } = groupManager({ 9231: 10, 9232: 10, 9233: 10 });
  try {
    save(9231, [9231, 9232]);
    save(9231, [9231, 9232, 9233]);
    assert.deepEqual(syncs, ['9231,9232']);
    await wait(1100);
    assert.deepEqual(syncs, ['9231,9232', '9231,9232,9233']);
  } finally {
    removeGroupByLeader(9231);
  }
});

test('a saved group takes its zones out of the other saved groups', async () => {
  const { manager, config } = groupManager({}, {
    groups: {
      audioGroups: [
        { leader: 9241, members: [9241, 9243], externalId: 'a' },
        { leader: 9244, members: [9244, 9245, 9243], externalId: 'b' },
      ],
    },
  });
  try {
    manager.upsert({
      leader: 9242,
      members: [9242, 9243],
      backend: 'Unknown',
      source: 'manual',
      externalId: 'c',
    });
    await wait(5);
    assert.deepEqual(config.groups.audioGroups, [
      { leader: 9244, members: [9244, 9245], externalId: 'b' },
      { leader: 9242, members: [9242, 9243], externalId: 'c' },
    ]);
  } finally {
    removeGroupByLeader(9242);
  }
});

function sonosZone(zoneId: number, calls: string[]): SonosGroupParticipant {
  return {
    getZoneId: () => zoneId,
    ensureDeviceInfo: async () => `RINCON_${zoneId}`,
    getDeviceUdn: () => `RINCON_${zoneId}`,
    getS2GroupId: () => null,
    joinToLeaderS2: async () => false,
    joinToLeader: async (udn) => {
      calls.push(`join:${zoneId}:${udn}`);
      return true;
    },
    leaveGroup: async () => {
      await wait(15);
      calls.push(`leave:${zoneId}`);
    },
  };
}

test('regrouping Sonos zones leaves the old group before joining the new one', async () => {
  const calls: string[] = [];
  const zones = [9251, 9252, 9253];
  zones.forEach((id) => sonosGroupController.register(id, sonosZone(id, calls)));
  try {
    save(9251, [9251, 9253]);
    await wait(10);
    removeGroupByLeader(9251);
    save(9252, [9252, 9253]);
    await wait(60);
    assert.deepEqual(calls, ['join:9253:RINCON_9251', 'leave:9253', 'join:9253:RINCON_9252']);
  } finally {
    removeGroupByLeader(9251);
    removeGroupByLeader(9252);
    await wait(40);
    zones.forEach((id) => sonosGroupController.unregister(id));
  }
});

test('a Sonos zone that joined on its own play is told to leave again', async () => {
  const calls: string[] = [];
  const member = sonosZone(9262, calls);
  save(9261, [9261, 9262]);
  // Registered only now: the group came before the outputs, so only the play joins.
  await wait(5);
  sonosGroupController.register(9261, sonosZone(9261, calls));
  sonosGroupController.register(9262, member);
  try {
    assert.equal(await sonosGroupController.tryJoinLeader(member), true);
    save(9261, [9261]);
    await wait(40);
    assert.deepEqual(calls, ['join:9262:RINCON_9261', 'leave:9262']);
  } finally {
    removeGroupByLeader(9261);
    await wait(5);
    sonosGroupController.unregister(9261);
    sonosGroupController.unregister(9262);
  }
});

function squeezelites() {
  const controller = createSqueezeliteGroupController() as any;
  controller.readyTimeoutMs = 200;
  const started: number[] = [];
  const players = [9271, 9272, 9273].map((id) => ({
    state: PlayerState.PLAYING,
    clockSync: { rttMs: 1 },
    requestClockSync: async () => true,
    estimateJiffiesAt: (ms: number) => ms,
    unpauseAt: async () => {
      started.push(id);
    },
  }));
  save(9271, [9271, 9272, 9273]);
  players.forEach((entry, index) =>
    controller.register({ zoneId: 9271 + index, getPlayer: () => entry, getLatencyMs: () => 0 }),
  );
  return { controller, started, players };
}

test('a new track gets its own start window, not the rest of the previous one', async () => {
  const { controller, started, players } = squeezelites();
  try {
    controller.preparePlayback(9271);
    await wait(120);
    controller.preparePlayback(9271);
    players[0]!.state = PlayerState.BUFFER_READY;
    players[1]!.state = PlayerState.BUFFER_READY;
    await wait(130);
    assert.deepEqual(started, [], 'the third member still has time to buffer');
    await wait(150);
    assert.deepEqual(started, [9271, 9272]);
  } finally {
    removeGroupByLeader(9271);
  }
});

test('a start nobody was ready for does not block the next one', async () => {
  const { controller, started, players } = squeezelites();
  try {
    controller.preparePlayback(9271);
    await wait(500);
    controller.preparePlayback(9271);
    players[0]!.state = PlayerState.BUFFER_READY;
    players[1]!.state = PlayerState.BUFFER_READY;
    await wait(300);
    assert.deepEqual(started, [9271, 9272]);
  } finally {
    removeGroupByLeader(9271);
  }
});

test('a member gets a live stream again when the leader repeats its track', async () => {
  const taps: PassThrough[] = [];
  const fed: PassThrough[] = [];
  const session = {
    playbackSource: { kind: 'file', path: '/music/a.flac' },
    metadata: { audiopath: 'library://track/1' },
  };
  const state = { mode: 'play', audiopath: 'library://track/1' } as any;
  const controller = createMixedGroupController(
    { getConfig: () => ({ groups: { mixedGroupEnabled: true } }) } as any,
    {
      getSession: (id: number) => (id === 9281 ? session : undefined),
      getOutputSettings: () => null,
      createLocalPcmTap: () => {
        const stream = new PassThrough();
        taps.push(stream);
        return { stream, stop: () => stream.destroy() };
      },
    } as any,
  );
  controller.initOnce({
    zoneManager: {
      getState: () => state,
      getTechnicalSnapshot: () => ({ activeOutput: 'dlna', transports: ['dlna'] }),
      supportsNativeGrouping: () => false,
      handleCommand: () => undefined,
      inputs: {
        playInputSource: (_id: number, _label: string, source: any) => fed.push(source.stream),
      },
    } as any,
  });
  save(9281, [9281, 9282]);
  try {
    assert.equal(taps.length, 1);
    taps[0]!.end();
    await wait(550);
    controller.handleStatePatch(9281, { mode: 'play' }, state);
    assert.equal(taps.length, 2, 'the finished tap is not handed out again');
    assert.equal(fed.at(-1)?.destroyed, false);
  } finally {
    removeGroupByLeader(9281);
  }
});
