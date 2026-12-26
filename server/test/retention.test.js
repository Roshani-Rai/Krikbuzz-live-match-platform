import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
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
import { PushSubscription } from '../src/models/PushSubscription.js';
import { WicketPushLog } from '../src/models/WicketPushLog.js';
import { ensureDemoMatch } from '../src/services/simulator.js';
import { recordBall } from '../src/services/ballService.js';
import {
  resetCustomPushSender,
  sendWicketNotifications,
  setCustomPushSender,
} from '../src/services/pushService.js';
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

function makeBulkBalls(matchId, startSeq, count, { createdAt = new Date(), cycle = 1 } = {}) {
  const docs = [];
  for (let i = 0; i < count; i += 1) {
    const seq = startSeq + i;
    docs.push({
      matchId,
      seq,
      cycle,
      innings: 1,
      over: Math.floor((seq - 1) / 6),
      ballInOver: ((seq - 1) % 6) + 1,
      runs: 1,
      extraType: 'none',
      isLegal: true,
      wicket: false,
      batter: 'Rohit Sharma',
      bowler: 'Pat Cummins',
      commentary: `Ball ${seq} commentary`,
      createdAt,
    });
  }
  return docs;
}

describe('Database retention (48h), capped replay, and notification cleanup', () => {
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
      PushSubscription.syncIndexes(),
      WicketPushLog.syncIndexes(),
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
    resetCustomPushSender();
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
      PushSubscription.deleteMany({}),
      WicketPushLog.deleteMany({}),
    ]);
    await ensureDemoMatch();
  });

  afterEach(() => {
    resetCustomPushSender();
  });

  async function signup(email, name) {
    const res = await request(app)
      .post('/api/auth/signup')
      .send({ email, password: 'password123', name })
      .expect(201);
    return { token: res.body.token, user: res.body.user };
  }

  async function startWsServer() {
    server = http.createServer(app);
    wsHub = attachWebSocketHub(server, { pingIntervalMs: 60_000, heartbeatIntervalMs: 60_000 });
    await wsHub.ready;
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    wsUrl = `ws://127.0.0.1:${port}/ws`;
  }

  it('defines required indexes (including createdAt and TTL) and uses IXSCAN for cleanup queries', async () => {
    const ballIndexes = await Ball.collection.indexes();
    assert.ok(ballIndexes.some((i) => i.key.matchId === 1 && i.key.seq === 1 && i.unique === true));
    assert.ok(ballIndexes.some((i) => i.key.createdAt === 1));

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
    assert.ok(
      predIndexes.some((i) => i.key.matchId === 1 && i.key.scored === 1 && i.key.createdAt === 1)
    );

    const chatIndexes = await ChatMessage.collection.indexes();
    const chatTtl = chatIndexes.find((i) => i.key.createdAt === 1);
    assert.ok(chatTtl && chatTtl.expireAfterSeconds === 86400);

    const notifIndexes = await WicketPushLog.collection.indexes();
    const notifTtl = notifIndexes.find((i) => i.key.createdAt === 1);
    assert.ok(notifTtl && notifTtl.expireAfterSeconds === 48 * 3600);

    const resetIndexes = await PasswordReset.collection.indexes();
    const resetTtl = resetIndexes.find((i) => i.key.expiresAt === 1);
    assert.ok(resetTtl && resetTtl.expireAfterSeconds === 0);

    const summaryIndexes = await InningsSummary.collection.indexes();
    assert.ok(summaryIndexes.some((i) => i.key.matchId === 1 && i.key.createdAt === -1));

    const subIndexes = await PushSubscription.collection.indexes();
    assert.ok(subIndexes.some((i) => i.key.updatedAt === 1));

    // Explain check on cleanup query confirms IXSCAN (never COLLSCAN).
    const explain = await Ball.find({
      matchId: 'demo',
      seq: { $lt: 100 },
      createdAt: { $lt: new Date() },
    })
      .sort({ seq: 1 })
      .limit(500)
      .explain('queryPlanner');

    assert.equal(hasIxScan(explain.queryPlanner.winningPlan), true);
  });

  it('deletes balls older than 48h in batches, keeps newer balls and the newest 50, cleans old scored predictions & summaries, and keeps monotonic seq', async () => {
    const fan = await signup('fan@example.com', 'Fan');
    const oldTime = new Date(Date.now() - 72 * 3600 * 1000); // 72h ago (> 48h)
    const freshTime = new Date(Date.now() - 2 * 3600 * 1000); // 2h ago (within 48h)

    // Seed 65 old balls (seq 1..65) and 5 fresh balls (seq 66..70).
    // Total = 70. Newest 50 protected = seq 21..70.
    // Eligible to delete = seq 1..20 (20 balls, older than 48h and outside newest 50).
    await Ball.insertMany([
      ...makeBulkBalls('demo', 1, 65, { createdAt: oldTime, cycle: 1 }),
      ...makeBulkBalls('demo', 66, 5, { createdAt: freshTime, cycle: 1 }),
    ]);
    await Match.updateOne({ _id: 'demo' }, { $set: { lastSeq: 70, cycle: 1 } });

    // Seed leaderboard score (must survive).
    await LeaderboardScore.create({
      matchId: 'demo',
      userId: fan.user.id,
      userName: fan.user.name,
      points: 20,
    });

    // Seed 2 old innings summaries -> older one deleted, latest one kept!
    const oldSummary1 = await InningsSummary.create({
      matchId: 'demo',
      cycle: 1,
      innings: 1,
      status: 'ready',
      highlights: ['Old 1', 'Old 2', 'Old 3'],
      createdAt: oldTime,
    });
    const latestSummary = await InningsSummary.create({
      matchId: 'demo',
      cycle: 1,
      innings: 2,
      status: 'ready',
      highlights: ['Latest 1', 'Latest 2', 'Latest 3'],
      createdAt: oldTime,
    });

    // Seed 1 scored old prediction (delete) and 1 unscored old prediction (keep).
    const scoredPred = await Prediction.create({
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
    const unscoredPred = await Prediction.create({
      matchId: 'demo',
      userId: fan.user.id,
      userName: fan.user.name,
      cycle: 1,
      innings: 1,
      over: 1,
      bucket: '6-10',
      scored: false,
    });
    await Prediction.collection.updateMany(
      { _id: { $in: [scoredPred._id, unscoredPred._id] } },
      { $set: { createdAt: oldTime } }
    );

    const logLines = [];
    const cleanup = await runRetentionCleanup({
      ballRetentionHours: 48,
      batchSize: 6,
      pauseMs: 0,
      statsProvider: async () => ({ dataSizeBytes: 1024, storageSizeBytes: 2048 }),
      logger: {
        log: (msg) => logLines.push(msg),
        warn: () => {},
        error: () => {},
      },
    });

    assert.equal(cleanup.deletedBalls, 20);
    assert.equal(cleanup.deletedPredictions, 1);
    assert.equal(cleanup.deletedSummaries, 1);
    assert.equal(cleanup.batchesRun, 4); // 6 + 6 + 6 + 2 = 20
    assert.equal(typeof cleanup.durationMs, 'number');
    assert.equal(logLines.length, 1);
    assert.match(logLines[0], /ms/);

    const remainingBalls = await Ball.find({ matchId: 'demo' }).sort({ seq: 1 }).lean();
    assert.equal(remainingBalls.length, 50);
    assert.equal(remainingBalls[0].seq, 21);
    assert.equal(remainingBalls[49].seq, 70);

    // Users, leaderboard totals, unscored prediction, and latest summary survived.
    assert.equal(await User.countDocuments({}), 1);
    assert.equal((await LeaderboardScore.findOne({})).points, 20);
    assert.equal(await Prediction.countDocuments({ _id: unscoredPred._id }), 1);
    assert.equal(await Prediction.countDocuments({ _id: scoredPred._id }), 0);
    assert.equal(await InningsSummary.countDocuments({ _id: oldSummary1._id }), 0);
    assert.equal(await InningsSummary.countDocuments({ _id: latestSummary._id }), 1);

    // seq keeps increasing monotonically after cleanup with no duplicates.
    const nextBall = await recordBall('demo', {
      cycle: 1,
      innings: 1,
      over: 12,
      ballInOver: 1,
      runs: 4,
      extraType: 'none',
      isLegal: true,
      wicket: false,
      batter: 'Virat',
      bowler: 'Starc',
    });
    assert.equal(nextBall.ball.seq, 71);
  });

  it('always keeps the newest 50 balls even when ALL balls are older than 48h', async () => {
    const oldTime = new Date(Date.now() - 10 * 24 * 3600 * 1000); // 10 days ago
    await Ball.insertMany(makeBulkBalls('demo', 1, 50, { createdAt: oldTime }));
    await Match.updateOne({ _id: 'demo' }, { $set: { lastSeq: 50 } });

    const cleanup = await runRetentionCleanup({
      ballRetentionHours: 48,
      pauseMs: 0,
      statsProvider: async () => ({ dataSizeBytes: 100, storageSizeBytes: 200 }),
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });

    assert.equal(cleanup.deletedBalls, 0);
    assert.equal(await Ball.countDocuments({ matchId: 'demo' }), 50);
  });

  it('keeps active push subscriptions, removes ones inactive > 7 days, and removes on HTTP 410', async () => {
    const activeUser = await signup('active-sub@example.com', 'Active');
    const staleUser = await signup('stale-sub@example.com', 'Stale');
    const goneUser = await signup('gone-sub@example.com', 'Gone');

    const activeSub = await PushSubscription.create({
      userId: activeUser.user.id,
      matchId: 'demo',
      endpoint: 'https://push.example.com/active',
      keys: { p256dh: 'p1', auth: 'a1' },
    });
    const staleSub = await PushSubscription.create({
      userId: staleUser.user.id,
      matchId: 'demo',
      endpoint: 'https://push.example.com/stale',
      keys: { p256dh: 'p2', auth: 'a2' },
    });
    const goneSub = await PushSubscription.create({
      userId: goneUser.user.id,
      matchId: 'demo',
      endpoint: 'https://push.example.com/gone-410',
      keys: { p256dh: 'p3', auth: 'a3' },
    });

    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 3600 * 1000);
    await PushSubscription.collection.updateOne(
      { _id: staleSub._id },
      { $set: { updatedAt: eightDaysAgo } }
    );

    const cleanup = await runRetentionCleanup({
      pauseMs: 0,
      statsProvider: async () => ({ dataSizeBytes: 100, storageSizeBytes: 200 }),
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
    assert.equal(cleanup.deletedPushSubscriptions, 1);
    assert.equal(await PushSubscription.countDocuments({ _id: activeSub._id }), 1);
    assert.equal(await PushSubscription.countDocuments({ _id: staleSub._id }), 0);
    assert.equal(await PushSubscription.countDocuments({ _id: goneSub._id }), 1);

    // HTTP 410 during push send deletes that subscription while keeping the active one.
    setCustomPushSender(async (target) => {
      if (target.endpoint === goneSub.endpoint) {
        const err = new Error('Gone');
        err.statusCode = 410;
        throw err;
      }
    });

    const pushRes = await sendWicketNotifications(
      { matchId: 'demo', seq: 99, wicket: true, batter: 'Rohit' },
      { runs: 10, wickets: 1, overs: '1.0' }
    );
    assert.equal(pushRes.sent, 1);
    assert.equal(pushRes.removed, 1);
    assert.equal(await PushSubscription.countDocuments({ _id: activeSub._id }), 1);
    assert.equal(await PushSubscription.countDocuments({ _id: goneSub._id }), 0);
  });

  it('triggers a warning when data size passes 70% of DB_SIZE_LIMIT_MB and shortens retention at 90%', () => {
    const ok = evaluateStoragePolicy({
      dataSizeBytes: 50 * 1024 * 1024,
      dbSizeLimitMb: 512,
      ballRetentionHours: 48,
    });
    assert.equal(ok.warningLevel, 'ok');
    assert.equal(ok.effectiveBallRetentionHours, 48);

    const warn = evaluateStoragePolicy({
      dataSizeBytes: 380 * 1024 * 1024,
      dbSizeLimitMb: 512,
      ballRetentionHours: 48,
    });
    assert.equal(warn.warningLevel, 'warning');
    assert.equal(warn.effectiveBallRetentionHours, 48);

    const critical = evaluateStoragePolicy({
      dataSizeBytes: 470 * 1024 * 1024,
      dbSizeLimitMb: 512,
      ballRetentionHours: 48,
    });
    assert.equal(critical.warningLevel, 'critical');
    assert.equal(critical.effectiveBallRetentionHours, 6);
  });

  it('runs scheduled cleanup strictly on the single leader instance (including initial run)', async () => {
    let leaderCalls = 0;
    let standbyCalls = 0;
    const leaderSched = startRetentionScheduler({
      isLeader: () => true,
      initialDelayMs: 10,
      intervalMs: 60_000,
      cleanupFn: async () => {
        leaderCalls += 1;
      },
    });
    const standbySched = startRetentionScheduler({
      isLeader: () => false,
      initialDelayMs: 10,
      intervalMs: 60_000,
      cleanupFn: async () => {
        standbyCalls += 1;
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 60));
    await leaderSched.tick();
    await standbySched.tick();

    leaderSched.stop();
    standbySched.stop();
    assert.equal(leaderCalls, 2); // 1 initial + 1 explicit tick
    assert.equal(standbyCalls, 0);
  });

  it('serves GET /api/admin/stats strictly to admins with ballCount, oldestBallCreatedAt, dbStats, and lastCleanup', async () => {
    const fan = await signup('fan-stats@example.com', 'Fan');
    const admin = await signup('admin@krikbuzz.test', 'Admin');

    const oldestDate = new Date('2026-12-20T00:00:00.000Z');
    await Ball.insertMany(makeBulkBalls('demo', 1, 3, { createdAt: oldestDate }));
    await Match.updateOne({ _id: 'demo' }, { $set: { lastSeq: 3 } });

    await request(app).get('/api/admin/stats').expect(401);
    await request(app)
      .get('/api/admin/stats')
      .set('Authorization', `Bearer ${fan.token}`)
      .expect(403);

    const res = await request(app)
      .get('/api/admin/stats')
      .set('Authorization', `Bearer ${admin.token}`)
      .expect(200);

    assert.equal(res.body.ballCount, 3);
    assert.equal(res.body.oldestBallCreatedAt, oldestDate.toISOString());
    assert.ok(res.body.dbStats && typeof res.body.dbStats.storageSizeBytes === 'number');
    assert.ok(typeof res.body.dbStats.dataSizeBytes === 'number');
    assert.equal(res.body.retention.ballRetentionHours, 48);
    assert.equal(res.body.retention.replayMaxBalls, 50);
    assert.equal(res.body.retention.notificationRetentionHours, 48);
    assert.ok('lastCleanup' in res.body);
  });

  it('caps WebSocket replay: exact 10 balls for small gap, single snapshot with missed=500 for big gap, and no popup on first load', async () => {
    await startWsServer();
    const fan = await signup('replay@example.com', 'Replay Fan');

    // Seed 550 balls (seq 1..550).
    await Ball.insertMany(makeBulkBalls('demo', 1, 550, { cycle: 1 }));
    await Match.updateOne({ _id: 'demo' }, { $set: { lastSeq: 550, cycle: 1, innings: 1 } });

    // 1. First load (since=0): newest 50 balls in ascending seq, NO snapshot/popup.
    const firstMsgs = [];
    const firstWs = new WebSocket(`${wsUrl}?matchId=demo&since=0&token=${fan.token}`);
    firstWs.on('message', (raw) => firstMsgs.push(JSON.parse(raw.toString())));
    await new Promise((resolve) => setTimeout(resolve, 180));
    firstWs.close();

    assert.equal(firstMsgs.some((m) => m.type === 'snapshot'), false);
    const firstBallSeqs = firstMsgs.filter((m) => m.type === 'ball').map((m) => m.seq);
    assert.equal(firstBallSeqs.length, 50);
    assert.equal(firstBallSeqs[0], 501);
    assert.equal(firstBallSeqs[49], 550);

    // 2. Small gap (missed 10: since=540): exact balls 541..550 in order, NO snapshot.
    const smallMsgs = [];
    const smallWs = new WebSocket(`${wsUrl}?matchId=demo&since=540&token=${fan.token}`);
    smallWs.on('message', (raw) => smallMsgs.push(JSON.parse(raw.toString())));
    await new Promise((resolve) => setTimeout(resolve, 150));
    smallWs.close();

    assert.equal(smallMsgs.some((m) => m.type === 'snapshot'), false);
    assert.deepEqual(
      smallMsgs.filter((m) => m.type === 'ball').map((m) => m.seq),
      [541, 542, 543, 544, 545, 546, 547, 548, 549, 550]
    );

    // 3. Big gap (missed 500: since=50): ONE snapshot with newest 50, missed=500, shown=50, server scoreboard totals = 550 runs.
    const bigMsgs = [];
    const bigWs = new WebSocket(`${wsUrl}?matchId=demo&since=50&token=${fan.token}`);
    bigWs.on('message', (raw) => bigMsgs.push(JSON.parse(raw.toString())));
    await new Promise((resolve) => setTimeout(resolve, 180));

    const snapshots = bigMsgs.filter((m) => m.type === 'snapshot');
    assert.equal(snapshots.length, 1);
    const snap = snapshots[0];
    assert.equal(snap.missed, 500);
    assert.equal(snap.shown, 50);
    assert.equal(snap.balls.length, 50);
    assert.equal(snap.balls[0].seq, 501);
    assert.equal(snap.balls[49].seq, 550);
    assert.equal(snap.scoreboard.current.runs, 550);

    // Live ball 551 arrives after snapshot seamlessly.
    await recordBall('demo', {
      cycle: 1,
      innings: 1,
      over: 91,
      ballInOver: 5,
      runs: 4,
      extraType: 'none',
      isLegal: true,
      wicket: false,
      batter: 'Rohit',
      bowler: 'Starc',
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    bigWs.close();

    assert.deepEqual(
      bigMsgs.filter((m) => m.type === 'ball').map((m) => m.seq),
      [551]
    );
  });

  it('GET /api/matches/:id/balls?since= returns exact results for small gaps and truncated:true for big gaps', async () => {
    await Ball.insertMany(makeBulkBalls('demo', 1, 550, { cycle: 1 }));
    await Match.updateOne({ _id: 'demo' }, { $set: { lastSeq: 550 } });

    // Small gap (10 balls): exact { balls }, no truncated/missed fields.
    const smallRes = await request(app).get('/api/matches/demo/balls?since=540').expect(200);
    assert.deepEqual(
      smallRes.body.balls.map((b) => b.seq),
      [541, 542, 543, 544, 545, 546, 547, 548, 549, 550]
    );
    assert.equal('truncated' in smallRes.body, false);
    assert.equal('missed' in smallRes.body, false);

    // Big gap (500 balls): truncated: true, missed: 500, newest 50 ascending.
    const bigRes = await request(app).get('/api/matches/demo/balls?since=50').expect(200);
    assert.equal(bigRes.body.truncated, true);
    assert.equal(bigRes.body.missed, 500);
    assert.equal(bigRes.body.balls.length, 50);
    assert.equal(bigRes.body.balls[0].seq, 501);
    assert.equal(bigRes.body.balls[49].seq, 550);

    // Load older cursor (?before=501): returns seq 451..500 ascending with hasMore=true.
    const olderRes = await request(app).get('/api/matches/demo/balls?before=501').expect(200);
    assert.equal(olderRes.body.hasMore, true);
    assert.equal(olderRes.body.balls.length, 50);
    assert.equal(olderRes.body.balls[0].seq, 451);
    assert.equal(olderRes.body.balls[49].seq, 500);
  });
});
