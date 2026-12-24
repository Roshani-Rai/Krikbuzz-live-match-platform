import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { connectDB, disconnectDB } from '../src/db.js';
import { createApp } from '../src/app.js';
import { User } from '../src/models/User.js';
import { Match } from '../src/models/Match.js';
import { PushSubscription } from '../src/models/PushSubscription.js';
import { WicketPushLog } from '../src/models/WicketPushLog.js';
import { ensureDemoMatch } from '../src/services/simulator.js';
import {
  initWebPush,
  resetCustomPushSender,
  resetTestPushRateLimiter,
  sendWicketNotifications,
  setCustomPushSender,
  validateVapidConfig,
} from '../src/services/pushService.js';

describe('Push end-to-end fixes (VAPID warning, public-key, /test, 410 vs 500)', () => {
  let mongod;
  let app;
  let prevPub;
  let prevPriv;
  let prevSub;

  const SUB_ALICE = {
    endpoint: 'https://push.example.com/sub/alice-test',
    keys: { p256dh: 'alice-p256dh', auth: 'alice-auth' },
  };
  const SUB_BOB = {
    endpoint: 'https://push.example.com/sub/bob-test',
    keys: { p256dh: 'bob-p256dh', auth: 'bob-auth' },
  };

  before(async () => {
    prevPub = process.env.VAPID_PUBLIC_KEY;
    prevPriv = process.env.VAPID_PRIVATE_KEY;
    prevSub = process.env.VAPID_SUBJECT;
    process.env.JWT_SECRET = 'test-jwt-secret-push-debug';

    mongod = await MongoMemoryServer.create();
    await connectDB(mongod.getUri());
    await Promise.all([
      User.syncIndexes(),
      Match.syncIndexes(),
      PushSubscription.syncIndexes(),
      WicketPushLog.syncIndexes(),
    ]);
    app = createApp({ serveStatic: false });
  });

  after(async () => {
    resetCustomPushSender();
    resetTestPushRateLimiter();
    await disconnectDB();
    if (mongod) await mongod.stop();

    if (prevPub === undefined) delete process.env.VAPID_PUBLIC_KEY;
    else process.env.VAPID_PUBLIC_KEY = prevPub;
    if (prevPriv === undefined) delete process.env.VAPID_PRIVATE_KEY;
    else process.env.VAPID_PRIVATE_KEY = prevPriv;
    if (prevSub === undefined) delete process.env.VAPID_SUBJECT;
    else process.env.VAPID_SUBJECT = prevSub;
  });

  beforeEach(async () => {
    resetCustomPushSender();
    resetTestPushRateLimiter();
    delete process.env.VAPID_PUBLIC_KEY;
    delete process.env.VAPID_PRIVATE_KEY;
    delete process.env.VAPID_SUBJECT;
    await Promise.all([
      User.deleteMany({}),
      Match.deleteMany({}),
      PushSubscription.deleteMany({}),
      WicketPushLog.deleteMany({}),
    ]);
    await ensureDemoMatch();
  });

  afterEach(() => {
    resetCustomPushSender();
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

  it('logs a clear startup warning when VAPID keys are missing or VAPID_SUBJECT is invalid', async () => {
    const warnings = [];
    const logger = {
      warn: (msg) => warnings.push(msg),
      log: () => {},
    };

    const missing = initWebPush({ logger });
    assert.equal(missing.configured, false);
    assert.ok(warnings.some((w) => /VAPID_PUBLIC_KEY/.test(w)));

    warnings.length = 0;
    process.env.VAPID_PUBLIC_KEY = 'fake-pub';
    process.env.VAPID_PRIVATE_KEY = 'fake-priv';
    process.env.VAPID_SUBJECT = 'admin@example.com'; // missing mailto: or https://

    const badSubject = validateVapidConfig();
    assert.equal(badSubject.valid, false);
    assert.match(badSubject.reason, /mailto:/i);

    const res = initWebPush({ logger });
    assert.equal(res.configured, false);
    assert.ok(warnings.some((w) => /VAPID_SUBJECT/.test(w)));

    const pubRes = await request(app).get('/api/push/public-key').expect(200);
    assert.equal(pubRes.body.enabled, false);
    assert.equal(pubRes.body.publicKey, '');
  });

  it('serves GET /api/push/public-key when VAPID variables are valid', async () => {
    process.env.VAPID_PUBLIC_KEY = 'test-public-key-value';
    process.env.VAPID_PRIVATE_KEY = 'test-private-key-value';
    process.env.VAPID_SUBJECT = 'mailto:admin@example.com';

    const res = await request(app).get('/api/push/public-key').expect(200);
    assert.equal(res.body.enabled, true);
    assert.equal(res.body.publicKey, 'test-public-key-value');
  });

  it('POST /api/push/test requires login, sends only to the current user, and rate limits to 1 per 30s', async () => {
    process.env.VAPID_PUBLIC_KEY = 'test-public-key-value';
    process.env.VAPID_PRIVATE_KEY = 'test-private-key-value';
    process.env.VAPID_SUBJECT = 'mailto:admin@example.com';

    await request(app).post('/api/push/test').expect(401);

    const aliceToken = await signup('alice-test@example.com', 'Alice');
    const bobToken = await signup('bob-test@example.com', 'Bob');

    await request(app)
      .post('/api/push/subscribe')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ matchId: 'demo', subscription: SUB_ALICE })
      .expect(201);

    await request(app)
      .post('/api/push/subscribe')
      .set('Authorization', `Bearer ${bobToken}`)
      .send({ matchId: 'demo', subscription: SUB_BOB })
      .expect(201);

    const sent = [];
    setCustomPushSender(async (sub, payload) => {
      sent.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) });
    });

    const first = await request(app)
      .post('/api/push/test')
      .set('Authorization', `Bearer ${aliceToken}`)
      .expect(200);
    assert.equal(first.body.sent, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].endpoint, SUB_ALICE.endpoint);
    assert.match(sent[0].payload.title, /Test Alert/i);

    const second = await request(app)
      .post('/api/push/test')
      .set('Authorization', `Bearer ${aliceToken}`)
      .expect(429);
    assert.ok(second.headers['retry-after']);
  });

  it('removes subscriptions on 410 but keeps them on transient 500 errors', async () => {
    const aliceToken = await signup('sub410@example.com', 'Sub410');
    const bobToken = await signup('sub500@example.com', 'Sub500');

    await request(app)
      .post('/api/push/subscribe')
      .set('Authorization', `Bearer ${aliceToken}`)
      .send({ matchId: 'demo', subscription: SUB_ALICE })
      .expect(201);
    await request(app)
      .post('/api/push/subscribe')
      .set('Authorization', `Bearer ${bobToken}`)
      .send({ matchId: 'demo', subscription: SUB_BOB })
      .expect(201);

    setCustomPushSender(async (sub) => {
      if (sub.endpoint === SUB_ALICE.endpoint) {
        const err = new Error('Gone');
        err.statusCode = 410;
        throw err;
      }
      const err = new Error('Temporary provider failure');
      err.statusCode = 500;
      throw err;
    });

    const result = await sendWicketNotifications(
      { matchId: 'demo', seq: 99, wicket: true, batter: 'Kohli' },
      { runs: 44, wickets: 2, overs: '2.0' }
    );
    assert.equal(result.removed, 1);
    assert.equal(result.failed, 2);

    const remaining = await PushSubscription.find({}).lean();
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].endpoint, SUB_BOB.endpoint);
  });
});
