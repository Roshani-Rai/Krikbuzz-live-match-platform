import http from 'node:http';
import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectDB, disconnectDB } from './db.js';
import { createApp } from './app.js';
import { getJwtSecret, getMongoUri, getPort } from './config.js';
import { Match } from './models/Match.js';
import { Ball } from './models/Ball.js';
import { User } from './models/User.js';
import { Prediction } from './models/Prediction.js';
import { OverResult } from './models/OverResult.js';
import { LeaderboardScore } from './models/LeaderboardScore.js';
import { ChatMessage } from './models/ChatMessage.js';
import { ensureDemoMatch, startDemoSimulator } from './services/simulator.js';
import { attachWebSocketHub } from './ws/hub.js';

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
    ]);
    await ensureDemoMatch();
    console.log('Database indexes synced and demo match ready.');
  } catch (err) {
    console.error(`Startup failed: ${err.message}`);
    process.exit(1);
  }

  const app = createApp();
  const port = getPort();
  const server = http.createServer(app);
  const wsHub = attachWebSocketHub(server);
  const simulator = startDemoSimulator({ intervalMs: 2500 });

  server.listen(port, () => {
    console.log(`Krikbuzz Live server listening on http://localhost:${port}`);
    console.log(`WebSocket hub listening on ws://localhost:${port}/ws`);
    console.log('Demo match simulator started (1 ball every 2.5s for match "demo")');
  });

  async function shutdown() {
    simulator.stop();
    await wsHub.close();
    server.close(async () => {
      await disconnectDB();
      process.exit(0);
    });
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

start();
