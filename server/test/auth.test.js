import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { connectDB, disconnectDB } from '../src/db.js';
import { createApp } from '../src/app.js';
import { User } from '../src/models/User.js';

let mongod;
let app;

before(async () => {
  process.env.JWT_SECRET = 'test-jwt-secret-for-auth-tests';
  process.env.ADMIN_EMAIL = 'Admin@Krikbuzz.test';

  mongod = await MongoMemoryServer.create();
  await connectDB(mongod.getUri());
  await User.syncIndexes();

  app = createApp({ serveStatic: false });
});

after(async () => {
  await disconnectDB();
  if (mongod) {
    await mongod.stop();
  }
});

beforeEach(async () => {
  await User.deleteMany({});
});

describe('Auth & Health API', () => {
  it('GET /api/health returns {"status":"ok"}', async () => {
    const res = await request(app).get('/api/health');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { status: 'ok' });
  });

  it('POST /api/auth/signup creates a fan user, hashes password, and never returns hash', async () => {
    const res = await request(app).post('/api/auth/signup').send({
      email: 'Fan@Example.com',
      password: 'strongpassword',
      name: 'Rohit',
    });

    assert.equal(res.status, 201);
    assert.equal(typeof res.body.token, 'string');
    assert.ok(res.body.token.length > 0);
    assert.equal(res.body.user.email, 'fan@example.com');
    assert.equal(res.body.user.name, 'Rohit');
    assert.equal(res.body.user.role, 'fan');
    assert.equal(res.body.user.passwordHash, undefined);
    assert.equal(res.body.user.password, undefined);

    const saved = await User.findOne({ email: 'fan@example.com' }).select('+passwordHash');
    assert.ok(saved);
    assert.notEqual(saved.passwordHash, 'strongpassword');
    assert.match(saved.passwordHash, /^\$2[aby]\$/);
  });

  it('User model has a unique index on lowercase email', async () => {
    const indexes = await User.collection.indexes();
    const emailIndex = indexes.find((idx) => idx.key && idx.key.email === 1);
    assert.ok(emailIndex, 'expected an index on email');
    assert.equal(emailIndex.unique, true, 'expected email index to be unique');
  });

  it('POST /api/auth/signup returns 409 for duplicate email (case-insensitive)', async () => {
    const first = await request(app).post('/api/auth/signup').send({
      email: 'virat@example.com',
      password: 'password123',
      name: 'Virat',
    });
    assert.equal(first.status, 201);

    const dup = await request(app).post('/api/auth/signup').send({
      email: 'VIRAT@example.com',
      password: 'otherpassword',
      name: 'Virat Duplicate',
    });
    assert.equal(dup.status, 409);
  });

  it('POST /api/auth/signup returns 400 on bad input', async () => {
    const missing = await request(app).post('/api/auth/signup').send({
      email: 'bad@example.com',
    });
    assert.equal(missing.status, 400);

    const badEmail = await request(app).post('/api/auth/signup').send({
      email: 'not-an-email',
      password: 'password123',
      name: 'Bad Email',
    });
    assert.equal(badEmail.status, 400);

    const shortPassword = await request(app).post('/api/auth/signup').send({
      email: 'short@example.com',
      password: '123',
      name: 'Short Pass',
    });
    assert.equal(shortPassword.status, 400);
  });

  it('POST /api/auth/signup assigns admin role when email matches ADMIN_EMAIL', async () => {
    const res = await request(app).post('/api/auth/signup').send({
      email: 'admin@krikbuzz.test',
      password: 'adminpassword',
      name: 'Match Admin',
    });

    assert.equal(res.status, 201);
    assert.equal(res.body.user.role, 'admin');
  });

  it('POST /api/auth/login returns token and user for valid credentials', async () => {
    await request(app).post('/api/auth/signup').send({
      email: 'dhoni@example.com',
      password: 'correcthorse',
      name: 'MS Dhoni',
    });

    const res = await request(app).post('/api/auth/login').send({
      email: 'DHONI@example.com',
      password: 'correcthorse',
    });

    assert.equal(res.status, 200);
    assert.equal(typeof res.body.token, 'string');
    assert.equal(res.body.user.email, 'dhoni@example.com');
    assert.equal(res.body.user.passwordHash, undefined);
  });

  it('POST /api/auth/login returns 401 on wrong password or unknown email', async () => {
    await request(app).post('/api/auth/signup').send({
      email: 'bumrah@example.com',
      password: 'rightpassword',
      name: 'Jasprit',
    });

    const wrongPass = await request(app).post('/api/auth/login').send({
      email: 'bumrah@example.com',
      password: 'wrongpassword',
    });
    assert.equal(wrongPass.status, 401);

    const unknownEmail = await request(app).post('/api/auth/login').send({
      email: 'nobody@example.com',
      password: 'rightpassword',
    });
    assert.equal(unknownEmail.status, 401);
  });

  it('Protected and admin routes return 401 without valid token, 403 for fan, 200 for admin', async () => {
    const noToken = await request(app).get('/api/admin/check');
    assert.equal(noToken.status, 401);

    const badToken = await request(app)
      .get('/api/admin/check')
      .set('Authorization', 'Bearer not-a-real-jwt');
    assert.equal(badToken.status, 401);

    const fanRes = await request(app).post('/api/auth/signup').send({
      email: 'fan2@example.com',
      password: 'password123',
      name: 'Fan User',
    });
    const fanAdminAttempt = await request(app)
      .get('/api/admin/check')
      .set('Authorization', `Bearer ${fanRes.body.token}`);
    assert.equal(fanAdminAttempt.status, 403);

    const fanMe = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${fanRes.body.token}`);
    assert.equal(fanMe.status, 200);
    assert.equal(fanMe.body.user.role, 'fan');
    assert.equal(fanMe.body.user.passwordHash, undefined);

    const adminRes = await request(app).post('/api/auth/signup').send({
      email: 'admin@krikbuzz.test',
      password: 'adminpassword',
      name: 'Admin User',
    });
    const adminCheck = await request(app)
      .get('/api/admin/check')
      .set('Authorization', `Bearer ${adminRes.body.token}`);
    assert.equal(adminCheck.status, 200);
    assert.equal(adminCheck.body.status, 'ok');
    assert.equal(adminCheck.body.user.role, 'admin');
  });
});
