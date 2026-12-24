/**
 * Pure cache-strategy helpers used by tests and mirrored in public/sw.js.
 */

const MATCHES_LIST_RE = /^\/api\/matches\/?$/;
const MATCH_BALLS_RE = /^\/api\/matches\/[^/]+\/balls\/?$/;
const STATIC_ASSET_RE = /\.(?:js|mjs|css|png|jpg|jpeg|svg|webp|ico|woff2?|webmanifest)$/i;

export function shouldHandleFetch({ method = 'GET', url = '', origin = '', upgrade = '' } = {}) {
  // Never intercept non-GET requests (POST predictions, chat, ask, simulate, etc.).
  if (String(method).toUpperCase() !== 'GET') {
    return 'ignore';
  }

  // Never intercept WebSocket upgrades.
  if (String(upgrade).toLowerCase() === 'websocket') {
    return 'ignore';
  }

  let parsed;
  try {
    parsed = new URL(url, origin || 'http://localhost');
  } catch {
    return 'ignore';
  }

  // Only handle same-origin http(s) requests.
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return 'ignore';
  }
  if (origin && parsed.origin !== origin) {
    return 'ignore';
  }

  const pathname = parsed.pathname;

  // Never intercept WebSocket endpoint or auth endpoints.
  if (pathname === '/ws' || pathname.startsWith('/ws/')) {
    return 'ignore';
  }
  if (pathname === '/api/auth' || pathname.startsWith('/api/auth/')) {
    return 'ignore';
  }
  if (pathname === '/api/admin' || pathname.startsWith('/api/admin/')) {
    return 'ignore';
  }

  // Network-first with cache fallback for scorecard endpoints only.
  if (MATCHES_LIST_RE.test(pathname) || MATCH_BALLS_RE.test(pathname)) {
    return 'network-first-api';
  }

  // Ignore all other API endpoints.
  if (pathname.startsWith('/api/')) {
    return 'ignore';
  }

  // Do not cache the service worker script itself via app-shell cache.
  if (pathname === '/sw.js') {
    return 'ignore';
  }

  // App shell (HTML navigations and static assets).
  if (pathname === '/' || pathname === '/index.html' || STATIC_ASSET_RE.test(pathname)) {
    return 'app-shell';
  }

  // SPA client-side routes (/login, /signup, /account).
  return 'app-shell';
}

export function getStaleCacheNames(existingNames = [], currentCaches = []) {
  const keep = new Set(currentCaches);
  return existingNames.filter((name) => !keep.has(name));
}

export function formatSavedTime(timestamp) {
  if (!timestamp) return '--:--';
  const d = new Date(timestamp);
  if (Number.isNaN(d.getTime())) return '--:--';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}
