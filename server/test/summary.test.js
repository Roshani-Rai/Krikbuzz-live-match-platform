import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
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
import { InningsSummary } from '../src/models/InningsSummary.js';
import { attachWebSocketHub } from '../src/ws/hub.js';
import { ensureDemoMatch, simulateNextBall } from '../src/services/simulator.js';
import { createRedisBus } from '../src/services/redisBus.js';
import {
  computeInningsFacts,
  generateInningsSummaryOnce,
  phraseHighlights,
  pickTopThreeFacts,
  resetCustomSummaryGenerator,
  setCustomSummaryGenerator,
} from '../src/services/summaryService.js';

let mongod;
let app;

before(async () => {
  process.env.JWT_SECRET = 'test-jwt-secret-for-summary';
  process.env.ADMIN_EMAIL = 'admin@krikbuzz.test';

  mongod = await MongoMemoryServer.create();
  await connectDB(mongod.getUri());
  await Promise.all([
    User.syncIndexes(),
    Match.syncIndexes(),
    Ball.syncIndexes(),
    InningsSummary.syncIndexes(),
  ]);

  app = createApp({ serveStatic: false });
});

after(async () => {
  await disconnectDB();
  if (mongod) await mongod.stop();
});

beforeEach(async () => {
  resetCustomSummaryGenerator();
  await Promise.all([
    User.deleteMany({}),
    Match.deleteMany({}),
    Ball.deleteMany({}),
    InningsSummary.deleteMany({}),
  ]);
  await ensureDemoMatch();
});

afterEach(() => {
  resetCustomSummaryGenerator();
});

async function signup(email, name) {
  const res = await request(app).post('/api/auth/signup').send({
    email,
    password: 'password123',
    name,
  });
  assert.equal(res.status, 201);
  return res.body.token;
}

describe('G2: AI innings summary facts & grounding', () => {
  it('computes all facts accurately from sample balls and picks exactly 3', () => {
    const sampleBalls = [
      // Over 0 (total 11 runs including wide; 1 wicket; 1 four, 1 six)
      { over: 0, runs: 1, extraType: 'wide', isLegal: false, wicket: false, batter: 'Rohit Sharma', bowler: 'Pat Cummins' },
      { over: 0, runs: 4, extraType: 'none', isLegal: true, wicket: false, batter: 'Rohit Sharma', bowler: 'Pat Cummins' },
      { over: 0, runs: 6, extraType: 'none', isLegal: true, wicket: false, batter: 'Rohit Sharma', bowler: 'Pat Cummins' },
      { over: 0, runs: 0, extraType: 'none', isLegal: true, wicket: true, batter: 'Rohit Sharma', bowler: 'Pat Cummins' },
      { over: 0, runs: 0, extraType: 'none', isLegal: true, wicket: false, batter: 'Virat Kohli', bowler: 'Pat Cummins' },
      { over: 0, runs: 0, extraType: 'none', isLegal: true, wicket: false, batter: 'Virat Kohli', bowler: 'Pat Cummins' },
      { over: 0, runs: 0, extraType: 'none', isLegal: true, wicket: false, batter: 'Virat Kohli', bowler: 'Pat Cummins' },
      // Over 1 (total 7 runs including bye; bye does not count against bowler)
      { over: 1, runs: 1, extraType: 'bye', isLegal: true, wicket: false, batter: 'Virat Kohli', bowler: 'Mitchell Starc' },
      { over: 1, runs: 2, extraType: 'none', isLegal: true, wicket: false, batter: 'Virat Kohli', bowler: 'Mitchell Starc' },
      { over: 1, runs: 4, extraType: 'none', isLegal: true, wicket: false, batter: 'Virat Kohli', bowler: 'Mitchell Starc' },
      { over: 1, runs: 0, extraType: 'none', isLegal: true, wicket: false, batter: 'Virat Kohli', bowler: 'Mitchell Starc' },
      { over: 1, runs: 0, extraType: 'none', isLegal: true, wicket: false, batter: 'Virat Kohli', bowler: 'Mitchell Starc' },
      { over: 1, runs: 0, extraType: 'none', isLegal: true, wicket: false, batter: 'Virat Kohli', bowler: 'Mitchell Starc' },
    ];

    const facts = computeInningsFacts(sampleBalls, { teamName: 'IND' });
    assert.deepEqual(facts.finalScore, {
      team: 'IND',
      runs: 18,
      wickets: 1,
      overs: '2.0',
      legalBalls: 12,
    });
    assert.deepEqual(facts.topScorer, { name: 'Rohit Sharma', runs: 10, balls: 3 });
    assert.deepEqual(facts.bestBowler, {
      name: 'Pat Cummins',
      wickets: 1,
      runsConceded: 11,
      legalBalls: 6,
      overs: '1.0',
    });
    assert.deepEqual(facts.highestOver, { over: 0, overNumber: 1, runs: 11 });
    assert.deepEqual(facts.boundaries, { fours: 2, sixes: 1, total: 3 });

    const top3 = pickTopThreeFacts(facts);
    assert.equal(top3.length, 3);
  });

  it('rejects any LLM sentence containing an invented number and falls back to template', async () => {
    const selected = pickTopThreeFacts(
      computeInningsFacts(
        [
          { over: 0, runs: 4, extraType: 'none', isLegal: true, wicket: false, batter: 'Rohit Sharma', bowler: 'Pat Cummins' },
          { over: 0, runs: 6, extraType: 'none', isLegal: true, wicket: false, batter: 'Rohit Sharma', bowler: 'Pat Cummins' },
          { over: 0, runs: 0, extraType: 'none', isLegal: true, wicket: true, batter: 'Rohit Sharma', bowler: 'Pat Cummins' },
        ],
        { teamName: 'IND' }
      )
    );

    setCustomSummaryGenerator(async () => [
      'IND surged to 10/1 in 0.3 overs!',
      'Rohit Sharma smashed 99 runs to stun Australia!', // 99 is INVENTED!
      'Pat Cummins struck back taking 1 wicket for 10 runs.',
    ]);

    const result = await phraseHighlights(selected);
    assert.equal(result.highlights.length, 3);
    assert.equal(result.highlights[0], 'IND surged to 10/1 in 0.3 overs!');
    // Invented 99 MUST be replaced with the grounded template sentence.
    assert.ok(!result.highlights[1].includes('99'), `expected 99 to be rejected, got: ${result.highlights[1]}`);
    assert.equal(result.highlights[1], selected[1].template);
    assert.equal(result.highlights[2], 'Pat Cummins struck back taking 1 wicket for 10 runs.');
    assert.equal(result.source, 'template');
  });

  it('falls back to template sentences when LLM fails or times out (> 3s)', async () => {
    const selected = pickTopThreeFacts(
      computeInningsFacts(
        [
          { over: 0, runs: 4, extraType: 'none', isLegal: true, wicket: false, batter: 'Rohit Sharma', bowler: 'Pat Cummins' },
          { over: 0, runs: 0, extraType: 'none', isLegal: true, wicket: true, batter: 'Rohit Sharma', bowler: 'Pat Cummins' },
        ],
        { teamName: 'IND' }
      )
    );

    // Failure case
    const failResult = await phraseHighlights(selected, {
      apiKey: 'fake-key',
      fetchImpl: async () => {
        throw new Error('Groq outage');
      },
    });
    assert.deepEqual(failResult.highlights, selected.map((f) => f.template));
    assert.equal(failResult.source, 'template');

    // Slow timeout case
    const slowFetch = (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')));
      });

    const slowResult = await phraseHighlights(selected, {
      apiKey: 'fake-key',
      fetchImpl: slowFetch,
      timeoutMs: 80,
    });
    assert.deepEqual(slowResult.highlights, selected.map((f) => f.template));
    assert.equal(slowResult.source, 'template');
  });
});

describe('G2: once-only creation, API, and WebSocket broadcast', () => {
  it('creates summary only once even under 5 concurrent calls, broadcasts over WS, and serves GET /summary', async () => {
    let llmCalls = 0;
    setCustomSummaryGenerator(async (facts) => {
      llmCalls += 1;
      await new Promise((r) => setTimeout(r, 30));
      return facts.map((f) => f.template);
    });

    // Before innings finishes -> 404
    const beforeRes = await request(app).get('/api/matches/demo/summary?innings=1');
    assert.equal(beforeRes.status, 404);

    // Use 1-over innings so innings 1 finishes quickly in 6 legal balls.
    await Match.updateOne({ _id: 'demo' }, { $set: { oversPerInnings: 1 } });

    const token = await signup('sumfan@example.com', 'Summary Fan');
    const server = http.createServer(app);
    const wsHub = attachWebSocketHub(server);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address();

    const wsMessages = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0&token=${token}`);
    await new Promise((r) => ws.once('open', r));
    ws.on('message', (raw) => wsMessages.push(JSON.parse(raw.toString())));

    try {
      // Bowl 5 balls (innings not over yet).
      for (let i = 0; i < 5; i += 1) {
        await simulateNextBall('demo', {
          forcedOutcome: { runs: 2, extraType: 'none', isLegal: true, wicket: false },
        });
      }

      // Now bowl the 6th legal ball (triggers background summary once!).
      await simulateNextBall('demo', {
        forcedOutcome: { runs: 4, extraType: 'none', isLegal: true, wicket: false },
      });

      // Also fire 5 concurrent direct calls — atomic unique index ensures ONLY 1 wins!
      await Promise.all(
        Array.from({ length: 5 }, () => generateInningsSummaryOnce('demo', 1, 1))
      );

      // Give background setImmediate a moment to settle.
      await new Promise((r) => setTimeout(r, 150));

      const count = await InningsSummary.countDocuments({ matchId: 'demo', cycle: 1, innings: 1 });
      assert.equal(count, 1, 'expected exactly one summary document');
      assert.equal(llmCalls, 1, 'expected LLM generator to be invoked exactly once');

      const summaryEvents = wsMessages.filter((m) => m.type === 'summary');
      assert.equal(summaryEvents.length, 1);
      assert.equal(summaryEvents[0].innings, 1);
      assert.equal(summaryEvents[0].highlights.length, 3);

      const getRes = await request(app).get('/api/matches/demo/summary?innings=1');
      assert.equal(getRes.status, 200);
      assert.equal(getRes.body.innings, 1);
      assert.equal(getRes.body.highlights.length, 3);

      const badInnings = await request(app).get('/api/matches/demo/summary?innings=9');
      assert.equal(badInnings.status, 400);
    } finally {
      ws.terminate();
      await wsHub.close();
      await new Promise((r) => server.close(r));
    }
  });

  it('publishes summary events across 2 instances via Redis pub/sub', async () => {
    const subs = new Set();
    const makeFakeClient = () => {
      const e = new EventEmitter();
      e.subscribe = async () => subs.add(e);
      e.unsubscribe = async () => subs.delete(e);
      e.publish = async (ch, payload) => {
        for (const s of subs) setImmediate(() => s.emit('message', ch, payload));
      };
      e.quit = async () => subs.delete(e);
      return e;
    };

    const makeSources = () => ({
      ballEvents: new EventEmitter(),
      predictionEvents: new EventEmitter(),
      chatEvents: new EventEmitter(),
      commentaryEvents: new EventEmitter(),
      summaryEvents: new EventEmitter(),
    });

    const srcA = makeSources();
    const srcB = makeSources();
    const busA = createRedisBus({ pubClient: makeFakeClient(), subClient: makeFakeClient(), instanceId: 'A' });
    const busB = createRedisBus({ pubClient: makeFakeClient(), subClient: makeFakeClient(), instanceId: 'B' });

    const sA = http.createServer(createApp({ serveStatic: false }));
    const sB = http.createServer(createApp({ serveStatic: false }));
    const hA = attachWebSocketHub(sA, { bus: busA, eventSources: srcA });
    const hB = attachWebSocketHub(sB, { bus: busB, eventSources: srcB });
    await Promise.all([hA.ready, hB.ready]);
    await new Promise((r) => sA.listen(0, '127.0.0.1', r));
    await new Promise((r) => sB.listen(0, '127.0.0.1', r));

    const token = await signup('twosum@example.com', 'Two Inst Fan');
    const msgsB = [];
    const wsB = new WebSocket(`ws://127.0.0.1:${sB.address().port}/ws?matchId=demo&since=0&token=${token}`);
    await new Promise((r) => wsB.once('open', r));
    wsB.on('message', (raw) => msgsB.push(JSON.parse(raw.toString())));

    try {
      srcA.summaryEvents.emit('summary', {
        matchId: 'demo',
        innings: 1,
        highlights: ['H1', 'H2', 'H3'],
      });

      await new Promise((r) => setTimeout(r, 80));
      const got = msgsB.find((m) => m.type === 'summary');
      assert.ok(got, 'expected Instance B client to receive summary via Redis');
      assert.deepEqual(got, {
        type: 'summary',
        innings: 1,
        highlights: ['H1', 'H2', 'H3'],
      });
    } finally {
      wsB.terminate();
      await Promise.all([hA.close(), hB.close()]);
      await Promise.all([busA.close(), busB.close()]);
      await new Promise((r) => sA.close(r));
      await new Promise((r) => sB.close(r));
    }
  });
});
