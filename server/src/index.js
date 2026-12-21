import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectDB } from './db.js';
import { createApp } from './app.js';
import { getJwtSecret, getMongoUri, getPort } from './config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load .env from the repository root so npm start works from root or /server.
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

async function start() {
  try {
    getJwtSecret();
    await connectDB(getMongoUri());
  } catch (err) {
    console.error(`Startup failed: ${err.message}`);
    process.exit(1);
  }

  const app = createApp();
  const port = getPort();

  app.listen(port, () => {
    console.log(`Krikbuzz Live server listening on http://localhost:${port}`);
  });
}

start();
