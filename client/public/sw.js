const CACHE_VERSION = '__SW_CACHE_VERSION__';
const APP_CACHE = `krikbuzz-shell-${CACHE_VERSION}`;
const DATA_CACHE = `krikbuzz-data-${CACHE_VERSION}`;
let PRECACHE_ASSETS = [];
try {
  PRECACHE_ASSETS = __PRECACHE_ASSETS__;
} catch {
  // Dev server serves sw.js unbuilt; skip precache so push notifications still work.
  PRECACHE_ASSETS = [];
}

const MATCHES_LIST_RE = /^\/api\/matches\/?$/;
const MATCH_BALLS_RE = /^\/api\/matches\/[^/]+\/balls\/?$/;
const STATIC_ASSET_RE = /\.(?:js|mjs|css|png|jpg|jpeg|svg|webp|ico|woff2?|webmanifest)$/i;

function classifyRequest(request) {
  if (request.method !== 'GET') return 'ignore';
  const upgrade = request.headers.get('upgrade') || '';
  if (upgrade.toLowerCase() === 'websocket') return 'ignore';

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return 'ignore';
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'ignore';
  if (url.origin !== self.location.origin) return 'ignore';

  const pathname = url.pathname;
  if (pathname === '/ws' || pathname.startsWith('/ws/')) return 'ignore';
  if (pathname === '/api/auth' || pathname.startsWith('/api/auth/')) return 'ignore';
  if (pathname === '/api/admin' || pathname.startsWith('/api/admin/')) return 'ignore';
  if (pathname === '/sw.js') return 'ignore';

  if (MATCHES_LIST_RE.test(pathname) || MATCH_BALLS_RE.test(pathname)) {
    return 'network-first-api';
  }
  if (pathname.startsWith('/api/')) return 'ignore';

  if (request.mode === 'navigate' || pathname === '/' || pathname === '/index.html') {
    return 'app-shell-nav';
  }
  if (STATIC_ASSET_RE.test(pathname)) {
    return 'app-shell-asset';
  }
  return 'app-shell-nav';
}

self.addEventListener('install', (event) => {
  const work =
    Array.isArray(PRECACHE_ASSETS) && PRECACHE_ASSETS.length > 0
      ? caches.open(APP_CACHE).then((cache) => cache.addAll(PRECACHE_ASSETS))
      : Promise.resolve();
  event.waitUntil(work.then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  const keep = new Set([APP_CACHE, DATA_CACHE]);
  event.waitUntil(
    caches
      .keys()
      .then((names) =>
        Promise.all(
          names
            .filter((name) => !keep.has(name))
            .map((name) => caches.delete(name))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const strategy = classifyRequest(event.request);
  if (strategy === 'ignore') return;

  if (strategy === 'network-first-api') {
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(DATA_CACHE).then((cache) => cache.put(event.request, copy));
          }
          return response;
        })
        .catch(async () => {
          const cached = await caches.match(event.request);
          if (cached) return cached;
          return new Response(
            JSON.stringify({ error: 'Offline and no cached scorecard data available.' }),
            {
              status: 503,
              headers: { 'Content-Type': 'application/json' },
            }
          );
        })
    );
    return;
  }

  if (strategy === 'app-shell-nav') {
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          if (response && response.ok) {
            const copy = response.clone();
            caches.open(APP_CACHE).then((cache) => cache.put('/index.html', copy));
          }
          return response;
        })
        .catch(async () => (await caches.match('/index.html')) || caches.match('/'))
    );
    return;
  }

  // app-shell-asset (hashed JS/CSS, icons, manifest)
  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) return cached;
      return fetch(event.request).then((response) => {
        if (response && response.ok) {
          const copy = response.clone();
          caches.open(APP_CACHE).then((cache) => cache.put(event.request, copy));
        }
        return response;
      });
    })
  );
});

self.addEventListener('push', (event) => {
  let payload = {
    title: 'Krikbuzz Live',
    body: 'WICKET! Check the live scorecard.',
    url: '/',
  };

  if (event.data) {
    try {
      const parsed = event.data.json();
      payload = {
        title: parsed.title || payload.title,
        body: parsed.body || payload.body,
        url: parsed.url || '/',
      };
    } catch {
      payload.body = event.data.text() || payload.body;
    }
  }

  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      tag: 'krikbuzz-wicket',
      renotify: true,
      data: { url: payload.url },
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = event.notification?.data?.url || '/';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if ('focus' in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })
  );
});
