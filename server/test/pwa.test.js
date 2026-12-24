import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  formatSavedTime,
  getStaleCacheNames,
  shouldHandleFetch,
} from '../../client/src/utils/swStrategy.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLIENT_PUBLIC = path.resolve(__dirname, '../../client/public');

describe('PWA service worker cache strategy helper', () => {
  const origin = 'http://localhost:5000';

  it('uses network-first-api for GET /api/matches and GET /api/matches/:id/balls', () => {
    assert.equal(
      shouldHandleFetch({ method: 'GET', url: `${origin}/api/matches`, origin }),
      'network-first-api'
    );
    assert.equal(
      shouldHandleFetch({ method: 'GET', url: `${origin}/api/matches/demo/balls?since=5`, origin }),
      'network-first-api'
    );
  });

  it('NEVER intercepts WebSocket, auth, POST requests, or other API endpoints', () => {
    assert.equal(
      shouldHandleFetch({ method: 'GET', url: `${origin}/ws?matchId=demo&since=0`, origin }),
      'ignore'
    );
    assert.equal(
      shouldHandleFetch({ method: 'GET', url: `${origin}/anything`, origin, upgrade: 'websocket' }),
      'ignore'
    );
    assert.equal(
      shouldHandleFetch({ method: 'POST', url: `${origin}/api/auth/login`, origin }),
      'ignore'
    );
    assert.equal(
      shouldHandleFetch({ method: 'GET', url: `${origin}/api/auth/me`, origin }),
      'ignore'
    );
    assert.equal(
      shouldHandleFetch({ method: 'POST', url: `${origin}/api/matches/demo/predictions`, origin }),
      'ignore'
    );
    assert.equal(
      shouldHandleFetch({ method: 'POST', url: `${origin}/api/matches/demo/chat`, origin }),
      'ignore'
    );
    assert.equal(
      shouldHandleFetch({ method: 'POST', url: `${origin}/api/matches/demo/ask`, origin }),
      'ignore'
    );
    assert.equal(
      shouldHandleFetch({ method: 'POST', url: `${origin}/api/matches/demo/simulate`, origin }),
      'ignore'
    );
    assert.equal(
      shouldHandleFetch({ method: 'GET', url: `${origin}/api/matches/demo/leaderboard`, origin }),
      'ignore'
    );
    assert.equal(
      shouldHandleFetch({ method: 'GET', url: `${origin}/sw.js`, origin }),
      'ignore'
    );
    assert.equal(
      shouldHandleFetch({ method: 'GET', url: 'https://api.groq.com/openai/v1/chat/completions', origin }),
      'ignore'
    );
  });

  it('serves app-shell for HTML navigations and static assets', () => {
    assert.equal(
      shouldHandleFetch({ method: 'GET', url: `${origin}/`, origin }),
      'app-shell'
    );
    assert.equal(
      shouldHandleFetch({ method: 'GET', url: `${origin}/login`, origin }),
      'app-shell'
    );
    assert.equal(
      shouldHandleFetch({ method: 'GET', url: `${origin}/assets/index-abc123.js`, origin }),
      'app-shell'
    );
    assert.equal(
      shouldHandleFetch({ method: 'GET', url: `${origin}/assets/index-abc123.css`, origin }),
      'app-shell'
    );
    assert.equal(
      shouldHandleFetch({ method: 'GET', url: `${origin}/manifest.webmanifest`, origin }),
      'app-shell'
    );
  });

  it('deletes only outdated versioned cache names on activate', () => {
    const stale = getStaleCacheNames(
      ['krikbuzz-shell-v1', 'krikbuzz-data-v1', 'krikbuzz-shell-v2', 'krikbuzz-data-v2', 'other-old'],
      ['krikbuzz-shell-v2', 'krikbuzz-data-v2']
    );
    assert.deepEqual(stale, ['krikbuzz-shell-v1', 'krikbuzz-data-v1', 'other-old']);
  });

  it('formats offline saved timestamp as HH:MM', () => {
    const ts = new Date(2026, 11, 25, 9, 5).getTime();
    assert.equal(formatSavedTime(ts), '09:05');
    assert.equal(formatSavedTime(null), '--:--');
  });

  it('includes a valid web app manifest and 192px + 512px PNG icons', () => {
    const manifestPath = path.join(CLIENT_PUBLIC, 'manifest.webmanifest');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

    assert.equal(manifest.name, 'Krikbuzz Live');
    assert.ok(manifest.short_name);
    assert.ok(manifest.theme_color);
    assert.equal(manifest.display, 'standalone');
    assert.equal(manifest.start_url, '/');

    for (const iconSize of ['192x192', '512x512']) {
      const icon = manifest.icons.find((i) => i.sizes === iconSize);
      assert.ok(icon, `expected manifest icon for ${iconSize}`);
      const iconFile = path.join(CLIENT_PUBLIC, icon.src.replace(/^\//, ''));
      assert.ok(fs.existsSync(iconFile), `expected icon file at ${iconFile}`);
      const bytes = fs.readFileSync(iconFile);
      assert.equal(bytes[0], 0x89);
      assert.equal(bytes[1], 0x50); // 'P'
      assert.equal(bytes[2], 0x4e); // 'N'
      assert.equal(bytes[3], 0x47); // 'G'
    }
  });
});
