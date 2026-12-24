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
import { Prediction } from '../src/models/Prediction.js';
import { LeaderboardScore } from '../src/models/LeaderboardScore.js';
import { InningsSummary } from '../src/models/InningsSummary.js';
import { ChatMessage } from '../src/models/ChatMessage.js';
import { PasswordReset } from '../src/models/PasswordReset.js';
import { ensureDemoMatch } from '../src/services/simulator.js';
import { recordBall } from '../src/services/ballService.js';
import { attachWebSocketHub } from '../src/ws/hub.js';
import {
  evaluateStoragePolicy,
  resetLastCleanupResult,
  runRetentionCleanup,
  startRetentionScheduler,
} from '../src/services/retentionService.js';

function hasIxScan(planNode) {
  if (!planNode || typeof planNode !== 'object') return false;
  if (planNode.stage === 'IXSCAN') return true;
  if (planNode.inputStage && hasIxScan(planNode.inputStage)) return true;
  if (Array.isArray(planNode.inputStages)) {
    return planNode.inputStages.some(hasIxScan);
  }
  return false;
}

describe('Database retention, snapshot replay, and storage monitoring', () => {
  let mongod;
  let app;
  let server;
  let wsHub;
  let wsUrl;

  before(async () => {
    process.env.JWT_SECRET = 'test-secret-for-retention-tests';
    process.env.ADMIN_EMAIL = 'admin@krikbuzz.test';

    mongod = await MongoMemoryServer.create();
    await connectDB(mongod.getUri());
    await Promise.all([
      User.syncIndexes(),
      Match.syncIndexes(),
      Ball.syncIndexes(),
      Prediction.syncIndexes(),
      LeaderboardScore.syncIndexes(),
      InningsSummary.syncIndexes(),
      ChatMessage.syncIndexes(),
      PasswordReset.syncIndexes(),
    ]);
    app = createApp({ serveStatic: false });
  });

  after(async () => {
    if (wsHub) await wsHub.close();
    if (server) await new Promise((resolve) => server.close(resolve));
    await disconnectDB();
    if (mongod) await mongod.stop();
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
    resetLastCleanupResult();
    await Promise.all([
      User.deleteMany({}),
      Match.deleteMany({}),
      Ball.deleteMany({}),
      Prediction.deleteMany({}),
      LeaderboardScore.deleteMany({}),
      InningsSummary.deleteMany({}),
      ChatMessage.deleteMany({}),
      PasswordReset.deleteMany({}),
    ]);
    await ensureDemoMatch();
  });

  async function signup(email, name) {
    const res = await request(app)
      .post('/api/auth/signup')
      .send({ email, password: 'password123', name })
      .expect(201);
    return { token: res.body.token, user: res.body.user };
  }

  it('defines required indexes (including TTL) and uses an index scan for retention cleanup queries', async () => {
    const ballIndexes = await Ball.collection.indexes();
    assert.ok(ballIndexes.some((i) => i.key.matchId === 1 && i.key.seq === 1 && i.unique === true));
    assert.ok(ballIndexes.some((i) => i.key.matchId === 1 && i.key.cycle === 1));

    const predIndexes = await Prediction.collection.indexes();
    assert.ok(
      predIndexes.some(
        (i) =>
          i.key.matchId === 1 &&
          i.key.userId === 1 &&
          i.key.cycle === 1 &&
          i.key.innings === 1 &&
          i.key.over === 1 &&
          i.unique === true
      )
    );

    const chatIndexes = await ChatMessage.collection.indexes();
    const chatTtl = chatIndexes.find((i) => i.key.createdAt === 1);
    assert.ok(chatTtl && chatTtl.expireAfterSeconds === 86400);

    const resetIndexes = await PasswordReset.collection.indexes();
    const resetTtl = resetIndexes.find((i) => i.key.expiresAt === 1);
    assert.ok(resetTtl && resetTtl.expireAfterSeconds === 0);

    // Explain check on cleanup query confirms IXSCAN (never COLLSCAN).
    const explain = await Ball.find({
      matchId: 'demo',
      seq: { $gte: 1 },
      cycle: { $lt: 3 },
      createdAt: { $lt: new Date() },
    })
      .sort({ seq: 1 })
      .limit(500)
      .explain('queryPlanner');

    assert.equal(hasIxScan(explain.queryPlanner.winningPlan), true);
  });

  it('deletes old balls beyond 2 cycles in batches, keeps recent cycles/leaderboards/summaries, and preserves monotonic seq', async () => {
    const fan = await signup('fan@example.com', 'Fan');
    const oldTime = new Date(Date.now() - 72 * 3600 * 1000); // 72h ago (> 48h window)

    // Cycle 1: 5 old balls (eligible for deletion once match is in cycle 4).
    for (let i = 1; i <= 5; i += 1) {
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
        bowler: 'Cummins',
        createdAt: oldTime,
      });
    }
    // Cycle 2: 2 old balls (also older than latest 2 cycles when in cycle 4 -> delete).
    for (let i = 1; i <= 2; i += 1) {
      await recordBall('demo', {
        cycle: 2,
        innings: 1,
        over: 0,
        ballInOver: i,
        runs: 4,
        extraType: 'none',
        isLegal: true,
        wicket: false,
        batter: 'Rohit',
        bowler: 'Cummins',
        createdAt: oldTime,
      });
    }
    // Cycle 3 (previous cycle) with OLD timestamp -> MUST be kept!
    const prevCycleBall = await recordBall('demo', {
      cycle: 3,
      innings: 1,
      over: 0,
      ballInOver: 1,
      runs: 6,
      extraType: 'none',
      isLegal: true,
      wicket: false,
      batter: 'Virat',
      bowler: 'Starc',
      createdAt: oldTime,
    });
    // Cycle 4 (current cycle) -> MUST be kept!
    const currCycleBall = await recordBall('demo', {
      cycle: 4,
      innings: 1,
      over: 0,
      ballInOver: 1,
      runs: 2,
      extraType: 'none',
      isLegal: true,
      wicket: false,
      batter: 'Virat',
      bowler: 'Starc',
    });

    await Match.updateOne({ _id: 'demo' }, { $set: { cycle: 4 } });

    // Seed leaderboard score, innings summary, and scored old prediction.
    await LeaderboardScore.create({
      matchId: 'demo',
      userId: fan.user.id,
      userName: fan.user.name,
      points: 20,
    });
    await InningsSummary.create({
      matchId: 'demo',
      cycle: 1,
      innings: 1,
      highlights: ['A', 'B', 'C'],
    });
    const oldPred = await Prediction.create({
      matchId: 'demo',
      userId: fan.user.id,
      userName: fan.user.name,
      cycle: 1,
      innings: 1,
      over: 0,
      bucket: '0-5',
      scored: true,
      pointsAwarded: 10,
    });
    await Prediction.collection.updateOne({ _id: oldPred._id }, { $set: { createdAt: oldTime } });

    // Run cleanup with small batchSize=2 to exercise multi-batch deletion.
    const cleanup = await runRetentionCleanup({
      ballRetentionHours: 48,
      batchSize: 2,
      pauseMs: 0,
      statsProvider: async () => ({ dataSizeBytes: 1024, storageSizeBytes: 2048 }),
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });

    assert.equal(cleanup.deletedBalls, 7);
    assert.equal(cleanup.deletedPredictions, 1);
    assert.ok(cleanup.batchesRun >= 4);

    // Cycles 3 & 4 survived intact.
    const remainingBalls = await Ball.find({ matchId: 'demo' }).sort({ seq: 1 }).lean();
    assert.deepEqual(
      remainingBalls.map((b) => b.seq),
      [prevCycleBall.ball.seq, currCycleBall.ball.seq]
    );

    // Users, leaderboard totals, and innings summaries survived untouched.
    assert.equal(await User.countDocuments({}), 1);
    assert.equal(await LeaderboardScore.countDocuments({}), 1);
    assert.equal((await LeaderboardScore.findOne({})).points, 20);
    assert.equal(await InningsSummary.countDocuments({}), 1);

    // Seq keeps increasing monotonically after deletion (never resets or reuses).
    const afterCleanup = await recordBall('demo', {
      cycle: 4,
      innings: 1,
      over: 0,
      ballInOver: 2,
      runs: 0,
      extraType: 'none',
      isLegal: true,
      wicket: false,
      batter: 'Virat',
      bowler: 'Starc',
    });
    assert.equal(afterCleanup.ball.seq, currCycleBall.ball.seq + 1);
  });

  it('triggers warnings at 70% storage and shortens retention to 6h at 90%', () => {
    const ok = evaluateStoragePolicy({
      storageSizeBytes: 50 * 1024 * 1024,
      dbSizeLimitMb: 512,
      ballRetentionHours: 48,
    });
    assert.equal(ok.warningLevel, 'ok');
    assert.equal(ok.effectiveBallRetentionHours, 48);

    const warn = evaluateStoragePolicy({
      storageSizeBytes: 380 * 1024 * 1024,
      dbSizeLimitMb: 512,
      ballRetentionHours: 48,
    });
    assert.equal(warn.warningLevel, 'warning');
    assert.equal(warn.effectiveBallRetentionHours, 48);

    const critical = evaluateStoragePolicy({
      storageSizeBytes: 470 * 1024 * 1024,
      dbSizeLimitMb: 512,
      ballRetentionHours: 48,
    });
    assert.equal(critical.warningLevel, 'critical');
    assert.equal(critical.effectiveBallRetentionHours, 6);
  });

  it('runs scheduled cleanup strictly on the single leader instance', async () => {
    let calls = 0;
    const leaderSched = startRetentionScheduler({
      isLeader: () => true,
      intervalMs: 60_000,
      cleanupFn: async () => {
        calls += 1;
      },
    });
    const standbySched = startRetentionScheduler({
      isLeader: () => false,
      intervalMs: 60_000,
      cleanupFn: async () => {
        calls += 1;
      },
    });

    await leaderSched.tick();
    await standbySched.tick();

    leaderSched.stop();
    standbySched.stop();
    assert.equal(calls, 1);
  });

  it('serves GET /api/admin/stats strictly to admins with ball count, oldest seq, dbStats, and lastCleanup', async () => {
    const fan = await signup('fan-stats@example.com', 'Fan');
    const admin = await signup('admin@krikbuzz.test', 'Admin');

    await request(app).get('/api/admin/stats').expect(401);
    await request(app)
      .get('/api/admin/stats')
      .set('Authorization', `Bearer ${fan.token}`)
      .expect(403);

    const res = await request(app)
      .get('/api/admin/stats')
      .set('Authorization', `Bearer ${admin.token}`)
      .expect(200);

    assert.equal(typeof res.body.ballCount, 'number');
    assert.ok('oldestSeq' in res.body);
    assert.ok(res.body.dbStats && typeof res.body.dbStats.storageSizeBytes === 'number');
    assert.ok(res.body.retention && res.body.retention.ballRetentionHours === 48);
    assert.ok('lastCleanup' in res.body);
  });

  it('sends exact replay inside retained window and snapshot when since is beyond retention', async () => {
    server = http.createServer(app);
    wsHub = attachWebSocketHub(server, { pingIntervalMs: 60_000, heartbeatIntervalMs: 60_000 });
    await wsHub.ready;
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    wsUrl = `ws://127.0.0.1:${port}/ws`;

    const fan = await signup('replay@example.com', 'Replay Fan');

    // Record 5 balls (seq 1..5), then simulate retention deleting seq 1..2 so oldestSeq = 3.
    for (let i = 1; i <= 5; i += 1) {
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
    await Ball.deleteMany({ matchId: 'demo', seq: { $lte: 2 } });

    // Reconnect INSIDE window (since=3, oldestSeq=3) -> exact ball replay (seq 4, 5).
    const insideMsgs = [];
    const insideWs = new WebSocket(`${wsUrl}?matchId=demo&since=3&token=${fan.token}`);
    insideWs.on('message', (raw) => insideMsgs.push(JSON.parse(raw.toString())));
    await new Promise((resolve) => setTimeout(resolve, 150));
    insideWs.close();

    assert.deepEqual(
      insideMsgs.filter((m) => m.type === 'ball').map((m) => m.seq),
      [4, 5]
    );
    assert.equal(insideMsgs.some((m) => m.type === 'snapshot'), false);

    // Reconnect BEYOND retention (since=1, oldestSeq=3) -> snapshot with missed:true & oldestSeq:3!
    const outsideMsgs = [];
    const outsideWs = new WebSocket(`${wsUrl}?matchId=demo&since=1&token=${fan.token}`);
    outsideWs.on('message', (raw) => outsideMsgs.push(JSON.parse(raw.toString())));
    await new Promise((resolve) => setTimeout(resolve, 150));

    const snap = outsideMsgs.find((m) => m.type === 'snapshot');
    assert.ok(snap, 'Expected a snapshot message when since < oldestSeq - 1');
    assert.equal(snap.missed, true);
    assert.equal(snap.oldestSeq, 3);
    assert.deepEqual(snap.lastBalls.map((b) => b.seq), [3, 4, 5]);
    assert.ok(snap.scoreboard && snap.scoreboard.current);

    // Live balls after snapshot continue flowing seamlessly.
    await recordBall('demo', {
      cycle: 1,
      innings: 1,
      over: 0,
      ballInOver: 6,
      runs: 4,
      extraType: 'none',
      isLegal: true,
      wicket: false,
      batter: 'Rohit',
      bowler: 'Starc',
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    outsideWs.close();

    assert.deepEqual(
      outsideMsgs.filter((m) => m.type === 'ball').map((m) => m.seq),
      [6]
    );
  });
});
