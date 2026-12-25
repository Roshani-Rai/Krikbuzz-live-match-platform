import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_LEADER_LOCK_TTL_MS,
  DEFAULT_RENEW_INTERVAL_MS,
  createLeaderElector,
} from '../src/services/redisBus.js';

function createSilentLogger() {
  const logs = [];
  const warns = [];
  const errors = [];
  return {
    logs,
    warns,
    errors,
    log: (...args) => logs.push(args.join(' ')),
    warn: (...args) => warns.push(args.join(' ')),
    error: (...args) => errors.push(args.join(' ')),
  };
}

function createSharedMockLock() {
  let owner = null;
  let expiresAt = 0;

  function checkExpiry(nowMs) {
    if (owner && nowMs >= expiresAt) {
      owner = null;
      expiresAt = 0;
    }
  }

  return {
    getOwner(nowMs) {
      checkExpiry(nowMs);
      return owner;
    },
    steal(newOwner, ttlMs, nowMs) {
      owner = newOwner;
      expiresAt = nowMs + ttlMs;
    },
    createBus(instanceId, { getNow }) {
      return {
        mode: 'redis',
        instanceId,
        lockKey: 'krikbuzz:simulator:leader',
        async acquireLeaderLock(ttlMs) {
          const nowMs = getNow();
          checkExpiry(nowMs);
          if (owner !== null) return false;
          owner = instanceId;
          expiresAt = nowMs + ttlMs;
          return true;
        },
        async renewLeaderLock(ttlMs) {
          const nowMs = getNow();
          checkExpiry(nowMs);
          if (owner !== instanceId) return false;
          expiresAt = nowMs + ttlMs;
          return true;
        },
        async releaseLeaderLock() {
          const nowMs = getNow();
          checkExpiry(nowMs);
          if (owner !== instanceId) return false;
          owner = null;
          expiresAt = 0;
          return true;
        },
      };
    },
  };
}

describe('Stable simulator leader lock', () => {
  it('uses a 15-second TTL and 5-second renewal interval by default', () => {
    assert.equal(DEFAULT_LEADER_LOCK_TTL_MS, 15_000);
    assert.equal(DEFAULT_RENEW_INTERVAL_MS, 5_000);
  });

  it('does not drop leadership on a transient renewal failure or brief Redis outage within TTL', async () => {
    let clock = 1_000;
    const logger = createSilentLogger();
    const changes = [];
    let renewCalls = 0;
    let shouldFailTimes = 2; // Succeeds on the 3rd attempt (initial + 2 quick retries)

    const bus = {
      mode: 'redis',
      instanceId: 'inst-A',
      lockKey: 'krikbuzz:simulator:leader',
      async acquireLeaderLock() {
        return true;
      },
      async renewLeaderLock() {
        renewCalls += 1;
        if (shouldFailTimes > 0) {
          shouldFailTimes -= 1;
          throw new Error('ECONNRESET transient Redis blip');
        }
        return true;
      },
      async releaseLeaderLock() {
        return true;
      },
    };

    const elector = createLeaderElector({
      bus,
      ttlMs: 15_000,
      retryDelayMs: 0,
      now: () => clock,
      logger,
      onLeaderChange: (isLeader, meta) => changes.push({ isLeader, reason: meta.reason }),
    });

    await elector.tick();
    assert.equal(elector.isLeader, true);
    assert.equal(changes.length, 1);

    // Renewal fails twice then succeeds on retry #2 -> stays leader without flapping!
    clock += 5_000;
    await elector.tick();
    assert.equal(renewCalls, 3);
    assert.equal(elector.isLeader, true);
    assert.equal(changes.length, 1, 'Must NOT flap on transient renewal failures');

    // Now Redis stays unreachable for 10s (still within 15s TTL) -> stays leader!
    shouldFailTimes = 100;
    clock += 5_000;
    await elector.tick();
    assert.equal(elector.isLeader, true);

    // Redis stays unreachable PAST the 15s TTL -> MUST step down cleanly!
    clock += 11_000;
    await elector.tick();
    assert.equal(elector.isLeader, false);
    assert.equal(changes.length, 2);
    assert.equal(changes[1].reason, 'redis_unreachable_past_ttl');

    await elector.stop({ release: false });
  });

  it('steps down immediately when the lock is stolen and logs lock id, renewal time, and reason once per change', async () => {
    let clock = 5_000;
    const lock = createSharedMockLock();
    const logger = createSilentLogger();
    const events = [];

    const electorA = createLeaderElector({
      bus: lock.createBus('inst-A', { getNow: () => clock }),
      ttlMs: 15_000,
      retryDelayMs: 0,
      now: () => clock,
      logger,
      onLeaderChange: (isLeader, meta) => events.push({ isLeader, ...meta }),
    });

    await electorA.tick();
    assert.equal(electorA.isLeader, true);
    assert.equal(events.length, 1);

    // Instance B steals the lock in Redis!
    lock.steal('inst-B', 15_000, clock);

    clock += 5_000;
    await electorA.tick();
    assert.equal(electorA.isLeader, false);
    assert.equal(events.length, 2);
    assert.equal(events[1].reason, 'lock_owned_by_other_or_expired');
    assert.equal(lock.getOwner(clock), 'inst-B', 'Instance A must never extend inst-B lock');

    // Verify log includes lock id, lastRenewedAt, and reason, logged once per transition.
    assert.equal(logger.logs.length, 2);
    assert.match(logger.logs[0], /ACQUIRED/);
    assert.match(logger.logs[0], /lockId=inst-A/);
    assert.match(logger.logs[0], /lastRenewedAt=/);
    assert.match(logger.logs[0], /reason=lock_acquired/);

    assert.match(logger.logs[1], /LOST/);
    assert.match(logger.logs[1], /lockId=inst-A/);
    assert.match(logger.logs[1], /reason=lock_owned_by_other_or_expired/);

    await electorA.stop({ release: false });
  });

  it('never lets two instances hold leadership or bowl at the same time', async () => {
    let clock = 10_000;
    const lock = createSharedMockLock();
    const activeLeaders = new Set();
    let overlapDetected = false;

    function makeElector(id) {
      return createLeaderElector({
        bus: lock.createBus(id, { getNow: () => clock }),
        ttlMs: 15_000,
        retryDelayMs: 0,
        now: () => clock,
        logger: createSilentLogger(),
        onLeaderChange(isLeader) {
          if (isLeader) {
            activeLeaders.add(id);
            if (activeLeaders.size > 1) overlapDetected = true;
          } else {
            activeLeaders.delete(id);
          }
        },
      });
    }

    const a = makeElector('inst-1');
    const b = makeElector('inst-2');

    await Promise.all([a.tick(), b.tick()]);
    assert.equal(activeLeaders.size, 1, 'Strictly one leader must win the lock');

    // Repeated renewals keep the same single leader.
    for (let i = 0; i < 4; i += 1) {
      clock += 5_000;
      await Promise.all([a.tick(), b.tick()]);
      assert.equal(activeLeaders.size, 1);
    }

    // Leader stops & releases -> standby immediately takes over with zero overlap.
    const leader = a.isLeader ? a : b;
    const standby = a.isLeader ? b : a;
    await leader.stop({ release: true });
    assert.equal(activeLeaders.size, 0);

    await standby.tick();
    assert.equal(standby.isLeader, true);
    assert.equal(activeLeaders.size, 1);
    assert.equal(overlapDetected, false);

    await standby.stop({ release: true });
  });
});
