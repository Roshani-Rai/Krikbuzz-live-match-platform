import mongoose from 'mongoose';
import { Match } from '../models/Match.js';
import { Ball } from '../models/Ball.js';
import { Prediction } from '../models/Prediction.js';
import { InningsSummary } from '../models/InningsSummary.js';
import { PushSubscription } from '../models/PushSubscription.js';
import {
  getAutoReplayMaxBalls,
  getBallRetentionHours,
  getChatRetentionHours,
  getDbSizeLimitMb,
  getNotificationRetentionHours,
  getReplayMaxBalls,
} from '../config.js';

export const RETENTION_INTERVAL_MS = 10 * 60 * 1000;
export const RETENTION_INITIAL_DELAY_MS = 5 * 1000;
export const RETENTION_BATCH_SIZE = 500;
export const RETENTION_PAUSE_MS = 25;
export const MIN_KEEP_BALLS_PER_MATCH = 50;
export const PUSH_SUB_INACTIVE_DAYS = 7;
export const PUSH_SUB_INACTIVE_MS = PUSH_SUB_INACTIVE_DAYS * 24 * 60 * 60 * 1000;
export const MIN_EMERGENCY_RETENTION_HOURS = 24;
export const WARN_STORAGE_RATIO = 0.7;
export const CRITICAL_STORAGE_RATIO = 0.85;
export const SIMULATOR_BALLS_PER_HOUR = Math.round(3600 / 2.5); // 1,440 balls/hour at ~2.5s interval

let lastCleanupResult = null;
let loggedWarningLevel = 'ok';

function sleep(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function getLastCleanupResult() {
  return lastCleanupResult;
}

export function resetLastCleanupResult() {
  lastCleanupResult = null;
  loggedWarningLevel = 'ok';
}

/**
 * Computes storage pressure and effective ball retention window against DB_SIZE_LIMIT_MB.
 * >= 70%: warning level. >= 85%: critical level + auto-shortens retention down to min 24 hours.
 */
export function evaluateStoragePolicy({
  dataSizeBytes,
  storageSizeBytes = 0,
  dbSizeLimitMb = getDbSizeLimitMb(),
  ballRetentionHours = getBallRetentionHours(),
} = {}) {
  const measuredBytes =
    typeof dataSizeBytes === 'number' && Number.isFinite(dataSizeBytes)
      ? dataSizeBytes
      : storageSizeBytes;
  const limitBytes = Math.max(1, dbSizeLimitMb) * 1024 * 1024;
  const usageRatio = measuredBytes / limitBytes;
  const usagePercent = Math.round(usageRatio * 10000) / 100;

  let warningLevel = 'ok';
  let effectiveBallRetentionHours = ballRetentionHours;

  if (usageRatio >= CRITICAL_STORAGE_RATIO) {
    warningLevel = 'critical';
    effectiveBallRetentionHours = Math.min(
      ballRetentionHours,
      MIN_EMERGENCY_RETENTION_HOURS
    );
  } else if (usageRatio >= WARN_STORAGE_RATIO) {
    warningLevel = 'warning';
  }

  return {
    limitBytes,
    usageRatio,
    usagePercent,
    warningLevel,
    effectiveBallRetentionHours,
  };
}

export async function readDatabaseStats({ db = mongoose.connection.db } = {}) {
  if (!db || typeof db.stats !== 'function') {
    return { dataSizeBytes: 0, storageSizeBytes: 0 };
  }
  const stats = await db.stats();
  return {
    dataSizeBytes: Number(stats.dataSize) || 0,
    storageSizeBytes: Number(stats.storageSize) || 0,
  };
}

/**
 * Deletes expired balls (createdAt older than BALL_RETENTION_HOURS, always keeping
 * the newest 50 balls per match even if older than the window) in batches of 500
 * with a short pause between batches.
 * Also cleans up:
 * - Already-scored predictions older than the retention window
 * - Innings summaries older than the retention window (always keeping the latest per match)
 * - Push subscriptions inactive for more than 7 days
 * NEVER touches users, leaderboard totals, or Match counters/seq.
 */
export async function runRetentionCleanup({
  now = () => Date.now(),
  ballRetentionHours = getBallRetentionHours(),
  dbSizeLimitMb = getDbSizeLimitMb(),
  batchSize = RETENTION_BATCH_SIZE,
  pauseMs = RETENTION_PAUSE_MS,
  keepNewestBalls = MIN_KEEP_BALLS_PER_MATCH,
  pushInactiveMs = PUSH_SUB_INACTIVE_MS,
  statsProvider = () => readDatabaseStats(),
  logger = console,
} = {}) {
  const perfStart = Date.now();
  const startedAt = new Date(now());
  const dbStats = await statsProvider();
  const policy = evaluateStoragePolicy({
    dataSizeBytes: dbStats.dataSizeBytes,
    storageSizeBytes: dbStats.storageSizeBytes,
    dbSizeLimitMb,
    ballRetentionHours,
  });

  if (policy.warningLevel === 'critical' && loggedWarningLevel !== 'critical') {
    loggedWarningLevel = 'critical';
    logger.warn(
      `[retention] CRITICAL: DB data size at ${policy.usagePercent}% of ${dbSizeLimitMb} MB limit (>=85%). Reducing ball retention to ${policy.effectiveBallRetentionHours}h.`
    );
  } else if (policy.warningLevel === 'warning' && loggedWarningLevel === 'ok') {
    loggedWarningLevel = 'warning';
    logger.warn(
      `[retention] WARNING: DB data size at ${policy.usagePercent}% of ${dbSizeLimitMb} MB limit (>70%).`
    );
  } else if (policy.warningLevel === 'ok') {
    loggedWarningLevel = 'ok';
  }

  const cutoffDate = new Date(
    startedAt.getTime() - policy.effectiveBallRetentionHours * 3600 * 1000
  );
  const pushInactiveCutoff = new Date(startedAt.getTime() - pushInactiveMs);

  const matches = await Match.find({}).select('_id').lean();
  let deletedBalls = 0;
  let deletedPredictions = 0;
  let deletedSummaries = 0;
  let deletedPushSubscriptions = 0;
  let batchesRun = 0;

  for (const match of matches) {
    // Always preserve the newest `keepNewestBalls` (default 50) balls of a match,
    // even if their createdAt is older than the retention window.
    const newest = await Ball.find({ matchId: match._id })
      .sort({ seq: -1 })
      .limit(keepNewestBalls)
      .select('seq')
      .lean();

    if (newest.length >= keepNewestBalls) {
      const protectedFromSeq = newest[newest.length - 1].seq;

      // Delete eligible balls in bounded batches using indexes, pausing between batches
      // so the database and live feed are never blocked (handles large backlogs safely).
      while (true) {
        const candidates = await Ball.find({
          matchId: match._id,
          seq: { $lt: protectedFromSeq },
          createdAt: { $lt: cutoffDate },
        })
          .sort({ seq: 1 })
          .limit(batchSize)
          .select('_id')
          .lean();

        if (candidates.length === 0) break;

        const ids = candidates.map((doc) => doc._id);
        const delResult = await Ball.deleteMany({ _id: { $in: ids } });
        deletedBalls += delResult.deletedCount || 0;
        batchesRun += 1;

        if (candidates.length < batchSize) break;
        await sleep(pauseMs);
      }
    }

    // Delete ONLY already-scored predictions older than the retention window
    // so points already added to LeaderboardScore are never affected.
    const predResult = await Prediction.deleteMany({
      matchId: match._id,
      scored: true,
      createdAt: { $lt: cutoffDate },
    });
    deletedPredictions += predResult.deletedCount || 0;

    // Delete innings summaries older than the retention window, always keeping the latest per match.
    const latestSummary = await InningsSummary.findOne({ matchId: match._id })
      .sort({ cycle: -1, innings: -1, createdAt: -1 })
      .select('_id')
      .lean();

    if (latestSummary) {
      const sumResult = await InningsSummary.deleteMany({
        matchId: match._id,
        _id: { $ne: latestSummary._id },
        createdAt: { $lt: cutoffDate },
      });
      deletedSummaries += sumResult.deletedCount || 0;
    }
  }

  // Delete push subscriptions inactive for more than 7 days.
  const subResult = await PushSubscription.deleteMany({
    updatedAt: { $lt: pushInactiveCutoff },
  });
  deletedPushSubscriptions = subResult.deletedCount || 0;

  const durationMs = Math.max(0, Date.now() - perfStart);
  const totalDeleted =
    deletedBalls + deletedPredictions + deletedSummaries + deletedPushSubscriptions;

  const result = {
    ranAt: startedAt.toISOString(),
    cutoffDate: cutoffDate.toISOString(),
    effectiveBallRetentionHours: policy.effectiveBallRetentionHours,
    warningLevel: policy.warningLevel,
    usagePercent: policy.usagePercent,
    deletedBalls,
    deletedPredictions,
    deletedSummaries,
    deletedPushSubscriptions,
    batchesRun,
    durationMs,
  };

  lastCleanupResult = result;
  logger.log(
    `[retention] Cleanup deleted ${totalDeleted} docs (balls=${deletedBalls}, predictions=${deletedPredictions}, summaries=${deletedSummaries}, pushSubs=${deletedPushSubscriptions}) in ${durationMs}ms`
  );
  return result;
}

/**
 * Starts a retention scheduler that runs shortly after startup (initialDelayMs)
 * and then every 10 minutes ONLY on the single leader instance
 * (Redis leader lock, or the sole instance in SINGLE_INSTANCE mode).
 */
export function startRetentionScheduler({
  isLeader = () => true,
  initialDelayMs = RETENTION_INITIAL_DELAY_MS,
  intervalMs = RETENTION_INTERVAL_MS,
  cleanupFn = runRetentionCleanup,
  logger = console,
} = {}) {
  let running = false;
  let stopped = false;

  async function tick() {
    if (stopped || running) return;
    if (!isLeader()) return;
    running = true;
    try {
      await cleanupFn();
    } catch (err) {
      logger.error('[retention] Scheduled cleanup failed:', err?.message || err);
    } finally {
      running = false;
    }
  }

  let initialTimer = null;
  if (initialDelayMs >= 0 && Number.isFinite(initialDelayMs)) {
    initialTimer = setTimeout(() => {
      initialTimer = null;
      tick();
    }, initialDelayMs);
    if (typeof initialTimer.unref === 'function') {
      initialTimer.unref();
    }
  }

  const timer = setInterval(() => {
    tick();
  }, intervalMs);

  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  return {
    tick,
    stop() {
      stopped = true;
      if (initialTimer) {
        clearTimeout(initialTimer);
        initialTimer = null;
      }
      clearInterval(timer);
    },
  };
}

export async function readBallCollectionStats() {
  try {
    const db = mongoose.connection.db;
    if (!db || typeof db.command !== 'function') {
      return { avgBallDocSizeBytes: 0, ballCollectionBytes: 0 };
    }
    const stats = await db.command({ collStats: Ball.collection.name });
    return {
      avgBallDocSizeBytes: Math.round(Number(stats.avgObjSize) || 0),
      ballCollectionBytes: Number(stats.size) || 0,
    };
  } catch {
    return { avgBallDocSizeBytes: 0, ballCollectionBytes: 0 };
  }
}

export async function getAdminStats({
  statsProvider = () => readDatabaseStats(),
  ballStatsProvider = () => readBallCollectionStats(),
} = {}) {
  const [
    ballCount,
    oldestBallBySeq,
    oldestBallByCreatedAt,
    newestBall,
    dbStats,
    ballCollStats,
  ] = await Promise.all([
    Ball.countDocuments({}),
    Ball.findOne({}).sort({ seq: 1 }).select('seq createdAt').lean(),
    Ball.findOne({}).sort({ createdAt: 1 }).select('createdAt').lean(),
    Ball.findOne({}).sort({ seq: -1 }).select('seq').lean(),
    statsProvider(),
    ballStatsProvider(),
  ]);

  const ballRetentionHours = getBallRetentionHours();
  const chatRetentionHours = getChatRetentionHours();
  const notificationRetentionHours = getNotificationRetentionHours();
  const replayMaxBalls = getReplayMaxBalls();
  const autoReplayMaxBalls = getAutoReplayMaxBalls();
  const dbSizeLimitMb = getDbSizeLimitMb();
  const policy = evaluateStoragePolicy({
    dataSizeBytes: dbStats.dataSizeBytes,
    storageSizeBytes: dbStats.storageSizeBytes,
    dbSizeLimitMb,
    ballRetentionHours,
  });

  const avgBallDocSizeBytes = ballCollStats.avgBallDocSizeBytes;
  const projectedBallCount = Math.round(
    policy.effectiveBallRetentionHours * SIMULATOR_BALLS_PER_HOUR
  );
  const projectedSizeBytes = avgBallDocSizeBytes * projectedBallCount;

  return {
    ballCount,
    avgBallDocSizeBytes,
    projectedSizeBytes,
    projectedSizeMb: Math.round((projectedSizeBytes / (1024 * 1024)) * 100) / 100,
    projectedBallCount,
    freeLimitPercent: policy.usagePercent,
    oldestSeq: oldestBallBySeq ? oldestBallBySeq.seq : null,
    newestSeq: newestBall ? newestBall.seq : null,
    oldestBallCreatedAt: oldestBallByCreatedAt?.createdAt
      ? new Date(oldestBallByCreatedAt.createdAt).toISOString()
      : null,
    dbStats: {
      dataSizeBytes: dbStats.dataSizeBytes,
      storageSizeBytes: dbStats.storageSizeBytes,
      dataSizeMb: Math.round((dbStats.dataSizeBytes / (1024 * 1024)) * 100) / 100,
      storageSizeMb: Math.round((dbStats.storageSizeBytes / (1024 * 1024)) * 100) / 100,
      limitMb: dbSizeLimitMb,
      usagePercent: policy.usagePercent,
    },
    retention: {
      ballRetentionHours,
      effectiveBallRetentionHours: policy.effectiveBallRetentionHours,
      chatRetentionHours,
      notificationRetentionHours,
      replayMaxBalls,
      autoReplayMaxBalls,
      dbSizeLimitMb,
      warningLevel: policy.warningLevel,
    },
    lastCleanup: lastCleanupResult,
  };
}
