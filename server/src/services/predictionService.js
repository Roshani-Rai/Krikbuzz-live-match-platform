import { EventEmitter } from 'node:events';
import { Match } from '../models/Match.js';
import { Ball } from '../models/Ball.js';
import { Prediction, VALID_BUCKETS, toPublicPrediction } from '../models/Prediction.js';
import { OverResult } from '../models/OverResult.js';
import { LeaderboardScore } from '../models/LeaderboardScore.js';

export const predictionEvents = new EventEmitter();

export function getBucketForRuns(runs) {
  const safeRuns = Number(runs) || 0;
  if (safeRuns <= 5) return '0-5';
  if (safeRuns <= 10) return '6-10';
  return '11+';
}

export function calculatePredictionPoints(predictedBucket, actualRuns) {
  const predictedIdx = VALID_BUCKETS.indexOf(predictedBucket);
  if (predictedIdx === -1) {
    throw new Error(`Invalid prediction bucket: ${predictedBucket}`);
  }
  const actualBucket = getBucketForRuns(actualRuns);
  const actualIdx = VALID_BUCKETS.indexOf(actualBucket);
  const distance = Math.abs(predictedIdx - actualIdx);

  if (distance === 0) return { points: 10, actualBucket };
  if (distance === 1) return { points: 3, actualBucket };
  return { points: 0, actualBucket };
}

function makeHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

export async function createPrediction({ matchId, user, innings, over, bucket }) {
  if (innings !== 1 && innings !== 2) {
    throw makeHttpError(400, 'innings must be 1 or 2');
  }
  if (!Number.isInteger(over) || over < 0) {
    throw makeHttpError(400, 'over must be a non-negative integer');
  }
  if (typeof bucket !== 'string' || !VALID_BUCKETS.includes(bucket)) {
    throw makeHttpError(400, 'bucket must be one of "0-5", "6-10", or "11+"');
  }

  const match = await Match.findById(matchId).lean();
  if (!match) {
    throw makeHttpError(404, 'Match not found');
  }
  if (over >= match.oversPerInnings) {
    throw makeHttpError(400, `over must be between 0 and ${match.oversPerInnings - 1}`);
  }

  const cycle = match.cycle;

  // Over locking: once an earlier innings has finished or the first ball of this over is stored, lock predictions.
  if (innings < match.innings) {
    throw makeHttpError(409, `Predictions for innings ${innings}, over ${over} are locked.`);
  }

  const startedBall = await Ball.exists({ matchId, cycle, innings, over });
  if (startedBall) {
    throw makeHttpError(409, `Predictions for over ${over} are locked because the over has started.`);
  }

  // Insert directly without a pre-check so the unique compound index enforces one prediction atomically.
  try {
    const prediction = await Prediction.create({
      matchId,
      userId: user.id,
      userName: user.name,
      cycle,
      innings,
      over,
      bucket,
    });
    return toPublicPrediction(prediction);
  } catch (err) {
    if (err && err.code === 11000) {
      throw makeHttpError(409, 'You have already submitted a prediction for this over.');
    }
    throw err;
  }
}

export async function getLeaderboard(matchId) {
  const rows = await LeaderboardScore.find({ matchId })
    .sort({ points: -1, correctCount: -1, updatedAt: 1 })
    .lean();

  return rows.map((row, index) => ({
    rank: index + 1,
    userId: row.userId.toString(),
    name: row.userName,
    points: row.points,
    correctCount: row.correctCount,
    adjacentCount: row.adjacentCount,
    predictionsScored: row.predictionsScored,
  }));
}

export async function getUserPredictions(matchId, userId, cycle) {
  const query = { matchId, userId };
  if (Number.isInteger(cycle) && cycle >= 1) {
    query.cycle = cycle;
  }
  const preds = await Prediction.find(query).sort({ cycle: -1, innings: -1, over: -1 }).lean();
  return preds.map(toPublicPrediction);
}

/**
 * Scores a completed over (6 legal balls) EXACTLY ONCE even if called concurrently.
 * Uses an atomic findOneAndUpdate({ scored: false }, { $set: { scored: true } }) lock
 * on OverResult; only the caller that wins the claim awards points with $inc.
 */
export async function scoreCompletedOver(matchId, cycle, innings, over) {
  const overBalls = await Ball.find({ matchId, cycle, innings, over }).lean();
  const legalBalls = overBalls.filter((b) =>
    typeof b.isLegal === 'boolean'
      ? b.isLegal
      : b.extraType !== 'wide' && b.extraType !== 'no-ball' && b.extraType !== 'w' && b.extraType !== 'nb'
  ).length;

  if (legalBalls < 6) {
    return { scored: false, reason: 'incomplete' };
  }

  const totalRuns = overBalls.reduce((sum, b) => sum + (Number(b.runs) || 0), 0);
  const actualBucket = getBucketForRuns(totalRuns);

  // Ensure the OverResult gate document exists (safe under concurrent upserts).
  try {
    await OverResult.updateOne(
      { matchId, cycle, innings, over },
      {
        $setOnInsert: {
          matchId,
          cycle,
          innings,
          over,
          runs: totalRuns,
          bucket: actualBucket,
          scored: false,
        },
      },
      { upsert: true }
    );
  } catch (err) {
    if (!err || err.code !== 11000) {
      throw err;
    }
  }

  // Atomic claim: ONLY ONE execution transitions scored from false -> true.
  const claimed = await OverResult.findOneAndUpdate(
    { matchId, cycle, innings, over, scored: false },
    {
      $set: {
        scored: true,
        scoredAt: new Date(),
        runs: totalRuns,
        bucket: actualBucket,
      },
    },
    { returnDocument: 'after' }
  );

  if (!claimed) {
    return { scored: false, alreadyScored: true };
  }

  const predictions = await Prediction.find({ matchId, cycle, innings, over }).lean();
  const scoredResults = [];

  for (const pred of predictions) {
    const { points } = calculatePredictionPoints(pred.bucket, totalRuns);

    // Add points to LeaderboardScore BEFORE marking the prediction scored,
    // so retention cleanup deleting scored:true predictions can never drop uncounted points.
    await LeaderboardScore.findOneAndUpdate(
      { matchId, userId: pred.userId },
      {
        $inc: {
          points,
          predictionsScored: 1,
          correctCount: points === 10 ? 1 : 0,
          adjacentCount: points === 3 ? 1 : 0,
        },
        $set: {
          userName: pred.userName,
        },
      },
      { upsert: true, returnDocument: 'after' }
    );

    await Prediction.updateOne(
      { _id: pred._id },
      {
        $set: {
          scored: true,
          actualRuns: totalRuns,
          actualBucket,
          pointsAwarded: points,
        },
      }
    );

    scoredResults.push({
      userId: pred.userId.toString(),
      bucket: pred.bucket,
      points,
    });
  }

  const leaderboard = await getLeaderboard(matchId);
  predictionEvents.emit('leaderboard', {
    matchId,
    cycle,
    innings,
    over,
    actualRuns: totalRuns,
    actualBucket,
    leaderboard,
  });

  return {
    scored: true,
    runs: totalRuns,
    actualBucket,
    predictionsCount: scoredResults.length,
    scoredResults,
    leaderboard,
  };
}
