import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { connectDB, disconnectDB } from '../src/db.js';
import { createApp } from '../src/app.js';
import { User } from '../src/models/User.js';
import { Match } from '../src/models/Match.js';
import { Ball } from '../src/models/Ball.js';
import { attachWebSocketHub } from '../src/ws/hub.js';
import { ensureDemoMatch } from '../src/services/simulator.js';
import {
  createLeaderElector,
  createRedisBus,
  createRedisRateLimiter,
} from '../src/services/redisBus.js';
import { postChatMessage } from '../src/services/chatService.js';

/**
 * In-process Redis broker implementing the subset used by Krikbuzz Live:
 * pub/sub (publish/subscribe/unsubscribe), SET NX PX, Lua eval for lock renew/release,
 * and Lua eval for atomic sliding-window ZSET rate limiting.
 */
function createFakeRedisBroker() {
  const channels = new Map(); // channel -> Set<EventEmitter>
  const kv = new Map();       // key -> { value, expiresAt }
  const zsets = new Map();    // key -> { members: Map<member, score>, expiresAt }

  function readKv(key) {
    const entry = kv.get(key);
    if (!entry) return null;
    if (entry.expiresAt && Date.now() >= entry.expiresAt) {
      kv.delete(key);
      return null;
    }
    return entry.value;
  }

  function readZset(key) {
    const entry = zsets.get(key);
    if (!entry) return null;
    if (entry.expiresAt && Date.now() >= entry.expiresAt) {
      zsets.delete(key);
      return null;
    }
    return entry;
  }

  function createClient() {
    const emitter = new EventEmitter();
    const myChannels = new Set();

    emitter.subscribe = async (channel) => {
      let subs = channels.get(channel);
      if (!subs) {
        subs = new Set();
        channels.set(channel, subs);
      }
      subs.add(emitter);
      myChannels.add(channel);
    };

    emitter.unsubscribe = async (channel) => {
      channels.get(channel)?.delete(emitter);
      myChannels.delete(channel);
    };

    emitter.publish = async (channel, payload) => {
      const subs = channels.get(channel);
      if (!subs) return 0;
      for (const sub of subs) {
        // Asynchronous delivery mirrors real Redis pub/sub over TCP.
        setImmediate(() => sub.emit('message', channel, payload));
      }
      return subs.size;
    };

    emitter.set = async (key, value, pxFlag, ttlMs, nxFlag) => {
      if (nxFlag === 'NX' && readKv(key) !== null) {
        return null;
      }
      const expiresAt = pxFlag === 'PX' ? Date.now() + Number(ttlMs) : null;
      kv.set(key, { value, expiresAt });
      return 'OK';
    };

    emitter.eval = async (script, _numKeys, key, ...args) => {
      if (script.includes('DEL')) {
        const expected = args[0];
        if (readKv(key) === expected) {
          kv.delete(key);
          return 1;
        }
        return 0;
      }
      if (script.includes('ZREMRANGEBYSCORE')) {
        const [nowStr, windowStr, maxStr, member] = args;
        const now = Number(nowStr);
        const windowMs = Number(windowStr);
        const maxCount = Number(maxStr);
        const cutoff = now - windowMs;

        let entry = readZset(key);
        if (!entry) {
          entry = { members: new Map(), expiresAt: null };
          zsets.set(key, entry);
        }
        for (const [m, score] of entry.members.entries()) {
          if (score <= cutoff) entry.members.delete(m);
        }
        if (entry.members.size >= maxCount) {
          const oldestScore = Math.min(...entry.members.values());
          const retryAfterMs = Math.max(100, windowMs - (now - oldestScore));
          return [0, retryAfterMs];
        }
        entry.members.set(member, now);
        entry.expiresAt = now + windowMs;
        return [1, 0];
      }
      if (script.includes('PEXPIRE')) {
        const [expected, ttlStr] = args;
        if (readKv(key) === expected) {
          kv.set(key, { value: expected, expiresAt: Date.now() + Number(ttlStr) });
          return 1;
        }
        return 0;
      }
      throw new Error(`Unsupported Lua script in fake Redis: ${script}`);
    };

    emitter.quit = async () => {
      for (const ch of myChannels) {
        channels.get(ch)?.delete(emitter);
      }
      myChannels.clear();
    };

    return emitter;
  }

  return { createClient, kv, zsets };
}

function makeEventSources() {
  return {
    ballEvents: new EventEmitter(),
    predictionEvents: new EventEmitter(),
    chatEvents: new EventEmitter(),
    commentaryEvents: new EventEmitter(),
  };
}

function openWs(url, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const ballSeqs = [];
    const events = [];

    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      events.push(msg);
      if (msg.type === 'ball') ballSeqs.push(msg.seq);
    });

    ws.once('open', () => resolve({ ws, ballSeqs, events }));
    ws.once('error', reject);
  });
}

function waitUntil(predicate, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    function check() {
      if (predicate()) return resolve();
      if (Date.now() - started > timeoutMs) {
        return reject(new Error(`Timed out waiting for: ${label}`));
      }
      setTimeout(check, 10);
    }
    check();
  });
}

async function createPersistedBall(seq) {
  const doc = await Ball.create({
    matchId: 'demo',
    seq,
    cycle: 1,
    innings: 1,
    over: Math.floor((seq - 1) / 6),
    ballInOver: ((seq - 1) % 6) + 1,
    runs: seq % 5,
    extraType: 'none',
    isLegal: true,
    wicket: false,
    batter: 'Virat Kohli',
    bowler: 'Pat Cummins',
  });
  await Match.updateOne({ _id: 'demo' }, { $set: { lastSeq: seq } });
  return {
    matchId: doc.matchId,
    seq: doc.seq,
    cycle: doc.cycle,
    innings: doc.innings,
    over: doc.over,
    ballInOver: doc.ballInOver,
    runs: doc.runs,
    extraType: doc.extraType,
    isLegal: doc.isLegal,
    wicket: doc.wicket,
    batter: doc.batter,
    bowler: doc.bowler,
    commentary: null,
    createdAt: doc.createdAt,
  };
}

let mongod;

before(async () => {
  process.env.JWT_SECRET = 'test-jwt-secret-for-scale';
  process.env.ADMIN_EMAIL = 'admin@krikbuzz.test';

  mongod = await MongoMemoryServer.create();
  await connectDB(mongod.getUri());
  await Promise.all([User.syncIndexes(), Match.syncIndexes(), Ball.syncIndexes()]);
});

after(async () => {
  await disconnectDB();
  if (mongod) await mongod.stop();
});

beforeEach(async () => {
  await Promise.all([User.deleteMany({}), Match.deleteMany({}), Ball.deleteMany({})]);
  await ensureDemoMatch();
});

describe('G1: Redis pub/sub scaling across 2 instances', () => {
  it('falls back to local single-instance mode when REDIS_URL is missing', async () => {
    const bus = createRedisBus({ redisUrl: '' });
    assert.equal(bus.mode, 'local');

    const received = [];
    await bus.subscribe((event) => received.push(event));
    await bus.publish({ type: 'ball', matchId: 'demo', payload: { seq: 1 } });
    assert.equal(received.length, 1);
    assert.equal(received[0].payload.seq, 1);

    const elector = createLeaderElector({ bus });
    const isLeader = await elector.start();
    assert.equal(isLeader, true);
    await elector.stop();
    await bus.close();
  });

  it('fans out balls, commentary, chat, and leaderboard to 50 clients (25 per instance) and replays across instances', async () => {
    const broker = createFakeRedisBroker();
    const sourcesA = makeEventSources();
    const sourcesB = makeEventSources();

    const busA = createRedisBus({
      pubClient: broker.createClient(),
      subClient: broker.createClient(),
      instanceId: 'instance-A',
    });
    const busB = createRedisBus({
      pubClient: broker.createClient(),
      subClient: broker.createClient(),
      instanceId: 'instance-B',
    });

    const appA = createApp({ serveStatic: false });
    const appB = createApp({ serveStatic: false });
    const serverA = http.createServer(appA);
    const serverB = http.createServer(appB);
    const hubA = attachWebSocketHub(serverA, { bus: busA, eventSources: sourcesA });
    const hubB = attachWebSocketHub(serverB, { bus: busB, eventSources: sourcesB });
    await Promise.all([hubA.ready, hubB.ready]);

    await new Promise((r) => serverA.listen(0, '127.0.0.1', r));
    await new Promise((r) => serverB.listen(0, '127.0.0.1', r));
    const portA = serverA.address().port;
    const portB = serverB.address().port;

    const signup = await request(appA).post('/api/auth/signup').send({
      email: 'scale@example.com',
      password: 'password123',
      name: 'Scale Fan',
    });
    assert.equal(signup.status, 201);
    const token = signup.body.token;

    const clientsA = [];
    const clientsB = [];

    try {
      // Connect 25 clients to Instance A and 25 clients to Instance B (50 total).
      const [openedA, openedB] = await Promise.all([
        Promise.all(
          Array.from({ length: 25 }, () =>
            openWs(`ws://127.0.0.1:${portA}/ws?matchId=demo&since=0`, token)
          )
        ),
        Promise.all(
          Array.from({ length: 25 }, () =>
            openWs(`ws://127.0.0.1:${portB}/ws?matchId=demo&since=0`, token)
          )
        ),
      ]);
      clientsA.push(...openedA);
      clientsB.push(...openedB);
      const allClients = [...clientsA, ...clientsB];
      assert.equal(hubA.getConnectionCount('demo'), 25);
      assert.equal(hubB.getConnectionCount('demo'), 25);

      // Emit 5 balls on Instance A only; all 50 clients across both instances must receive them in order.
      for (let seq = 1; seq <= 5; seq += 1) {
        const ball = await createPersistedBall(seq);
        sourcesA.ballEvents.emit('ball', ball);
        await waitUntil(
          () => allClients.every((c) => c.ballSeqs.length >= seq),
          2000,
          `all 50 clients to receive ball seq=${seq}`
        );
      }

      for (const client of allClients) {
        assert.deepEqual(client.ballSeqs, [1, 2, 3, 4, 5]);
      }

      // Emit commentary, chat, and leaderboard on Instance A; verify Instance B receives them.
      sourcesA.commentaryEvents.emit('commentary', {
        matchId: 'demo',
        seq: 5,
        text: 'Cracked through covers!',
      });
      sourcesA.chatEvents.emit('message', {
        id: 'chat-1',
        matchId: 'demo',
        userId: signup.body.user.id,
        userName: 'Scale Fan',
        text: 'Hello from A!',
        createdAt: new Date().toISOString(),
      });
      sourcesA.predictionEvents.emit('leaderboard', {
        matchId: 'demo',
        leaderboard: [{ rank: 1, userId: signup.body.user.id, name: 'Scale Fan', points: 10 }],
      });

      await waitUntil(
        () =>
          clientsB[0].events.some((e) => e.type === 'commentary' && e.seq === 5) &&
          clientsB[0].events.some((e) => e.type === 'chat' && e.id === 'chat-1') &&
          clientsB[0].events.some((e) => e.type === 'leaderboard'),
        2000,
        'instance B to receive commentary, chat, and leaderboard via Redis'
      );

      // Cross-instance replay: disconnect client #0 from Instance A after seq=5.
      const lastSeq = Math.max(...clientsA[0].ballSeqs);
      assert.equal(lastSeq, 5);
      await new Promise((r) => {
        clientsA[0].ws.once('close', r);
        clientsA[0].ws.close();
      });

      // Bowl balls 6..10 while disconnected.
      for (let seq = 6; seq <= 10; seq += 1) {
        const ball = await createPersistedBall(seq);
        sourcesA.ballEvents.emit('ball', ball);
      }

      // Reconnect that client to Instance B with since=5!
      const reconnectedOnB = await openWs(
        `ws://127.0.0.1:${portB}/ws?matchId=demo&since=${lastSeq}`,
        token
      );
      clientsB.push(reconnectedOnB);

      await waitUntil(
        () => reconnectedOnB.ballSeqs.length >= 5,
        2000,
        'reconnected client on Instance B to replay missed balls'
      );
      await new Promise((r) => setTimeout(r, 80));
      assert.deepEqual(reconnectedOnB.ballSeqs, [6, 7, 8, 9, 10]);
    } finally {
      for (const c of [...clientsA, ...clientsB]) {
        c.ws.terminate();
      }
      await Promise.all([hubA.close(), hubB.close()]);
      await Promise.all([busA.close(), busB.close()]);
      await new Promise((r) => serverA.close(r));
      await new Promise((r) => serverB.close(r));
    }
  });

  it('elects exactly one simulator leader with SET NX PX and fails over if leader dies', async () => {
    const broker = createFakeRedisBroker();
    const busA = createRedisBus({
      pubClient: broker.createClient(),
      subClient: broker.createClient(),
      instanceId: 'leader-A',
    });
    const busB = createRedisBus({
      pubClient: broker.createClient(),
      subClient: broker.createClient(),
      instanceId: 'leader-B',
    });

    const electorA = createLeaderElector({ bus: busA, ttlMs: 180, checkIntervalMs: 70 });
    const electorB = createLeaderElector({ bus: busB, ttlMs: 180, checkIntervalMs: 70 });

    try {
      await Promise.all([electorA.start(), electorB.start()]);
      const leaders = [electorA.isLeader, electorB.isLeader].filter(Boolean);
      assert.equal(leaders.length, 1, 'exactly one instance must hold the simulator lock');

      const originalLeader = electorA.isLeader ? electorA : electorB;
      const standby = electorA.isLeader ? electorB : electorA;

      // Simulate hard crash (stop renewing WITHOUT releasing the lock — must rely on TTL expiry!).
      await originalLeader.stop({ release: false });

      await waitUntil(
        () => standby.isLeader === true,
        1500,
        'standby instance to take over after lock expiry'
      );
      assert.equal(standby.isLeader, true);
    } finally {
      await Promise.all([electorA.stop(), electorB.stop()]);
      await Promise.all([busA.close(), busB.close()]);
    }
  });

  it('shares chat rate limits (5 msgs / 10s) across instances via Redis', async () => {
    const broker = createFakeRedisBroker();
    const limiterA = createRedisRateLimiter({ redisClient: broker.createClient() });
    const limiterB = createRedisRateLimiter({ redisClient: broker.createClient() });

    const signup = await request(createApp({ serveStatic: false }))
      .post('/api/auth/signup')
      .send({
        email: 'rlscale@example.com',
        password: 'password123',
        name: 'Chatter',
      });
    const user = signup.body.user;
    const allowAll = async () => ({ allowed: true, reason: null, source: 'mock' });

    // Send 3 messages via Instance A and 2 via Instance B -> all 5 allowed.
    for (let i = 1; i <= 3; i += 1) {
      await postChatMessage({
        matchId: 'demo',
        user,
        text: `A-${i}`,
        rateLimiter: limiterA,
        moderator: allowAll,
      });
    }
    for (let i = 1; i <= 2; i += 1) {
      await postChatMessage({
        matchId: 'demo',
        user,
        text: `B-${i}`,
        rateLimiter: limiterB,
        moderator: allowAll,
      });
    }

    // 6th message via Instance B must be rejected with HTTP 429!
    await assert.rejects(
      postChatMessage({
        matchId: 'demo',
        user,
        text: 'B-blocked',
        rateLimiter: limiterB,
        moderator: allowAll,
      }),
      (err) => err && err.status === 429
    );
  });
});
