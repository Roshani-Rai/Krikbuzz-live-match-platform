import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { connectDB, disconnectDB } from '../server/src/db.js';
import { createApp } from '../server/src/app.js';
import { User } from '../server/src/models/User.js';
import { Match } from '../server/src/models/Match.js';
import { Ball } from '../server/src/models/Ball.js';
import { attachWebSocketHub } from '../server/src/ws/hub.js';
import { ensureDemoMatch, simulateNextBall } from '../server/src/services/simulator.js';

const requireFromServer = createRequire(new URL('../server/package.json', import.meta.url));
const WebSocket = requireFromServer('ws');
const supertest = requireFromServer('supertest');
const { MongoMemoryServer } = requireFromServer('mongodb-memory-server');

const CLIENT_COUNT = 50;
const LIVE_BALLS = 5;
const MISSED_BALLS = 5;
const MAX_LATENCY_MS = 1000;

function openClient(url, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const received = new Map(); // seq -> { msg, receivedAt }
    const orderedSeqs = [];

    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'ball') {
        orderedSeqs.push(msg.seq);
        if (!received.has(msg.seq)) {
          received.set(msg.seq, { msg, receivedAt: performance.now() });
        }
      }
    });

    ws.once('open', () => resolve({ ws, received, orderedSeqs }));
    ws.once('error', reject);
  });
}

function waitUntil(predicate, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    function check() {
      if (predicate()) return resolve();
      if (performance.now() - start > timeoutMs) {
        return reject(new Error(`Timed out waiting for: ${label}`));
      }
      setTimeout(check, 5);
    }
    check();
  });
}

async function run() {
  process.env.JWT_SECRET = 'load-test-jwt-secret';
  process.env.ADMIN_EMAIL = 'admin@krikbuzz.test';

  const mongod = await MongoMemoryServer.create();
  let wsHub;
  let server;
  const clients = [];

  try {
    await connectDB(mongod.getUri());
    await Promise.all([User.syncIndexes(), Match.syncIndexes(), Ball.syncIndexes()]);
    await ensureDemoMatch();

    const app = createApp({ serveStatic: false });
    server = http.createServer(app);
    wsHub = attachWebSocketHub(server);

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const wsUrl = `ws://127.0.0.1:${port}/ws?matchId=demo&since=0`;

    const signupRes = await supertest(app).post('/api/auth/signup').send({
      email: 'loadtest@krikbuzz.test',
      password: 'password123',
      name: 'Load Tester',
    });
    assert.equal(signupRes.status, 201, 'expected signup to succeed');
    const token = signupRes.body.token;

    // 1. Connect 50 WebSocket clients simultaneously.
    const opened = await Promise.all(
      Array.from({ length: CLIENT_COUNT }, () => openClient(wsUrl, token))
    );
    clients.push(...opened);
    assert.equal(wsHub.getConnectionCount('demo'), CLIENT_COUNT);
    console.log(`Connected ${CLIENT_COUNT} WebSocket clients.`);

    // 2. Bowl LIVE_BALLS balls and verify every single ball reaches all 50 clients within 1 second.
    let maxLatencyMs = 0;
    let totalLatencyMs = 0;
    let deliveryCount = 0;

    for (let i = 0; i < LIVE_BALLS; i += 1) {
      const sentAt = performance.now();
      const { ball } = await simulateNextBall('demo');

      await waitUntil(
        () => clients.every((c) => c.received.has(ball.seq)),
        MAX_LATENCY_MS,
        `ball seq=${ball.seq} to reach all ${CLIENT_COUNT} clients`
      );

      for (const client of clients) {
        const entry = client.received.get(ball.seq);
        const latency = entry.receivedAt - sentAt;
        assert.ok(
          latency <= MAX_LATENCY_MS,
          `seq=${ball.seq} latency ${latency.toFixed(1)}ms exceeded ${MAX_LATENCY_MS}ms`
        );
        maxLatencyMs = Math.max(maxLatencyMs, latency);
        totalLatencyMs += latency;
        deliveryCount += 1;
      }
    }

    const avgLatencyMs = totalLatencyMs / deliveryCount;
    console.log(
      `PASS fan-out: ${LIVE_BALLS} balls x ${CLIENT_COUNT} clients (${deliveryCount} deliveries), avg=${avgLatencyMs.toFixed(
        1
      )}ms, max=${maxLatencyMs.toFixed(1)}ms (limit ${MAX_LATENCY_MS}ms).`
    );

    // 3. Disconnect client #0 and remember its last seq.
    const droppedClient = clients[0];
    const lastSeqBeforeDrop = Math.max(...droppedClient.orderedSeqs);
    await new Promise((resolve) => {
      droppedClient.ws.once('close', resolve);
      droppedClient.ws.close();
    });
    await waitUntil(
      () => wsHub.getConnectionCount('demo') === CLIENT_COUNT - 1,
      2000,
      'dropped client removal'
    );

    // 4. Bowl MISSED_BALLS balls while client #0 is offline.
    const missedSeqs = [];
    for (let i = 0; i < MISSED_BALLS; i += 1) {
      const { ball } = await simulateNextBall('demo');
      missedSeqs.push(ball.seq);
      await waitUntil(
        () => clients.slice(1).every((c) => c.received.has(ball.seq)),
        MAX_LATENCY_MS,
        `ball seq=${ball.seq} to reach 49 live clients`
      );
    }

    // 5. Reconnect client #0 with since=lastSeqBeforeDrop and check it gets EXACTLY the missed balls in order.
    const reconnectUrl = `ws://127.0.0.1:${port}/ws?matchId=demo&since=${lastSeqBeforeDrop}`;
    const reconnected = await openClient(reconnectUrl, token);
    clients.push(reconnected);

    await waitUntil(
      () => reconnected.orderedSeqs.length >= MISSED_BALLS,
      2000,
      'reconnected client replay'
    );

    // Brief pause to confirm no duplicate or extra balls sneak through.
    await new Promise((resolve) => setTimeout(resolve, 100));

    assert.deepEqual(
      reconnected.orderedSeqs,
      missedSeqs,
      `expected exact replay ${JSON.stringify(missedSeqs)}, got ${JSON.stringify(
        reconnected.orderedSeqs
      )}`
    );

    console.log(
      `PASS replay: reconnected client from seq=${lastSeqBeforeDrop} and received exact missed balls ${JSON.stringify(
        reconnected.orderedSeqs
      )}.`
    );
  } finally {
    for (const c of clients) {
      if (c.ws.readyState === WebSocket.OPEN || c.ws.readyState === WebSocket.CONNECTING) {
        c.ws.terminate();
      }
    }
    if (wsHub) await wsHub.close();
    if (server) await new Promise((resolve) => server.close(resolve));
    await disconnectDB();
    await mongod.stop();
  }
}

run().catch((err) => {
  console.error('LOAD TEST FAILED:', err);
  process.exit(1);
});
