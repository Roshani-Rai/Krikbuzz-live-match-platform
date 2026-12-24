import mongoose from 'mongoose';
import * as webpush from 'web-push';
import { getVapidConfig } from '../config.js';
import { Match } from '../models/Match.js';
import { PushSubscription } from '../models/PushSubscription.js';
import { WicketPushLog } from '../models/WicketPushLog.js';

let customPushSender = null;

export function setCustomPushSender(fn) {
  customPushSender = fn;
}

export function resetCustomPushSender() {
  customPushSender = null;
}

export function isPushConfigured() {
  const { publicKey, privateKey, subject } = getVapidConfig();
  return Boolean(publicKey && privateKey && subject);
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

function makeHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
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

  return { removed: result.deletedCount > 0 };
}

/**
 * Sends Web Push notifications for a wicket ball to that match's subscribers.
 * - Uses WicketPushLog unique index (matchId, seq, userId) so even across 2 instances,
 *   each user receives at most ONE notification per wicket.
 * - Automatically removes subscriptions returning HTTP 404 or 410.
 */
export async function sendWicketNotifications(ball, score, { sender } = {}) {
  if (!ball || !ball.wicket) {
    return { sent: 0, removed: 0, skipped: 0 };
  }

  const sendFn = sender || customPushSender;
  if (!sendFn && !isPushConfigured()) {
    return { sent: 0, removed: 0, skipped: 0, unconfigured: true };
  }

  if (!sendFn) {
    const { publicKey, privateKey, subject } = getVapidConfig();
    webpush.setVapidDetails(subject, publicKey, privateKey);
  }

  const subscriptions = await PushSubscription.find({ matchId: ball.matchId }).lean();
  if (subscriptions.length === 0) {
    return { sent: 0, removed: 0, skipped: 0 };
  }

  const payload = JSON.stringify(formatWicketNotification(ball, score));
  let sent = 0;
  let removed = 0;
  let skipped = 0;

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

    try {
      if (sendFn) {
        await sendFn(pushTarget, payload);
      } else {
        await webpush.sendNotification(pushTarget, payload);
      }
      sent += 1;
    } catch (err) {
      const code = err?.statusCode;
      if (code === 404 || code === 410) {
        await PushSubscription.deleteOne({ _id: sub._id });
        removed += 1;
      }
    }
  }

  return { sent, removed, skipped };
}

/**
 * Schedules wicket push notifications strictly in the background so the live feed
 * is never blocked or delayed.
 */
export function scheduleWicketPush(ball, score) {
  if (!ball || !ball.wicket) return;
  setImmediate(() => {
    if (mongoose.connection.readyState !== 1) return;
    sendWicketNotifications(ball, score).catch(() => {
      // Never crash the live feed due to push errors.
    });
  });
}
