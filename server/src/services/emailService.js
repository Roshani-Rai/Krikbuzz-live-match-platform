import nodemailer from 'nodemailer';
import { getSmtpConfig } from '../config.js';

let customEmailSender = null;

export function setCustomEmailSender(fn) {
  customEmailSender = typeof fn === 'function' ? fn : null;
}

export function resetCustomEmailSender() {
  customEmailSender = null;
}

export function isSmtpConfigured(config = getSmtpConfig()) {
  return Boolean(config.host && config.from);
}

/**
 * Sends a password reset email via SMTP.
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

  const transporter = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.port === 465,
    auth: config.user ? { user: config.user, pass: config.pass } : undefined,
  });

  await transporter.sendMail({
    from: config.from,
    to,
    subject: 'Reset your Krikbuzz Live password',
    text: [
      'We received a request to reset your Krikbuzz Live password.',
      '',
      `Reset your password using this link (expires in 15 minutes):`,
      resetUrl,
      '',
      'If you did not request this, you can safely ignore this email.',
    ].join('\n'),
    html: [
      '<p>We received a request to reset your Krikbuzz Live password.</p>',
      `<p><a href="${resetUrl}">Reset your password</a> (this link expires in 15 minutes).</p>`,
      '<p>If you did not request this, you can safely ignore this email.</p>',
    ].join('\n'),
  });

  return { sent: true, mode: 'smtp' };
}
