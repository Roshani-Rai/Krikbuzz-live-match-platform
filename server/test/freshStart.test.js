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
import { Commentary } from '../src/models/Commentary.js';
import { Prediction } from '../src/models/Prediction.js';
import { OverResult } from '../src/models/OverResult.js';
import { LeaderboardScore } from '../src/models/LeaderboardScore.js';
import { ChatMessage } from '../src/models/ChatMessage.js';
import { InningsSummary } from '../src/models/InningsSummary.js';
import { PushSubscription } from '../src/models/PushSubscription.js';
import { WicketPushLog } from '../src/models/WicketPushLog.js';
import { PasswordReset } from '../src/models/PasswordReset.js';
import {
  DEMO_MATCH_ID,
  ensureDemoMatch,
  resetSimulatorStatus,
  setSimulatorMode,
  simulateNextBall,
  startDemoSimulator,
} from '../src/services/simulator.js';
import { recordBall } from '../src/services/ballService.js';
import { attachWebSocketHub } from '../src/ws/hub.js';

describe('Fresh start, self-healing demo match, and client reset', () => {
  let mongod;
  let app;
  let server;
  let wsHub;
  let wsUrl;

  before(async () => {
    process.env.JWT_SECRET = 'fresh-start-test-secret';
    process.env.ADMIN_EMAIL = 'admin@krikbuzz.test';

    mongod = await MongoMemoryServer.create();
    await connectDB(mongod.getUri());
    await Promise.all([
      User.syncIndexes(),
      Match.syncIndexes(),
      Ball.syncIndexes(),
      Commentary.syncIndexes(),
      Prediction.syncIndexes(),
      OverResult.syncIndexes(),
      LeaderboardScore.syncIndexes(),
      ChatMessage.syncIndexes(),
      InningsSummary.syncIndexes(),
      PushSubscription.syncIndexes(),
      WicketPushLog.syncIndexes(),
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
    resetSimulatorStatus();
    if (wsHub) {
      await wsHub.close();
      wsHub = null;
    }
    if (server) {
      await new Promise((resolve) => server.close(resolve));
      server = null;
    }
    await Promise.all([
      User.deleteMany({}),
      Match.deleteMany({}),
      Ball.deleteMany({}),
      Commentary.deleteMany({}),
      Prediction.deleteMany({}),
      OverResult.deleteMany({}),
      LeaderboardScore.deleteMany({}),
      ChatMessage.deleteMany({}),
      InningsSummary.deleteMany({}),
      PushSubscription.deleteMany({}),
      WicketPushLog.deleteMany({}),
      PasswordReset.deleteMany({}),
    ]);
  });

  async function signup(email, name) {
    const res = await request(app)
      .post('/api/auth/signup')
      .send({ email, password: 'password123', name })
      .expect(201);
    return { token: res.body.token, user: res.body.user };
  }

  it('starts on an empty database, creates demo match with counter 0, bowls seq 1, and never resets an existing counter', async () => {
    const demo = await ensureDemoMatch();
    assert.equal(demo._id, DEMO_MATCH_ID);
    assert.equal(demo.lastSeq, 0);
    assert.equal(demo.cycle, 1);
    assert.equal(demo.runningTotals.runs, 0);
    assert.equal(demo.runningTotals.wickets, 0);
    assert.equal(demo.runningTotals.legalBalls, 0);

    const first = await simulateNextBall(DEMO_MATCH_ID);
    assert.equal(first.ball.seq, 1);

    // Calling ensureDemoMatch again MUST NOT reset the counter.
    const again = await ensureDemoMatch();
    assert.equal(again.lastSeq, 1);

    // If match doc is deleted while balls remain, ensureDemoMatch restores counter from highest existing seq.
    await Match.deleteOne({ _id: DEMO_MATCH_ID });
    const recovered = await ensureDemoMatch();
    assert.equal(recovered.lastSeq, 1);

    const second = await simulateNextBall(DEMO_MATCH_ID);
    assert.equal(second.ball.seq, 2);
  });

  it('self-heals without crashing when the demo match is deleted while the simulator runs and keeps seq unique', async () => {
    await ensureDemoMatch();
    const sim = startDemoSimulator({
      intervalMs: 30,
      tickFn: () => simulateNextBall(DEMO_MATCH_ID),
    });

    try {
      await new Promise((resolve) => setTimeout(resolve, 90));
      const beforeCount = await Ball.countDocuments({ matchId: DEMO_MATCH_ID });
      assert.ok(beforeCount >= 1);

      // Delete the demo match mid-run!
      await Match.deleteOne({ _id: DEMO_MATCH_ID });
      await new Promise((resolve) => setTimeout(resolve, 120));

      const recreated = await Match.findById(DEMO_MATCH_ID).lean();
      assert.ok(recreated, 'demo match must be recreated automatically');

      const allBalls = await Ball.find({ matchId: DEMO_MATCH_ID }).sort({ seq: 1 }).lean();
      assert.ok(allBalls.length > beforeCount, 'simulator must keep bowling after match deletion');

      // Strictly increasing unique seq numbers with zero duplicates.
      const seqs = allBalls.map((b) => b.seq);
      assert.equal(new Set(seqs).size, seqs.length);
      for (let i = 1; i < seqs.length; i += 1) {
        assert.ok(seqs[i] > seqs[i - 1]);
      }
    } finally {
      sim.stop();
    }
  });

  it('sends a reset snapshot over WS and reset:true on REST when client since=2500 exceeds latestSeq=5, then recovers live', async () => {
    await ensureDemoMatch();
    for (let i = 1; i <= 5; i += 1) {
      await simulateNextBall(DEMO_MATCH_ID, {
        forcedOutcome: { runs: 1, extraType: 'none', isLegal: true, wicket: false },
      });
    }

    // REST check: ?since=2500 on latestSeq=5 returns newest balls with reset:true.
    const restRes = await request(app)
      .get('/api/matches/demo/balls?since=2500')
      .expect(200);
    assert.equal(restRes.body.reset, true);
    assert.deepEqual(
      restRes.body.balls.map((b) => b.seq),
      [1, 2, 3, 4, 5]
    );

    // WebSocket check: since=2500 receives snapshot with reset:true, then live ball 6 arrives.
    server = http.createServer(app);
    wsHub = attachWebSocketHub(server, { pingIntervalMs: 60_000, heartbeatIntervalMs: 60_000 });
    await wsHub.ready;
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    wsUrl = `ws://127.0.0.1:${port}/ws`;

    const fan = await signup('resetfan@example.com', 'Reset Fan');
    const msgs = [];
    const ws = new WebSocket(`${wsUrl}?matchId=demo&since=2500&token=${fan.token}`);
    ws.on('message', (raw) => msgs.push(JSON.parse(raw.toString())));
    await new Promise((resolve) => setTimeout(resolve, 150));

    const snap = msgs.find((m) => m.type === 'snapshot');
    assert.ok(snap, 'expected reset snapshot when since > latestSeq');
    assert.equal(snap.reset, true);
    assert.deepEqual(snap.balls.map((b) => b.seq), [1, 2, 3, 4, 5]);
    assert.equal(snap.scoreboard.current.runs, 5);

    await recordBall(DEMO_MATCH_ID, {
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
    ws.close();

    assert.deepEqual(
      msgs.filter((m) => m.type === 'ball').map((m) => m.seq),
      [6]
    );
  });

  it('serves GET /api/debug/simulator with status fields and no secrets', async () => {
    setSimulatorMode('single');
    await ensureDemoMatch();
    await simulateNextBall(DEMO_MATCH_ID);

    const res = await request(app).get('/api/debug/simulator').expect(200);
    assert.equal(res.body.mode, 'single');
    assert.equal(typeof res.body.running, 'boolean');
    assert.equal(res.body.lastSeq, 1);
    assert.equal(typeof res.body.secondsSinceLastBall, 'number');
    assert.equal(res.body.lastError, null);
    assert.equal('jwtSecret' in res.body, false);
    assert.equal('mongoUri' in res.body, false);
  });

  it('handles empty collections gracefully and assigns admin role on ADMIN_EMAIL signup', async () => {
    await ensureDemoMatch();
    const matchesRes = await request(app).get('/api/matches').expect(200);
    assert.equal(matchesRes.body.matches.length, 1);
    const lbRes = await request(app).get('/api/matches/demo/leaderboard').expect(200);
    assert.deepEqual(lbRes.body.leaderboard, []);
    const chatRes = await request(app).get('/api/matches/demo/chat').expect(200);
    assert.deepEqual(chatRes.body.messages, []);
    await request(app).get('/api/matches/demo/summary').expect(404);

    const admin = await signup('admin@krikbuzz.test', 'Admin');
    assert.equal(admin.user.role, 'admin');
  });
});
