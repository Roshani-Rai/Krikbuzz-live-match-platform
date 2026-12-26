import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import request from 'supertest';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { connectDB, disconnectDB } from '../src/db.js';
import { createApp } from '../src/app.js';
import { User } from '../src/models/User.js';
import { PasswordReset } from '../src/models/PasswordReset.js';
import {
  SMTP_TIMEOUT_MS,
  resetCustomEmailSender,
  resetTransporterFactory,
  sendPasswordResetEmail,
  setCustomEmailSender,
  setTransporterFactory,
} from '../src/services/emailService.js';
import {
  FORGOT_PASSWORD_MESSAGE,
  hashResetToken,
  resetPasswordResetRateLimiters,
} from '../src/services/passwordResetService.js';

function waitForBackgroundEmail() {
  return new Promise((resolve) => setTimeout(resolve, 60));
}

function extractToken(resetUrl) {
  const parsed = new URL(resetUrl);
  return parsed.searchParams.get('token');
}

describe('Forgot & Reset Password flow', () => {
  let mongod;
  let app;
  let prevJwtSecret;
  let prevAppUrl;
  let prevSmtpHost;
  let prevSmtpPort;
  let prevSmtpUser;
  let prevSmtpPass;
  let prevEmailFrom;
  let prevNodeEnv;

  before(async () => {
    prevJwtSecret = process.env.JWT_SECRET;
    prevAppUrl = process.env.APP_URL;
    prevSmtpHost = process.env.SMTP_HOST;
    prevSmtpPort = process.env.SMTP_PORT;
    prevSmtpUser = process.env.SMTP_USER;
    prevSmtpPass = process.env.SMTP_PASS;
    prevEmailFrom = process.env.EMAIL_FROM;
    prevNodeEnv = process.env.NODE_ENV;

    process.env.JWT_SECRET = 'test-secret-for-password-reset-tests';
    process.env.APP_URL = 'https://krikbuzz.test';
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_PORT;
    delete process.env.SMTP_USER;
    delete process.env.SMTP_PASS;
    delete process.env.EMAIL_FROM;

    mongod = await MongoMemoryServer.create();
    await connectDB(mongod.getUri());
    await Promise.all([User.syncIndexes(), PasswordReset.syncIndexes()]);
    app = createApp({ serveStatic: false });
  });

  after(async () => {
    resetCustomEmailSender();
    resetTransporterFactory();
    resetPasswordResetRateLimiters();
    await disconnectDB();
    if (mongod) await mongod.stop();

    if (prevJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevJwtSecret;
    if (prevAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = prevAppUrl;
    if (prevSmtpHost === undefined) delete process.env.SMTP_HOST;
    else process.env.SMTP_HOST = prevSmtpHost;
    if (prevSmtpPort === undefined) delete process.env.SMTP_PORT;
    else process.env.SMTP_PORT = prevSmtpPort;
    if (prevSmtpUser === undefined) delete process.env.SMTP_USER;
    else process.env.SMTP_USER = prevSmtpUser;
    if (prevSmtpPass === undefined) delete process.env.SMTP_PASS;
    else process.env.SMTP_PASS = prevSmtpPass;
    if (prevEmailFrom === undefined) delete process.env.EMAIL_FROM;
    else process.env.EMAIL_FROM = prevEmailFrom;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
  });

  beforeEach(async () => {
    await Promise.all([User.deleteMany({}), PasswordReset.deleteMany({})]);
    resetPasswordResetRateLimiters();
    resetCustomEmailSender();
    resetTransporterFactory();
  });

  afterEach(() => {
    resetCustomEmailSender();
    resetTransporterFactory();
  });

  it('defines a unique index on tokenHash and a TTL index on expiresAt', async () => {
    const indexes = await PasswordReset.collection.indexes();
    const tokenIdx = indexes.find((idx) => idx.key && idx.key.tokenHash === 1);
    const ttlIdx = indexes.find((idx) => idx.key && idx.key.expiresAt === 1);

    assert.ok(tokenIdx, 'Expected index on tokenHash');
    assert.equal(tokenIdx.unique, true, 'Expected tokenHash index to be unique');
    assert.ok(ttlIdx, 'Expected TTL index on expiresAt');
    assert.equal(ttlIdx.expireAfterSeconds, 0, 'Expected expireAfterSeconds to be 0');
  });

  it('returns the exact same 200 response for unknown and known emails and only stores hashed tokens', async () => {
    const sent = [];
    setCustomEmailSender(async (payload) => {
      sent.push(payload);
    });

    await request(app)
      .post('/api/auth/signup')
      .send({ name: 'Virat', email: 'virat@example.com', password: 'oldpassword123' })
      .expect(201);

    const unknownRes = await request(app)
      .post('/api/auth/forgot-password')
      .send({ email: 'missing@example.com' })
      .expect(200);

    const knownRes = await request(app)
      .post('/api/auth/forgot-password')
      .send({ email: 'VIRAT@example.com' })
      .expect(200);

    await waitForBackgroundEmail();

    assert.deepEqual(unknownRes.body, { message: FORGOT_PASSWORD_MESSAGE });
    assert.deepEqual(knownRes.body, { message: FORGOT_PASSWORD_MESSAGE });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, 'virat@example.com');
    assert.ok(sent[0].resetUrl.startsWith('https://krikbuzz.test/reset-password?token='));

    const rawToken = extractToken(sent[0].resetUrl);
    assert.ok(rawToken && rawToken.length === 64);

    const stored = await PasswordReset.find({}).lean();
    assert.equal(stored.length, 1);
    assert.notEqual(stored[0].tokenHash, rawToken, 'Raw token must never be stored in DB');
    assert.equal(stored[0].tokenHash, hashResetToken(rawToken));

    // Requesting a second reset replaces the older token.
    await request(app)
      .post('/api/auth/forgot-password')
      .send({ email: 'virat@example.com' })
      .expect(200);
    await waitForBackgroundEmail();

    const storedAfter = await PasswordReset.find({}).lean();
    assert.equal(storedAfter.length, 1);
    const secondToken = extractToken(sent[1].resetUrl);
    assert.equal(storedAfter[0].tokenHash, hashResetToken(secondToken));
    assert.notEqual(secondToken, rawToken);
  });

  it('does not fail the request or log the token when background email sending throws', async () => {
    let capturedUrl = '';
    const errors = [];
    const origError = console.error;
    console.error = (...args) => errors.push(args.join(' '));

    setCustomEmailSender(async ({ resetUrl }) => {
      capturedUrl = resetUrl;
      throw new Error(`SMTP failure echoing ${extractToken(resetUrl)}`);
    });

    try {
      await request(app)
        .post('/api/auth/signup')
        .send({ name: 'Rohit', email: 'rohit@example.com', password: 'password123' })
        .expect(201);

      const res = await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: 'rohit@example.com' })
        .expect(200);

      await waitForBackgroundEmail();

      assert.deepEqual(res.body, { message: FORGOT_PASSWORD_MESSAGE });
      const rawToken = extractToken(capturedUrl);
      assert.ok(rawToken);
      assert.ok(errors.length >= 1);
      for (const line of errors) {
        assert.equal(line.includes(rawToken), false, 'Error log must never contain the raw token');
      }
    } finally {
      console.error = origError;
    }
  });

  it('resets password with a valid token, rejects short passwords, prevents reuse, and allows login with the new password', async () => {
    const sent = [];
    setCustomEmailSender(async (payload) => {
      sent.push(payload);
    });

    await request(app)
      .post('/api/auth/signup')
      .send({ name: 'Smriti', email: 'smriti@example.com', password: 'oldpassword123' })
      .expect(201);

    await request(app)
      .post('/api/auth/forgot-password')
      .send({ email: 'smriti@example.com' })
      .expect(200);
    await waitForBackgroundEmail();

    const rawToken = extractToken(sent[0].resetUrl);

    // Reject passwords under 8 chars without consuming the token.
    await request(app)
      .post('/api/auth/reset-password')
      .send({ token: rawToken, password: 'short' })
      .expect(400);

    // Valid reset succeeds and does not return a session JWT.
    const resetRes = await request(app)
      .post('/api/auth/reset-password')
      .send({ token: rawToken, password: 'newstrongpassword' })
      .expect(200);
    assert.equal(resetRes.body.token, undefined);

    // Token cannot be reused.
    await request(app)
      .post('/api/auth/reset-password')
      .send({ token: rawToken, password: 'anotherpassword99' })
      .expect(400);

    // Old password fails; new password works.
    await request(app)
      .post('/api/auth/login')
      .send({ email: 'smriti@example.com', password: 'oldpassword123' })
      .expect(401);

    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ email: 'smriti@example.com', password: 'newstrongpassword' })
      .expect(200);
    assert.ok(loginRes.body.token);
    assert.equal(loginRes.body.user.email, 'smriti@example.com');
  });

  it('rejects an expired token with 400', async () => {
    const signupRes = await request(app)
      .post('/api/auth/signup')
      .send({ name: 'Jasprit', email: 'jasprit@example.com', password: 'oldpassword123' })
      .expect(201);

    const rawToken = crypto.randomBytes(32).toString('hex');
    await PasswordReset.create({
      userId: signupRes.body.user.id,
      tokenHash: hashResetToken(rawToken),
      expiresAt: new Date(Date.now() - 60_000),
    });

    await request(app)
      .post('/api/auth/reset-password')
      .send({ token: rawToken, password: 'newstrongpassword' })
      .expect(400);

    // Old password must remain intact after expired token rejection.
    await request(app)
      .post('/api/auth/login')
      .send({ email: 'jasprit@example.com', password: 'oldpassword123' })
      .expect(200);
  });

  it('allows Google-only accounts to set a usable password via reset', async () => {
    const sent = [];
    setCustomEmailSender(async (payload) => {
      sent.push(payload);
    });

    await User.create({
      email: 'googleonly@example.com',
      name: 'Google Fan',
      googleId: 'google-uid-reset-123',
      passwordHash: '$2b$10$unusablehashunusablehashunusablehashunusablehashunusa',
      role: 'fan',
    });

    await request(app)
      .post('/api/auth/forgot-password')
      .send({ email: 'googleonly@example.com' })
      .expect(200);
    await waitForBackgroundEmail();

    const rawToken = extractToken(sent[0].resetUrl);
    await request(app)
      .post('/api/auth/reset-password')
      .send({ token: rawToken, password: 'googleusernewpass' })
      .expect(200);

    const loginRes = await request(app)
      .post('/api/auth/login')
      .send({ email: 'googleonly@example.com', password: 'googleusernewpass' })
      .expect(200);
    assert.ok(loginRes.body.token);
    assert.equal(loginRes.body.user.email, 'googleonly@example.com');
  });

  it('rate limits forgot-password and reset-password to 5 requests per 15 minutes with 429', async () => {
    setCustomEmailSender(async () => {});

    for (let i = 0; i < 5; i += 1) {
      await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: `fan${i}@example.com` })
        .expect(200);
    }

    const forgotLimited = await request(app)
      .post('/api/auth/forgot-password')
      .send({ email: 'fan99@example.com' })
      .expect(429);
    assert.ok(forgotLimited.headers['retry-after']);

    for (let i = 0; i < 5; i += 1) {
      await request(app)
        .post('/api/auth/reset-password')
        .send({ token: `bad-token-${i}`, password: 'newstrongpassword' })
        .expect(400);
    }

    const resetLimited = await request(app)
      .post('/api/auth/reset-password')
      .send({ token: 'bad-token-6', password: 'newstrongpassword' })
      .expect(429);
    assert.ok(resetLimited.headers['retry-after']);
  });

  it('logs reset link to console only outside production when SMTP is not configured', async () => {
    const logs = [];
    const warns = [];
    const origLog = console.log;
    const origWarn = console.warn;
    console.log = (...args) => logs.push(args.join(' '));
    console.warn = (...args) => warns.push(args.join(' '));

    try {
      process.env.NODE_ENV = 'test';
      await sendPasswordResetEmail({
        to: 'dev@example.com',
        resetUrl: 'http://localhost:5000/reset-password?token=devtoken123',
      });
      assert.ok(logs.some((line) => line.includes('devtoken123')));

      logs.length = 0;
      process.env.NODE_ENV = 'production';
      await sendPasswordResetEmail({
        to: 'prod@example.com',
        resetUrl: 'https://krikbuzz.test/reset-password?token=prodsecret456',
      });
      assert.equal(logs.some((line) => line.includes('prodsecret456')), false);
      assert.equal(warns.some((line) => line.includes('prodsecret456')), false);
      assert.ok(warns.length >= 1);
    } finally {
      console.log = origLog;
      console.warn = origWarn;
      process.env.NODE_ENV = prevNodeEnv;
    }
  });

  it('sends password reset email via Nodemailer SMTP on port 2525 with secure:false, 10s timeouts, and EMAIL_FROM sender', async () => {
    const transports = [];
    const mails = [];
    setTransporterFactory((options) => {
      transports.push(options);
      return {
        sendMail: async (mail) => {
          mails.push(mail);
          return { messageId: '<smtp-test@brevo>' };
        },
      };
    });

    try {
      process.env.SMTP_HOST = 'smtp-relay.brevo.com';
      delete process.env.SMTP_PORT; // verify default is 2525
      process.env.SMTP_USER = '8a1234001@smtp-brevo.com';
      process.env.SMTP_PASS = 'xsmtpsib-super-secret-password';
      process.env.EMAIL_FROM = 'Krikbuzz Live <noreply@krikbuzz.test>';

      const resetUrl = 'https://krikbuzz.test/reset-password?token=validresettoken123';
      const result = await sendPasswordResetEmail({ to: 'fan@example.com', resetUrl });

      assert.deepEqual(result, { sent: true, mode: 'smtp' });
      assert.equal(transports.length, 1);
      assert.deepEqual(transports[0], {
        host: 'smtp-relay.brevo.com',
        port: 2525,
        secure: false,
        connectionTimeout: SMTP_TIMEOUT_MS,
        greetingTimeout: SMTP_TIMEOUT_MS,
        socketTimeout: SMTP_TIMEOUT_MS,
        auth: {
          user: '8a1234001@smtp-brevo.com',
          pass: 'xsmtpsib-super-secret-password',
        },
      });
      assert.equal(SMTP_TIMEOUT_MS, 10_000);

      assert.equal(mails.length, 1);
      assert.equal(mails[0].from, 'Krikbuzz Live <noreply@krikbuzz.test>');
      assert.notEqual(mails[0].from, process.env.SMTP_USER);
      assert.equal(mails[0].to, 'fan@example.com');
      assert.equal(mails[0].subject, 'Reset your Krikbuzz Live password');
      assert.ok(mails[0].text.includes(resetUrl));
      assert.ok(mails[0].html.includes(resetUrl));

      // Also verify explicit SMTP_PORT is respected while secure stays false.
      process.env.SMTP_PORT = '2525';
      await sendPasswordResetEmail({ to: 'fan2@example.com', resetUrl });
      assert.equal(transports[1].port, 2525);
      assert.equal(transports[1].secure, false);
    } finally {
      delete process.env.SMTP_HOST;
      delete process.env.SMTP_PORT;
      delete process.env.SMTP_USER;
      delete process.env.SMTP_PASS;
      delete process.env.EMAIL_FROM;
    }
  });

  it('logs SMTP errors without leaking SMTP_PASS, reset link, or token', async () => {
    const origError = console.error;
    const errors = [];
    console.error = (...args) => errors.push(args.join(' '));

    const smtpPass = 'xsmtpsib-do-not-log-this-pass';
    const rawToken = 'secrettokenthatmustnotbelogged';
    const resetUrl = `https://krikbuzz.test/reset-password?token=${rawToken}`;

    setTransporterFactory(() => ({
      sendMail: async () => {
        const err = new Error(
          `Auth failed for pass=${smtpPass} link=${resetUrl} token=${rawToken}`
        );
        err.code = 'EAUTH';
        err.responseCode = 535;
        throw err;
      },
    }));

    try {
      process.env.SMTP_HOST = 'smtp-relay.brevo.com';
      process.env.SMTP_PORT = '2525';
      process.env.SMTP_USER = '8a1234001@smtp-brevo.com';
      process.env.SMTP_PASS = smtpPass;
      process.env.EMAIL_FROM = 'noreply@krikbuzz.test';

      await assert.rejects(
        () => sendPasswordResetEmail({ to: 'fan@example.com', resetUrl }),
        (err) => {
          assert.equal(err.code, 'EAUTH');
          assert.equal(err.responseCode, 535);
          assert.equal(err.logged, true);
          assert.equal(err.message.includes(smtpPass), false);
          assert.equal(err.message.includes(resetUrl), false);
          assert.equal(err.message.includes(rawToken), false);
          return true;
        }
      );

      assert.equal(errors.length, 1);
      assert.equal(errors[0].includes(smtpPass), false, 'Log must not contain SMTP_PASS');
      assert.equal(errors[0].includes(resetUrl), false, 'Log must not contain resetUrl');
      assert.equal(errors[0].includes(rawToken), false, 'Log must not contain raw reset token');
      assert.ok(errors[0].includes('EAUTH'));
      assert.ok(errors[0].includes('535'));
    } finally {
      console.error = origError;
      delete process.env.SMTP_HOST;
      delete process.env.SMTP_PORT;
      delete process.env.SMTP_USER;
      delete process.env.SMTP_PASS;
      delete process.env.EMAIL_FROM;
    }
  });

  it('dispatches forgot-password reset link built from APP_URL through Nodemailer SMTP', async () => {
    const mails = [];
    setTransporterFactory(() => ({
      sendMail: async (mail) => {
        mails.push(mail);
        return { messageId: '<e2e-smtp@brevo>' };
      },
    }));

    try {
      process.env.SMTP_HOST = 'smtp-relay.brevo.com';
      process.env.SMTP_PORT = '2525';
      process.env.SMTP_USER = '8a1234001@smtp-brevo.com';
      process.env.SMTP_PASS = 'xsmtpsib-e2e-pass';
      process.env.EMAIL_FROM = 'noreply@krikbuzz.test';

      await request(app)
        .post('/api/auth/signup')
        .send({ name: 'SMTP Fan', email: 'smtp@example.com', password: 'oldpassword123' })
        .expect(201);

      await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: 'smtp@example.com' })
        .expect(200);
      await waitForBackgroundEmail();

      assert.equal(mails.length, 1);
      assert.equal(mails[0].from, 'noreply@krikbuzz.test');
      assert.ok(mails[0].text.includes('https://krikbuzz.test/reset-password?token='));
      assert.ok(mails[0].html.includes('https://krikbuzz.test/reset-password?token='));
    } finally {
      delete process.env.SMTP_HOST;
      delete process.env.SMTP_PORT;
      delete process.env.SMTP_USER;
      delete process.env.SMTP_PASS;
      delete process.env.EMAIL_FROM;
    }
  });
});
