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
import { Commentary } from '../src/models/Commentary.js';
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
  resetCommentaryState,
  toPublicBallsWithCommentary,
} from '../src/services/commentaryService.js';
import {
  HISTORY_RATE_LIMIT_MAX,
  resetHistoryRateLimiter,
} from '../src/routes/matches.js';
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

function makeBulkBalls(matchId, startSeq, count, { createdAt = new Date(), cycle = 1, extraType = 'none' } = {}) {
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
      extraType,
      isLegal: extraType !== 'wide' && extraType !== 'no-ball',
      wicket: false,
      batter: 'Rohit Sharma',
      bowler: 'Pat Cummins',
      commentaryKey: null,
      createdAt,
    });
  }
  return docs;
}

describe('Tiered replay, load-missed-balls paging, compact storage, and retention (168h)', () => {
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
      Commentary.syncIndexes(),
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
    resetCommentaryState();
    resetHistoryRateLimiter();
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
      Commentary.deleteMany({}),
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
    resetCommentaryState();
    resetHistoryRateLimiter();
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
    wsHub = attachWebSocketHub(server, {
      pingIntervalMs: 60_000,
      heartbeatIntervalMs: 60_000,
      replayChunkPauseMs: 0,
    });
    await wsHub.ready;
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    wsUrl = `ws://127.0.0.1:${port}/ws`;
  }

  it('keeps only (matchId, seq) unique and createdAt indexes on Ball, plus required TTL indexes, and uses IXSCAN', async () => {
    const ballIndexes = await Ball.collection.indexes();
    const nonIdBallIndexes = ballIndexes.filter((i) => i.name !== '_id_');
    assert.equal(nonIdBallIndexes.length, 2, 'Ball must keep only (matchId, seq) and createdAt indexes');
    assert.ok(nonIdBallIndexes.some((i) => i.key.matchId === 1 && i.key.seq === 1 && i.unique === true));
    assert.ok(nonIdBallIndexes.some((i) => i.key.createdAt === 1));

    const chatIndexes = await ChatMessage.collection.indexes();
    assert.ok(chatIndexes.find((i) => i.key.createdAt === 1 && i.expireAfterSeconds === 86400));

    const notifIndexes = await WicketPushLog.collection.indexes();
    assert.ok(notifIndexes.find((i) => i.key.createdAt === 1 && i.expireAfterSeconds === 48 * 3600));

    const resetIndexes = await PasswordReset.collection.indexes();
    assert.ok(resetIndexes.find((i) => i.key.expiresAt === 1 && i.expireAfterSeconds === 0));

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

  it('stores extraType compactly on disk, resolves new Commentary key references and legacy inline commentary', async () => {
    await Commentary.create({ _id: 'abc123key', text: 'Shared four commentary!' });
    const newBall = await Ball.create({
      matchId: 'demo',
      seq: 1,
      cycle: 1,
      innings: 1,
      over: 0,
      ballInOver: 1,
      runs: 4,
      extraType: 'wide',
      isLegal: false,
      wicket: false,
      batter: 'Rohit',
      bowler: 'Starc',
      commentaryKey: 'abc123key',
    });

    // Insert a legacy document with inline commentary text and full extraType string.
    await Ball.collection.insertOne({
      matchId: 'demo',
      seq: 2,
      cycle: 1,
      innings: 1,
      over: 0,
      ballInOver: 1,
      runs: 6,
      extraType: 'no-ball',
      isLegal: false,
      wicket: false,
      batter: 'Virat',
      bowler: 'Starc',
      commentary: 'Legacy inline SIX commentary!',
      createdAt: new Date(),
    });

    const rawNew = await Ball.findById(newBall._id).lean();
    assert.equal(rawNew.extraType, 'w', 'extraType must be stored as compact enum code');
    assert.equal(rawNew.commentary, undefined, 'new ball must not store inline commentary text');

    const docs = await Ball.find({ matchId: 'demo' }).sort({ seq: 1 }).lean();
    const resolved = await toPublicBallsWithCommentary(docs);

    assert.equal(resolved[0].extraType, 'wide');
    assert.equal(resolved[0].commentary, 'Shared four commentary!');
    assert.equal(resolved[1].extraType, 'no-ball');
    assert.equal(resolved[1].commentary, 'Legacy inline SIX commentary!');

    // Second lookup must succeed from in-memory cache even if Commentary doc is removed.
    await Commentary.deleteMany({});
    const cachedResolved = await toPublicBallsWithCommentary([docs[0]]);
    assert.equal(cachedResolved[0].commentary, 'Shared four commentary!');
  });

  it('deletes balls older than 168h, keeps newer and newest 50, cleans summaries & scored predictions, and keeps monotonic seq', async () => {
    const fan = await signup('fan@example.com', 'Fan');
    const oldTime = new Date(Date.now() - 200 * 3600 * 1000); // > 168h (7 days)
    const withinWeekTime = new Date(Date.now() - 96 * 3600 * 1000); // 4 days ago (< 168h, must keep!)

    // Seed 65 old balls (1..65) and 5 within-week balls (66..70).
    // Protected newest 50 = seq 21..70. Eligible to delete = seq 1..20.
    await Ball.insertMany([
      ...makeBulkBalls('demo', 1, 65, { createdAt: oldTime }),
      ...makeBulkBalls('demo', 66, 5, { createdAt: withinWeekTime }),
    ]);
    await Match.updateOne({ _id: 'demo' }, { $set: { lastSeq: 70, cycle: 1 } });

    await LeaderboardScore.create({
      matchId: 'demo',
      userId: fan.user.id,
      userName: fan.user.name,
      points: 20,
    });
    const oldSummary = await InningsSummary.create({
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
    await Prediction.collection.updateOne({ _id: scoredPred._id }, { $set: { createdAt: oldTime } });

    const cleanup = await runRetentionCleanup({
      batchSize: 6,
      pauseMs: 0,
      statsProvider: async () => ({ dataSizeBytes: 1024, storageSizeBytes: 2048 }),
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });

    assert.equal(cleanup.effectiveBallRetentionHours, 168);
    assert.equal(cleanup.deletedBalls, 20);
    assert.equal(cleanup.deletedPredictions, 1);
    assert.equal(cleanup.deletedSummaries, 1);
    assert.equal(cleanup.batchesRun, 4);

    const remaining = await Ball.find({ matchId: 'demo' }).sort({ seq: 1 }).lean();
    assert.equal(remaining.length, 50);
    assert.equal(remaining[0].seq, 21);
    assert.equal(remaining[49].seq, 70);
    assert.equal(await InningsSummary.countDocuments({ _id: oldSummary._id }), 0);
    assert.equal(await InningsSummary.countDocuments({ _id: latestSummary._id }), 1);

    const after = await recordBall('demo', {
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
    assert.equal(after.ball.seq, 71);
  });

  it('always keeps the newest 50 balls even when all are older than 168h', async () => {
    const oldTime = new Date(Date.now() - 20 * 24 * 3600 * 1000);
    await Ball.insertMany(makeBulkBalls('demo', 1, 50, { createdAt: oldTime }));
    await Match.updateOne({ _id: 'demo' }, { $set: { lastSeq: 50 } });

    const cleanup = await runRetentionCleanup({
      pauseMs: 0,
      statsProvider: async () => ({ dataSizeBytes: 100, storageSizeBytes: 200 }),
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });

    assert.equal(cleanup.deletedBalls, 0);
    assert.equal(await Ball.countDocuments({ matchId: 'demo' }), 50);
  });

  it('logs warning once above 70% and reduces retention to min 24h once at 85%', async () => {
    const ok = evaluateStoragePolicy({
      dataSizeBytes: 100 * 1024 * 1024,
      dbSizeLimitMb: 512,
      ballRetentionHours: 168,
    });
    assert.equal(ok.warningLevel, 'ok');
    assert.equal(ok.effectiveBallRetentionHours, 168);

    const warn = evaluateStoragePolicy({
      dataSizeBytes: 370 * 1024 * 1024,
      dbSizeLimitMb: 512,
      ballRetentionHours: 168,
    });
    assert.equal(warn.warningLevel, 'warning');
    assert.equal(warn.effectiveBallRetentionHours, 168);

    const critical = evaluateStoragePolicy({
      dataSizeBytes: 440 * 1024 * 1024, // ~86%
      dbSizeLimitMb: 512,
      ballRetentionHours: 168,
    });
    assert.equal(critical.warningLevel, 'critical');
    assert.equal(critical.effectiveBallRetentionHours, 24);

    // Confirm warnings are logged strictly ONCE per threshold crossing.
    const warnings = [];
    const logger = { log: () => {}, warn: (m) => warnings.push(m), error: () => {} };
    await runRetentionCleanup({
      pauseMs: 0,
      dbSizeLimitMb: 512,
      statsProvider: async () => ({ dataSizeBytes: 370 * 1024 * 1024, storageSizeBytes: 370 * 1024 * 1024 }),
      logger,
    });
    await runRetentionCleanup({
      pauseMs: 0,
      dbSizeLimitMb: 512,
      statsProvider: async () => ({ dataSizeBytes: 375 * 1024 * 1024, storageSizeBytes: 375 * 1024 * 1024 }),
      logger,
    });
    assert.equal(warnings.length, 1, '70% warning must log only once');

    await runRetentionCleanup({
      pauseMs: 0,
      dbSizeLimitMb: 512,
      statsProvider: async () => ({ dataSizeBytes: 445 * 1024 * 1024, storageSizeBytes: 445 * 1024 * 1024 }),
      logger,
    });
    await runRetentionCleanup({
      pauseMs: 0,
      dbSizeLimitMb: 512,
      statsProvider: async () => ({ dataSizeBytes: 450 * 1024 * 1024, storageSizeBytes: 450 * 1024 * 1024 }),
      logger,
    });
    assert.equal(warnings.length, 2, '85% auto-reduction must log only once');
  });

  it('serves GET /api/admin/stats with avgBallDocSizeBytes, ballCount, projectedSizeBytes, and freeLimitPercent', async () => {
    const fan = await signup('fan-stats@example.com', 'Fan');
    const admin = await signup('admin@krikbuzz.test', 'Admin');
    const oldestDate = new Date('2026-12-20T00:00:00.000Z');
    await Ball.insertMany(makeBulkBalls('demo', 1, 5, { createdAt: oldestDate }));
    await Match.updateOne({ _id: 'demo' }, { $set: { lastSeq: 5 } });

    await request(app).get('/api/admin/stats').expect(401);
    await request(app)
      .get('/api/admin/stats')
      .set('Authorization', `Bearer ${fan.token}`)
      .expect(403);

    const res = await request(app)
      .get('/api/admin/stats')
      .set('Authorization', `Bearer ${admin.token}`)
      .expect(200);

    assert.equal(res.body.ballCount, 5);
    assert.equal(res.body.oldestBallCreatedAt, oldestDate.toISOString());
    assert.ok(res.body.avgBallDocSizeBytes > 0);
    assert.ok(res.body.projectedSizeBytes > 0);
    assert.equal(typeof res.body.freeLimitPercent, 'number');
    assert.equal(res.body.retention.ballRetentionHours, 168);
    assert.equal(res.body.retention.autoReplayMaxBalls, 600);
    assert.ok('lastCleanup' in res.body);
  });

  it('runs tiered WS replay: 100 missed -> exact 100 no popup; 5000 missed -> 1 snapshot with missed=5000 and oldestAvailableSeq', async () => {
    await startWsServer();
    const fan = await signup('tiered@example.com', 'Tiered Fan');

    // Simulate 5,050 total balls with balls 1..400 already deleted by retention (401..5050 remain in DB).
    // Seed a compact subset representing 401..5050? Actually inserting 4,650 lean docs takes < 0.2s in mongodb-memory-server.
    await Ball.insertMany(makeBulkBalls('demo', 401, 4650));
    await Match.updateOne({ _id: 'demo' }, { $set: { lastSeq: 5050, cycle: 1, innings: 1 } });

    // Tier 1: missed 100 (since=4950 <= 600) -> exact 100 balls in order, NO snapshot/popup.
    const t1Msgs = [];
    const t1Ws = new WebSocket(`${wsUrl}?matchId=demo&since=4950&token=${fan.token}`);
    t1Ws.on('message', (raw) => t1Msgs.push(JSON.parse(raw.toString())));
    await new Promise((resolve) => setTimeout(resolve, 250));
    t1Ws.close();

    assert.equal(t1Msgs.some((m) => m.type === 'snapshot'), false);
    const t1Seqs = t1Msgs.filter((m) => m.type === 'ball').map((m) => m.seq);
    assert.equal(t1Seqs.length, 100);
    assert.equal(t1Seqs[0], 4951);
    assert.equal(t1Seqs[99], 5050);

    // Tier 2: missed 5000 (since=50 > 600) -> ONE snapshot with missed=5000, shown=50, oldestAvailableSeq=401.
    const t2Msgs = [];
    const t2Ws = new WebSocket(`${wsUrl}?matchId=demo&since=50&token=${fan.token}`);
    t2Ws.on('message', (raw) => t2Msgs.push(JSON.parse(raw.toString())));
    await new Promise((resolve) => setTimeout(resolve, 250));
    t2Ws.close();

    const snapshots = t2Msgs.filter((m) => m.type === 'snapshot');
    assert.equal(snapshots.length, 1);
    const snap = snapshots[0];
    assert.equal(snap.missed, 5000);
    assert.equal(snap.shown, 50);
    assert.equal(snap.oldestAvailableSeq, 401);
    assert.equal(snap.balls.length, 50);
    assert.equal(snap.balls[0].seq, 5001);
    assert.equal(snap.balls[49].seq, 5050);
  });

  it('pages history via ?after=&limit=200 exactly once in order, reports unavailable deleted balls, compresses responses, and enforces 429 rate limit', async () => {
    const fan = await signup('pager@example.com', 'Pager Fan');
    // Seed balls 51..500 (seq 1..50 deleted by retention -> 50 unavailable).
    await Ball.insertMany(makeBulkBalls('demo', 51, 450));
    await Match.updateOne({ _id: 'demo' }, { $set: { lastSeq: 500 } });

    // First page with limit > 200 is clamped to 200, returns gzip when requested.
    const collected = [];
    let cursor = 0;
    let hasMore = true;
    let pages = 0;
    let firstOldestAvailable = null;

    while (hasMore) {
      const res = await request(app)
        .get(`/api/matches/demo/balls?after=${cursor}&limit=500`)
        .set('Authorization', `Bearer ${fan.token}`)
        .set('Accept-Encoding', 'gzip')
        .expect(200);

      if (pages === 0) {
        assert.equal(res.headers['content-encoding'], 'gzip');
        firstOldestAvailable = res.body.oldestAvailableSeq;
      }
      assert.ok(res.body.balls.length <= 200, 'max limit per page must be 200');
      collected.push(...res.body.balls.map((b) => b.seq));
      cursor = res.body.nextAfter;
      hasMore = res.body.hasMore;
      pages += 1;
      assert.ok(pages <= 5, 'paging loop must terminate cleanly');
    }

    assert.equal(pages, 3); // 200 + 200 + 50 = 450
    assert.equal(firstOldestAvailable, 51, 'must report oldestAvailableSeq so UI knows 50 balls were deleted');
    assert.equal(collected.length, 450);
    assert.equal(collected[0], 51);
    assert.equal(collected[449], 500);
    // Strictly increasing, zero duplicates.
    for (let i = 1; i < collected.length; i += 1) {
      assert.equal(collected[i], collected[i - 1] + 1);
    }

    // Per-user rate limit (30 req / min) returns HTTP 429 on excess requests.
    resetHistoryRateLimiter();
    let got429 = false;
    for (let i = 0; i < HISTORY_RATE_LIMIT_MAX + 2; i += 1) {
      const r = await request(app)
        .get('/api/matches/demo/balls?after=490&limit=10')
        .set('Authorization', `Bearer ${fan.token}`);
      if (r.status === 429) {
        got429 = true;
        break;
      }
    }
    assert.equal(got429, true, 'expected HTTP 429 when exceeding history rate limit');
  });

  it('keeps active push subscriptions, removes >7-day inactive ones, and removes on HTTP 410', async () => {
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

    await PushSubscription.collection.updateOne(
      { _id: staleSub._id },
      { $set: { updatedAt: new Date(Date.now() - 8 * 24 * 3600 * 1000) } }
    );

    const cleanup = await runRetentionCleanup({
      pauseMs: 0,
      statsProvider: async () => ({ dataSizeBytes: 100, storageSizeBytes: 200 }),
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
    assert.equal(cleanup.deletedPushSubscriptions, 1);
    assert.equal(await PushSubscription.countDocuments({ _id: activeSub._id }), 1);
    assert.equal(await PushSubscription.countDocuments({ _id: staleSub._id }), 0);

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
    assert.equal(await PushSubscription.countDocuments({ _id: goneSub._id }), 0);
  });

  it('runs scheduled cleanup strictly on the leader instance', async () => {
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
    assert.equal(leaderCalls, 2);
    assert.equal(standbyCalls, 0);
  });
});
