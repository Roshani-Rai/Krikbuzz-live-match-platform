import { EventEmitter } from 'node:events';
import mongoose from 'mongoose';
import { Ball } from '../models/Ball.js';

const GROQ_CHAT_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_MODEL = 'llama-3.1-8b-instant';
const DEFAULT_TIMEOUT_MS = 2500;
const MAX_CACHE_SIZE = 500;

// Free-tier guardrail: max 20 Groq commentary calls per 60 seconds.
export const COMMENTARY_RATE_MAX = 20;
export const COMMENTARY_RATE_WINDOW_MS = 60_000;

export const commentaryEvents = new EventEmitter();

const commentaryCache = new Map(); // cacheKey -> single-line string
let callTimestamps = [];
let customCommentaryGenerator = null;

export function setCustomCommentaryGenerator(fn) {
  customCommentaryGenerator = fn;
}

export function resetCommentaryState() {
  customCommentaryGenerator = null;
  commentaryCache.clear();
  callTimestamps = [];
}

export function getCommentaryCacheKey(ball) {
  // Intentionally excludes seq and cycle so repeated loop deliveries hit cache cleanly.
  return [
    ball.innings,
    ball.over,
    ball.ballInOver,
    ball.runs,
    ball.extraType,
    ball.isLegal ? 1 : 0,
    ball.wicket ? 1 : 0,
    ball.batter,
    ball.bowler,
  ].join('|');
}

export function buildTemplateCommentary(ball) {
  const overLabel = `${ball.over}.${ball.ballInOver}`;
  if (ball.wicket) {
    return `${overLabel} — WICKET! ${ball.bowler} dismisses ${ball.batter}!`;
  }
  if (ball.extraType === 'wide') {
    return `${overLabel} — Wide from ${ball.bowler} to ${ball.batter}, +${ball.runs} run${ball.runs === 1 ? '' : 's'}.`;
  }
  if (ball.extraType === 'no-ball') {
    return `${overLabel} — No-ball by ${ball.bowler} to ${ball.batter}, +${ball.runs} run${ball.runs === 1 ? '' : 's'}.`;
  }
  if (ball.extraType === 'bye') {
    return `${overLabel} — ${ball.bowler} to ${ball.batter}, ${ball.runs} bye${ball.runs === 1 ? '' : 's'} taken.`;
  }
  if (ball.runs === 6) {
    return `${overLabel} — SIX! ${ball.batter} launches ${ball.bowler} over the rope!`;
  }
  if (ball.runs === 4) {
    return `${overLabel} — FOUR! ${ball.batter} cracks ${ball.bowler} to the boundary!`;
  }
  if (ball.runs === 0) {
    return `${overLabel} — Dot ball from ${ball.bowler} to ${ball.batter}.`;
  }
  return `${overLabel} — ${ball.batter} takes ${ball.runs} run${ball.runs === 1 ? '' : 's'} off ${ball.bowler}.`;
}

function sanitizeOneLine(text) {
  if (typeof text !== 'string') return '';
  return text.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180);
}

function canCallLlm(max = COMMENTARY_RATE_MAX, windowMs = COMMENTARY_RATE_WINDOW_MS) {
  const now = Date.now();
  const cutoff = now - windowMs;
  callTimestamps = callTimestamps.filter((ts) => ts > cutoff);
  if (callTimestamps.length >= max) {
    return false;
  }
  callTimestamps.push(now);
  return true;
}

function storeInCache(key, text) {
  if (commentaryCache.size >= MAX_CACHE_SIZE) {
    const oldestKey = commentaryCache.keys().next().value;
    commentaryCache.delete(oldestKey);
  }
  commentaryCache.set(key, text);
}

export async function generateCommentaryLine(
  ball,
  {
    fetchImpl = globalThis.fetch,
    apiKey = process.env.GROQ_API_KEY,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    rateMax = COMMENTARY_RATE_MAX,
  } = {}
) {
  const cacheKey = getCommentaryCacheKey(ball);
  if (commentaryCache.has(cacheKey)) {
    return { text: commentaryCache.get(cacheKey), source: 'cache' };
  }

  // Respect free-tier rate limit BEFORE calling LLM.
  if (!canCallLlm(rateMax)) {
    const fallback = buildTemplateCommentary(ball);
    return { text: fallback, source: 'template' };
  }

  if (customCommentaryGenerator) {
    try {
      const generated = sanitizeOneLine(await customCommentaryGenerator(ball));
      if (generated) {
        storeInCache(cacheKey, generated);
        return { text: generated, source: 'mock' };
      }
    } catch {
      return { text: buildTemplateCommentary(ball), source: 'template' };
    }
  }

  if (!apiKey || !apiKey.trim() || typeof fetchImpl !== 'function') {
    const fallback = buildTemplateCommentary(ball);
    return { text: fallback, source: 'template' };
  }

  const controller = new AbortController();
  let timeoutId = null;

  const timeoutPromise = new Promise((_, reject) => {
    timeoutId = setTimeout(() => {
      controller.abort();
      reject(new Error('Commentary LLM timed out'));
    }, timeoutMs);
  });

  const ballFacts = {
    over: `${ball.over}.${ball.ballInOver}`,
    bowler: ball.bowler,
    batter: ball.batter,
    runs: ball.runs,
    extraType: ball.extraType,
    isLegal: ball.isLegal,
    wicket: ball.wicket,
  };

  try {
    const fetchPromise = fetchImpl(GROQ_CHAT_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey.trim()}`,
      },
      body: JSON.stringify({
        model: GROQ_MODEL,
        temperature: 0.4,
        max_tokens: 60,
        messages: [
          {
            role: 'system',
            content:
              'Write EXACTLY one punchy cricket commentary sentence (under 22 words) using ONLY the facts in the JSON ball data. Do NOT invent scores, totals, wickets, venues, or history that are not in the JSON.',
          },
          {
            role: 'user',
            content: JSON.stringify(ballFacts),
          },
        ],
      }),
      signal: controller.signal,
    });

    const response = await Promise.race([fetchPromise, timeoutPromise]);
    if (!response || !response.ok) {
      return { text: buildTemplateCommentary(ball), source: 'template' };
    }

    const data = await response.json();
    const cleaned = sanitizeOneLine(data?.choices?.[0]?.message?.content);
    if (!cleaned) {
      return { text: buildTemplateCommentary(ball), source: 'template' };
    }

    storeInCache(cacheKey, cleaned);
    return { text: cleaned, source: 'groq' };
  } catch {
    return { text: buildTemplateCommentary(ball), source: 'template' };
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
}

export async function generateAndPersistCommentary(ball, options = {}) {
  const { text } = await generateCommentaryLine(ball, options);

  try {
    if (mongoose.connection.readyState === 1) {
      await Ball.updateOne(
        { matchId: ball.matchId, seq: ball.seq },
        { $set: { commentary: text } }
      );
    }
  } catch {
    // Non-fatal: still broadcast commentary if DB update races shutdown.
  }

  commentaryEvents.emit('commentary', {
    matchId: ball.matchId,
    seq: ball.seq,
    text,
  });

  return text;
}

/**
 * Schedules commentary generation strictly in the background after the ball is already saved
 * and broadcast. Never throws or blocks the live feed.
 */
export function scheduleBallCommentary(ball, options = {}) {
  setImmediate(() => {
    generateAndPersistCommentary(ball, options).catch(() => {
      // Never crash the live feed due to commentary errors.
    });
  });
}
