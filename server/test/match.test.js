import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { connectDB, disconnectDB } from '../src/db.js';
import { createApp } from '../src/app.js';
import { User } from '../src/models/User.js';
import { Match } from '../src/models/Match.js';
import { Ball } from '../src/models/Ball.js';
import { recordBall } from '../src/services/ballService.js';
import { ensureDemoMatch, simulateNextBall } from '../src/services/simulator.js';

let mongod;
let app;

before(async () => {
  process.env.JWT_SECRET = 'test-jwt-secret-for-match-tests';
  process.env.ADMIN_EMAIL = 'admin@krikbuzz.test';

  mongod = await MongoMemoryServer.create();
  await connectDB(mongod.getUri());
  await Promise.all([User.syncIndexes(), Match.syncIndexes(), Ball.syncIndexes()]);

  app = createApp({ serveStatic: false });
});

after(async () => {
  await disconnectDB();
  if (mongod) {
    await mongod.stop();
  }
});

beforeEach(async () => {
  await Promise.all([User.deleteMany({}), Match.deleteMany({}), Ball.deleteMany({})]);
});

async function signupAndGetToken(email, name) {
  const res = await request(app).post('/api/auth/signup').send({
    email,
    password: 'password123',
    name,
  });
  assert.equal(res.status, 201);
  return res.body.token;
}

describe('Match data model, concurrency, simulator, and API', () => {
  it('Match uses string _id "demo" and Ball enforces unique compound index on (matchId, seq)', async () => {
    const demo = await ensureDemoMatch();
    assert.equal(demo._id, 'demo');

    const indexes = await Ball.collection.indexes();
    const compoundIdx = indexes.find(
      (idx) => idx.key && idx.key.matchId === 1 && idx.key.seq === 1
    );
    assert.ok(compoundIdx, 'expected compound index on (matchId, seq)');
    assert.equal(compoundIdx.unique, true, 'expected (matchId, seq) index to be unique');

    await Ball.create({
      matchId: 'demo',
      seq: 1,
      cycle: 1,
      innings: 1,
      over: 0,
      ballInOver: 1,
      runs: 1,
      extraType: 'none',
      isLegal: true,
      wicket: false,
      batter: 'Rohit Sharma',
      bowler: 'Pat Cummins',
    });

    await assert.rejects(
      Ball.create({
        matchId: 'demo',
        seq: 1,
        cycle: 1,
        innings: 1,
        over: 0,
        ballInOver: 2,
        runs: 4,
        extraType: 'none',
        isLegal: true,
        wicket: false,
        batter: 'Virat Kohli',
        bowler: 'Pat Cummins',
      }),
      (err) => err && err.code === 11000
    );
  });

  it('20 balls created at the same moment get 20 distinct, gap-free seq numbers', async () => {
    await ensureDemoMatch();

    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        recordBall('demo', {
          cycle: 1,
          innings: 1,
          over: Math.floor(i / 6),
          ballInOver: (i % 6) + 1,
          runs: i % 5,
          extraType: 'none',
          isLegal: true,
          wicket: false,
          batter: 'Virat Kohli',
          bowler: 'Mitchell Starc',
        })
      )
    );

    const seqs = results.map((r) => r.ball.seq).sort((a, b) => a - b);
    assert.deepEqual(
      seqs,
      Array.from({ length: 20 }, (_, i) => i + 1)
    );

    const savedBalls = await Ball.find({ matchId: 'demo' }).sort({ seq: 1 }).lean();
    assert.equal(savedBalls.length, 20);
    assert.deepEqual(
      savedBalls.map((b) => b.seq),
      Array.from({ length: 20 }, (_, i) => i + 1)
    );
  });

  it('simulator handles wide, no-ball, wicket, over boundary, innings change, and cycle restart with increasing seq', async () => {
    await Match.create({
      _id: 'demo',
      title: 'Cycle Test Match',
      teamA: 'IND',
      teamB: 'AUS',
      status: 'live',
      oversPerInnings: 1,
      lastSeq: 0,
      cycle: 1,
      innings: 1,
    });

    const scripted = [
      { runs: 1, extraType: 'wide', isLegal: false, wicket: false },     // seq 1 -> 0.1, legal 0
      { runs: 1, extraType: 'no-ball', isLegal: false, wicket: false },  // seq 2 -> 0.1, legal 0
      { runs: 4, extraType: 'none', isLegal: true, wicket: false },      // seq 3 -> 0.1, legal 1
      { runs: 0, extraType: 'none', isLegal: true, wicket: true },       // seq 4 -> 0.2, legal 2
      { runs: 1, extraType: 'none', isLegal: true, wicket: false },      // seq 5 -> 0.3, legal 3
      { runs: 2, extraType: 'none', isLegal: true, wicket: false },      // seq 6 -> 0.4, legal 4
      { runs: 0, extraType: 'none', isLegal: true, wicket: false },      // seq 7 -> 0.5, legal 5
      { runs: 1, extraType: 'none', isLegal: true, wicket: false },      // seq 8 -> 0.6, legal 6 (end inn 1, total 10 runs)
      // Innings 2 begins (target 11)
      { runs: 6, extraType: 'none', isLegal: true, wicket: false },      // seq 9 -> inn 2, 0.1
      { runs: 6, extraType: 'none', isLegal: true, wicket: false },      // seq 10 -> inn 2, 0.2 (chased down!)
      // Next ball restarts match into cycle 2, innings 1, while seq continues at 11!
      { runs: 4, extraType: 'none', isLegal: true, wicket: false },      // seq 11 -> cycle 2, inn 1, 0.1
    ];

    const outputs = [];
    for (const forcedOutcome of scripted) {
      outputs.push(await simulateNextBall('demo', { forcedOutcome }));
    }

    // Wide and no-ball stay on ballInOver 1 and add runs
    assert.equal(outputs[0].ball.extraType, 'wide');
    assert.equal(outputs[0].ball.isLegal, false);
    assert.equal(outputs[0].ball.ballInOver, 1);
    assert.equal(outputs[1].ball.extraType, 'no-ball');
    assert.equal(outputs[1].ball.isLegal, false);
    assert.equal(outputs[1].ball.ballInOver, 1);
    assert.equal(outputs[2].ball.ballInOver, 1);

    // Wicket recorded properly
    assert.equal(outputs[3].ball.wicket, true);
    assert.equal(outputs[3].scorecard.current.wickets, 1);

    // End of innings 1 score: 1 + 1 + 4 + 0 + 1 + 2 + 0 + 1 = 10 runs, 1.0 overs
    assert.equal(outputs[7].ball.innings, 1);
    assert.equal(outputs[7].scorecard.current.runs, 10);
    assert.equal(outputs[7].scorecard.current.overs, '1.0');

    // Innings 2 begins automatically
    assert.equal(outputs[8].ball.cycle, 1);
    assert.equal(outputs[8].ball.innings, 2);
    assert.equal(outputs[8].ball.over, 0);
    assert.equal(outputs[8].ball.ballInOver, 1);

    // Cycle 2 begins automatically while seq keeps increasing (no reset!)
    assert.equal(outputs[10].ball.cycle, 2);
    assert.equal(outputs[10].ball.innings, 1);
    assert.equal(outputs[10].ball.seq, 11);

    assert.deepEqual(
      outputs.map((o) => o.ball.seq),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
    );
  });

  it('GET /api/matches and GET /api/matches/:id/balls?since=<seq> follow the exact contract', async () => {
    await ensureDemoMatch();
    for (let i = 0; i < 4; i += 1) {
      await simulateNextBall('demo', {
        forcedOutcome: { runs: i, extraType: 'none', isLegal: true, wicket: false },
      });
    }

    const matchesRes = await request(app).get('/api/matches');
    assert.equal(matchesRes.status, 200);
    assert.ok(Array.isArray(matchesRes.body.matches));
    const demo = matchesRes.body.matches.find((m) => m.id === 'demo');
    assert.ok(demo);
    assert.equal(demo.lastSeq, 4);
    assert.equal(demo.scorecard.current.runs, 6);

    const allRes = await request(app).get('/api/matches/demo/balls?since=0');
    assert.equal(allRes.status, 200);
    assert.deepEqual(
      allRes.body.balls.map((b) => b.seq),
      [1, 2, 3, 4]
    );

    const sinceRes = await request(app).get('/api/matches/demo/balls?since=2');
    assert.equal(sinceRes.status, 200);
    assert.deepEqual(
      sinceRes.body.balls.map((b) => b.seq),
      [3, 4]
    );

    const badSince = await request(app).get('/api/matches/demo/balls?since=-5');
    assert.equal(badSince.status, 400);

    const missingMatch = await request(app).get('/api/matches/nope/balls?since=0');
    assert.equal(missingMatch.status, 404);
  });

  it('POST /api/matches/:id/simulate requires admin role (401 guest, 403 fan, 201 admin)', async () => {
    await ensureDemoMatch();

    const guestRes = await request(app).post('/api/matches/demo/simulate');
    assert.equal(guestRes.status, 401);

    const fanToken = await signupAndGetToken('fan@example.com', 'Fan');
    const fanRes = await request(app)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${fanToken}`);
    assert.equal(fanRes.status, 403);

    const adminToken = await signupAndGetToken('admin@krikbuzz.test', 'Admin');
    const adminRes = await request(app)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(adminRes.status, 201);
    assert.equal(adminRes.body.ball.seq, 1);
    assert.equal(adminRes.body.ball.matchId, 'demo');
  });
});
