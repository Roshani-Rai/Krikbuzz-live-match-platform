import { Router } from 'express';
import crypto from 'node:crypto';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import { User, toPublicUser } from '../models/User.js';
import { getAdminEmail, getJwtExpiresIn, getJwtSecret } from '../config.js';
import { requireAuth } from '../middleware/auth.js';
import { verifyGoogleCredential } from '../services/googleAuth.js';
import {
  FORGOT_PASSWORD_MESSAGE,
  getPasswordResetRateLimiters,
  hashResetToken,
  requestPasswordReset,
  resetPasswordWithToken,
} from '../services/passwordResetService.js';

const router = Router();
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SALT_ROUNDS = 10;

function signToken(user) {
  return jwt.sign({ sub: user._id.toString(), role: user.role }, getJwtSecret(), {
    expiresIn: getJwtExpiresIn(),
  });
}

function normalizeEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

router.post('/signup', async (req, res, next) => {
  try {
    const { email, password, name } = req.body || {};

    if (typeof email !== 'string' || typeof password !== 'string' || typeof name !== 'string') {
      return res.status(400).json({ error: 'email, password, and name are required strings' });
    }

    const cleanEmail = normalizeEmail(email);
    const cleanName = name.trim();

    if (!EMAIL_REGEX.test(cleanEmail)) {
      return res.status(400).json({ error: 'Please enter a valid email address' });
    }
    if (cleanName.length < 1 || cleanName.length > 100) {
      return res.status(400).json({ error: 'Name must be between 1 and 100 characters' });
    }
    if (password.length < 6 || password.length > 128) {
      return res.status(400).json({ error: 'Password must be between 6 and 128 characters' });
    }

    const existing = await User.findOne({ email: cleanEmail });
    if (existing) {
      return res.status(409).json({ error: 'An account with this email already exists' });
    }

    const adminEmail = getAdminEmail();
    const role = adminEmail && cleanEmail === adminEmail ? 'admin' : 'fan';
    const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);

    const user = await User.create({
      email: cleanEmail,
      passwordHash,
      name: cleanName,
      role,
    });

    const token = signToken(user);
    return res.status(201).json({ token, user: toPublicUser(user) });
  } catch (err) {
    if (err && err.code === 11000) {
      return res.status(409).json({ error: 'An account with this email already exists' });
    }
    return next(err);
  }
});

router.post('/login', async (req, res, next) => {
  try {
    const { email, password } = req.body || {};

    if (typeof email !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ error: 'email and password are required strings' });
    }

    const cleanEmail = normalizeEmail(email);
    if (!EMAIL_REGEX.test(cleanEmail) || password.length === 0) {
      return res.status(400).json({ error: 'Please provide a valid email and password' });
    }

    const user = await User.findOne({ email: cleanEmail }).select('+passwordHash');
    if (!user) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const matches = await bcrypt.compare(password, user.passwordHash);
    if (!matches) {
      return res.status(401).json({ error: 'Invalid email or password' });
    }

    const token = signToken(user);
    return res.status(200).json({ token, user: toPublicUser(user) });
  } catch (err) {
    return next(err);
  }
});

router.post('/google', async (req, res, next) => {
  try {
    const { credential } = req.body || {};
    if (typeof credential !== 'string' || !credential.trim()) {
      return res.status(400).json({ error: 'Google credential is required' });
    }

    const googleUser = await verifyGoogleCredential(credential.trim());
    const adminEmail = getAdminEmail();
    const shouldBeAdmin = Boolean(adminEmail && googleUser.email === adminEmail);

    let user = await User.findOne({ email: googleUser.email });
    if (!user) {
      // Generate a random unusable password hash for Google-only accounts.
      const randomPassword = crypto.randomBytes(32).toString('hex');
      const passwordHash = await bcrypt.hash(randomPassword, SALT_ROUNDS);

      user = await User.create({
        email: googleUser.email,
        passwordHash,
        name: googleUser.name,
        googleId: googleUser.googleId,
        role: shouldBeAdmin ? 'admin' : 'fan',
      });
    } else {
      let dirty = false;
      if (!user.googleId) {
        user.googleId = googleUser.googleId;
        dirty = true;
      } else if (user.googleId !== googleUser.googleId) {
        return res.status(401).json({ error: 'Google account mismatch for this email.' });
      }
      if (shouldBeAdmin && user.role !== 'admin') {
        user.role = 'admin';
        dirty = true;
      }
      if (dirty) {
        await user.save();
      }
    }

    const token = signToken(user);
    return res.status(200).json({ token, user: toPublicUser(user) });
  } catch (err) {
    if (err && err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    if (err && err.code === 11000) {
      return res.status(409).json({ error: 'This Google account is already linked to another user.' });
    }
    return next(err);
  }
});

router.get('/me', requireAuth, (req, res) => {
  return res.status(200).json({ user: req.user });
});

function getClientIp(req) {
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function sendRateLimitResponse(res, retryAfterMs) {
  const retryAfterSeconds = Math.max(1, Math.ceil((retryAfterMs || 1000) / 1000));
  res.set('Retry-After', String(retryAfterSeconds));
  return res
    .status(429)
    .json({ error: 'Too many password reset requests. Please try again later.' });
}

router.post('/forgot-password', async (req, res, next) => {
  try {
    const limiters = getPasswordResetRateLimiters();
    const ipCheck = await limiters.forgotIp.check(getClientIp(req));
    if (!ipCheck.allowed) {
      return sendRateLimitResponse(res, ipCheck.retryAfterMs);
    }

    const { email } = req.body || {};
    if (typeof email !== 'string') {
      return res.status(400).json({ error: 'Please enter a valid email address' });
    }

    const cleanEmail = normalizeEmail(email);
    if (!EMAIL_REGEX.test(cleanEmail)) {
      return res.status(400).json({ error: 'Please enter a valid email address' });
    }

    const emailCheck = await limiters.forgotEmail.check(cleanEmail);
    if (!emailCheck.allowed) {
      return sendRateLimitResponse(res, emailCheck.retryAfterMs);
    }

    await requestPasswordReset({ email: cleanEmail });
    return res.status(200).json({ message: FORGOT_PASSWORD_MESSAGE });
  } catch (err) {
    return next(err);
  }
});

router.post('/reset-password', async (req, res, next) => {
  try {
    const limiters = getPasswordResetRateLimiters();
    const ipCheck = await limiters.resetIp.check(getClientIp(req));
    if (!ipCheck.allowed) {
      return sendRateLimitResponse(res, ipCheck.retryAfterMs);
    }

    const { token, password } = req.body || {};
    if (typeof token === 'string' && token.trim()) {
      const tokenCheck = await limiters.resetToken.check(hashResetToken(token.trim()));
      if (!tokenCheck.allowed) {
        return sendRateLimitResponse(res, tokenCheck.retryAfterMs);
      }
    }

    const result = await resetPasswordWithToken({ token, password });
    return res.status(200).json(result);
  } catch (err) {
    if (err && err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    return next(err);
  }
});

export default router;
