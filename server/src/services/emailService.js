import nodemailer from 'nodemailer';
import { getSmtpConfig } from '../config.js';

export const SMTP_TIMEOUT_MS = 10_000;

let customEmailSender = null;
let transporterFactory = (options) => nodemailer.createTransport(options);

export function setCustomEmailSender(fn) {
  customEmailSender = typeof fn === 'function' ? fn : null;
}

export function resetCustomEmailSender() {
  customEmailSender = null;
}

export function setTransporterFactory(fn) {
  transporterFactory =
    typeof fn === 'function' ? fn : (options) => nodemailer.createTransport(options);
}

export function resetTransporterFactory() {
  transporterFactory = (options) => nodemailer.createTransport(options);
}

export function isSmtpConfigured(config = getSmtpConfig()) {
  return Boolean(config.host && config.from);
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function extractTokenFromUrl(resetUrl) {
  try {
    return new URL(resetUrl).searchParams.get('token') || '';
  } catch {
    return '';
  }
}

export function sanitizeEmailErrorMessage(message, { password = '', resetUrl = '' } = {}) {
  let text = String(message || 'Unknown email error');
  const secrets = [];

  if (password) {
    secrets.push(password);
    secrets.push(password.trim());
  }
  if (resetUrl) {
    secrets.push(resetUrl);
    secrets.push(encodeURIComponent(resetUrl));
    const token = extractTokenFromUrl(resetUrl);
    if (token) {
      secrets.push(token);
      secrets.push(encodeURIComponent(token));
    }
  }

  for (const secret of secrets) {
    if (secret) {
      text = text.split(secret).join('[redacted]');
    }
  }

  return text;
}

/**
 * Sends a password reset email via SMTP (Brevo relay on port 2525 by default for Render free).
 * Always sets secure: false, uses EMAIL_FROM as the sender, and enforces 10s timeouts.
 * If SMTP is not configured, logs the reset link only outside production.
 */
export async function sendPasswordResetEmail({ to, resetUrl }) {
  if (customEmailSender) {
    return customEmailSender({ to, resetUrl });
  }

  const config = getSmtpConfig();
  if (!isSmtpConfigured(config)) {
    if (process.env.NODE_ENV !== 'production') {
      console.log(`[password-reset] SMTP not configured. Reset link for ${to}: ${resetUrl}`);
    } else {
      console.warn('[password-reset] SMTP is not configured; reset email was not sent.');
    }
    return { sent: false, mode: 'console' };
  }

  const transporter = transporterFactory({
    host: config.host,
    port: config.port,
    secure: false,
    connectionTimeout: SMTP_TIMEOUT_MS,
    greetingTimeout: SMTP_TIMEOUT_MS,
    socketTimeout: SMTP_TIMEOUT_MS,
    auth: config.user ? { user: config.user, pass: config.pass } : undefined,
  });

  const safeResetHref = escapeHtml(resetUrl);
  try {
    await transporter.sendMail({
      from: config.from,
      to,
      subject: 'Reset your Krikbuzz Live password',
      text: [
        'We received a request to reset your Krikbuzz Live password.',
        '',
        'Reset your password using this link (expires in 15 minutes):',
        resetUrl,
        '',
        'If you did not request this, you can safely ignore this email.',
      ].join('\n'),
      html: [
        '<p>We received a request to reset your Krikbuzz Live password.</p>',
        `<p><a href="${safeResetHref}">Reset your password</a> (this link expires in 15 minutes).</p>`,
        '<p>If you did not request this, you can safely ignore this email.</p>',
      ].join('\n'),
    });
  } catch (err) {
    const safeMessage = sanitizeEmailErrorMessage(err?.message || 'SMTP error', {
      password: process.env.SMTP_PASS || config.pass,
      resetUrl,
    });
    const codePart = err?.code ? ` [${err.code}]` : '';
    const statusPart = err?.responseCode ? ` (SMTP ${err.responseCode})` : '';
    console.error(`[password-reset] SMTP send failed${codePart}${statusPart}: ${safeMessage}`);

    const wrapped = new Error(`SMTP send failed${codePart}${statusPart}: ${safeMessage}`);
    if (err?.code) wrapped.code = err.code;
    if (err?.responseCode) wrapped.responseCode = err.responseCode;
    wrapped.logged = true;
    throw wrapped;
  }

  return { sent: true, mode: 'smtp' };
}
