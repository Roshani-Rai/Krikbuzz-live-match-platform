import { Router } from 'express';
import { getVapidConfig } from '../config.js';
import { requireAuth } from '../middleware/auth.js';
import {
  checkTestPushRateLimit,
  isPushConfigured,
  sendTestNotificationForUser,
  subscribePush,
  unsubscribePush,
  validateVapidConfig,
} from '../services/pushService.js';

const router = Router();

function sendPublicKey(_req, res) {
  const { publicKey } = getVapidConfig();
  const check = validateVapidConfig();
  return res.status(200).json({
    enabled: check.valid,
    publicKey: check.valid ? publicKey : '',
    reason: check.valid ? undefined : check.reason,
  });
}

// Required public key endpoint + legacy alias kept for backwards compatibility.
router.get('/public-key', sendPublicKey);
router.get('/vapid-public-key', sendPublicKey);

router.post('/subscribe', requireAuth, async (req, res, next) => {
  try {
    const { matchId, subscription } = req.body || {};
    const saved = await subscribePush({
      userId: req.user.id,
      matchId,
      subscription,
    });
    return res.status(201).json({ subscription: saved });
  } catch (err) {
    if (err && err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    return next(err);
  }
});

router.post('/unsubscribe', requireAuth, async (req, res, next) => {
  try {
    const endpoint = req.body?.endpoint || req.body?.subscription?.endpoint;
    const result = await unsubscribePush({
      userId: req.user.id,
      endpoint,
    });
    return res.status(200).json(result);
  } catch (err) {
    if (err && err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    return next(err);
  }
});

router.post('/test', requireAuth, async (req, res, next) => {
  try {
    const limit = checkTestPushRateLimit(req.user.id);
    if (!limit.allowed) {
      const retryAfterSeconds = Math.max(1, Math.ceil((limit.retryAfterMs || 1000) / 1000));
      res.set('Retry-After', String(retryAfterSeconds));
      return res.status(429).json({
        error: `Please wait ${retryAfterSeconds}s before sending another test alert.`,
      });
    }

    if (!isPushConfigured()) {
      const check = validateVapidConfig();
      return res.status(503).json({ error: check.reason });
    }

    const result = await sendTestNotificationForUser({ userId: req.user.id });
    if (result.sent === 0) {
      return res.status(502).json({
        error: 'Could not deliver the test alert to your browser subscription.',
        ...result,
      });
    }
    return res.status(200).json(result);
  } catch (err) {
    if (err && err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    return next(err);
  }
});

export default router;
