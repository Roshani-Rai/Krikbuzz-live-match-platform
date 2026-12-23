import crypto from 'node:crypto';
import Redis from 'ioredis';

export const PUBSUB_CHANNEL = 'krikbuzz:events';
export const LEADER_LOCK_KEY = 'krikbuzz:simulator:leader';
export const CHAT_RATE_LIMIT_PREFIX = 'krikbuzz:rl:chat:';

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
    async acquireLeaderLock(ttlMs = 8000) {
      const res = await pub.set(lockKey, instanceId, 'PX', ttlMs, 'NX');
      return res === 'OK';
    },
    async renewLeaderLock(ttlMs = 8000) {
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

/**
 * Leader election using Redis SET NX PX with periodic renewal so only ONE instance
 * runs the ball simulator, and another instance automatically takes over if it dies.
 */
export function createLeaderElector({
  bus,
  onLeaderChange,
  ttlMs = 8000,
  checkIntervalMs = Math.max(200, Math.floor(ttlMs / 3)),
} = {}) {
  let isLeader = false;
  let stopped = false;
  let timer = null;

  function setLeadership(next) {
    if (isLeader === next) return;
    isLeader = next;
    if (onLeaderChange) {
      onLeaderChange(isLeader);
    }
  }

  async function tick() {
    if (stopped) return;
    try {
      if (isLeader) {
        const renewed = await bus.renewLeaderLock(ttlMs);
        if (!renewed) {
          setLeadership(false);
        }
      } else {
        const acquired = await bus.acquireLeaderLock(ttlMs);
        if (acquired) {
          setLeadership(true);
        }
      }
    } catch (err) {
      console.error(`[${bus.instanceId}] Leader election error:`, err?.message || err);
    }
  }

  return {
    get isLeader() {
      return isLeader;
    },
    async start() {
      if (bus.mode === 'local') {
        setLeadership(true);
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
        setLeadership(false);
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
