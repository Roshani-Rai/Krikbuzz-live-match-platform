import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { connectDB, disconnectDB } from '../src/db.js';
import { createApp } from '../src/app.js';
import { User } from '../src/models/User.js';
import {
  resetCustomGoogleVerifier,
  setCustomGoogleVerifier,
} from '../src/services/googleAuth.js';

let mongod;
let app;

before(async () => {
  process.env.JWT_SECRET = 'test-jwt-secret-for-google-auth';
  process.env.ADMIN_EMAIL = 'admin@krikbuzz.test';
  process.env.GOOGLE_CLIENT_ID = 'test-google-client-id.apps.googleusercontent.com';

  mongod = await MongoMemoryServer.create();
  await connectDB(mongod.getUri());
  await User.syncIndexes();

  app = createApp({ serveStatic: false });
});

after(async () => {
  await disconnectDB();
  if (mongod) await mongod.stop();
});

beforeEach(async () => {
  resetCustomGoogleVerifier();
  await User.deleteMany({});
});

afterEach(() => {
  resetCustomGoogleVerifier();
});

describe('Continue with Google (POST /api/auth/google)', () => {
  it('GET /api/config exposes only googleClientId (no secrets)', async () => {
    const res = await request(app).get('/api/config');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, {
      googleClientId: 'test-google-client-id.apps.googleusercontent.com',
    });
  });

  it('User model has a sparse unique index on googleId', async () => {
    const indexes = await User.collection.indexes();
    const googleIdx = indexes.find((idx) => idx.key && idx.key.googleId === 1);
    assert.ok(googleIdx, 'expected googleId index');
    assert.equal(googleIdx.unique, true);
    assert.equal(googleIdx.sparse, true);
  });

  it('returns 400 when credential is missing', async () => {
    const res = await request(app).post('/api/auth/google').send({});
    assert.equal(res.status, 400);
  });

  it('valid verified token creates a new user with random unusable password hash, and same token logs in existing user', async () => {
    setCustomGoogleVerifier(async (token, audience) => {
      assert.equal(token, 'valid-google-id-token');
      assert.equal(audience, 'test-google-client-id.apps.googleusercontent.com');
      return {
        sub: 'google-sub-123',
        email: 'Virat@Example.com',
        name: 'Virat Kohli',
        email_verified: true,
      };
    });

    // First sign-in creates user
    const first = await request(app)
      .post('/api/auth/google')
      .send({ credential: 'valid-google-id-token' });

    assert.equal(first.status, 200);
    assert.equal(typeof first.body.token, 'string');
    assert.equal(first.body.user.email, 'virat@example.com');
    assert.equal(first.body.user.name, 'Virat Kohli');
    assert.equal(first.body.user.role, 'fan');
    assert.equal(first.body.user.passwordHash, undefined);

    const saved = await User.findOne({ email: 'virat@example.com' }).select('+passwordHash');
    assert.equal(saved.googleId, 'google-sub-123');
    assert.match(saved.passwordHash, /^\$2[aby]\$/);

    // Random password hash must be unusable with normal login
    const badPassLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: 'virat@example.com', password: 'password123' });
    assert.equal(badPassLogin.status, 401);

    // Same token logs in the existing user without duplicating
    const second = await request(app)
      .post('/api/auth/google')
      .send({ credential: 'valid-google-id-token' });
    assert.equal(second.status, 200);
    assert.equal(second.body.user.id, first.body.user.id);
    assert.equal(await User.countDocuments({}), 1);
  });

  it('rejects invalid tokens and unverified emails with 401', async () => {
    setCustomGoogleVerifier(async () => {
      throw new Error('signature mismatch');
    });
    const invalidRes = await request(app)
      .post('/api/auth/google')
      .send({ credential: 'bad-token' });
    assert.equal(invalidRes.status, 401);

    setCustomGoogleVerifier(async () => ({
      sub: 'google-sub-unverified',
      email: 'admin@krikbuzz.test',
      name: 'Spoof Admin',
      email_verified: false,
    }));
    const unverifiedRes = await request(app)
      .post('/api/auth/google')
      .send({ credential: 'unverified-token' });
    assert.equal(unverifiedRes.status, 401);
    assert.equal(await User.countDocuments({}), 0);
  });

  it('links googleId to existing user, promotes verified ADMIN_EMAIL, and keeps normal login working', async () => {
    // Two normal email/password users with NO googleId (proves sparse index works!).
    const s1 = await request(app).post('/api/auth/signup').send({
      email: 'normal1@example.com',
      password: 'password123',
      name: 'Normal One',
    });
    assert.equal(s1.status, 201);

    const s2 = await request(app).post('/api/auth/signup').send({
      email: 'normal2@example.com',
      password: 'password123',
      name: 'Normal Two',
    });
    assert.equal(s2.status, 201);

    // Normal login still works unchanged.
    const normalLogin = await request(app).post('/api/auth/login').send({
      email: 'normal1@example.com',
      password: 'password123',
    });
    assert.equal(normalLogin.status, 200);
    assert.equal(typeof normalLogin.body.token, 'string');

    // Existing normal1 user links Google account.
    setCustomGoogleVerifier(async () => ({
      sub: 'google-sub-link-1',
      email: 'normal1@example.com',
      name: 'Normal One',
      email_verified: true,
    }));
    const linked = await request(app)
      .post('/api/auth/google')
      .send({ credential: 'link-token' });
    assert.equal(linked.status, 200);
    assert.equal(linked.body.user.id, s1.body.user.id);
    const linkedDoc = await User.findById(s1.body.user.id);
    assert.equal(linkedDoc.googleId, 'google-sub-link-1');

    // Verified ADMIN_EMAIL gets admin role.
    setCustomGoogleVerifier(async () => ({
      sub: 'google-sub-admin',
      email: 'admin@krikbuzz.test',
      name: 'Real Admin',
      email_verified: true,
    }));
    const adminLogin = await request(app)
      .post('/api/auth/google')
      .send({ credential: 'admin-token' });
    assert.equal(adminLogin.status, 200);
    assert.equal(adminLogin.body.user.role, 'admin');
  });
});
