import { Router } from 'express';
import { Match, toPublicMatch } from '../models/Match.js';
import { Ball, toPublicBall } from '../models/Ball.js';
import { computeMatchScorecards } from '../scorecard.js';
import { simulateNextBall } from '../services/simulator.js';
import { requireAuth, requireAdmin } from '../middleware/auth.js';

const router = Router();

router.get('/', async (_req, res, next) => {
  try {
    const matches = await Match.find({}).sort({ createdAt: 1 }).lean();

    const results = await Promise.all(
      matches.map(async (match) => {
        const cycleBalls = await Ball.find({
          matchId: match._id,
          cycle: match.cycle,
        })
          .sort({ seq: 1 })
          .lean();

        return {
          ...toPublicMatch(match),
          scorecard: computeMatchScorecards(cycleBalls, match.cycle, match.innings),
        };
      })
    );

    return res.status(200).json({ matches: results });
  } catch (err) {
    return next(err);
  }
});

router.get('/:id/balls', async (req, res, next) => {
  try {
    const matchId = req.params.id;
    const match = await Match.findById(matchId).lean();
    if (!match) {
      return res.status(404).json({ error: 'Match not found' });
    }

    let since = 0;
    if (req.query.since !== undefined && req.query.since !== '') {
      const raw = String(req.query.since);
      if (!/^\d+$/.test(raw)) {
        return res.status(400).json({ error: 'since must be a non-negative integer' });
      }
      since = Number.parseInt(raw, 10);
    }

    const balls = await Ball.find({
      matchId,
      seq: { $gt: since },
    })
      .sort({ seq: 1 })
      .lean();

    return res.status(200).json({
      balls: balls.map(toPublicBall),
    });
  } catch (err) {
    return next(err);
  }
});

router.post('/:id/simulate', requireAuth, requireAdmin, async (req, res, next) => {
  try {
    const result = await simulateNextBall(req.params.id);
    return res.status(201).json(result);
  } catch (err) {
    if (err && err.status === 404) {
      return res.status(404).json({ error: 'Match not found' });
    }
    return next(err);
  }
});

export default router;
