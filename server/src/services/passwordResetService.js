import crypto from 'node:crypto';
import bcrypt from 'bcrypt';
import { User } from '../models/User.js';
import { PasswordReset } from '../models/PasswordReset.js';
import { getAppUrl } from '../config.js';
import { sendPasswordResetEmail } from './emailService.js';
import { createRateLimiter } from './chatService.js';

export const FORGOT_PASSWORD_MESSAGE = 'If that email exists, we sent a reset link';
export const RESET_TOKEN_TTL_MS = 15 * 60 * 1000;
export const RESET_PASSWORD_MIN_LENGTH = 8;
export const RESET_PASSWORD_MAX_LENGTH = 128;
export const AUTH_RESET_RATE_LIMIT_MAX = 5;
export const AUTH_RESET_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const SALT_ROUNDS = 10;

const localForgotIpLimiter = createRateLimiter({
  max: AUTH_RESET_RATE_LIMIT_MAX,
  windowMs: AUTH_RESET_RATE_LIMIT_WINDOW_MS,
});
const localForgotEmailLimiter = createRateLimiter({
  max: AUTH_RESET_RATE_LIMIT_MAX,
  windowMs: AUTH_RESET_RATE_LIMIT_WINDOW_MS,
});
const localResetIpLimiter = createRateLimiter({
  max: AUTH_RESET_RATE_LIMIT_MAX,
  windowMs: AUTH_RESET_RATE_LIMIT_WINDOW_MS,
});
const localResetTokenLimiter = createRateLimiter({
  max: AUTH_RESET_RATE_LIMIT_MAX,
  windowMs: AUTH_RESET_RATE_LIMIT_WINDOW_MS,
});

let activeLimiters = {
  forgotIp: localForgotIpLimiter,
  forgotEmail: localForgotEmailLimiter,
  resetIp: localResetIpLimiter,
  resetToken: localResetTokenLimiter,
};

export function setPasswordResetRateLimiters(overrides = {}) {
  activeLimiters = {
    forgotIp: overrides.forgotIp || localForgotIpLimiter,
    forgotEmail: overrides.forgotEmail || localForgotEmailLimiter,
    resetIp: overrides.resetIp || localResetIpLimiter,
    resetToken: overrides.resetToken || localResetTokenLimiter,
  };
}

export function resetPasswordResetRateLimiters() {
  localForgotIpLimiter.reset();
  localForgotEmailLimiter.reset();
  localResetIpLimiter.reset();
  localResetTokenLimiter.reset();
  activeLimiters = {
    forgotIp: localForgotIpLimiter,
    forgotEmail: localForgotEmailLimiter,
    resetIp: localResetIpLimiter,
    resetToken: localResetTokenLimiter,
  };
}

export function getPasswordResetRateLimiters() {
  return activeLimiters;
}

export function hashResetToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken)).digest('hex');
}

export function generateResetToken() {
  return crypto.randomBytes(32).toString('hex');
}

function makeHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function sanitizeLogMessage(message, rawToken, resetUrl) {
  let text = String(message || 'Unknown email error');
  const smtpPass = process.env.SMTP_PASS || '';
  const secrets = [
    smtpPass,
    smtpPass.trim(),
    resetUrl,
    resetUrl ? encodeURIComponent(resetUrl) : '',
    rawToken,
    rawToken ? encodeURIComponent(rawToken) : '',
  ].filter(Boolean);

  for (const secret of secrets) {
    text = text.split(secret).join('[redacted]');
  }
  return text;
}

/**
 * Generates a one-time reset token if the user exists, stores only its SHA-256 hash,
 * removes older tokens for that user, and dispatches the email in the background.
 */
export async function requestPasswordReset({
  email,
  appUrl = getAppUrl(),
  emailSender = sendPasswordResetEmail,
  now = () => Date.now(),
}) {
  const user = await User.findOne({ email }).select('_id email').lean();
  if (!user) {
    return { message: FORGOT_PASSWORD_MESSAGE };
  }

  const rawToken = generateResetToken();
  const tokenHash = hashResetToken(rawToken);
  const expiresAt = new Date(now() + RESET_TOKEN_TTL_MS);

  await PasswordReset.deleteMany({ userId: user._id });
  await PasswordReset.create({
    userId: user._id,
    tokenHash,
    expiresAt,
  });

  const baseUrl = String(appUrl || '').replace(/\/+$/, '');
  const resetUrl = `${baseUrl}/reset-password?token=${encodeURIComponent(rawToken)}`;

  // Fire-and-forget: never block or fail the HTTP response if email sending fails.
  setImmediate(() => {
    Promise.resolve()
      .then(() => emailSender({ to: user.email, resetUrl }))
      .catch((err) => {
        if (err?.logged) return;
        console.error(
          '[password-reset] Failed to send reset email:',
          sanitizeLogMessage(err?.message, rawToken, resetUrl)
        );
      });
  });

  return { message: FORGOT_PASSWORD_MESSAGE };
}

/**
 * Validates and consumes a one-time reset token, setting a new bcrypt password hash
 * (works for both normal and Google-only accounts).
 */
export async function resetPasswordWithToken({
  token,
  password,
  now = () => Date.now(),
}) {
  if (typeof token !== 'string' || !token.trim()) {
    throw makeHttpError(400, 'Reset token is required.');
  }
  if (typeof password !== 'string' || password.length < RESET_PASSWORD_MIN_LENGTH) {
    throw makeHttpError(400, `Password must be at least ${RESET_PASSWORD_MIN_LENGTH} characters.`);
  }
  if (password.length > RESET_PASSWORD_MAX_LENGTH) {
    throw makeHttpError(400, `Password must be at most ${RESET_PASSWORD_MAX_LENGTH} characters.`);
  }

  const tokenHash = hashResetToken(token.trim());
  const resetDoc = await PasswordReset.findOneAndDelete({ tokenHash }).lean();

  if (!resetDoc) {
    throw makeHttpError(400, 'This reset link is invalid or has already been used.');
  }
  if (new Date(resetDoc.expiresAt).getTime() <= now()) {
    throw makeHttpError(400, 'This reset link has expired. Please request a new one.');
  }

  const user = await User.findById(resetDoc.userId).select('+passwordHash');
  if (!user) {
    throw makeHttpError(400, 'This reset link is invalid or has expired.');
  }

  user.passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
  await user.save();
  await PasswordReset.deleteMany({ userId: user._id });

  return { message: 'Your password has been reset. You can now log in.' };
}
