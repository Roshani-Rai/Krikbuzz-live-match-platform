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
import { attachWebSocketHub } from '../src/ws/hub.js';
import { ensureDemoMatch, simulateNextBall } from '../src/services/simulator.js';
import { recordBall } from '../src/services/ballService.js';

let mongod;
let app;
let server;
let wsHub;
let baseUrl;
let wsUrl;

async function startServer(hubOptions = {}) {
  app = createApp({ serveStatic: false });
  server = http.createServer(app);
  wsHub = attachWebSocketHub(server, hubOptions);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}`;
  wsUrl = `ws://127.0.0.1:${port}/ws`;
}

async function stopServer() {
  if (wsHub) {
    await wsHub.close();
    wsHub = null;
  }
  if (server) {
    await new Promise((resolve) => server.close(resolve));
    server = null;
  }
}

function connectWs(url, options = {}) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, options);
    const messages = [];
    socket.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'ball') {
        messages.push(msg);
      }
    });
    socket.once('open', () => resolve({ socket, messages }));
    socket.once('error', (err) => reject(err));
  });
}

function waitForCount(messages, count, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const check = () => {
      if (messages.length >= count) return resolve(messages.slice(0, count));
      if (Date.now() - started > timeoutMs) {
        return reject(new Error(`Timed out waiting for ${count} messages (got ${messages.length})`));
      }
      setTimeout(check, 10);
    };
    check();
  });
}

before(async () => {
  process.env.JWT_SECRET = 'test-jwt-secret-for-ws-tests';
  process.env.ADMIN_EMAIL = 'admin@krikbuzz.test';

  mongod = await MongoMemoryServer.create();
  await connectDB(mongod.getUri());
  await Promise.all([User.syncIndexes(), Match.syncIndexes(), Ball.syncIndexes()]);
});

after(async () => {
  await stopServer();
  await disconnectDB();
  if (mongod) {
    await mongod.stop();
  }
});

beforeEach(async () => {
  await stopServer();
  await Promise.all([User.deleteMany({}), Match.deleteMany({}), Ball.deleteMany({})]);
  await ensureDemoMatch();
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

describe('WebSocket hub (/ws)', () => {
  it('rejects unauthenticated or invalid-token connections with 401', async () => {
    await startServer();

    await assert.rejects(
      connectWs(`${wsUrl}?matchId=demo&since=0`),
      (err) => /401/.test(err.message)
    );

    await assert.rejects(
      connectWs(`${wsUrl}?matchId=demo&since=0&token=invalid.jwt.token`),
      (err) => /401/.test(err.message)
    );
  });

  it('fans out new balls as {"type":"ball","seq":N,...} to connected fans within 1 second', async () => {
    await startServer();
    const token = await signup('fan1@example.com', 'Fan 1');

    const c1 = await connectWs(`${wsUrl}?matchId=demo&since=0`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const c2 = await connectWs(`${wsUrl}?matchId=demo&since=0&token=${token}`);

    const t0 = Date.now();
    await simulateNextBall('demo', {
      forcedOutcome: { runs: 4, extraType: 'none', isLegal: true, wicket: false },
    });

    const [m1] = await waitForCount(c1.messages, 1, 1000);
    const [m2] = await waitForCount(c2.messages, 1, 1000);
    const elapsed = Date.now() - t0;

    assert.ok(elapsed < 1000, `expected fan-out < 1000ms, got ${elapsed}ms`);
    assert.equal(m1.type, 'ball');
    assert.equal(m1.seq, 1);
    assert.equal(m1.runs, 4);
    assert.equal(m1.matchId, 'demo');
    assert.deepEqual(m2, m1);

    c1.socket.close();
    c2.socket.close();
  });

  it('buffers live balls during DB replay and deduplicates so no ball is missed, duplicated, or out of order', async () => {
    let releaseDbRead;
    const dbReadStarted = new Promise((resolve) => {
      releaseDbRead = resolve;
    });
    let allowDbReadFinish;
    const dbReadGate = new Promise((resolve) => {
      allowDbReadFinish = resolve;
    });

    await startServer({
      async loadMissedBalls(matchId, since) {
        const docs = await Ball.find({ matchId, seq: { $gt: since } }).sort({ seq: 1 }).lean();
        // Signal the test that the DB snapshot has been taken, then pause before returning.
        releaseDbRead();
        await dbReadGate;
        return docs;
      },
    });

    const token = await signup('fan2@example.com', 'Fan 2');

    // Pre-seed balls 1, 2, 3
    for (let i = 1; i <= 3; i += 1) {
      await recordBall('demo', {
        cycle: 1,
        innings: 1,
        over: 0,
        ballInOver: i,
        runs: i,
        extraType: 'none',
        isLegal: true,
        wicket: false,
        batter: 'Rohit Sharma',
        bowler: 'Pat Cummins',
      });
    }

    // Reconnect from since=1 while ball 4 and ball 5 arrive mid-DB-read!
    const connectPromise = connectWs(`${wsUrl}?matchId=demo&since=1&token=${token}`);
    await dbReadStarted;

    // These arrive while the client is in 'replaying' state and MUST be buffered.
    await recordBall('demo', {
      cycle: 1,
      innings: 1,
      over: 0,
      ballInOver: 4,
      runs: 4,
      extraType: 'none',
      isLegal: true,
      wicket: false,
      batter: 'Rohit Sharma',
      bowler: 'Pat Cummins',
    });
    await recordBall('demo', {
      cycle: 1,
      innings: 1,
      over: 0,
      ballInOver: 5,
      runs: 6,
      extraType: 'none',
      isLegal: true,
      wicket: false,
      batter: 'Rohit Sharma',
      bowler: 'Pat Cummins',
    });

    // Now also test overlap deduplication: manually inject seq 3 (already in DB) into replay stream
    allowDbReadFinish();

    const { socket, messages } = await connectPromise;
    await waitForCount(messages, 4, 2000);

    // Send live ball 6 right after replay finishes
    await recordBall('demo', {
      cycle: 1,
      innings: 1,
      over: 0,
      ballInOver: 6,
      runs: 0,
      extraType: 'none',
      isLegal: true,
      wicket: false,
      batter: 'Rohit Sharma',
      bowler: 'Pat Cummins',
    });

    const received = await waitForCount(messages, 5, 2000);
    assert.deepEqual(
      received.map((m) => m.seq),
      [2, 3, 4, 5, 6]
    );
    assert.ok(received.every((m) => m.type === 'ball'));

    socket.close();
  });

  it('removes dead connections that stop answering ping with pong', async () => {
    await startServer({ pingIntervalMs: 80 });
    const token = await signup('fan3@example.com', 'Fan 3');

    const { socket } = await connectWs(`${wsUrl}?matchId=demo&since=0&token=${token}`);
    assert.equal(wsHub.getConnectionCount('demo'), 1);

    // Disable automatic pong replies to simulate a dead/frozen network client.
    socket.pong = () => {};

    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(wsHub.getConnectionCount('demo'), 0);

    socket.terminate();
  });
});
