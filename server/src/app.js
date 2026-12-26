import express from 'express';
import cors from 'cors';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import authRoutes from './routes/auth.js';
import matchRoutes from './routes/matches.js';
import pushRoutes from './routes/push.js';
import { getGoogleClientId } from './config.js';
import { getAdminStats } from './services/retentionService.js';
import { getSimulatorStatus } from './services/simulator.js';
import { requireAuth, requireAdmin } from './middleware/auth.js';
import { compressionMiddleware } from './middleware/compression.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_CLIENT_DIST = path.resolve(__dirname, '../../client/dist');

export function createApp({ serveStatic = true, clientDistPath = DEFAULT_CLIENT_DIST } = {}) {
  const app = express();

  app.use(cors());
  app.use(compressionMiddleware());
  app.use(express.json());

  // Catch invalid JSON bodies cleanly with HTTP 400.
  app.use((err, _req, res, next) => {
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Invalid JSON payload' });
    }
    return next(err);
  });

  app.get('/api/health', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  app.get('/api/config', (_req, res) => {
    res.status(200).json({ googleClientId: getGoogleClientId() });
  });

  app.get('/api/debug/simulator', (_req, res) => {
    res.status(200).json(getSimulatorStatus());
  });

  app.use('/api/auth', authRoutes);
  app.use('/api/matches', matchRoutes);
  app.use('/api/push', pushRoutes);

  // Server-enforced admin check route (used to verify requireAuth + requireAdmin).
  app.get('/api/admin/check', requireAuth, requireAdmin, (req, res) => {
    res.status(200).json({ status: 'ok', user: req.user });
  });

  app.get('/api/admin/stats', requireAuth, requireAdmin, async (_req, res, next) => {
    try {
      const stats = await getAdminStats();
      return res.status(200).json(stats);
    } catch (err) {
      return next(err);
    }
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  if (serveStatic && fs.existsSync(clientDistPath)) {
    app.use(express.static(clientDistPath));
    app.get(/^(?!\/(?:api|ws)(?:\/|$)).*/, (_req, res) => {
      res.sendFile(path.join(clientDistPath, 'index.html'));
    });
  }

  // Centralized error handler: never leak stack traces or secrets.
  app.use((err, _req, res, _next) => {
    console.error('Unhandled server error:', err?.message || err);
    res.status(500).json({ error: 'Internal server error' });
  });

  return app;
}
