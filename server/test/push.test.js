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
  formatWicketNotification,
  resetCustomPushSender,
  sendWicketNotifications,
  setCustomPushSender,
} from '../src/services/pushService.js';

let mongod;
let app;

const SAMPLE_SUB_A = {
  endpoint: 'https://push.example.com/sub/alice-1',
  keys: { p256dh: 'alice-key-p256dh', auth: 'alice-auth' },
};
const SAMPLE_SUB_A_DEVICE2 = {
  endpoint: 'https://push.example.com/sub/alice-2',
  keys: { p256dh: 'alice-key-2', auth: 'alice-auth-2' },
};
const SAMPLE_SUB_EXPIRED = {
  endpoint: 'https://push.example.com/sub/expired-410',
  keys: { p256dh: 'exp-key', auth: 'exp-auth' },
};
const SAMPLE_SUB_GONE_404 = {
  endpoint: 'https://push.example.com/sub/missing-404',
  keys: { p256dh: 'gone-key', auth: 'gone-auth' },
};

before(async () => {
  process.env.JWT_SECRET = 'test-jwt-secret-for-push';
  process.env.ADMIN_EMAIL = 'admin@krikbuzz.test';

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
  await disconnectDB();
  if (mongod) await mongod.stop();
});

beforeEach(async () => {
  resetCustomPushSender();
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
  return { token: res.body.token, user: res.body.user };
}

describe('Wicket Web Push notifications', () => {
  it('requires login and supports subscribe + idempotent upsert + unsubscribe', async () => {
    const unauth = await request(app)
      .post('/api/push/subscribe')
      .send({ matchId: 'demo', subscription: SAMPLE_SUB_A });
    assert.equal(unauth.status, 401);

    const { token } = await signup('pushfan@example.com', 'Push Fan');

    // Invalid non-https endpoint rejected
    const bad = await request(app)
      .post('/api/push/subscribe')
      .set('Authorization', `Bearer ${token}`)
      .send({ matchId: 'demo', subscription: { ...SAMPLE_SUB_A, endpoint: 'http://bad' } });
    assert.equal(bad.status, 400);

    // Subscribe twice with same user & endpoint -> stays unique (1 row)
    const sub1 = await request(app)
      .post('/api/push/subscribe')
      .set('Authorization', `Bearer ${token}`)
      .send({ matchId: 'demo', subscription: SAMPLE_SUB_A });
    assert.equal(sub1.status, 201);

    const sub2 = await request(app)
      .post('/api/push/subscribe')
      .set('Authorization', `Bearer ${token}`)
      .send({ matchId: 'demo', subscription: SAMPLE_SUB_A });
    assert.equal(sub2.status, 201);

    assert.equal(await PushSubscription.countDocuments({}), 1);

    // Unsubscribe removes it
    const unsub = await request(app)
      .post('/api/push/unsubscribe')
      .set('Authorization', `Bearer ${token}`)
      .send({ endpoint: SAMPLE_SUB_A.endpoint });
    assert.equal(unsub.status, 200);
    assert.equal(unsub.body.removed, true);
    assert.equal(await PushSubscription.countDocuments({}), 0);
  });

  it('sends wicket notification once per user per wicket across concurrent instances and formats text from ball data', async () => {
    const alice = await signup('alice@example.com', 'Alice');

    // Register two devices for Alice to verify limit = 1 push per wicket per user.
    await request(app)
      .post('/api/push/subscribe')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ matchId: 'demo', subscription: SAMPLE_SUB_A });
    await request(app)
      .post('/api/push/subscribe')
      .set('Authorization', `Bearer ${alice.token}`)
      .send({ matchId: 'demo', subscription: SAMPLE_SUB_A_DEVICE2 });

    const sentPayloads = [];
    setCustomPushSender(async (sub, payload) => {
      sentPayloads.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) });
    });

    const wicketBall = {
      matchId: 'demo',
      seq: 7,
      wicket: true,
      batter: 'Rohit Sharma',
    };
    const score = { runs: 14, wickets: 1, overs: '1.1' };

    // Simulate two instances calling sendWicketNotifications simultaneously for the same wicket!
    await Promise.all([
      sendWicketNotifications(wicketBall, score),
      sendWicketNotifications(wicketBall, score),
    ]);

    assert.equal(sentPayloads.length, 1, 'must send strictly one push per wicket per user');
    assert.equal(
      sentPayloads[0].payload.body,
      formatWicketNotification(wicketBall, score).body
    );
    assert.equal(sentPayloads[0].payload.body, 'WICKET! Rohit Sharma out, 14/1 (1.1)');

    // Non-wicket ball does not trigger any send
    const nonWicket = await sendWicketNotifications(
      { matchId: 'demo', seq: 8, wicket: false, batter: 'Virat Kohli' },
      score
    );
    assert.equal(nonWicket.sent, 0);
  });

  it('automatically removes expired subscriptions returning 404 or 410', async () => {
    const user1 = await signup('exp1@example.com', 'Exp 1');
    const user2 = await signup('exp2@example.com', 'Exp 2');
    const user3 = await signup('ok@example.com', 'Ok User');

    await request(app)
      .post('/api/push/subscribe')
      .set('Authorization', `Bearer ${user1.token}`)
      .send({ matchId: 'demo', subscription: SAMPLE_SUB_EXPIRED });
    await request(app)
      .post('/api/push/subscribe')
      .set('Authorization', `Bearer ${user2.token}`)
      .send({ matchId: 'demo', subscription: SAMPLE_SUB_GONE_404 });
    await request(app)
      .post('/api/push/subscribe')
      .set('Authorization', `Bearer ${user3.token}`)
      .send({ matchId: 'demo', subscription: SAMPLE_SUB_A });

    setCustomPushSender(async (sub) => {
      if (sub.endpoint === SAMPLE_SUB_EXPIRED.endpoint) {
        const err = new Error('Gone');
        err.statusCode = 410;
        throw err;
      }
      if (sub.endpoint === SAMPLE_SUB_GONE_404.endpoint) {
        const err = new Error('Not Found');
        err.statusCode = 404;
        throw err;
      }
    });

    const result = await sendWicketNotifications(
      { matchId: 'demo', seq: 12, wicket: true, batter: 'Steve Smith' },
      { runs: 22, wickets: 2, overs: '1.5' }
    );

    assert.equal(result.sent, 1);
    assert.equal(result.removed, 2);

    const remaining = await PushSubscription.find({}).lean();
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].endpoint, SAMPLE_SUB_A.endpoint);
  });
});
