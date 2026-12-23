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
import { OverResult } from '../src/models/OverResult.js';
import { LeaderboardScore } from '../src/models/LeaderboardScore.js';
import { attachWebSocketHub } from '../src/ws/hub.js';
import { ensureDemoMatch, simulateNextBall } from '../src/services/simulator.js';
import {
  calculatePredictionPoints,
  getBucketForRuns,
  scoreCompletedOver,
} from '../src/services/predictionService.js';

let mongod;
let app;

before(async () => {
  process.env.JWT_SECRET = 'test-jwt-secret-for-predictions';
  process.env.ADMIN_EMAIL = 'admin@krikbuzz.test';

  mongod = await MongoMemoryServer.create();
  await connectDB(mongod.getUri());
  await Promise.all([
    User.syncIndexes(),
    Match.syncIndexes(),
    Ball.syncIndexes(),
    Prediction.syncIndexes(),
    OverResult.syncIndexes(),
    LeaderboardScore.syncIndexes(),
  ]);

  app = createApp({ serveStatic: false });
});

after(async () => {
  await disconnectDB();
  if (mongod) {
    await mongod.stop();
  }
});

beforeEach(async () => {
  await Promise.all([
    User.deleteMany({}),
    Match.deleteMany({}),
    Ball.deleteMany({}),
    Prediction.deleteMany({}),
    OverResult.deleteMany({}),
    LeaderboardScore.deleteMany({}),
  ]);
  await ensureDemoMatch();
});

async function signup(email, name) {
  const res = await request(app).post('/api/auth/signup').send({
    email,
    password: 'password123',
    name,
  });
  assert.equal(res.status, 201);
  return { token: res.body.token, user: res.body.user };
}

describe('Prediction scoring rules (all buckets)', () => {
  it('maps runs into buckets correctly at every boundary', () => {
    assert.equal(getBucketForRuns(0), '0-5');
    assert.equal(getBucketForRuns(5), '0-5');
    assert.equal(getBucketForRuns(6), '6-10');
    assert.equal(getBucketForRuns(10), '6-10');
    assert.equal(getBucketForRuns(11), '11+');
    assert.equal(getBucketForRuns(24), '11+');
  });

  it('scores 10 for exact, 3 for adjacent, and 0 otherwise for every bucket pair', () => {
    const cases = [
      // actual 0-5 (e.g. 4 runs)
      ['0-5', 4, 10],
      ['6-10', 4, 3],
      ['11+', 4, 0],
      // actual 6-10 (e.g. 8 runs)
      ['0-5', 8, 3],
      ['6-10', 8, 10],
      ['11+', 8, 3],
      // actual 11+ (e.g. 14 runs)
      ['0-5', 14, 0],
      ['6-10', 14, 3],
      ['11+', 14, 10],
    ];

    for (const [predicted, runs, expected] of cases) {
      const result = calculatePredictionPoints(predicted, runs);
      assert.equal(
        result.points,
        expected,
        `predicted=${predicted}, runs=${runs} expected ${expected} pts, got ${result.points}`
      );
    }
  });
});

describe('Predictions, locking, once-only scoring, and leaderboard', () => {
  it('has a UNIQUE compound index on (matchId, userId, cycle, innings, over)', async () => {
    const indexes = await Prediction.collection.indexes();
    const idx = indexes.find(
      (i) =>
        i.key &&
        i.key.matchId === 1 &&
        i.key.userId === 1 &&
        i.key.cycle === 1 &&
        i.key.innings === 1 &&
        i.key.over === 1
    );
    assert.ok(idx, 'expected unique compound index on Prediction');
    assert.equal(idx.unique, true);
  });

  it('requires login and validates input', async () => {
    const guest = await request(app)
      .post('/api/matches/demo/predictions')
      .send({ innings: 1, over: 0, bucket: '6-10' });
    assert.equal(guest.status, 401);

    const { token } = await signup('v1@example.com', 'Fan One');
    const badBucket = await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${token}`)
      .send({ innings: 1, over: 0, bucket: '99+' });
    assert.equal(badBucket.status, 400);

    const badInnings = await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${token}`)
      .send({ innings: 3, over: 0, bucket: '0-5' });
    assert.equal(badInnings.status, 400);
  });

  it('locks predictions with 409 as soon as the first ball of that over is stored', async () => {
    const { token } = await signup('lock@example.com', 'Lock Fan');

    // Before ball 1 of over 0 -> accepted
    const beforeLock = await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${token}`)
      .send({ innings: 1, over: 0, bucket: '0-5' });
    assert.equal(beforeLock.status, 201);
    assert.equal(beforeLock.body.prediction.cycle, 1);

    // Bowl first ball of over 0
    await simulateNextBall('demo', {
      forcedOutcome: { runs: 1, extraType: 'none', isLegal: true, wicket: false },
    });

    // Now over 0 is locked even for another fan
    const { token: otherToken } = await signup('late@example.com', 'Late Fan');
    const afterLock = await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${otherToken}`)
      .send({ innings: 1, over: 0, bucket: '6-10' });
    assert.equal(afterLock.status, 409);

    // But over 1 (next over) is still open!
    const nextOver = await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${otherToken}`)
      .send({ innings: 1, over: 1, bucket: '6-10' });
    assert.equal(nextOver.status, 201);
  });

  it('rejects double predictions sequentially and when two requests arrive at the same moment', async () => {
    const { token } = await signup('double@example.com', 'Double Fan');

    // Fire two identical prediction requests simultaneously.
    const [r1, r2] = await Promise.all([
      request(app)
        .post('/api/matches/demo/predictions')
        .set('Authorization', `Bearer ${token}`)
        .send({ innings: 1, over: 0, bucket: '6-10' }),
      request(app)
        .post('/api/matches/demo/predictions')
        .set('Authorization', `Bearer ${token}`)
        .send({ innings: 1, over: 0, bucket: '11+' }),
    ]);

    const statuses = [r1.status, r2.status].sort();
    assert.deepEqual(statuses, [201, 409]);

    const failed = r1.status === 409 ? r1 : r2;
    assert.match(failed.body.error, /already/i);

    const count = await Prediction.countDocuments({});
    assert.equal(count, 1);

    // Sequential retry also returns 409.
    const third = await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${token}`)
      .send({ innings: 1, over: 0, bucket: '0-5' });
    assert.equal(third.status, 409);
  });

  it('scores a completed over (including wides) EXACTLY ONCE even when scoring runs concurrently', async () => {
    const fanA = await signup('a@example.com', 'Alice');
    const fanB = await signup('b@example.com', 'Bob');
    const fanC = await signup('c@example.com', 'Charlie');

    // Predictions for cycle 1, innings 1, over 0
    await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fanA.token}`)
      .send({ innings: 1, over: 0, bucket: '6-10' }); // exact (8 runs -> 10 pts)
    await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fanB.token}`)
      .send({ innings: 1, over: 0, bucket: '0-5' }); // adjacent (8 runs -> 3 pts)
    // Fan C predicts over 0 with 11+ (adjacent to 6-10 -> wait, let's test 0 pts with actual 12!)

    await Match.updateOne({ _id: 'demo' }, { $set: { oversPerInnings: 2 } });

    await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fanC.token}`)
      .send({ innings: 1, over: 0, bucket: '11+' });

    // Bowl over 0: wide (1) + 2 + 2 + 1 + 1 + 1 + 0 = 8 runs across 6 legal balls (bucket 6-10).
    // Wait: to test 10/3/0 in one leaderboard, give fanA 11+, fanB 6-10, fanC 0-5 and bowl 12 runs!
    await Prediction.deleteMany({});
    await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fanA.token}`)
      .send({ innings: 1, over: 0, bucket: '11+' }); // exact -> 10 pts
    await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fanB.token}`)
      .send({ innings: 1, over: 0, bucket: '6-10' }); // adjacent -> 3 pts
    await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fanC.token}`)
      .send({ innings: 1, over: 0, bucket: '0-5' }); // far -> 0 pts

    // Attach WS hub to verify live leaderboard push.
    const server = http.createServer(app);
    const wsHub = attachWebSocketHub(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    const wsMessages = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0&token=${fanA.token}`);
    await new Promise((resolve) => ws.once('open', resolve));
    ws.on('message', (raw) => wsMessages.push(JSON.parse(raw.toString())));

    try {
      // Wide (2 runs, illegal) + 6 legal balls totaling 10 runs = 12 runs (bucket 11+)!
      const overScript = [
        { runs: 2, extraType: 'wide', isLegal: false, wicket: false },
        { runs: 4, extraType: 'none', isLegal: true, wicket: false },
        { runs: 1, extraType: 'none', isLegal: true, wicket: false },
        { runs: 0, extraType: 'none', isLegal: true, wicket: false },
        { runs: 4, extraType: 'none', isLegal: true, wicket: false },
        { runs: 1, extraType: 'none', isLegal: true, wicket: false },
        { runs: 0, extraType: 'none', isLegal: true, wicket: false },
      ];

      for (const forcedOutcome of overScript) {
        await simulateNextBall('demo', { forcedOutcome });
      }

      // Now call scoreCompletedOver 5 more times concurrently — must NOT double-award points!
      const extraRuns = await Promise.all([
        scoreCompletedOver('demo', 1, 1, 0),
        scoreCompletedOver('demo', 1, 1, 0),
        scoreCompletedOver('demo', 1, 1, 0),
        scoreCompletedOver('demo', 1, 1, 0),
        scoreCompletedOver('demo', 1, 1, 0),
      ]);
      assert.ok(extraRuns.every((r) => r.scored === false && r.alreadyScored === true));

      const lbRes = await request(app).get('/api/matches/demo/leaderboard');
      assert.equal(lbRes.status, 200);
      assert.deepEqual(
        lbRes.body.leaderboard.map((row) => ({
          rank: row.rank,
          name: row.name,
          points: row.points,
        })),
        [
          { rank: 1, name: 'Alice', points: 10 },
          { rank: 2, name: 'Bob', points: 3 },
          { rank: 3, name: 'Charlie', points: 0 },
        ]
      );

      // Verify leaderboard update was pushed live over WebSocket.
      const lbEvents = wsMessages.filter((m) => m.type === 'leaderboard');
      assert.equal(lbEvents.length, 1);
      assert.equal(lbEvents[0].actualRuns, 12);
      assert.equal(lbEvents[0].actualBucket, '11+');
      assert.equal(lbEvents[0].leaderboard[0].name, 'Alice');
      assert.equal(lbEvents[0].leaderboard[0].points, 10);
    } finally {
      ws.terminate();
      await wsHub.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
