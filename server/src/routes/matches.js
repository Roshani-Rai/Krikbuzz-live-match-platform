import { Router } from 'express';
import jwt from 'jsonwebtoken';
import { Match, toPublicMatch } from '../models/Match.js';
import { Ball } from '../models/Ball.js';
import { computeMatchScorecards } from '../scorecard.js';
import { simulateNextBall } from '../services/simulator.js';
import {
  createPrediction,
  getLeaderboard,
  getUserPredictions,
} from '../services/predictionService.js';
import {
  createRateLimiter,
  getRecentChatMessages,
  postChatMessage,
} from '../services/chatService.js';
import { toPublicBallsWithCommentary } from '../services/commentaryService.js';
import { askMatch } from '../services/askService.js';
import { getLatestInningsSummary } from '../services/summaryService.js';
import { getJwtSecret, getReplayMaxBalls } from '../config.js';
import { requireAuth, requireAdmin } from '../middleware/auth.js';

export const HISTORY_RATE_LIMIT_MAX = 30;
export const HISTORY_RATE_LIMIT_WINDOW_MS = 60_000;
export const HISTORY_MAX_LIMIT = 200;

export const historyRateLimiter = createRateLimiter({
  max: HISTORY_RATE_LIMIT_MAX,
  windowMs: HISTORY_RATE_LIMIT_WINDOW_MS,
});

export function resetHistoryRateLimiter() {
  historyRateLimiter.reset();
}

function getHistoryRateLimitKey(req) {
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice('Bearer '.length).trim();
    if (token) {
      try {
        const payload = jwt.verify(token, getJwtSecret());
        if (payload && typeof payload.sub === 'string') {
          return `user:${payload.sub}`;
        }
      } catch {
        // Invalid token falls back to IP limiting below.
      }
    }
  }
  const forwarded = req.headers['x-forwarded-for'];
  const ip =
    (typeof forwarded === 'string' && forwarded.split(',')[0].trim()) ||
    req.ip ||
    req.socket?.remoteAddress ||
    'unknown';
  return `ip:${ip}`;
}

function parsePageLimit(rawLimit, fallbackLimit) {
  if (rawLimit === undefined || rawLimit === '') {
    return Math.min(HISTORY_MAX_LIMIT, Math.max(1, fallbackLimit));
  }
  const raw = String(rawLimit);
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const parsed = Number.parseInt(raw, 10);
  if (parsed < 1) return null;
  return Math.min(HISTORY_MAX_LIMIT, parsed);
}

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
    const limitCheck = await historyRateLimiter.check(getHistoryRateLimitKey(req));
    if (!limitCheck.allowed) {
      const retryAfterSeconds = Math.max(1, Math.ceil((limitCheck.retryAfterMs || 1000) / 1000));
      res.set('Retry-After', String(retryAfterSeconds));
      return res.status(429).json({
        error: `Too many history requests. Please retry in ${retryAfterSeconds}s.`,
      });
    }

    const matchId = req.params.id;
    const match = await Match.findById(matchId).lean();
    if (!match) {
      return res.status(404).json({ error: 'Match not found' });
    }

    const maxBalls = getReplayMaxBalls();

    // Forward cursor paging for "Load missed balls" (?after=<seq>&limit=200).
    if (req.query.after !== undefined && req.query.after !== '') {
      const rawAfter = String(req.query.after);
      if (!/^\d+$/.test(rawAfter)) {
        return res.status(400).json({ error: 'after must be a non-negative integer' });
      }
      const after = Number.parseInt(rawAfter, 10);
      const pageLimit = parsePageLimit(req.query.limit, HISTORY_MAX_LIMIT);
      if (pageLimit === null) {
        return res.status(400).json({ error: 'limit must be a positive integer' });
      }

      const [docs, oldestBall] = await Promise.all([
        Ball.find({ matchId, seq: { $gt: after } })
          .sort({ seq: 1 })
          .limit(pageLimit + 1)
          .lean(),
        Ball.findOne({ matchId }).sort({ seq: 1 }).select('seq').lean(),
      ]);

      const hasMore = docs.length > pageLimit;
      const pageDocs = hasMore ? docs.slice(0, pageLimit) : docs;
      const balls = await toPublicBallsWithCommentary(pageDocs);
      const nextAfter = pageDocs.length > 0 ? pageDocs[pageDocs.length - 1].seq : after;
      const oldestAvailableSeq = oldestBall?.seq ?? null;

      return res.status(200).json({
        balls,
        nextAfter,
        hasMore,
        oldestAvailableSeq,
      });
    }

    // Optional backward cursor for "Load older" in the UI (additive; does not change ?since= contract).
    if (req.query.before !== undefined && req.query.before !== '') {
      const rawBefore = String(req.query.before);
      if (!/^\d+$/.test(rawBefore)) {
        return res.status(400).json({ error: 'before must be a non-negative integer' });
      }
      const before = Number.parseInt(rawBefore, 10);
      const pageLimit = parsePageLimit(req.query.limit, maxBalls);
      if (pageLimit === null) {
        return res.status(400).json({ error: 'limit must be a positive integer' });
      }

      const olderDocs = await Ball.find({
        matchId,
        seq: { $lt: before },
      })
        .sort({ seq: -1 })
        .limit(pageLimit + 1)
        .lean();

      const hasMore = olderDocs.length > pageLimit;
      const olderBalls = await toPublicBallsWithCommentary(olderDocs.slice(0, pageLimit).reverse());
      return res.status(200).json({
        balls: olderBalls,
        hasMore,
      });
    }

    let since = 0;
    if (req.query.since !== undefined && req.query.since !== '') {
      const raw = String(req.query.since);
      if (!/^\d+$/.test(raw)) {
        return res.status(400).json({ error: 'since must be a non-negative integer' });
      }
      since = Number.parseInt(raw, 10);
    }

    const latestSeq = Number(match.lastSeq) || 0;
    if (since > latestSeq) {
      // Client remembers a seq higher than the restarted database: return newest balls with reset:true.
      const resetDocs = await Ball.find({ matchId })
        .sort({ seq: -1 })
        .limit(maxBalls)
        .lean();
      const balls = await toPublicBallsWithCommentary(resetDocs.reverse());
      return res.status(200).json({
        balls,
        reset: true,
      });
    }

    // Fetch newest (maxBalls + 1) after since using the (matchId, seq) index
    // so large gaps never load thousands of balls into memory.
    const docs = await Ball.find({
      matchId,
      seq: { $gt: since },
    })
      .sort({ seq: -1 })
      .limit(maxBalls + 1)
      .lean();

    if (docs.length > maxBalls) {
      const latestSeq = Number(match.lastSeq) || 0;
      const missed = Math.max(latestSeq - since, docs.length);
      const newestBalls = await toPublicBallsWithCommentary(docs.slice(0, maxBalls).reverse());
      return res.status(200).json({
        balls: newestBalls,
        truncated: true,
        missed,
      });
    }

    const balls = await toPublicBallsWithCommentary(docs.reverse());
    return res.status(200).json({
      balls,
    });
  } catch (err) {
    return next(err);
  }
});

router.post('/:id/predictions', requireAuth, async (req, res, next) => {
  try {
    const { innings, over, bucket } = req.body || {};
    const prediction = await createPrediction({
      matchId: req.params.id,
      user: req.user,
      innings,
      over,
      bucket,
    });
    return res.status(201).json({ prediction });
  } catch (err) {
    if (err && err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    return next(err);
  }
});

router.get('/:id/predictions/me', requireAuth, async (req, res, next) => {
  try {
    const matchId = req.params.id;
    const match = await Match.findById(matchId).lean();
    if (!match) {
      return res.status(404).json({ error: 'Match not found' });
    }

    const predictions = await getUserPredictions(matchId, req.user.id, match.cycle);
    return res.status(200).json({ cycle: match.cycle, predictions });
  } catch (err) {
    return next(err);
  }
});

router.get('/:id/leaderboard', async (req, res, next) => {
  try {
    const matchId = req.params.id;
    const match = await Match.findById(matchId).lean();
    if (!match) {
      return res.status(404).json({ error: 'Match not found' });
    }

    const leaderboard = await getLeaderboard(matchId);
    return res.status(200).json({ matchId, leaderboard });
  } catch (err) {
    return next(err);
  }
});

router.get('/:id/chat', async (req, res, next) => {
  try {
    const messages = await getRecentChatMessages(req.params.id);
    return res.status(200).json({ messages });
  } catch (err) {
    if (err && err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    return next(err);
  }
});

router.post('/:id/chat', requireAuth, async (req, res, next) => {
  try {
    const { text } = req.body || {};
    const message = await postChatMessage({
      matchId: req.params.id,
      user: req.user,
      text,
    });
    return res.status(201).json({ message });
  } catch (err) {
    if (err && err.status) {
      if (err.status === 429 && err.retryAfterSeconds) {
        res.set('Retry-After', String(err.retryAfterSeconds));
      }
      return res.status(err.status).json({ error: err.message });
    }
    return next(err);
  }
});

router.get('/:id/summary', async (req, res, next) => {
  try {
    const matchId = req.params.id;
    const match = await Match.findById(matchId).lean();
    if (!match) {
      return res.status(404).json({ error: 'Match not found' });
    }

    let innings;
    if (req.query.innings !== undefined && req.query.innings !== '') {
      const raw = String(req.query.innings);
      if (raw !== '1' && raw !== '2') {
        return res.status(400).json({ error: 'innings must be 1 or 2' });
      }
      innings = Number.parseInt(raw, 10);
    }

    const summary = await getLatestInningsSummary(matchId, innings);
    if (!summary) {
      return res.status(404).json({ error: 'No summary available yet' });
    }
    return res.status(200).json(summary);
  } catch (err) {
    return next(err);
  }
});

router.post('/:id/ask', async (req, res, next) => {
  try {
    const { question } = req.body || {};
    const result = await askMatch({
      matchId: req.params.id,
      question,
    });
    return res.status(200).json({ answer: result.answer });
  } catch (err) {
    if (err && err.status) {
      return res.status(err.status).json({ error: err.message });
    }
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
