import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import WebSocket from 'ws';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { connectDB, disconnectDB } from '../src/db.js';
import { createApp } from '../src/app.js';
import { User } from '../src/models/User.js';
import { Match } from '../src/models/Match.js';
import { Ball } from '../src/models/Ball.js';
import { isSingleInstance } from '../src/config.js';
import { createLeaderElector, createRedisBus, resolveRuntimeMode } from '../src/services/redisBus.js';
import { ensureDemoMatch, startDemoSimulator } from '../src/services/simulator.js';
import { recordBall } from '../src/services/ballService.js';
import { attachWebSocketHub } from '../src/ws/hub.js';

describe('SINGLE_INSTANCE mode & drift-corrected simulator', () => {
  let mongod;
  let app;
  let server;
  let wsHub;
  let prevSingle;
  let prevSecret;

  before(async () => {
    prevSingle = process.env.SINGLE_INSTANCE;
    prevSecret = process.env.JWT_SECRET;
    process.env.JWT_SECRET = 'test-secret-for-single-instance';

    mongod = await MongoMemoryServer.create();
    await connectDB(mongod.getUri());
    await Promise.all([User.syncIndexes(), Match.syncIndexes(), Ball.syncIndexes()]);
    app = createApp({ serveStatic: false });
  });

  after(async () => {
    if (wsHub) await wsHub.close();
    if (server) await new Promise((resolve) => server.close(resolve));
    await disconnectDB();
    if (mongod) await mongod.stop();

    if (prevSingle === undefined) delete process.env.SINGLE_INSTANCE;
    else process.env.SINGLE_INSTANCE = prevSingle;
    if (prevSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevSecret;
  });

  beforeEach(async () => {
    if (wsHub) {
      await wsHub.close();
      wsHub = null;
    }
    if (server) {
      await new Promise((resolve) => server.close(resolve));
      server = null;
    }
    await Promise.all([User.deleteMany({}), Match.deleteMany({}), Ball.deleteMany({})]);
    await ensureDemoMatch();
  });

  it('parses SINGLE_INSTANCE env strictly (true and 1 are true; default false)', () => {
    delete process.env.SINGLE_INSTANCE;
    assert.equal(isSingleInstance(), false);

    process.env.SINGLE_INSTANCE = 'false';
    assert.equal(isSingleInstance(), false);

    process.env.SINGLE_INSTANCE = '0';
    assert.equal(isSingleInstance(), false);

    process.env.SINGLE_INSTANCE = 'true';
    assert.equal(isSingleInstance(), true);

    process.env.SINGLE_INSTANCE = 'TRUE';
    assert.equal(isSingleInstance(), true);

    process.env.SINGLE_INSTANCE = '1';
    assert.equal(isSingleInstance(), true);
  });

  it('never opens Redis when SINGLE_INSTANCE=true even if REDIS_URL is set, and prints clear mode banners', () => {
    const singleWithRedisUrl = resolveRuntimeMode({
      singleInstance: true,
      redisUrl: 'redis://nonexistent.invalid:6379',
    });
    assert.equal(singleWithRedisUrl.mode, 'single');
    assert.equal(singleWithRedisUrl.effectiveRedisUrl, '');
    assert.equal(singleWithRedisUrl.banner, 'Mode: single instance (no Redis)');
    assert.equal(singleWithRedisUrl.warning, null);

    // Passing effectiveRedisUrl='' creates a strictly local in-memory bus with zero Redis clients.
    const bus = createRedisBus({ redisUrl: singleWithRedisUrl.effectiveRedisUrl, instanceId: 'solo' });
    assert.equal(bus.mode, 'local');
    assert.equal(bus.pubClient, null);
    assert.equal(bus.subClient, null);

    const multi = resolveRuntimeMode({
      singleInstance: false,
      redisUrl: 'redis://127.0.0.1:6379',
    });
    assert.equal(multi.mode, 'multi');
    assert.equal(multi.effectiveRedisUrl, 'redis://127.0.0.1:6379');
    assert.equal(multi.banner, 'Mode: multi instance (Redis)');
    assert.equal(multi.warning, null);

    const fallback = resolveRuntimeMode({ singleInstance: false, redisUrl: '' });
    assert.equal(fallback.mode, 'single');
    assert.equal(fallback.banner, 'Mode: single instance (no Redis)');
    assert.ok(fallback.warning && /WARNING/i.test(fallback.warning));
  });

  it('makes the instance always leader, fans out balls in order, and supports replay in single-instance mode', async () => {
    const bus = createRedisBus({ redisUrl: '', instanceId: 'single-1' });
    const elector = createLeaderElector({
      bus,
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
    await elector.start();
    assert.equal(elector.isLeader, true);

    server = http.createServer(app);
    wsHub = attachWebSocketHub(server, {
      bus,
      pingIntervalMs: 60_000,
      heartbeatIntervalMs: 60_000,
    });
    await wsHub.ready;
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const wsUrl = `ws://127.0.0.1:${port}/ws`;

    const signup = await request(app)
      .post('/api/auth/signup')
      .send({ name: 'Solo Fan', email: 'solo@example.com', password: 'password123' })
      .expect(201);

    const c1Msgs = [];
    const c2Msgs = [];
    const c1 = new WebSocket(`${wsUrl}?matchId=demo&since=0&token=${signup.body.token}`);
    const c2 = new WebSocket(`${wsUrl}?matchId=demo&since=0&token=${signup.body.token}`);
    c1.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.type === 'ball') c1Msgs.push(m.seq);
    });
    c2.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.type === 'ball') c2Msgs.push(m.seq);
    });
    await Promise.all([
      new Promise((resolve) => c1.once('open', resolve)),
      new Promise((resolve) => c2.once('open', resolve)),
    ]);

    for (let i = 1; i <= 3; i += 1) {
      await recordBall('demo', {
        cycle: 1,
        innings: 1,
        over: 0,
        ballInOver: i,
        runs: i,
        extraType: 'none',
        isLegal: true,
        wicket: false,
        batter: 'Rohit',
        bowler: 'Starc',
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.deepEqual(c1Msgs, [1, 2, 3]);
    assert.deepEqual(c2Msgs, [1, 2, 3]);

    // Disconnect c2, bowl ball 4 & 5, reconnect c2 with since=3 -> receives [4, 5].
    c2.close();
    for (let i = 4; i <= 5; i += 1) {
      await recordBall('demo', {
        cycle: 1,
        innings: 1,
        over: 0,
        ballInOver: i,
        runs: 1,
        extraType: 'none',
        isLegal: true,
        wicket: false,
        batter: 'Rohit',
        bowler: 'Starc',
      });
    }
    const replayMsgs = [];
    const c2Replay = new WebSocket(`${wsUrl}?matchId=demo&since=3&token=${signup.body.token}`);
    c2Replay.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.type === 'ball') replayMsgs.push(m.seq);
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.deepEqual(replayMsgs, [4, 5]);

    c1.close();
    c2Replay.close();
    await elector.stop();
    await bus.close();
  });

  it('drift-corrects simulator ticks, skips missed ticks after pauses, and prevents overlapping ticks', async () => {
    let clock = 1000;
    let scheduled = null;
    let activeTicks = 0;
    let maxConcurrent = 0;
    let tickCount = 0;

    const sim = startDemoSimulator({
      intervalMs: 2500,
      now: () => clock,
      setTimer: (fn, ms) => {
        scheduled = { fn, ms };
        return 1;
      },
      clearTimer: () => {
        scheduled = null;
      },
      tickFn: async () => {
        activeTicks += 1;
        maxConcurrent = Math.max(maxConcurrent, activeTicks);
        tickCount += 1;
        await new Promise((resolve) => setTimeout(resolve, 25));
        activeTicks -= 1;
      },
    });

    assert.equal(scheduled.ms, 2500);

    // Calling tick() concurrently must NOT run two ticks at the same time.
    await Promise.all([sim.tick(), sim.tick(), sim.tick()]);
    assert.equal(maxConcurrent, 1);

    // Simulate a 10-second pause before the timer fires -> skips missed ticks (no burst).
    clock = 11_000;
    await scheduled.fn();
    assert.ok(sim.skippedTicks >= 2, `Expected missed ticks to be skipped, got ${sim.skippedTicks}`);
    assert.ok(scheduled.ms > 0 && scheduled.ms <= 2500, `Expected bounded next delay, got ${scheduled.ms}`);

    const countBeforeStop = tickCount;
    sim.stop();
    await sim.tick();
    assert.equal(tickCount, countBeforeStop);
  });
});
