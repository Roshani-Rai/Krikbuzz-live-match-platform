import { EventEmitter } from 'node:events';
import mongoose from 'mongoose';
import { Match } from '../models/Match.js';
import { Ball, decodeExtraType } from '../models/Ball.js';
import { InningsSummary, toPublicSummary } from '../models/InningsSummary.js';
import { computeScorecard, formatOvers, isLegalDelivery } from '../scorecard.js';

const GROQ_CHAT_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_MODEL = 'llama-3.1-8b-instant';
const DEFAULT_TIMEOUT_MS = 3000;

export const summaryEvents = new EventEmitter();

let customSummaryGenerator = null;

export function setCustomSummaryGenerator(fn) {
  customSummaryGenerator = fn;
}

export function resetCustomSummaryGenerator() {
  customSummaryGenerator = null;
}

/**
 * Computes all factual innings statistics directly in code from stored balls.
 */
export function computeInningsFacts(balls = [], { teamName = 'Batting team' } = {}) {
  const scorecard = computeScorecard(balls);

  const batterStats = new Map(); // name -> { runs, balls }
  const bowlerStats = new Map(); // name -> { wickets, runsConceded, legalBalls }
  const overRuns = new Map();    // over -> runs

  let fours = 0;
  let sixes = 0;

  for (const ball of balls) {
    const runs = Number(ball.runs) || 0;
    const legal = isLegalDelivery(ball);

    // Over totals include extras
    overRuns.set(ball.over, (overRuns.get(ball.over) || 0) + runs);

    // Batter stats count deliveries off the bat (extraType === 'none')
    const extraType = decodeExtraType(ball.extraType);
    if (extraType === 'none') {
      const prev = batterStats.get(ball.batter) || { name: ball.batter, runs: 0, balls: 0 };
      prev.runs += runs;
      prev.balls += 1;
      batterStats.set(ball.batter, prev);

      if (runs === 4) fours += 1;
      if (runs === 6) sixes += 1;
    }

    // Bowler stats exclude byes from runs conceded
    const bPrev = bowlerStats.get(ball.bowler) || {
      name: ball.bowler,
      wickets: 0,
      runsConceded: 0,
      legalBalls: 0,
    };
    if (ball.wicket) bPrev.wickets += 1;
    if (extraType !== 'bye') bPrev.runsConceded += runs;
    if (legal) bPrev.legalBalls += 1;
    bowlerStats.set(ball.bowler, bPrev);
  }

  const topScorer =
    Array.from(batterStats.values()).sort(
      (a, b) => b.runs - a.runs || a.balls - b.balls || a.name.localeCompare(b.name)
    )[0] || null;

  const bestBowler =
    Array.from(bowlerStats.values())
      .map((b) => ({ ...b, overs: formatOvers(b.legalBalls) }))
      .sort(
        (a, b) =>
          b.wickets - a.wickets ||
          a.runsConceded - b.runsConceded ||
          a.legalBalls - b.legalBalls ||
          a.name.localeCompare(b.name)
      )[0] || null;

  const highestOverEntry =
    Array.from(overRuns.entries()).sort((a, b) => b[1] - a[1] || a[0] - b[0])[0] || null;

  const highestOver = highestOverEntry
    ? {
        over: highestOverEntry[0],
        overNumber: highestOverEntry[0] + 1,
        runs: highestOverEntry[1],
      }
    : null;

  return {
    finalScore: {
      team: teamName,
      runs: scorecard.runs,
      wickets: scorecard.wickets,
      overs: scorecard.overs,
      legalBalls: scorecard.legalBalls,
    },
    topScorer,
    bestBowler,
    highestOver,
    boundaries: {
      fours,
      sixes,
      total: fours + sixes,
    },
  };
}

/**
 * Selects exactly 3 most interesting facts with deterministic template fallbacks.
 */
export function pickTopThreeFacts(facts) {
  const candidates = [];

  // Always include final score as highlight #1.
  candidates.push({
    key: 'final_score',
    data: facts.finalScore,
    template: `${facts.finalScore.team} finished on ${facts.finalScore.runs}/${facts.finalScore.wickets} in ${facts.finalScore.overs} overs.`,
  });

  if (facts.topScorer && facts.topScorer.runs > 0) {
    candidates.push({
      key: 'top_scorer',
      data: facts.topScorer,
      template: `${facts.topScorer.name} top-scored with ${facts.topScorer.runs} runs off ${facts.topScorer.balls} ball${facts.topScorer.balls === 1 ? '' : 's'}.`,
    });
  }

  if (facts.bestBowler && facts.bestBowler.wickets > 0) {
    candidates.push({
      key: 'best_bowler',
      data: facts.bestBowler,
      template: `${facts.bestBowler.name} led the attack with ${facts.bestBowler.wickets} wicket${facts.bestBowler.wickets === 1 ? '' : 's'} for ${facts.bestBowler.runsConceded} runs.`,
    });
  }

  if (facts.highestOver && facts.highestOver.runs > 0) {
    candidates.push({
      key: 'highest_over',
      data: facts.highestOver,
      template: `Over ${facts.highestOver.overNumber} was the biggest over with ${facts.highestOver.runs} runs.`,
    });
  }

  if (facts.boundaries && facts.boundaries.total > 0) {
    candidates.push({
      key: 'boundaries',
      data: facts.boundaries,
      template: `Batters struck ${facts.boundaries.fours} four${facts.boundaries.fours === 1 ? '' : 's'} and ${facts.boundaries.sixes} six${facts.boundaries.sixes === 1 ? '' : 'es'} (${facts.boundaries.total} boundaries).`,
    });
  }

  // Pad cleanly to exactly 3 if an innings had unusually few events (e.g., all dots).
  if (candidates.length < 3) {
    candidates.push({
      key: 'boundaries',
      data: facts.boundaries,
      template: `Batters struck ${facts.boundaries.fours} fours and ${facts.boundaries.sixes} sixes in the innings.`,
    });
  }
  if (candidates.length < 3 && facts.bestBowler) {
    candidates.push({
      key: 'best_bowler',
      data: facts.bestBowler,
      template: `${facts.bestBowler.name} bowled ${facts.bestBowler.overs} overs, conceding ${facts.bestBowler.runsConceded} runs.`,
    });
  }

  return candidates.slice(0, 3);
}

export function extractNumbers(text) {
  const matches = String(text || '').match(/\d+(?:\.\d+)?/g);
  return matches || [];
}

function collectAllowedNumbers(selectedFacts) {
  const allowed = new Set();

  function visit(val) {
    if (typeof val === 'number' && Number.isFinite(val)) {
      allowed.add(String(val));
      return;
    }
    if (typeof val === 'string') {
      for (const n of extractNumbers(val)) {
        allowed.add(n);
        allowed.add(String(Number(n)));
      }
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) visit(item);
      return;
    }
    if (val && typeof val === 'object') {
      for (const nested of Object.values(val)) visit(nested);
    }
  }

  for (const fact of selectedFacts) {
    visit(fact.data);
  }
  return allowed;
}

export function isSentenceGrounded(sentence, allowedNumbers) {
  if (typeof sentence !== 'string') return false;
  const cleaned = sentence.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned.length > 180) return false;

  const numbers = extractNumbers(cleaned);
  for (const num of numbers) {
    if (!allowedNumbers.has(num) && !allowedNumbers.has(String(Number(num)))) {
      return false;
    }
  }
  return true;
}

export async function phraseHighlights(
  selectedFacts,
  {
    fetchImpl = globalThis.fetch,
    apiKey = process.env.GROQ_API_KEY,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  } = {}
) {
  const templates = selectedFacts.map((f) => f.template);
  const allowedNumbers = collectAllowedNumbers(selectedFacts);

  let rawHighlights = null;
  let candidateSource = 'template';

  if (customSummaryGenerator) {
    try {
      rawHighlights = await customSummaryGenerator(selectedFacts);
      candidateSource = 'mock';
    } catch {
      return { highlights: templates, source: 'template' };
    }
  } else if (apiKey && apiKey.trim() && typeof fetchImpl === 'function') {
    const controller = new AbortController();
    let timeoutId = null;
    const timeoutPromise = new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        controller.abort();
        reject(new Error('Summary LLM timed out'));
      }, timeoutMs);
    });

    try {
      const fetchPromise = fetchImpl(GROQ_CHAT_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey.trim()}`,
        },
        body: JSON.stringify({
          model: GROQ_MODEL,
          temperature: 0.3,
          max_tokens: 180,
          messages: [
            {
              role: 'system',
              content:
                'Rephrase these 3 cricket innings facts into EXACTLY 3 short, exciting sentences (one per fact, in the same order). Use ONLY numbers that appear in the provided JSON facts. Do NOT invent any new numbers or stats. Reply ONLY with valid JSON: {"highlights":["...","...","..."]}.',
            },
            {
              role: 'user',
              content: JSON.stringify(selectedFacts.map((f) => ({ fact: f.key, data: f.data }))),
            },
          ],
        }),
        signal: controller.signal,
      });

      const response = await Promise.race([fetchPromise, timeoutPromise]);
      if (!response || !response.ok) {
        return { highlights: templates, source: 'template' };
      }
      const data = await response.json();
      const content = data?.choices?.[0]?.message?.content;
      if (typeof content !== 'string') {
        return { highlights: templates, source: 'template' };
      }
      const jsonMatch = content.match(/\{[\s\S]*\}/);
      if (!jsonMatch) {
        return { highlights: templates, source: 'template' };
      }
      const parsed = JSON.parse(jsonMatch[0]);
      rawHighlights = parsed?.highlights;
      candidateSource = 'groq';
    } catch {
      return { highlights: templates, source: 'template' };
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  } else {
    return { highlights: templates, source: 'template' };
  }

  if (!Array.isArray(rawHighlights) || rawHighlights.length !== 3) {
    return { highlights: templates, source: 'template' };
  }

  let anyRejected = false;
  const finalHighlights = rawHighlights.map((sentence, idx) => {
    const cleaned =
      typeof sentence === 'string'
        ? sentence.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim()
        : '';
    if (!isSentenceGrounded(cleaned, allowedNumbers)) {
      anyRejected = true;
      return templates[idx];
    }
    return cleaned;
  });

  return {
    highlights: finalHighlights,
    source: anyRejected ? 'template' : candidateSource,
  };
}

/**
 * Generates and stores an innings summary EXACTLY ONCE per (matchId, cycle, innings).
 * Atomic claim via unique compound index ensures concurrent calls or multiple instances
 * never duplicate work or broadcasts.
 */
export async function generateInningsSummaryOnce(matchId, cycle, innings, options = {}) {
  const match = await Match.findById(matchId).lean();
  if (!match) {
    return { created: false, reason: 'match_not_found' };
  }

  const balls = await Ball.find({ matchId, cycle, innings }).sort({ seq: 1 }).lean();
  if (balls.length === 0) {
    return { created: false, reason: 'no_balls' };
  }

  const teamName = innings === 1 ? match.teamA : match.teamB;
  const facts = computeInningsFacts(balls, { teamName });
  const selectedFacts = pickTopThreeFacts(facts);

  // Atomic claim: unique index (matchId, cycle, innings) lets exactly ONE caller win.
  let claimed;
  try {
    claimed = await InningsSummary.create({
      matchId,
      cycle,
      innings,
      status: 'pending',
      highlights: [],
      facts,
    });
  } catch (err) {
    if (err && err.code === 11000) {
      return { created: false, alreadyExists: true };
    }
    throw err;
  }

  const { highlights, source } = await phraseHighlights(selectedFacts, options);

  const saved = await InningsSummary.findOneAndUpdate(
    { _id: claimed._id, status: 'pending' },
    {
      $set: {
        status: 'ready',
        highlights,
        source,
        facts,
      },
    },
    { returnDocument: 'after' }
  );

  if (!saved) {
    return { created: false, alreadyExists: true };
  }

  const publicSummary = toPublicSummary(saved);
  summaryEvents.emit('summary', publicSummary);

  return {
    created: true,
    summary: publicSummary,
  };
}

export async function getLatestInningsSummary(matchId, innings) {
  const query = { matchId, status: 'ready' };
  if (innings === 1 || innings === 2) {
    query.innings = innings;
  }
  const doc = await InningsSummary.findOne(query)
    .sort({ cycle: -1, innings: -1, createdAt: -1 })
    .lean();
  return doc ? toPublicSummary(doc) : null;
}

/**
 * Fires innings summary generation strictly in the background so it never blocks
 * or delays the live ball feed.
 */
export function scheduleInningsSummary(matchId, cycle, innings, options = {}) {
  setImmediate(() => {
    if (mongoose.connection.readyState !== 1) return;
    generateInningsSummaryOnce(matchId, cycle, innings, options).catch(() => {
      // Never crash the live feed due to summary errors.
    });
  });
}
