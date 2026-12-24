import { Router } from 'express';
import { getVapidConfig } from '../config.js';
import { requireAuth } from '../middleware/auth.js';
import { isPushConfigured, subscribePush, unsubscribePush } from '../services/pushService.js';

const router = Router();

router.get('/vapid-public-key', (_req, res) => {
  const { publicKey } = getVapidConfig();
  return res.status(200).json({
    enabled: isPushConfigured(),
    publicKey: isPushConfigured() ? publicKey : '',
  });
});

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

export default router;
