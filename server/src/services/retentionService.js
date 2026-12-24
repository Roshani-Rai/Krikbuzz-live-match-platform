import mongoose from 'mongoose';
import { Match } from '../models/Match.js';
import { Ball } from '../models/Ball.js';
import { Prediction } from '../models/Prediction.js';
import {
  getBallRetentionHours,
  getChatRetentionHours,
  getDbSizeLimitMb,
} from '../config.js';

export const RETENTION_INTERVAL_MS = 10 * 60 * 1000;
export const RETENTION_BATCH_SIZE = 500;
export const RETENTION_PAUSE_MS = 25;
export const MIN_EMERGENCY_RETENTION_HOURS = 6;
export const WARN_STORAGE_RATIO = 0.7;
export const CRITICAL_STORAGE_RATIO = 0.9;

let lastCleanupResult = null;

function sleep(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function getLastCleanupResult() {
  return lastCleanupResult;
}

export function resetLastCleanupResult() {
  lastCleanupResult = null;
}

/**
 * Computes storage pressure and effective ball retention window.
 * >= 70%: warning level. >= 90%: critical level + auto-shortens retention to min 6 hours.
 */
export function evaluateStoragePolicy({
  storageSizeBytes = 0,
  dbSizeLimitMb = getDbSizeLimitMb(),
  ballRetentionHours = getBallRetentionHours(),
} = {}) {
  const limitBytes = Math.max(1, dbSizeLimitMb) * 1024 * 1024;
  const usageRatio = storageSizeBytes / limitBytes;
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
 * Deletes expired balls (> retention window AND cycle < latest 2 cycles) in small
 * batches ordered along the (matchId, seq) index, with a short pause between batches.
 * Also deletes only already-scored predictions older than the retention window.
 * NEVER touches users, leaderboard totals, innings summaries, or Match counters.
 */
export async function runRetentionCleanup({
  now = () => Date.now(),
  ballRetentionHours = getBallRetentionHours(),
  dbSizeLimitMb = getDbSizeLimitMb(),
  batchSize = RETENTION_BATCH_SIZE,
  pauseMs = RETENTION_PAUSE_MS,
  statsProvider = () => readDatabaseStats(),
  logger = console,
} = {}) {
  const startedAt = new Date(now());
  const dbStats = await statsProvider();
  const policy = evaluateStoragePolicy({
    storageSizeBytes: dbStats.storageSizeBytes,
    dbSizeLimitMb,
    ballRetentionHours,
  });

  if (policy.warningLevel === 'critical') {
    logger.warn(
      `[retention] CRITICAL: DB storage at ${policy.usagePercent}% of ${dbSizeLimitMb} MB limit. Shortening ball retention to ${policy.effectiveBallRetentionHours}h.`
    );
  } else if (policy.warningLevel === 'warning') {
    logger.warn(
      `[retention] WARNING: DB storage at ${policy.usagePercent}% of ${dbSizeLimitMb} MB limit.`
    );
  }

  const cutoffDate = new Date(
    startedAt.getTime() - policy.effectiveBallRetentionHours * 3600 * 1000
  );

  const matches = await Match.find({}).select('_id cycle').lean();
  let deletedBalls = 0;
  let deletedPredictions = 0;
  let batchesRun = 0;

  for (const match of matches) {
    // Always preserve the current cycle AND the immediately previous cycle.
    const keepFromCycle = Math.max(1, (match.cycle || 1) - 1);
    if (keepFromCycle <= 1) {
      continue;
    }

    // Delete eligible balls in bounded batches using the (matchId, seq) index.
    while (true) {
      const candidates = await Ball.find({
        matchId: match._id,
        seq: { $gte: 1 },
        cycle: { $lt: keepFromCycle },
        createdAt: { $lt: cutoffDate },
      })
        .sort({ seq: 1 })
        .limit(batchSize)
        .select('_id seq')
        .lean();

      if (candidates.length === 0) break;

      const ids = candidates.map((doc) => doc._id);
      const delResult = await Ball.deleteMany({ _id: { $in: ids } });
      deletedBalls += delResult.deletedCount || 0;
      batchesRun += 1;

      if (candidates.length < batchSize) break;
      await sleep(pauseMs);
    }

    // Delete ONLY scored predictions older than the window and older than latest 2 cycles
    // so points already added to LeaderboardScore are never affected.
    const predResult = await Prediction.deleteMany({
      matchId: match._id,
      scored: true,
      cycle: { $lt: keepFromCycle },
      createdAt: { $lt: cutoffDate },
    });
    deletedPredictions += predResult.deletedCount || 0;
  }

  const result = {
    ranAt: startedAt.toISOString(),
    cutoffDate: cutoffDate.toISOString(),
    effectiveBallRetentionHours: policy.effectiveBallRetentionHours,
    warningLevel: policy.warningLevel,
    usagePercent: policy.usagePercent,
    deletedBalls,
    deletedPredictions,
    batchesRun,
  };

  lastCleanupResult = result;
  logger.log(
    `[retention] Cleanup done: deletedBalls=${deletedBalls} deletedPredictions=${deletedPredictions} batches=${batchesRun} retentionHours=${policy.effectiveBallRetentionHours}`
  );
  return result;
}

/**
 * Starts a periodic retention scheduler running every 10 minutes ONLY on the
 * single leader instance (Redis leader lock, or the sole instance when Redis is absent).
 */
export function startRetentionScheduler({
  isLeader = () => true,
  intervalMs = RETENTION_INTERVAL_MS,
  cleanupFn = runRetentionCleanup,
  logger = console,
} = {}) {
  let running = false;

  async function tick() {
    if (running) return;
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

  const timer = setInterval(() => {
    tick();
  }, intervalMs);

  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  return {
    tick,
    stop() {
      clearInterval(timer);
    },
  };
}

export async function getAdminStats({
  statsProvider = () => readDatabaseStats(),
} = {}) {
  const [ballCount, oldestBall, newestBall, dbStats] = await Promise.all([
    Ball.countDocuments({}),
    Ball.findOne({}).sort({ seq: 1 }).select('seq').lean(),
    Ball.findOne({}).sort({ seq: -1 }).select('seq').lean(),
    statsProvider(),
  ]);

  const ballRetentionHours = getBallRetentionHours();
  const chatRetentionHours = getChatRetentionHours();
  const dbSizeLimitMb = getDbSizeLimitMb();
  const policy = evaluateStoragePolicy({
    storageSizeBytes: dbStats.storageSizeBytes,
    dbSizeLimitMb,
    ballRetentionHours,
  });

  return {
    ballCount,
    oldestSeq: oldestBall ? oldestBall.seq : null,
    newestSeq: newestBall ? newestBall.seq : null,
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
      dbSizeLimitMb,
      warningLevel: policy.warningLevel,
    },
    lastCleanup: lastCleanupResult,
  };
}
