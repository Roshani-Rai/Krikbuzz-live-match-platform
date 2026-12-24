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
import { ensureDemoMatch } from '../src/services/simulator.js';
import { attachWebSocketHub } from '../src/ws/hub.js';
import { getJwtExpiresIn, getJwtSecret } from '../src/config.js';
import {
  SESSION_EXPIRED_MESSAGE,
  SILENCE_TIMEOUT_MS,
  createWsConnectionController,
  getReconnectDelayMs,
  restoreSessionState,
} from '../../client/src/utils/connectionManager.js';

function createFakeTimers() {
  let nextId = 1;
  const timers = new Map();
  return {
    timers,
    setTimer(fn, ms) {
      const id = nextId;
      nextId += 1;
      timers.set(id, { id, fn, ms });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    fireByMs(ms) {
      const matches = Array.from(timers.values()).filter((t) => t.ms === ms);
      for (const entry of matches) {
        if (timers.has(entry.id)) {
          timers.delete(entry.id);
          entry.fn();
        }
      }
    },
    fireNext() {
      const first = timers.values().next().value;
      if (!first) return null;
      timers.delete(first.id);
      first.fn();
      return first;
    },
  };
}

class FakeSocket {
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.closed = false;
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
  }
  triggerOpen() {
    this.readyState = 1;
    this.onopen?.();
  }
  triggerMessage(obj) {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }
  triggerClose() {
    this.readyState = 3;
    this.closed = true;
    this.onclose?.();
  }
  close() {
    this.readyState = 3;
    this.closed = true;
  }
}

describe('WebSocket heartbeat & persistent JWT config', () => {
  let mongod;
  let server;
  let wsHub;
  let app;
  let wsUrl;
  let prevSecret;
  let prevExpires;

  before(async () => {
    prevSecret = process.env.JWT_SECRET;
    prevExpires = process.env.JWT_EXPIRES_IN;
    process.env.JWT_SECRET = 'test-secret-for-heartbeat-and-session';
    delete process.env.JWT_EXPIRES_IN;

    mongod = await MongoMemoryServer.create();
    await connectDB(mongod.getUri());
    await Promise.all([User.syncIndexes(), Match.syncIndexes(), Ball.syncIndexes()]);
    app = createApp({ serveStatic: false });
  });

  after(async () => {
    if (wsHub) await wsHub.close();
    if (server) await new Promise((resolve) => server.close(resolve));
    await disconnectDB();
    if (mongod) await mongod.stop();

    if (prevSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevSecret;
    if (prevExpires === undefined) delete process.env.JWT_EXPIRES_IN;
    else process.env.JWT_EXPIRES_IN = prevExpires;
  });

  beforeEach(async () => {
    if (wsHub) {
      await wsHub.close();
      wsHub = null;
    }
    if (server) {
      await new Promise((resolve) => server.close(resolve));
      server = null;
    }
    await Promise.all([User.deleteMany({}), Match.deleteMany({}), Ball.deleteMany({})]);
    await ensureDemoMatch();
  });

  it('defaults JWT_EXPIRES_IN to 24h and throws when JWT_SECRET is missing', () => {
    delete process.env.JWT_EXPIRES_IN;
    assert.equal(getJwtExpiresIn(), '24h');
    process.env.JWT_EXPIRES_IN = '48h';
    assert.equal(getJwtExpiresIn(), '48h');
    delete process.env.JWT_EXPIRES_IN;

    const saved = process.env.JWT_SECRET;
    delete process.env.JWT_SECRET;
    try {
      assert.throws(() => getJwtSecret(), /JWT_SECRET/);
    } finally {
      process.env.JWT_SECRET = saved;
    }
  });

  it('sends {"type":"heartbeat"} messages regularly to connected clients', async () => {
    server = http.createServer(app);
    wsHub = attachWebSocketHub(server, { heartbeatIntervalMs: 60, pingIntervalMs: 60_000 });
    await wsHub.ready;
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    wsUrl = `ws://127.0.0.1:${port}/ws`;

    const signupRes = await request(app)
      .post('/api/auth/signup')
      .send({ name: 'Heartbeat Fan', email: 'hb@example.com', password: 'password123' })
      .expect(201);

    const heartbeats = [];
    const socket = new WebSocket(`${wsUrl}?matchId=demo&since=0&token=${signupRes.body.token}`);
    await new Promise((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    socket.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'heartbeat') {
        heartbeats.push(msg);
      }
    });

    await new Promise((resolve) => setTimeout(resolve, 210));
    socket.close();

    assert.ok(heartbeats.length >= 2, `Expected at least 2 heartbeats, got ${heartbeats.length}`);
    assert.deepEqual(heartbeats[0], { type: 'heartbeat' });
  });
});

describe('Connection controller & session persistence helpers', () => {
  it('computes exponential backoff as 1s, 2s, 4s, 8s, capped at 10s', () => {
    assert.equal(getReconnectDelayMs(1), 1000);
    assert.equal(getReconnectDelayMs(2), 2000);
    assert.equal(getReconnectDelayMs(3), 4000);
    assert.equal(getReconnectDelayMs(4), 8000);
    assert.equal(getReconnectDelayMs(5), 10000);
    assert.equal(getReconnectDelayMs(9), 10000);
  });

  it('keeps the session on network error/timeout/5xx and clears it only on 401', async () => {
    const cachedUser = { id: 'u1', email: 'fan@example.com', name: 'Fan', role: 'fan' };

    const offlineRes = await restoreSessionState({
      token: 'valid-jwt',
      cachedUser,
      fetchMe: async () => {
        const err = new Error('Network error');
        err.status = 0;
        throw err;
      },
    });
    assert.equal(offlineRes.status, 'offline-authenticated');
    assert.equal(offlineRes.clearAuth, false);
    assert.deepEqual(offlineRes.user, cachedUser);

    const server500Res = await restoreSessionState({
      token: 'valid-jwt',
      cachedUser,
      fetchMe: async () => {
        const err = new Error('Server error');
        err.status = 502;
        throw err;
      },
    });
    assert.equal(server500Res.status, 'offline-authenticated');
    assert.equal(server500Res.clearAuth, false);

    const expiredRes = await restoreSessionState({
      token: 'expired-jwt',
      cachedUser,
      fetchMe: async () => {
        const err = new Error('Unauthorized');
        err.status = 401;
        throw err;
      },
    });
    assert.equal(expiredRes.status, 'expired');
    assert.equal(expiredRes.clearAuth, true);
    assert.equal(expiredRes.user, null);
  });

  it('treats 12 seconds of silence as a dead connection and reconnects with the latest since', () => {
    const fakeTimers = createFakeTimers();
    const sockets = [];
    const forwarded = [];
    const statuses = [];
    let lastSeq = 0;
    let refetched = 0;

    const controller = createWsConnectionController({
      createSocket: (url) => {
        const s = new FakeSocket(url);
        sockets.push(s);
        return s;
      },
      getUrl: () => `ws://test/ws?matchId=demo&since=${lastSeq}`,
      onStatusChange: (status) => statuses.push(status),
      onMessage: (msg) => {
        forwarded.push(msg);
        if (msg.type === 'ball' && msg.seq > lastSeq) lastSeq = msg.seq;
      },
      onReconnectSuccess: () => {
        refetched += 1;
      },
      setTimer: fakeTimers.setTimer,
      clearTimer: fakeTimers.clearTimer,
    });

    controller.connect({ resetBackoff: true });
    assert.equal(sockets.length, 1);
    sockets[0].triggerOpen();
    sockets[0].triggerMessage({ type: 'heartbeat' });
    sockets[0].triggerMessage({ type: 'ball', seq: 7 });

    // Heartbeat must NOT be forwarded as a ball.
    assert.equal(forwarded.length, 1);
    assert.equal(lastSeq, 7);

    // Fire the 12s silence watchdog -> closes dead socket and schedules 1s reconnect.
    assert.equal(SILENCE_TIMEOUT_MS, 12_000);
    fakeTimers.fireByMs(SILENCE_TIMEOUT_MS);
    assert.equal(sockets[0].closed, true);
    assert.equal(statuses.at(-1), 'reconnecting');

    // Fire the 1s backoff timer -> opens new socket with since=7!
    fakeTimers.fireByMs(1000);
    assert.equal(sockets.length, 2);
    assert.equal(sockets[1].url, 'ws://test/ws?matchId=demo&since=7');

    sockets[1].triggerOpen();
    assert.equal(refetched, 1);
    controller.stop();
  });

  it('keeps at most one active socket and one timer across 5 quick reconnects', () => {
    const fakeTimers = createFakeTimers();
    const sockets = [];

    const controller = createWsConnectionController({
      createSocket: (url) => {
        const s = new FakeSocket(url);
        sockets.push(s);
        return s;
      },
      getUrl: () => 'ws://test/ws?matchId=demo&since=0',
      setTimer: fakeTimers.setTimer,
      clearTimer: fakeTimers.clearTimer,
    });

    controller.connect({ resetBackoff: true });
    for (let i = 0; i < 5; i += 1) {
      controller.handleOffline();
      controller.handleOnline();
      controller.handleVisibilityChange(false);
    }

    const openCount = sockets.filter((s) => !s.closed).length;
    assert.equal(openCount, 1, `Expected exactly 1 active socket, found ${openCount}`);
    assert.ok(fakeTimers.timers.size <= 1, `Expected at most 1 timer, found ${fakeTimers.timers.size}`);
    controller.stop();
  });

  it('logs out once without looping when a pre-open close confirms a 401 session expiry', async () => {
    const fakeTimers = createFakeTimers();
    const sockets = [];
    const expiredMessages = [];

    const controller = createWsConnectionController({
      createSocket: (url) => {
        const s = new FakeSocket(url);
        sockets.push(s);
        return s;
      },
      getUrl: () => 'ws://test/ws?matchId=demo&since=0',
      verifySession: async () => {
        const err = new Error('Unauthorized');
        err.status = 401;
        throw err;
      },
      onSessionExpired: (msg) => expiredMessages.push(msg),
      setTimer: fakeTimers.setTimer,
      clearTimer: fakeTimers.clearTimer,
    });

    controller.connect({ resetBackoff: true });
    sockets[0].triggerClose();
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.deepEqual(expiredMessages, [SESSION_EXPIRED_MESSAGE]);
    assert.equal(controller.getState().stopped, true);
    assert.equal(fakeTimers.timers.size, 0, 'Must not schedule retry after confirmed 401');
  });
});
