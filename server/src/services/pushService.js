import mongoose from 'mongoose';
import * as webpush from 'web-push';
import { getVapidConfig } from '../config.js';
import { Match } from '../models/Match.js';
import { PushSubscription } from '../models/PushSubscription.js';
import { WicketPushLog } from '../models/WicketPushLog.js';
import { createRateLimiter } from './chatService.js';

export const TEST_PUSH_RATE_LIMIT_MAX = 1;
export const TEST_PUSH_RATE_LIMIT_WINDOW_MS = 30_000;

let customPushSender = null;
const testPushRateLimiter = createRateLimiter({
  max: TEST_PUSH_RATE_LIMIT_MAX,
  windowMs: TEST_PUSH_RATE_LIMIT_WINDOW_MS,
});

export function setCustomPushSender(fn) {
  customPushSender = fn;
}

export function resetCustomPushSender() {
  customPushSender = null;
}

export function resetTestPushRateLimiter() {
  testPushRateLimiter.reset();
}

export function checkTestPushRateLimit(userId) {
  return testPushRateLimiter.check(String(userId));
}

function getEndpointHost(endpoint) {
  try {
    return new URL(endpoint).host;
  } catch {
    return 'invalid-endpoint';
  }
}

/**
 * Validates VAPID environment variables without ever returning or logging private keys.
 */
export function validateVapidConfig(config = getVapidConfig()) {
  const missing = [];
  if (!config.publicKey) missing.push('VAPID_PUBLIC_KEY');
  if (!config.privateKey) missing.push('VAPID_PRIVATE_KEY');
  if (!config.subject) missing.push('VAPID_SUBJECT');

  if (missing.length > 0) {
    return {
      valid: false,
      reason: `Missing ${missing.join(', ')}. Wicket push notifications are disabled.`,
    };
  }

  const validSubject =
    config.subject.startsWith('mailto:') || config.subject.startsWith('https://');
  if (!validSubject) {
    return {
      valid: false,
      reason: 'Invalid VAPID_SUBJECT: it must start with "mailto:" or "https://".',
    };
  }

  return { valid: true, reason: '' };
}

export function isPushConfigured() {
  return validateVapidConfig().valid;
}

/**
 * Validates and initializes web-push VAPID details at server startup.
 * Logs a clear warning if any variable is missing or invalid.
 */
export function initWebPush({ logger = console } = {}) {
  const config = getVapidConfig();
  const check = validateVapidConfig(config);
  if (!check.valid) {
    logger.warn(`[push] WARNING: ${check.reason}`);
    return { configured: false, reason: check.reason };
  }

  try {
    webpush.setVapidDetails(config.subject, config.publicKey, config.privateKey);
    logger.log('[push] Web Push VAPID details configured.');
    return { configured: true, reason: '' };
  } catch (err) {
    const reason = `Invalid VAPID keys (${err?.message || 'setVapidDetails failed'}).`;
    logger.warn(`[push] WARNING: ${reason}`);
    return { configured: false, reason };
  }
}

export function formatWicketNotification(ball, score) {
  const scoreText =
    score && typeof score.runs === 'number' && typeof score.wickets === 'number'
      ? `${score.runs}/${score.wickets}${score.overs ? ` (${score.overs})` : ''}`
      : 'score updated';

  return {
    title: 'Krikbuzz Live',
    body: `WICKET! ${ball.batter} out, ${scoreText}`,
    matchId: ball.matchId,
    seq: ball.seq,
    url: '/',
  };
}

function validateSubscription(subscription) {
  if (!subscription || typeof subscription !== 'object') {
    return 'subscription is required';
  }
  const { endpoint, keys } = subscription;
  if (typeof endpoint !== 'string' || !endpoint.startsWith('https://')) {
    return 'subscription.endpoint must be a valid https:// URL';
  }
  if (!keys || typeof keys.p256dh !== 'string' || !keys.p256dh.trim()) {
    return 'subscription.keys.p256dh is required';
  }
  if (typeof keys.auth !== 'string' || !keys.auth.trim()) {
    return 'subscription.keys.auth is required';
  }
  return null;
}

function makeHttpError(status, message, extra = {}) {
  const err = new Error(message);
  err.status = status;
  Object.assign(err, extra);
  return err;
}

export async function subscribePush({ userId, matchId, subscription }) {
  if (typeof matchId !== 'string' || !matchId.trim()) {
    throw makeHttpError(400, 'matchId is required');
  }
  const subError = validateSubscription(subscription);
  if (subError) {
    throw makeHttpError(400, subError);
  }

  const match = await Match.findById(matchId.trim()).lean();
  if (!match) {
    throw makeHttpError(404, 'Match not found');
  }

  const saved = await PushSubscription.findOneAndUpdate(
    { userId, endpoint: subscription.endpoint.trim() },
    {
      $set: {
        matchId: match._id,
        keys: {
          p256dh: subscription.keys.p256dh.trim(),
          auth: subscription.keys.auth.trim(),
        },
      },
    },
    { upsert: true, returnDocument: 'after' }
  );

  console.log(
    `[push] Subscription saved for user=${userId} match=${match._id} host=${getEndpointHost(saved.endpoint)}`
  );

  return {
    id: saved._id.toString(),
    matchId: saved.matchId,
    endpoint: saved.endpoint,
  };
}

export async function unsubscribePush({ userId, endpoint }) {
  if (typeof endpoint !== 'string' || !endpoint.trim()) {
    throw makeHttpError(400, 'endpoint is required');
  }

  const result = await PushSubscription.deleteOne({
    userId,
    endpoint: endpoint.trim(),
  });

  console.log(`[push] Unsubscribed user=${userId} removed=${result.deletedCount > 0}`);
  return { removed: result.deletedCount > 0 };
}

function ensureVapidReady(sendFn) {
  if (sendFn) return true;
  const check = validateVapidConfig();
  if (!check.valid) {
    console.warn(`[push] Skipping send: ${check.reason}`);
    return false;
  }
  const { publicKey, privateKey, subject } = getVapidConfig();
  webpush.setVapidDetails(subject, publicKey, privateKey);
  return true;
}

/**
 * Sends Web Push notifications for a wicket ball to that match's subscribers.
 * - Uses WicketPushLog unique index (matchId, seq, userId) so even across 2 instances,
 *   each user receives at most ONE notification per wicket.
 * - Automatically removes subscriptions returning HTTP 404 or 410 only.
 */
export async function sendWicketNotifications(ball, score, { sender } = {}) {
  if (!ball || !ball.wicket) {
    return { sent: 0, removed: 0, skipped: 0, failed: 0 };
  }

  const sendFn = sender || customPushSender;
  if (!ensureVapidReady(sendFn)) {
    return { sent: 0, removed: 0, skipped: 0, failed: 0, unconfigured: true };
  }

  const subscriptions = await PushSubscription.find({ matchId: ball.matchId }).lean();
  console.log(
    `[push] Wicket trigger match=${ball.matchId} seq=${ball.seq} subscribers=${subscriptions.length}`
  );
  if (subscriptions.length === 0) {
    return { sent: 0, removed: 0, skipped: 0, failed: 0 };
  }

  const payload = JSON.stringify(formatWicketNotification(ball, score));
  let sent = 0;
  let removed = 0;
  let skipped = 0;
  let failed = 0;

  for (const sub of subscriptions) {
    // Claim once per (matchId, seq, userId) across all instances.
    try {
      await WicketPushLog.create({
        matchId: ball.matchId,
        seq: ball.seq,
        userId: sub.userId,
      });
    } catch (err) {
      if (err && err.code === 11000) {
        skipped += 1;
        console.log(
          `[push] Wicket seq=${ball.seq} user=${sub.userId} skipped (already claimed)`
        );
        continue;
      }
      throw err;
    }

    const pushTarget = {
      endpoint: sub.endpoint,
      keys: {
        p256dh: sub.keys.p256dh,
        auth: sub.keys.auth,
      },
    };
    const host = getEndpointHost(sub.endpoint);

    try {
      if (sendFn) {
        await sendFn(pushTarget, payload);
      } else {
        await webpush.sendNotification(pushTarget, payload);
      }
      await PushSubscription.updateOne({ _id: sub._id }, { $set: { updatedAt: new Date() } });
      sent += 1;
      console.log(`[push] Wicket seq=${ball.seq} user=${sub.userId} host=${host} result=sent`);
    } catch (err) {
      failed += 1;
      const code = err?.statusCode;
      if (code === 404 || code === 410) {
        await PushSubscription.deleteOne({ _id: sub._id });
        removed += 1;
        console.warn(
          `[push] Wicket seq=${ball.seq} user=${sub.userId} host=${host} result=removed status=${code}`
        );
      } else {
        console.error(
          `[push] Wicket seq=${ball.seq} user=${sub.userId} host=${host} result=failed status=${code || 'unknown'} error=${err?.message || 'send error'}`
        );
      }
    }
  }

  return { sent, removed, skipped, failed };
}

/**
 * Sends a test notification strictly to the authenticated user's own subscriptions.
 */
export async function sendTestNotificationForUser({ userId, sender } = {}) {
  const sendFn = sender || customPushSender;
  if (!ensureVapidReady(sendFn)) {
    throw makeHttpError(503, 'Push notifications are not configured on the server (VAPID keys missing or invalid).');
  }

  const subscriptions = await PushSubscription.find({ userId }).lean();
  console.log(`[push] Test alert user=${userId} subscribers=${subscriptions.length}`);
  if (subscriptions.length === 0) {
    throw makeHttpError(404, 'No active push subscription found for your account.');
  }

  const payload = JSON.stringify({
    title: 'Krikbuzz Live — Test Alert',
    body: 'Wicket alerts are working! You will be notified when a wicket falls.',
    url: '/',
  });

  let sent = 0;
  let removed = 0;
  let failed = 0;

  for (const sub of subscriptions) {
    const pushTarget = {
      endpoint: sub.endpoint,
      keys: {
        p256dh: sub.keys.p256dh,
        auth: sub.keys.auth,
      },
    };
    const host = getEndpointHost(sub.endpoint);

    try {
      if (sendFn) {
        await sendFn(pushTarget, payload);
      } else {
        await webpush.sendNotification(pushTarget, payload);
      }
      await PushSubscription.updateOne({ _id: sub._id }, { $set: { updatedAt: new Date() } });
      sent += 1;
      console.log(`[push] Test alert user=${userId} host=${host} result=sent`);
    } catch (err) {
      failed += 1;
      const code = err?.statusCode;
      if (code === 404 || code === 410) {
        await PushSubscription.deleteOne({ _id: sub._id });
        removed += 1;
        console.warn(
          `[push] Test alert user=${userId} host=${host} result=removed status=${code}`
        );
      } else {
        console.error(
          `[push] Test alert user=${userId} host=${host} result=failed status=${code || 'unknown'} error=${err?.message || 'send error'}`
        );
      }
    }
  }

  return { sent, removed, failed };
}

/**
 * Schedules wicket push notifications strictly in the background so the live feed
 * is never blocked or delayed.
 */
export function scheduleWicketPush(ball, score) {
  if (!ball || !ball.wicket) return;
  setImmediate(() => {
    if (mongoose.connection.readyState !== 1) return;
    sendWicketNotifications(ball, score).catch((err) => {
      console.error(
        `[push] Background wicket push failed match=${ball.matchId} seq=${ball.seq}:`,
        err?.message || err
      );
    });
  });
}
