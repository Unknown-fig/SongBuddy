/**
 * SongBuddy PWA Service Worker
 * Version: 1.4.2
 * Provides the offline app shell and asset caching for the web/PWA build.
 * Native shells (Android APK, Electron) do not register this worker; they load
 * bundled assets directly and unregister any older worker on startup.
 */

const CACHE_NAME = 'songbuddy-app-v43';

// Core static assets to precache on install (query strings match index.html)
const PRECACHE_ASSETS = [
  '/',
  '/index.html',
  '/styles.css',
  '/styles.css?v=90',
  '/soft-indigo.css',
  '/soft-indigo.css?v=3',
  '/api-config.js',
  '/api-config.js?v=86',
  '/firebase-config.js',
  '/firebase-cloud.js',
  '/direct-stream.js',
  '/direct-stream.js?v=1',
  '/secondary-playback.js',
  '/secondary-playback.js?v=1',
  '/app.js',
  '/app.js?v=94',
  '/manifest.json',
  '/fonts/manrope-latin-wght-normal-DJf-PKTH.woff2',
  '/fonts/manrope-latin-ext-wght-normal-pZew50i2.woff2',
  '/assets/avatar-guest.svg',
  '/assets/icons/icon-192.png',
  '/assets/icons/icon-512.png',
  '/assets/icons/icon-maskable-192.png',
  '/assets/icons/icon-maskable-512.png',
  '/assets/icons/icon.svg'
];

// Install Event: Precache Application Shell, then activate immediately
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return Promise.allSettled(
        PRECACHE_ASSETS.map((url) =>
          cache.add(url).catch((err) => {
            console.warn('[SongBuddy SW] Precache skipped for', url, err);
          })
        )
      );
    }).then(() => {
      return self.skipWaiting();
    })
  );
});

// Activate Event: purge old caches, take control, and reload stale pages once.
//
// Why the reload: with the old stale-while-revalidate worker, the first page load
// after a deploy (or after installing a new APK that bundled an updated web app)
// was served the PREVIOUS index.html/app.js from cache. When a newer worker takes
// over after an older cache existed, navigate same-origin window clients once so
// they pick up the current shell immediately instead of on the next cold start.
//
// Why the reload runs AFTER waitUntil settles (not inside it): awaiting
// client.navigate() inside the activate event deadlocks in Android WebView — the
// navigation waits for this worker to finish activating while activation waits
// for the navigation, leaving the worker stuck in "activating" and the old shell
// on screen forever. Scheduling it on a timer lets the worker become active
// first, then the reload is served network-first by this new worker.
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const oldKeys = (await caches.keys()).filter((name) => name !== CACHE_NAME);
    await Promise.all(oldKeys.map((name) => {
      console.log('[SongBuddy SW] Removing deprecated cache:', name);
      return caches.delete(name);
    }));
    await self.clients.claim();
    if (oldKeys.length > 0) {
      setTimeout(async () => {
        try {
          const scope = self.registration.scope;
          const clientList = await self.clients.matchAll({ type: 'window', includeUncontrolled: false });
          for (const client of clientList) {
            if (!client.url || !client.url.startsWith(scope)) continue;
            if (typeof client.navigate === 'function') {
              Promise.resolve(client.navigate(client.url)).catch((navErr) => {
                console.warn('[SongBuddy SW] Client refresh skipped:', navErr);
              });
            }
          }
        } catch (e) {
          console.warn('[SongBuddy SW] Client refresh pass failed:', e);
        }
      }, 0);
    }
  })());
});

// Fetch Event: Intelligent Strategy per Resource Type
self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);

  // 1. Bypass audio streams, Range requests and non-GET requests
  if (url.pathname.startsWith('/api/stream') || request.headers.has('range') || request.method !== 'GET') {
    return;
  }

  // 2. Same-origin API routes only (web build). Cross-origin calls, such as the
  // hosted SongBuddy Cloud API used by the Android app, go straight to network.
  if (url.origin !== self.location.origin) {
    return;
  }

  if (url.pathname.startsWith('/api/')) {
    // Search is never cached here: the app keeps its own short-lived recent-search
    // cache and falls back to its built-in catalog when the backend is down.
    if (url.pathname === '/api/search') {
      event.respondWith(
        fetch(request).catch(() => new Response(
          JSON.stringify({ error: 'offline', message: 'Search requires a connection to the SongBuddy backend.' }),
          { status: 503, headers: { 'Content-Type': 'application/json' } }
        ))
      );
      return;
    }

    // Other API data: network-first with cache fallback
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.status === 200) {
            const respClone = response.clone();
            caches.open(CACHE_NAME).then((cache) => {
              cache.put(request, respClone);
            });
          }
          return response;
        })
        .catch(async () => {
          const cached = await caches.match(request);
          if (cached) return cached;
          return new Response(
            JSON.stringify({ error: 'offline', message: 'You are currently offline. Cached tracks and queue remain accessible.' }),
            { status: 503, headers: { 'Content-Type': 'application/json' } }
          );
        })
    );
    return;
  }

  // 3. Page navigations: network-first so a new deployment's index.html (and its
  // cache-busted ?v= assets) is picked up on the very next load. Offline falls
  // back to the cached shell.
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.status === 200) {
            const respClone = response.clone();
            caches.open(CACHE_NAME).then((cache) => {
              cache.put('/index.html', respClone);
            });
          }
          return response;
        })
        .catch(async () => {
          return (await caches.match('/index.html')) || (await caches.match('/')) || Response.error();
        })
    );
    return;
  }

  // 4. Remaining static assets: stale-while-revalidate
  event.respondWith(
    caches.match(request).then((cachedResponse) => {
      const fetchPromise = fetch(request)
        .then((networkResponse) => {
          if (networkResponse && networkResponse.status === 200) {
            const respClone = networkResponse.clone();
            caches.open(CACHE_NAME).then((cache) => {
              cache.put(request, respClone);
            });
          }
          return networkResponse;
        })
        .catch(() => cachedResponse || Response.error());

      return cachedResponse || fetchPromise;
    })
  );
});

// Handle incoming messages from the client
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});
