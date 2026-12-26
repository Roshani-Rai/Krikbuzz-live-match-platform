import { Match, toPublicMatch } from '../models/Match.js';
import { Ball } from '../models/Ball.js';
import { computeScorecard, computeMatchScorecards } from '../scorecard.js';
import { recordBall } from './ballService.js';
import { scoreCompletedOver } from './predictionService.js';
import { scheduleInningsSummary } from './summaryService.js';
import { scheduleWicketPush } from './pushService.js';

export const DEMO_MATCH_ID = 'demo';

const TEAMS = {
  IND: {
    name: 'IND',
    batters: ['Rohit Sharma', 'Virat Kohli', 'Suryakumar Yadav', 'Hardik Pandya', 'Ravindra Jadeja', 'Rishabh Pant'],
    bowlers: ['Jasprit Bumrah', 'Arshdeep Singh', 'Hardik Pandya', 'Ravindra Jadeja'],
  },
  AUS: {
    name: 'AUS',
    batters: ['Travis Head', 'David Warner', 'Mitchell Marsh', 'Steve Smith', 'Glenn Maxwell', 'Tim David'],
    bowlers: ['Pat Cummins', 'Mitchell Starc', 'Josh Hazlewood', 'Adam Zampa'],
  },
};

// Weighted outcomes so simulated matches look lively and include wides, no-balls, byes, boundaries, and wickets.
const OUTCOMES = [
  { weight: 22, runs: 0, extraType: 'none', isLegal: true, wicket: false },
  { weight: 26, runs: 1, extraType: 'none', isLegal: true, wicket: false },
  { weight: 12, runs: 2, extraType: 'none', isLegal: true, wicket: false },
  { weight: 3, runs: 3, extraType: 'none', isLegal: true, wicket: false },
  { weight: 12, runs: 4, extraType: 'none', isLegal: true, wicket: false },
  { weight: 6, runs: 6, extraType: 'none', isLegal: true, wicket: false },
  { weight: 6, runs: 1, extraType: 'wide', isLegal: false, wicket: false },
  { weight: 4, runs: 1, extraType: 'no-ball', isLegal: false, wicket: false },
  { weight: 3, runs: 1, extraType: 'bye', isLegal: true, wicket: false },
  { weight: 6, runs: 0, extraType: 'none', isLegal: true, wicket: true },
];

const TOTAL_WEIGHT = OUTCOMES.reduce((sum, item) => sum + item.weight, 0);

// Per-match queue so overlapping ticks/manual simulate calls transition overs, innings, and cycles cleanly.
const matchQueues = new Map();

// Live runtime status exposed safely by GET /api/debug/simulator (no secrets).
const simulatorStatus = {
  mode: 'standby',
  running: false,
  lastSeq: 0,
  lastBallAt: null,
  lastError: null,
};

export function setSimulatorMode(mode) {
  simulatorStatus.mode = mode || 'standby';
}

export function resetSimulatorStatus() {
  simulatorStatus.mode = 'standby';
  simulatorStatus.running = false;
  simulatorStatus.lastSeq = 0;
  simulatorStatus.lastBallAt = null;
  simulatorStatus.lastError = null;
}

export function getSimulatorStatus() {
  const secondsSinceLastBall =
    simulatorStatus.lastBallAt === null
      ? null
      : Math.max(0, Math.round((Date.now() - simulatorStatus.lastBallAt) / 100) / 10);
  return {
    mode: simulatorStatus.mode,
    running: simulatorStatus.running,
    lastSeq: simulatorStatus.lastSeq,
    secondsSinceLastBall,
    lastError: simulatorStatus.lastError,
  };
}

function enqueueForMatch(matchId, fn) {
  const prev = matchQueues.get(matchId) || Promise.resolve();
  const next = prev.then(fn, fn);
  matchQueues.set(
    matchId,
    next.finally(() => {
      if (matchQueues.get(matchId) === next) {
        matchQueues.delete(matchId);
      }
    })
  );
  return next;
}

export function pickOutcome(rng = Math.random) {
  const roll = rng() * TOTAL_WEIGHT;
  let running = 0;
  for (const outcome of OUTCOMES) {
    running += outcome.weight;
    if (roll < running) {
      return { ...outcome };
    }
  }
  return { ...OUTCOMES[0] };
}

/**
 * Ensures the `demo` match exists with defaults, seq counter 0, running totals 0, and cycle 1.
 * If balls already exist for `demo`, raises the counter to the highest existing seq.
 * NEVER resets or lowers an existing counter.
 */
export async function ensureDemoMatch() {
  let match = await Match.findOneAndUpdate(
    { _id: DEMO_MATCH_ID },
    {
      $setOnInsert: {
        _id: DEMO_MATCH_ID,
        title: 'India vs Australia — Live Demo',
        teamA: 'IND',
        teamB: 'AUS',
        status: 'live',
        oversPerInnings: 2,
        lastSeq: 0,
        cycle: 1,
        innings: 1,
        runningTotals: { runs: 0, wickets: 0, legalBalls: 0 },
      },
    },
    { upsert: true, returnDocument: 'after' }
  );

  // If balls already exist (e.g. match doc was deleted while balls remained), advance lastSeq only upward.
  const highestBall = await Ball.findOne({ matchId: DEMO_MATCH_ID })
    .sort({ seq: -1 })
    .select('seq')
    .lean();

  if (highestBall && highestBall.seq > (match.lastSeq || 0)) {
    const bumped = await Match.findOneAndUpdate(
      { _id: DEMO_MATCH_ID, lastSeq: { $lt: highestBall.seq } },
      { $set: { lastSeq: highestBall.seq } },
      { returnDocument: 'after' }
    );
    if (bumped) {
      match = bumped;
    } else {
      match = (await Match.findById(DEMO_MATCH_ID)) || match;
    }
  }

  simulatorStatus.lastSeq = Math.max(simulatorStatus.lastSeq, Number(match.lastSeq) || 0);
  return match;
}

export function simulateNextBall(matchId, { rng = Math.random, forcedOutcome } = {}) {
  return enqueueForMatch(matchId, async () => {
    let match = await Match.findById(matchId);
    if (!match) {
      if (matchId === DEMO_MATCH_ID) {
        // Self-heal if the demo match document was deleted while running.
        match = await ensureDemoMatch();
      } else {
        const err = new Error(`Match not found: ${matchId}`);
        err.status = 404;
        throw err;
      }
    }

    const maxLegalBalls = match.oversPerInnings * 6;
    let cycle = match.cycle;
    let innings = match.innings;

    let cycleBalls = await Ball.find({ matchId, cycle }).sort({ seq: 1 }).lean();
    let innings1Balls = cycleBalls.filter((b) => b.innings === 1);
    let innings2Balls = cycleBalls.filter((b) => b.innings === 2);

    if (innings === 1) {
      const sc1 = computeScorecard(innings1Balls);
      if (sc1.legalBalls >= maxLegalBalls || sc1.wickets >= 10) {
        innings = 2;
        await Match.updateOne({ _id: matchId }, { $set: { innings: 2 } });
      }
    } else if (innings === 2) {
      const sc1 = computeScorecard(innings1Balls);
      const sc2 = computeScorecard(innings2Balls);
      const target = sc1.runs + 1;
      if (sc2.legalBalls >= maxLegalBalls || sc2.wickets >= 10 || sc2.runs >= target) {
        cycle += 1;
        innings = 1;
        await Match.updateOne({ _id: matchId }, { $set: { cycle, innings } });
        cycleBalls = [];
        innings1Balls = [];
        innings2Balls = [];
      }
    }

    const currentInningsBalls = innings === 1 ? innings1Balls : innings2Balls;
    const currentScore = computeScorecard(currentInningsBalls);
    const over = Math.floor(currentScore.legalBalls / 6);
    const ballInOver = (currentScore.legalBalls % 6) + 1;

    const battingTeamKey = innings === 1 ? match.teamA : match.teamB;
    const bowlingTeamKey = innings === 1 ? match.teamB : match.teamA;
    const battingRoster = TEAMS[battingTeamKey]?.batters || TEAMS.IND.batters;
    const bowlingRoster = TEAMS[bowlingTeamKey]?.bowlers || TEAMS.AUS.bowlers;

    const batterIdx = Math.min(currentScore.wickets, battingRoster.length - 1);
    const bowlerIdx = over % bowlingRoster.length;
    const batter = battingRoster[batterIdx];
    const bowler = bowlingRoster[bowlerIdx];

    const outcome = forcedOutcome || pickOutcome(rng);

    const ballPayload = {
      cycle,
      innings,
      over,
      ballInOver,
      runs: outcome.runs,
      extraType: outcome.extraType,
      isLegal: outcome.isLegal,
      wicket: outcome.wicket,
      batter,
      bowler,
    };

    let recorded;
    try {
      recorded = await recordBall(matchId, ballPayload);
    } catch (err) {
      if (matchId === DEMO_MATCH_ID && err && err.status === 404) {
        // Demo match disappeared mid-tick; recreate it and retry once.
        await ensureDemoMatch();
        recorded = await recordBall(matchId, ballPayload);
      } else {
        throw err;
      }
    }
    const { ball, match: updatedMatch } = recorded;

    if (matchId === DEMO_MATCH_ID) {
      simulatorStatus.lastSeq = ball.seq;
      simulatorStatus.lastBallAt = Date.now();
      simulatorStatus.lastError = null;
    }

    // When the 6th legal ball finishes an over, score predictions atomically (once only).
    if (ball.isLegal && ball.ballInOver === 6) {
      try {
        await scoreCompletedOver(matchId, ball.cycle, ball.innings, ball.over);
      } catch (err) {
        console.error('Failed to score completed over:', err?.message || err);
      }
    }

    const updatedCycleBalls = [...cycleBalls, ball];
    const scorecard = computeMatchScorecards(updatedCycleBalls, cycle, innings);

    // Trigger Web Push notifications for wickets strictly in the background.
    if (ball.wicket) {
      scheduleWicketPush(ball, scorecard.current);
    }

    // Trigger AI innings summary strictly in the background when an innings finishes.
    const currentAfterBall = scorecard.current;
    const inningsEnded =
      currentAfterBall.legalBalls >= maxLegalBalls ||
      currentAfterBall.wickets >= 10 ||
      (innings === 2 && scorecard.target !== null && currentAfterBall.runs >= scorecard.target);
    if (inningsEnded) {
      scheduleInningsSummary(matchId, cycle, innings);
    }

    return {
      ball,
      match: toPublicMatch(updatedMatch),
      scorecard,
    };
  });
}

/**
 * Drift-corrected demo ball loop:
 * - Schedules each tick relative to the due timestamp so timer drift does not accumulate.
 * - Skips missed ticks after a pause/freeze instead of bowling a burst of catch-up balls.
 * - Guarantees two ticks never run concurrently.
 */
export function startDemoSimulator({
  intervalMs = 2500,
  tickFn = () => simulateNextBall(DEMO_MATCH_ID),
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
} = {}) {
  const safeInterval = Math.max(10, Math.min(intervalMs, 3000));
  let stopped = false;
  let running = false;
  let timer = null;
  let nextDueAt = now() + safeInterval;
  let skippedTicks = 0;

  async function tick() {
    if (stopped || running) return;
    running = true;
    try {
      await tickFn();
    } catch (err) {
      simulatorStatus.lastError = String(err?.message || err);
      console.error('Demo simulator tick failed:', simulatorStatus.lastError);
    } finally {
      running = false;
    }
  }

  function scheduleNext() {
    if (stopped) return;
    const current = now();
    let missed = 0;
    while (nextDueAt <= current) {
      nextDueAt += safeInterval;
      missed += 1;
    }
    if (missed > 1) {
      skippedTicks += missed - 1;
    }
    const delay = Math.max(0, nextDueAt - current);
    timer = setTimer(async () => {
      timer = null;
      await tick();
      nextDueAt += safeInterval;
      scheduleNext();
    }, delay);

    if (timer && typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  simulatorStatus.running = true;
  scheduleNext();

  return {
    intervalMs: safeInterval,
    tick,
    get skippedTicks() {
      return skippedTicks;
    },
    get isRunning() {
      return running;
    },
    stop() {
      stopped = true;
      simulatorStatus.running = false;
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      }
    },
  };
}
