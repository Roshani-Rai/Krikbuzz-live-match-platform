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
import { ChatMessage } from '../src/models/ChatMessage.js';
import { attachWebSocketHub } from '../src/ws/hub.js';
import { ensureDemoMatch } from '../src/services/simulator.js';
import { defaultChatRateLimiter, escapeHtml } from '../src/services/chatService.js';
import {
  moderateText,
  resetCustomModerator,
  setCustomModerator,
} from '../src/services/moderationService.js';

let mongod;
let app;

before(async () => {
  process.env.JWT_SECRET = 'test-jwt-secret-for-chat';
  process.env.ADMIN_EMAIL = 'admin@krikbuzz.test';

  mongod = await MongoMemoryServer.create();
  await connectDB(mongod.getUri());
  await Promise.all([User.syncIndexes(), Match.syncIndexes(), ChatMessage.syncIndexes()]);

  app = createApp({ serveStatic: false });
});

after(async () => {
  await disconnectDB();
  if (mongod) {
    await mongod.stop();
  }
});

beforeEach(async () => {
  resetCustomModerator();
  defaultChatRateLimiter.reset();
  await Promise.all([User.deleteMany({}), Match.deleteMany({}), ChatMessage.deleteMany({})]);
  await ensureDemoMatch();
});

afterEach(() => {
  resetCustomModerator();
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

describe('Chat moderation helper and fallback', () => {
  it('uses Groq LLM response when valid JSON is returned', async () => {
    const abusiveRes = await moderateText('you are terrible', {
      apiKey: 'fake-groq-key',
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: '{"abusive": true}' } }],
        }),
      }),
    });
    assert.equal(abusiveRes.allowed, false);
    assert.equal(abusiveRes.source, 'groq');

    const cleanRes = await moderateText('What a cover drive!', {
      apiKey: 'fake-groq-key',
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          choices: [{ message: { content: '{"abusive": false}' } }],
        }),
      }),
    });
    assert.equal(cleanRes.allowed, true);
    assert.equal(cleanRes.source, 'groq');
  });

  it('falls back to banned-words list when LLM throws or returns HTTP error', async () => {
    const throwingFetch = async () => {
      throw new Error('network down');
    };

    const blocked = await moderateText('Total idiot umpire', {
      apiKey: 'fake-groq-key',
      fetchImpl: throwingFetch,
    });
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.source, 'fallback');

    const allowed = await moderateText('Great yorker by Bumrah!', {
      apiKey: 'fake-groq-key',
      fetchImpl: async () => ({ ok: false, status: 500 }),
    });
    assert.equal(allowed.allowed, true);
    assert.equal(allowed.source, 'fallback');
  });

  it('falls back cleanly when LLM takes longer than timeout', async () => {
    const slowFetch = (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('aborted')));
      });

    const start = Date.now();
    const res = await moderateText('What an idiot', {
      apiKey: 'fake-groq-key',
      fetchImpl: slowFetch,
      timeoutMs: 80,
    });
    const elapsed = Date.now() - start;

    assert.ok(elapsed < 500, `expected fast fallback, got ${elapsed}ms`);
    assert.equal(res.allowed, false);
    assert.equal(res.source, 'fallback');
  });

  it('escapes HTML special characters', () => {
    assert.equal(
      escapeHtml('<script>alert("xss")</script> & \'hi\''),
      '&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; &amp; &#39;hi&#39;'
    );
  });
});

describe('Per-match chat API & WebSocket broadcast', () => {
  it('requires login and enforces non-empty max 200 chars', async () => {
    const guest = await request(app)
      .post('/api/matches/demo/chat')
      .send({ text: 'hello' });
    assert.equal(guest.status, 401);

    const { token } = await signup('chatval@example.com', 'Validator');

    const empty = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({ text: '   ' });
    assert.equal(empty.status, 400);

    const tooLong = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({ text: 'a'.repeat(201) });
    assert.equal(tooLong.status, 400);
  });

  it('escapes HTML, saves messages, broadcasts over WS, and returns the last 50 messages', async () => {
    setCustomModerator(async () => ({ allowed: true, reason: null, source: 'mock' }));
    const { token, user } = await signup('fan1@example.com', 'Rohit Fan');

    const server = http.createServer(app);
    const wsHub = attachWebSocketHub(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    const wsMessages = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0&token=${token}`);
    await new Promise((resolve) => ws.once('open', resolve));
    ws.on('message', (raw) => wsMessages.push(JSON.parse(raw.toString())));

    try {
      const postRes = await request(app)
        .post('/api/matches/demo/chat')
        .set('Authorization', `Bearer ${token}`)
        .send({ text: '<b>SIX!</b> <script>alert(1)</script>' });

      assert.equal(postRes.status, 201);
      assert.equal(
        postRes.body.message.text,
        '&lt;b&gt;SIX!&lt;/b&gt; &lt;script&gt;alert(1)&lt;/script&gt;'
      );

      await new Promise((resolve) => setTimeout(resolve, 60));
      const chatWs = wsMessages.filter((m) => m.type === 'chat');
      assert.equal(chatWs.length, 1);
      assert.equal(chatWs[0].text, '&lt;b&gt;SIX!&lt;/b&gt; &lt;script&gt;alert(1)&lt;/script&gt;');

      // Seed 60 messages and confirm GET returns only the latest 50 in chronological order.
      await ChatMessage.deleteMany({});
      const baseTime = Date.now() - 60_000;
      await ChatMessage.insertMany(
        Array.from({ length: 60 }, (_, i) => ({
          matchId: 'demo',
          userId: user.id,
          userName: user.name,
          text: `msg-${i + 1}`,
          createdAt: new Date(baseTime + i * 1000),
        }))
      );

      const historyRes = await request(app).get('/api/matches/demo/chat');
      assert.equal(historyRes.status, 200);
      assert.equal(historyRes.body.messages.length, 50);
      assert.equal(historyRes.body.messages[0].text, 'msg-11');
      assert.equal(historyRes.body.messages[49].text, 'msg-60');
    } finally {
      ws.terminate();
      await wsHub.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('blocks the 6th message within 10 seconds with HTTP 429', async () => {
    setCustomModerator(async () => ({ allowed: true, reason: null, source: 'mock' }));
    const { token } = await signup('spammer@example.com', 'Fast Typer');

    for (let i = 1; i <= 5; i += 1) {
      const res = await request(app)
        .post('/api/matches/demo/chat')
        .set('Authorization', `Bearer ${token}`)
        .send({ text: `Cheer #${i}` });
      assert.equal(res.status, 201, `message #${i} should pass`);
    }

    const sixth = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({ text: 'Cheer #6' });
    assert.equal(sixth.status, 429);

    const savedCount = await ChatMessage.countDocuments({ matchId: 'demo' });
    assert.equal(savedCount, 5);
  });

  it('returns HTTP 422 on abusive text (mocked LLM) and neither saves nor broadcasts', async () => {
    setCustomModerator(async (text) =>
      text.includes('rude')
        ? { allowed: false, reason: 'Abusive message blocked.', source: 'groq' }
        : { allowed: true, reason: null, source: 'groq' }
    );
    const { token } = await signup('mod@example.com', 'Mod Tester');

    const server = http.createServer(app);
    const wsHub = attachWebSocketHub(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    const wsMessages = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0&token=${token}`);
    await new Promise((resolve) => ws.once('open', resolve));
    ws.on('message', (raw) => wsMessages.push(JSON.parse(raw.toString())));

    try {
      const blockedRes = await request(app)
        .post('/api/matches/demo/chat')
        .set('Authorization', `Bearer ${token}`)
        .send({ text: 'this is a rude comment' });
      assert.equal(blockedRes.status, 422);

      await new Promise((resolve) => setTimeout(resolve, 60));

      const savedCount = await ChatMessage.countDocuments({ matchId: 'demo' });
      assert.equal(savedCount, 0);
      assert.equal(wsMessages.filter((m) => m.type === 'chat').length, 0);
    } finally {
      ws.terminate();
      await wsHub.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
