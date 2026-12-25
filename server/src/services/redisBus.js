import crypto from 'node:crypto';
import Redis from 'ioredis';

export const PUBSUB_CHANNEL = 'krikbuzz:events';
export const LEADER_LOCK_KEY = 'krikbuzz:simulator:leader';
export const CHAT_RATE_LIMIT_PREFIX = 'krikbuzz:rl:chat:';
export const DEFAULT_LEADER_LOCK_TTL_MS = 15_000;
export const DEFAULT_RENEW_INTERVAL_MS = 5_000;
export const DEFAULT_RENEW_RETRIES = 2;
export const DEFAULT_RETRY_DELAY_MS = 150;

const RELEASE_LOCK_LUA = `
  if redis.call("GET", KEYS[1]) == ARGV[1] then
    return redis.call("DEL", KEYS[1])
  else
    return 0
  end
`;

const RENEW_LOCK_LUA = `
  if redis.call("GET", KEYS[1]) == ARGV[1] then
    return redis.call("PEXPIRE", KEYS[1], ARGV[2])
  else
    return 0
  end
`;

const SLIDING_WINDOW_LUA = `
  local key = KEYS[1]
  local now = tonumber(ARGV[1])
  local windowMs = tonumber(ARGV[2])
  local maxCount = tonumber(ARGV[3])
  local member = ARGV[4]
  local cutoff = now - windowMs

  redis.call("ZREMRANGEBYSCORE", key, "-inf", cutoff)
  local count = redis.call("ZCARD", key)

  if count >= maxCount then
    local oldest = redis.call("ZRANGE", key, 0, 0, "WITHSCORES")
    local oldestTs = now
    if oldest and oldest[2] then
      oldestTs = tonumber(oldest[2])
    end
    local retryAfterMs = windowMs - (now - oldestTs)
    if retryAfterMs < 100 then retryAfterMs = 100 end
    return {0, retryAfterMs}
  end

  redis.call("ZADD", key, now, member)
  redis.call("PEXPIRE", key, windowMs)
  return {1, 0}
`;

export function createInstanceId() {
  return process.env.INSTANCE_ID || `inst-${process.pid}-${crypto.randomUUID().slice(0, 6)}`;
}

/**
 * Resolves single- vs multi-instance mode cleanly without opening any Redis socket
 * when SINGLE_INSTANCE is enabled (even if REDIS_URL is set).
 */
export function resolveRuntimeMode({ singleInstance = false, redisUrl = '' } = {}) {
  const trimmedUrl = typeof redisUrl === 'string' ? redisUrl.trim() : '';

  if (singleInstance) {
    return {
      mode: 'single',
      effectiveRedisUrl: '',
      banner: 'Mode: single instance (no Redis)',
      warning: null,
    };
  }

  if (trimmedUrl) {
    return {
      mode: 'multi',
      effectiveRedisUrl: trimmedUrl,
      banner: 'Mode: multi instance (Redis)',
      warning: null,
    };
  }

  return {
    mode: 'single',
    effectiveRedisUrl: '',
    banner: 'Mode: single instance (no Redis)',
    warning:
      'WARNING: SINGLE_INSTANCE is false and REDIS_URL is missing — falling back to single-instance mode.',
  };
}

/**
 * Creates a pub/sub + lock + rate-limit bus.
 * - When redisUrl (or pubClient/subClient) is provided: uses Redis across instances.
 * - When missing: falls back cleanly to local single-instance mode.
 */
export function createRedisBus({
  redisUrl = '',
  pubClient = null,
  subClient = null,
  instanceId = createInstanceId(),
  channel = PUBSUB_CHANNEL,
  lockKey = LEADER_LOCK_KEY,
} = {}) {
  const trimmedUrl = typeof redisUrl === 'string' ? redisUrl.trim() : '';
  const hasRedis = Boolean(trimmedUrl || (pubClient && subClient));

  if (!hasRedis) {
    const handlers = new Set();
    return {
      mode: 'local',
      instanceId,
      channel,
      lockKey,
      pubClient: null,
      subClient: null,
      async publish(event) {
        const envelope = { ...event, origin: instanceId };
        for (const handler of handlers) {
          handler(envelope);
        }
      },
      async subscribe(handler) {
        handlers.add(handler);
        return () => handlers.delete(handler);
      },
      async acquireLeaderLock() {
        return true;
      },
      async renewLeaderLock() {
        return true;
      },
      async releaseLeaderLock() {
        return true;
      },
      async close() {
        handlers.clear();
      },
    };
  }

  const ownsClients = !pubClient && !subClient;
  const pub = pubClient || new Redis(trimmedUrl, { maxRetriesPerRequest: 3 });
  const sub = subClient || new Redis(trimmedUrl, { maxRetriesPerRequest: 3 });
  const handlers = new Set();
  let subscribed = false;

  const onMessage = (incomingChannel, raw) => {
    if (incomingChannel !== channel) return;
    let event;
    try {
      event = JSON.parse(raw);
    } catch {
      return;
    }
    for (const handler of handlers) {
      handler(event);
    }
  };

  sub.on('message', onMessage);

  return {
    mode: 'redis',
    instanceId,
    channel,
    lockKey,
    pubClient: pub,
    subClient: sub,
    async publish(event) {
      const envelope = { ...event, origin: instanceId };
      await pub.publish(channel, JSON.stringify(envelope));
    },
    async subscribe(handler) {
      handlers.add(handler);
      if (!subscribed) {
        subscribed = true;
        await sub.subscribe(channel);
      }
      return () => handlers.delete(handler);
    },
    async acquireLeaderLock(ttlMs = DEFAULT_LEADER_LOCK_TTL_MS) {
      const res = await pub.set(lockKey, instanceId, 'PX', ttlMs, 'NX');
      return res === 'OK';
    },
    async renewLeaderLock(ttlMs = DEFAULT_LEADER_LOCK_TTL_MS) {
      const res = await pub.eval(RENEW_LOCK_LUA, 1, lockKey, instanceId, String(ttlMs));
      return Number(res) === 1;
    },
    async releaseLeaderLock() {
      const res = await pub.eval(RELEASE_LOCK_LUA, 1, lockKey, instanceId);
      return Number(res) === 1;
    },
    async close() {
      handlers.clear();
      sub.off('message', onMessage);
      if (subscribed) {
        subscribed = false;
        try {
          await sub.unsubscribe(channel);
        } catch {
          // Ignore close races.
        }
      }
      if (ownsClients) {
        await Promise.allSettled([pub.quit(), sub.quit()]);
      }
    },
  };
}

function sleep(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Leader election using Redis SET NX PX with compare-and-expire Lua renewal:
 * - Default TTL is 15s, renewed every 5s (1/3 of TTL).
 * - Retries transient renewal failures up to 2 times quickly.
 * - Keeps leadership during brief Redis outages while the lock TTL is still valid.
 * - Steps down immediately if another instance owns the lock or Redis stays unreachable past TTL.
 * - Logs lock id, renewal time, and reason strictly once per leadership change.
 */
export function createLeaderElector({
  bus,
  onLeaderChange,
  ttlMs = DEFAULT_LEADER_LOCK_TTL_MS,
  checkIntervalMs = Math.max(100, Math.floor(ttlMs / 3)),
  renewRetries = DEFAULT_RENEW_RETRIES,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  now = () => Date.now(),
  logger = console,
} = {}) {
  let isLeader = false;
  let stopped = false;
  let tickInFlight = false;
  let timer = null;
  let lockExpiresAt = 0;
  let lastRenewedAt = null;

  function formatRenewedAt() {
    return lastRenewedAt === null ? 'none' : new Date(lastRenewedAt).toISOString();
  }

  function setLeadership(next, reason) {
    if (isLeader === next) return;
    isLeader = next;
    const renewedAt = formatRenewedAt();
    logger.log(
      `[${bus.instanceId}] Leader lock ${next ? 'ACQUIRED' : 'LOST'} | lockKey=${bus.lockKey} | lockId=${bus.instanceId} | lastRenewedAt=${renewedAt} | reason=${reason}`
    );
    if (onLeaderChange) {
      onLeaderChange(isLeader, {
        reason,
        lockKey: bus.lockKey,
        lockId: bus.instanceId,
        lastRenewedAt: renewedAt,
      });
    }
  }

  async function renewWithRetries() {
    let lastError = null;
    for (let attempt = 0; attempt <= renewRetries; attempt += 1) {
      try {
        const renewed = await bus.renewLeaderLock(ttlMs);
        if (renewed) {
          const ts = now();
          lastRenewedAt = ts;
          lockExpiresAt = ts + ttlMs;
          return { ok: true };
        }
        // Lua returned 0: lock is missing or owned by another instance — step down immediately.
        return { ok: false, transient: false, reason: 'lock_owned_by_other_or_expired' };
      } catch (err) {
        lastError = err;
        if (attempt < renewRetries) {
          await sleep(retryDelayMs);
        }
      }
    }
    return { ok: false, transient: true, error: lastError };
  }

  async function tick() {
    if (stopped || tickInFlight) return;
    tickInFlight = true;
    try {
      if (isLeader) {
        const result = await renewWithRetries();
        if (result.ok) return;

        if (!result.transient) {
          lockExpiresAt = 0;
          setLeadership(false, result.reason);
          return;
        }

        // Transient Redis error: stay leader only while our last valid lock TTL has not expired.
        if (now() >= lockExpiresAt) {
          lockExpiresAt = 0;
          setLeadership(false, 'redis_unreachable_past_ttl');
        } else {
          logger.warn(
            `[${bus.instanceId}] Leader renewal temporarily failed (${result.error?.message || 'Redis unreachable'}); keeping lock while valid until ${new Date(lockExpiresAt).toISOString()}.`
          );
        }
      } else {
        const acquired = await bus.acquireLeaderLock(ttlMs);
        if (acquired) {
          const ts = now();
          lastRenewedAt = ts;
          lockExpiresAt = ts + ttlMs;
          setLeadership(true, 'lock_acquired');
        }
      }
    } catch (err) {
      logger.error(`[${bus.instanceId}] Leader election error:`, err?.message || err);
    } finally {
      tickInFlight = false;
    }
  }

  return {
    get isLeader() {
      return isLeader;
    },
    get lastRenewedAt() {
      return lastRenewedAt;
    },
    get lockExpiresAt() {
      return lockExpiresAt;
    },
    async start() {
      if (bus.mode === 'local') {
        const ts = now();
        lastRenewedAt = ts;
        lockExpiresAt = Infinity;
        setLeadership(true, 'local_single_instance');
        return true;
      }

      await tick();
      timer = setInterval(() => {
        tick();
      }, checkIntervalMs);
      if (typeof timer.unref === 'function') {
        timer.unref();
      }
      return isLeader;
    },
    tick,
    async stop({ release = true } = {}) {
      stopped = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      if (isLeader) {
        if (release) {
          try {
            await bus.releaseLeaderLock();
          } catch {
            // Ignore shutdown release errors.
          }
        }
        lockExpiresAt = 0;
        setLeadership(false, 'shutdown');
      }
    },
  };
}

/**
 * Redis-backed sliding-window rate limiter shared across all server instances.
 */
export function createRedisRateLimiter({
  redisClient,
  max = 5,
  windowMs = 10_000,
  keyPrefix = CHAT_RATE_LIMIT_PREFIX,
  now = () => Date.now(),
} = {}) {
  return {
    async check(userId) {
      const key = `${keyPrefix}${String(userId)}`;
      const currentTime = now();
      const member = `${currentTime}-${crypto.randomUUID().slice(0, 8)}`;
      const result = await redisClient.eval(
        SLIDING_WINDOW_LUA,
        1,
        key,
        String(currentTime),
        String(windowMs),
        String(max),
        member
      );
      const allowed = Number(result[0]) === 1;
      const retryAfterMs = Number(result[1]) || 0;
      return { allowed, retryAfterMs };
    },
    async reset() {
      // No-op in production; tests clear the fake Redis store directly.
    },
  };
}
