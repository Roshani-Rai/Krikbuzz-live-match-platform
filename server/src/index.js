import http from 'node:http';
import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectDB, disconnectDB } from './db.js';
import { createApp } from './app.js';
import { getInstanceId, getJwtSecret, getMongoUri, getPort, getRedisUrl } from './config.js';
import { Match } from './models/Match.js';
import { Ball } from './models/Ball.js';
import { User } from './models/User.js';
import { Prediction } from './models/Prediction.js';
import { OverResult } from './models/OverResult.js';
import { LeaderboardScore } from './models/LeaderboardScore.js';
import { ChatMessage } from './models/ChatMessage.js';
import { InningsSummary } from './models/InningsSummary.js';
import { PushSubscription } from './models/PushSubscription.js';
import { WicketPushLog } from './models/WicketPushLog.js';
import { PasswordReset } from './models/PasswordReset.js';
import { ensureDemoMatch, startDemoSimulator } from './services/simulator.js';
import { attachWebSocketHub } from './ws/hub.js';
import {
  createLeaderElector,
  createRedisBus,
  createRedisRateLimiter,
} from './services/redisBus.js';
import { setDefaultChatRateLimiter } from './services/chatService.js';
import { initWebPush } from './services/pushService.js';
import { startRetentionScheduler } from './services/retentionService.js';
import {
  AUTH_RESET_RATE_LIMIT_MAX,
  AUTH_RESET_RATE_LIMIT_WINDOW_MS,
  setPasswordResetRateLimiters,
} from './services/passwordResetService.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load .env from the repository root so npm start works from root or /server.
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

async function start() {
  try {
    getJwtSecret();
    await connectDB(getMongoUri());
    await Promise.all([
      User.syncIndexes(),
      Match.syncIndexes(),
      Ball.syncIndexes(),
      Prediction.syncIndexes(),
      OverResult.syncIndexes(),
      LeaderboardScore.syncIndexes(),
      ChatMessage.syncIndexes(),
      InningsSummary.syncIndexes(),
      PushSubscription.syncIndexes(),
      WicketPushLog.syncIndexes(),
      PasswordReset.syncIndexes(),
    ]);
    await ensureDemoMatch();
    console.log('Database indexes synced and demo match ready.');
  } catch (err) {
    console.error(`Startup failed: ${err.message}`);
    process.exit(1);
  }

  const instanceId = getInstanceId();
  initWebPush();
  const redisUrl = getRedisUrl();
  const bus = createRedisBus({ redisUrl, instanceId });

  if (bus.mode === 'redis') {
    setDefaultChatRateLimiter(createRedisRateLimiter({ redisClient: bus.pubClient }));
    setPasswordResetRateLimiters({
      forgotIp: createRedisRateLimiter({
        redisClient: bus.pubClient,
        max: AUTH_RESET_RATE_LIMIT_MAX,
        windowMs: AUTH_RESET_RATE_LIMIT_WINDOW_MS,
        keyPrefix: 'krikbuzz:rl:forgot:ip:',
      }),
      forgotEmail: createRedisRateLimiter({
        redisClient: bus.pubClient,
        max: AUTH_RESET_RATE_LIMIT_MAX,
        windowMs: AUTH_RESET_RATE_LIMIT_WINDOW_MS,
        keyPrefix: 'krikbuzz:rl:forgot:email:',
      }),
      resetIp: createRedisRateLimiter({
        redisClient: bus.pubClient,
        max: AUTH_RESET_RATE_LIMIT_MAX,
        windowMs: AUTH_RESET_RATE_LIMIT_WINDOW_MS,
        keyPrefix: 'krikbuzz:rl:reset:ip:',
      }),
      resetToken: createRedisRateLimiter({
        redisClient: bus.pubClient,
        max: AUTH_RESET_RATE_LIMIT_MAX,
        windowMs: AUTH_RESET_RATE_LIMIT_WINDOW_MS,
        keyPrefix: 'krikbuzz:rl:reset:token:',
      }),
    });
    console.log(`[${instanceId}] Redis pub/sub & distributed chat rate limit enabled.`);
  } else {
    console.log(`[${instanceId}] REDIS_URL not set — running in single-instance local mode.`);
  }

  const app = createApp();
  const port = getPort();
  const server = http.createServer(app);
  const wsHub = attachWebSocketHub(server, { bus });
  await wsHub.ready;

  let simulator = null;
  const leaderElector = createLeaderElector({
    bus,
    onLeaderChange(isLeader) {
      if (isLeader) {
        if (!simulator) {
          simulator = startDemoSimulator({ intervalMs: 2500 });
          console.log(
            `[${instanceId}] Simulator LEADER acquired — bowling 1 ball every 2.5s for "demo".`
          );
        }
      } else if (simulator) {
        simulator.stop();
        simulator = null;
        console.log(`[${instanceId}] Simulator leadership lost — stopped local simulator.`);
      }
    },
  });

  await leaderElector.start();
  if (!leaderElector.isLeader) {
    console.log(`[${instanceId}] Simulator STANDBY — another instance holds the Redis lock.`);
  }

  const retentionScheduler = startRetentionScheduler({
    isLeader: () => leaderElector.isLeader,
  });

  server.listen(port, () => {
    console.log(`[${instanceId}] Krikbuzz Live listening on http://localhost:${port}`);
    console.log(`[${instanceId}] WebSocket hub listening on ws://localhost:${port}/ws`);
  });

  async function shutdown() {
    retentionScheduler.stop();
    await leaderElector.stop();
    if (simulator) {
      simulator.stop();
      simulator = null;
    }
    await wsHub.close();
    await bus.close();
    server.close(async () => {
      await disconnectDB();
      process.exit(0);
    });
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

start();
