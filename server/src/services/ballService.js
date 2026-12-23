import { EventEmitter } from 'node:events';
import { Match } from '../models/Match.js';
import { Ball, toPublicBall } from '../models/Ball.js';
import { scheduleBallCommentary } from './commentaryService.js';

const EXTRA_TYPES = new Set(['none', 'wide', 'no-ball', 'bye']);

// Emits 'ball' whenever a new ball is persisted, so the WebSocket hub broadcasts it immediately.
export const ballEvents = new EventEmitter();

export function normalizeBallInput(input) {
  const extraType = input.extraType || 'none';
  if (!EXTRA_TYPES.has(extraType)) {
    throw new Error(`Invalid extraType: ${extraType}`);
  }

  const isLegal =
    typeof input.isLegal === 'boolean'
      ? input.isLegal
      : extraType !== 'wide' && extraType !== 'no-ball';

  const runs = Number(input.runs);
  if (!Number.isFinite(runs) || runs < 0) {
    throw new Error('runs must be a non-negative number');
  }

  if (!Number.isInteger(input.cycle) || input.cycle < 1) {
    throw new Error('cycle must be a positive integer');
  }
  if (input.innings !== 1 && input.innings !== 2) {
    throw new Error('innings must be 1 or 2');
  }
  if (!Number.isInteger(input.over) || input.over < 0) {
    throw new Error('over must be a non-negative integer');
  }
  if (!Number.isInteger(input.ballInOver) || input.ballInOver < 1) {
    throw new Error('ballInOver must be a positive integer');
  }
  if (typeof input.batter !== 'string' || !input.batter.trim()) {
    throw new Error('batter is required');
  }
  if (typeof input.bowler !== 'string' || !input.bowler.trim()) {
    throw new Error('bowler is required');
  }

  return {
    cycle: input.cycle,
    innings: input.innings,
    over: input.over,
    ballInOver: input.ballInOver,
    runs,
    extraType,
    isLegal,
    wicket: Boolean(input.wicket),
    batter: input.batter.trim(),
    bowler: input.bowler.trim(),
    createdAt: input.createdAt || new Date(),
  };
}

/**
 * Atomically reserves the next seq number on Match using findOneAndUpdate + $inc,
 * then inserts the Ball document with that unique seq and emits 'ball'.
 * Safe under concurrent calls: MongoDB serializes the $inc on the Match document,
 * and the unique compound index (matchId, seq) enforces uniqueness on Ball.
 */
export async function recordBall(matchId, input) {
  const normalized = normalizeBallInput(input);

  const updatedMatch = await Match.findOneAndUpdate(
    { _id: matchId },
    { $inc: { lastSeq: 1 } },
    { returnDocument: 'after' }
  );

  if (!updatedMatch) {
    const err = new Error(`Match not found: ${matchId}`);
    err.status = 404;
    throw err;
  }

  const ball = await Ball.create({
    matchId,
    seq: updatedMatch.lastSeq,
    ...normalized,
  });

  const publicBall = toPublicBall(ball);
  ballEvents.emit('ball', publicBall);
  // Generate 1-line commentary strictly in the background after saving & broadcasting the ball.
  scheduleBallCommentary(publicBall);

  return {
    ball: publicBall,
    match: updatedMatch,
  };
}
