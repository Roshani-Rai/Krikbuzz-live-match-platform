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
import { OverResult } from '../src/models/OverResult.js';
import { LeaderboardScore } from '../src/models/LeaderboardScore.js';
import { ChatMessage } from '../src/models/ChatMessage.js';
import { attachWebSocketHub } from '../src/ws/hub.js';
import { ensureDemoMatch } from '../src/services/simulator.js';
import { defaultChatRateLimiter } from '../src/services/chatService.js';
import {
  resetCustomModerator,
  setCustomModerator,
} from '../src/services/moderationService.js';
import {
  resetCustomIntentClassifier,
  setCustomIntentClassifier,
} from '../src/services/askService.js';

let mongod;
let app;
let server;
let wsHub;
let port;

before(async () => {
  process.env.JWT_SECRET = 'contract-test-jwt-secret';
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
    ChatMessage.syncIndexes(),
  ]);

  app = createApp({ serveStatic: false });
  server = http.createServer(app);
  wsHub = attachWebSocketHub(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});

after(async () => {
  if (wsHub) await wsHub.close();
  if (server) await new Promise((resolve) => server.close(resolve));
  await disconnectDB();
  if (mongod) await mongod.stop();
});

beforeEach(async () => {
  defaultChatRateLimiter.reset();
  resetCustomModerator();
  resetCustomIntentClassifier();
  await Promise.all([
    User.deleteMany({}),
    Match.deleteMany({}),
    Ball.deleteMany({}),
    Prediction.deleteMany({}),
    OverResult.deleteMany({}),
    LeaderboardScore.deleteMany({}),
    ChatMessage.deleteMany({}),
  ]);
  await ensureDemoMatch();
});

afterEach(() => {
  resetCustomModerator();
  resetCustomIntentClassifier();
});

describe('PROBLEM.md full API contract', () => {
  it('verifies every endpoint path, request body, status code, and JSON shape', async () => {
    // 1. GET /api/health -> {"status":"ok"}
    const health = await request(app).get('/api/health');
    assert.equal(health.status, 200);
    assert.deepEqual(health.body, { status: 'ok' });

    // 2. POST /api/auth/signup with {email, password, name}
    const fanSignup = await request(app).post('/api/auth/signup').send({
      email: 'fan@contract.test',
      password: 'password123',
      name: 'Contract Fan',
    });
    assert.equal(fanSignup.status, 201);
    assert.equal(typeof fanSignup.body.token, 'string');
    assert.equal(fanSignup.body.user.role, 'fan');
    assert.equal(fanSignup.body.user.passwordHash, undefined);

    const adminSignup = await request(app).post('/api/auth/signup').send({
      email: 'admin@krikbuzz.test',
      password: 'adminpassword',
      name: 'Contract Admin',
    });
    assert.equal(adminSignup.status, 201);
    assert.equal(adminSignup.body.user.role, 'admin');

    // 3. POST /api/auth/login with {email, password} -> {token, user}
    const login = await request(app).post('/api/auth/login').send({
      email: 'fan@contract.test',
      password: 'password123',
    });
    assert.equal(login.status, 200);
    assert.equal(typeof login.body.token, 'string');
    assert.equal(login.body.user.email, 'fan@contract.test');
    const fanToken = login.body.token;
    const adminToken = adminSignup.body.token;

    // 4. GET /api/matches
    const matchesRes = await request(app).get('/api/matches');
    assert.equal(matchesRes.status, 200);
    assert.ok(Array.isArray(matchesRes.body.matches));
    assert.ok(matchesRes.body.matches.some((m) => m.id === 'demo'));

    // 5. POST /api/matches/:id/predictions with {innings, over, bucket}
    const predGuest = await request(app)
      .post('/api/matches/demo/predictions')
      .send({ innings: 1, over: 0, bucket: '6-10' });
    assert.equal(predGuest.status, 401);

    const predFan = await request(app)
      .post('/api/matches/demo/predictions')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ innings: 1, over: 0, bucket: '6-10' });
    assert.equal(predFan.status, 201);
    assert.equal(predFan.body.prediction.bucket, '6-10');

    // 6. POST /api/matches/:id/simulate is admin only
    const simGuest = await request(app).post('/api/matches/demo/simulate');
    assert.equal(simGuest.status, 401);

    const simFan = await request(app)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${fanToken}`);
    assert.equal(simFan.status, 403);

    // Connect WebSocket at /ws?matchId=demo&since=0
    const wsBalls = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`, {
      headers: { Authorization: `Bearer ${fanToken}` },
    });
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'ball') wsBalls.push(msg);
    });

    try {
      const simAdmin1 = await request(app)
        .post('/api/matches/demo/simulate')
        .set('Authorization', `Bearer ${adminToken}`);
      assert.equal(simAdmin1.status, 201);
      assert.equal(simAdmin1.body.ball.seq, 1);

      const simAdmin2 = await request(app)
        .post('/api/matches/demo/simulate')
        .set('Authorization', `Bearer ${adminToken}`);
      assert.equal(simAdmin2.status, 201);
      assert.equal(simAdmin2.body.ball.seq, 2);

      // 7. GET /api/matches/:id/balls?since=<seq> -> {balls: [...]}
      const ballsSince0 = await request(app).get('/api/matches/demo/balls?since=0');
      assert.equal(ballsSince0.status, 200);
      assert.deepEqual(
        ballsSince0.body.balls.map((b) => b.seq),
        [1, 2]
      );

      const ballsSince1 = await request(app).get('/api/matches/demo/balls?since=1');
      assert.equal(ballsSince1.status, 200);
      assert.deepEqual(
        ballsSince1.body.balls.map((b) => b.seq),
        [2]
      );

      // Confirm WebSocket received {"type":"ball","seq":N} in increasing order
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.deepEqual(
        wsBalls.map((b) => b.seq),
        [1, 2]
      );
      assert.ok(wsBalls.every((b) => b.type === 'ball' && Number.isInteger(b.seq)));
    } finally {
      ws.close();
    }

    // 8. GET /api/matches/:id/leaderboard
    const lbRes = await request(app).get('/api/matches/demo/leaderboard');
    assert.equal(lbRes.status, 200);
    assert.ok(Array.isArray(lbRes.body.leaderboard));

    // 9. POST /api/matches/:id/chat with {text}
    setCustomModerator(async () => ({ allowed: true, reason: null, source: 'mock' }));
    const chatGuest = await request(app).post('/api/matches/demo/chat').send({ text: 'Hi' });
    assert.equal(chatGuest.status, 401);

    const chatFan = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fanToken}`)
      .send({ text: 'Great match!' });
    assert.equal(chatFan.status, 201);
    assert.equal(chatFan.body.message.text, 'Great match!');

    // 10. POST /api/matches/:id/ask with {question} -> {answer: "..."}
    setCustomIntentClassifier(async () => 'total_runs');
    const askRes = await request(app)
      .post('/api/matches/demo/ask')
      .send({ question: 'What is the total score?' });
    assert.equal(askRes.status, 200);
    assert.equal(typeof askRes.body.answer, 'string');
    assert.ok(askRes.body.answer.length > 0);
  });
});
