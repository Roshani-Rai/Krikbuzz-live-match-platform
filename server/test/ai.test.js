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
import { attachWebSocketHub } from '../src/ws/hub.js';
import { ensureDemoMatch, simulateNextBall } from '../src/services/simulator.js';
import {
  buildTemplateCommentary,
  generateCommentaryLine,
  resetCommentaryState,
  setCustomCommentaryGenerator,
} from '../src/services/commentaryService.js';
import {
  classifyQuestion,
  resetCustomIntentClassifier,
  setCustomIntentClassifier,
} from '../src/services/askService.js';

let mongod;
let app;

before(async () => {
  process.env.JWT_SECRET = 'test-jwt-secret-for-ai';
  process.env.ADMIN_EMAIL = 'admin@krikbuzz.test';

  mongod = await MongoMemoryServer.create();
  await connectDB(mongod.getUri());
  await Promise.all([
    User.syncIndexes(),
    Match.syncIndexes(),
    Ball.syncIndexes(),
    Commentary.syncIndexes(),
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
  resetCommentaryState();
  resetCustomIntentClassifier();
  await Promise.all([
    User.deleteMany({}),
    Match.deleteMany({}),
    Ball.deleteMany({}),
    Commentary.deleteMany({}),
  ]);
  await ensureDemoMatch();
});

afterEach(() => {
  resetCommentaryState();
  resetCustomIntentClassifier();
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

describe('Background commentary', () => {
  it('caches commentary by ball details across loops', async () => {
    let calls = 0;
    setCustomCommentaryGenerator(async (ball) => {
      calls += 1;
      return `${ball.batter} hammers ${ball.bowler} for FOUR!\nExtra second line ignored`;
    });

    const ballCycle1 = {
      matchId: 'demo',
      seq: 1,
      cycle: 1,
      innings: 1,
      over: 0,
      ballInOver: 1,
      runs: 4,
      extraType: 'none',
      isLegal: true,
      wicket: false,
      batter: 'Rohit Sharma',
      bowler: 'Pat Cummins',
    };
    const ballCycle2 = { ...ballCycle1, seq: 25, cycle: 2 };

    const first = await generateCommentaryLine(ballCycle1);
    const second = await generateCommentaryLine(ballCycle2);

    assert.equal(calls, 1, 'expected identical ball details on cycle 2 to hit cache');
    assert.equal(first.source, 'mock');
    assert.equal(second.source, 'cache');
    assert.equal(second.text, first.text);
    assert.ok(!first.text.includes('\n'), 'commentary must be strictly one line');
  });

  it('never breaks the live feed when LLM fails and saves/broadcasts template fallback', async () => {
    setCustomCommentaryGenerator(async () => {
      throw new Error('Groq 429 rate limit');
    });

    const token = await signup('wsai@example.com', 'AI Fan');
    const server = http.createServer(app);
    const wsHub = attachWebSocketHub(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    const wsMessages = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0&token=${token}`);
    await new Promise((resolve) => ws.once('open', resolve));
    ws.on('message', (raw) => wsMessages.push(JSON.parse(raw.toString())));

    try {
      const { ball } = await simulateNextBall('demo', {
        forcedOutcome: { runs: 6, extraType: 'none', isLegal: true, wicket: false },
      });

      // Wait briefly for the background setImmediate commentary job to finish.
      await new Promise((resolve) => setTimeout(resolve, 150));

      const ballEvent = wsMessages.find((m) => m.type === 'ball' && m.seq === ball.seq);
      const commEvent = wsMessages.find((m) => m.type === 'commentary' && m.seq === ball.seq);

      assert.ok(ballEvent, 'ball must still arrive over WebSocket even if LLM fails');
      assert.ok(commEvent, 'commentary event must arrive with fallback line');
      assert.equal(commEvent.text, buildTemplateCommentary(ball));

      const saved = await Ball.findOne({ matchId: 'demo', seq: ball.seq }).lean();
      assert.equal(saved.commentary, undefined, 'commentary text must not be duplicated inline on Ball');
      assert.ok(saved.commentaryKey, 'expected short commentaryKey reference on Ball');
      const commentaryDoc = await Commentary.findById(saved.commentaryKey).lean();
      assert.ok(commentaryDoc, 'expected referenced Commentary document');
      assert.equal(commentaryDoc.text, buildTemplateCommentary(ball));
    } finally {
      ws.terminate();
      await wsHub.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('Ask the match (POST /api/matches/:id/ask)', () => {
  it('refuses unsupported questions politely and validates empty input', async () => {
    setCustomIntentClassifier(async () => 'unsupported');

    const emptyRes = await request(app)
      .post('/api/matches/demo/ask')
      .send({ question: '   ' });
    assert.equal(emptyRes.status, 400);

    const unsupportedRes = await request(app)
      .post('/api/matches/demo/ask')
      .send({ question: 'What is the weather in Mumbai tomorrow?' });
    assert.equal(unsupportedRes.status, 200);
    assert.match(unsupportedRes.body.answer, /can't answer/i);
  });

  it('answers all 6 supported intents from exact MongoDB aggregations without LLM writing numbers', async () => {
    // Seed a controlled innings 1 over 0:
    // wide(1) + 4 + 6 + 0(W) + 2 + 1 + 0 = 14 runs, 1 wicket, 6 legal balls (1.0 ov)
    // Batting runs credited (extraType === 'none'):
    // Rohit Sharma: 4 + 6 + 0 = 10 runs off 3 balls (dismissed on ball 3)
    // Virat Kohli: 2 + 1 + 0 = 3 runs off 3 balls
    // Bowler Pat Cummins: 1 wicket, 14 runs conceded (wide counts), 1.0 ov
    const scripted = [
      { runs: 1, extraType: 'wide', isLegal: false, wicket: false },
      { runs: 4, extraType: 'none', isLegal: true, wicket: false },
      { runs: 6, extraType: 'none', isLegal: true, wicket: false },
      { runs: 0, extraType: 'none', isLegal: true, wicket: true },
      { runs: 2, extraType: 'none', isLegal: true, wicket: false },
      { runs: 1, extraType: 'none', isLegal: true, wicket: false },
      { runs: 0, extraType: 'none', isLegal: true, wicket: false },
    ];
    for (const forcedOutcome of scripted) {
      await simulateNextBall('demo', { forcedOutcome });
    }

    const checks = [
      ['top_scorer', 'Who is the top scorer?', /Rohit Sharma.*10 runs.*3 balls/],
      ['total_runs', 'What are the total runs?', /14 runs.*1 wicket.*1\.0 overs/],
      ['wickets', 'How many wickets fell?', /1 wicket.*1\.0 overs/],
      ['run_rate', 'What is the run rate?', /14\.00 runs per over/],
      ['last_over', 'What happened in the last over?', /Over 1.*14 runs.*1 wicket/],
      ['best_bowler', 'Who is the best bowler?', /Pat Cummins.*1 wicket.*14 runs.*1\.0 overs/],
    ];

    for (const [intent, question, expectedPattern] of checks) {
      setCustomIntentClassifier(async () => intent);
      const res = await request(app)
        .post('/api/matches/demo/ask')
        .send({ question });

      assert.equal(res.status, 200);
      assert.equal(typeof res.body.answer, 'string');
      assert.match(
        res.body.answer,
        expectedPattern,
        `intent=${intent} got unexpected answer: ${res.body.answer}`
      );
    }
  });

  it('falls back to keyword classifier when Groq LLM fails', async () => {
    const intent = await classifyQuestion('Who is the top scorer?', {
      apiKey: 'fake-groq-key',
      fetchImpl: async () => {
        throw new Error('LLM offline');
      },
    });
    assert.equal(intent, 'top_scorer');

    const offTopic = await classifyQuestion('Tell me a cricket joke', {
      apiKey: 'fake-groq-key',
      fetchImpl: async () => ({ ok: false, status: 503 }),
    });
    assert.equal(offTopic, 'unsupported');
  });

  it('refuses gracefully instead of guessing when no balls exist yet', async () => {
    setCustomIntentClassifier(async () => 'last_over');
    const res = await request(app)
      .post('/api/matches/demo/ask')
      .send({ question: 'What happened in the last over?' });
    assert.equal(res.status, 200);
    assert.match(res.body.answer, /no full over/i);
  });
});
