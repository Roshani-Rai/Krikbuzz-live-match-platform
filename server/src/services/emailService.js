import { getEmailConfig } from '../config.js';

export const BREVO_API_URL = 'https://api.brevo.com/v3/smtp/email';

let customEmailSender = null;

export function setCustomEmailSender(fn) {
  customEmailSender = typeof fn === 'function' ? fn : null;
}

export function resetCustomEmailSender() {
  customEmailSender = null;
}

export function isEmailConfigured(config = getEmailConfig()) {
  return Boolean(config.apiKey && config.from);
}

function parseSender(rawFrom) {
  const value = String(rawFrom || '').trim();
  const match = value.match(/^([^<]+)<([^>]+)>$/);
  if (match) {
    const name = match[1].trim().replace(/^["']|["']$/g, '');
    const email = match[2].trim();
    return name ? { name, email } : { email };
  }
  return { email: value };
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

export function sanitizeEmailErrorMessage(message, { apiKey = '', resetUrl = '' } = {}) {
  let text = String(message || 'Unknown email error');
  const secrets = [];

  if (apiKey) secrets.push(apiKey);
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

async function formatBrevoErrorDetail(response, { apiKey, resetUrl }) {
  const rawBody = await response.text().catch(() => '');
  let detail = '';

  if (rawBody) {
    try {
      const parsed = JSON.parse(rawBody);
      const parts = [parsed?.code, parsed?.message].filter(Boolean);
      detail = parts.length > 0 ? parts.join(': ') : rawBody;
    } catch {
      detail = rawBody;
    }
  }

  const sanitized = sanitizeEmailErrorMessage(detail || response.statusText || 'Request failed', {
    apiKey,
    resetUrl,
  });

  return sanitized.length > 300 ? `${sanitized.slice(0, 300)}...` : sanitized;
}

/**
 * Sends a password reset email via Brevo's HTTPS transactional email API.
 * If BREVO_API_KEY or EMAIL_FROM is not configured, logs the reset link only outside production.
 */
export async function sendPasswordResetEmail({ to, resetUrl }) {
  if (customEmailSender) {
    return customEmailSender({ to, resetUrl });
  }

  const config = getEmailConfig();
  if (!isEmailConfigured(config)) {
    if (process.env.NODE_ENV !== 'production') {
      console.log(`[password-reset] Brevo email not configured. Reset link for ${to}: ${resetUrl}`);
    } else {
      console.warn('[password-reset] Brevo email is not configured; reset email was not sent.');
    }
    return { sent: false, mode: 'console' };
  }

  const safeResetHref = escapeHtml(resetUrl);
  const payload = {
    sender: parseSender(config.from),
    to: [{ email: to }],
    subject: 'Reset your Krikbuzz Live password',
    textContent: [
      'We received a request to reset your Krikbuzz Live password.',
      '',
      'Reset your password using this link (expires in 15 minutes):',
      resetUrl,
      '',
      'If you did not request this, you can safely ignore this email.',
    ].join('\n'),
    htmlContent: [
      '<p>We received a request to reset your Krikbuzz Live password.</p>',
      `<p><a href="${safeResetHref}">Reset your password</a> (this link expires in 15 minutes).</p>`,
      '<p>If you did not request this, you can safely ignore this email.</p>',
    ].join('\n'),
  };

  let response;
  try {
    response = await fetch(BREVO_API_URL, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'api-key': config.apiKey,
      },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    const safeMessage = sanitizeEmailErrorMessage(err?.message || 'Network error', {
      apiKey: config.apiKey,
      resetUrl,
    });
    console.error(`[password-reset] Brevo request failed: ${safeMessage}`);
    const wrapped = new Error(`Brevo request failed: ${safeMessage}`);
    wrapped.logged = true;
    throw wrapped;
  }

  if (!response.ok) {
    const detail = await formatBrevoErrorDetail(response, {
      apiKey: config.apiKey,
      resetUrl,
    });
    console.error(`[password-reset] Brevo API error (status ${response.status}): ${detail}`);
    const err = new Error(`Brevo API error (status ${response.status}): ${detail}`);
    err.status = response.status;
    err.logged = true;
    throw err;
  }

  return { sent: true, mode: 'brevo' };
}
