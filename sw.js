/* ==========================================================================
   Step Quest — sw.js
   Offline-capable, cache-first service worker. No frameworks/build step.

   !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!
   !! IMPORTANT: BUMP THIS VERSION STRING ON EVERY DEPLOY.                  !!
   !! If you ship changed HTML/CSS/JS without bumping CACHE, the old       !!
   !! cached files will keep being served to the phone and your changes   !!
   !! will appear to "not show up". Bump it EVERY TIME you deploy.         !!
   !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!
   ========================================================================== */
const CACHE = "step-quest-v1";

// Files that make up the installable app shell. Relative paths only —
// this app is deployed at https://getitkim.github.io/step-quest/ under a
// subpath, so no leading slashes anywhere.
const APP_SHELL = [
  "./",
  "./index.html",
  "./styles.css",
  "./app.js",
  "./manifest.webmanifest",
  "./icon.svg",
];

// ---------------------------------------------------------------------------
// Install: pre-cache the app shell so the first offline launch works.
// ---------------------------------------------------------------------------
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(APP_SHELL)).then(() => self.skipWaiting())
  );
});

// ---------------------------------------------------------------------------
// Activate: clean up any old-versioned caches from previous deploys.
// ---------------------------------------------------------------------------
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

// ---------------------------------------------------------------------------
// Fetch: cache-first. Only intercept same-origin GET requests — never touch
// non-GET (e.g. POST) or cross-origin requests (e.g. the Google Fonts CSS/
// font files), which just pass through to the network untouched.
// ---------------------------------------------------------------------------
self.addEventListener("fetch", (event) => {
  const request = event.request;

  if (request.method !== "GET") return; // never intercept non-GET
  if (new URL(request.url).origin !== self.location.origin) return; // never intercept cross-origin

  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached;
      return fetch(request)
        .then((networkResponse) => {
          // Stash a copy of newly-seen same-origin assets for next time.
          const copy = networkResponse.clone();
          caches.open(CACHE).then((cache) => cache.put(request, copy));
          return networkResponse;
        })
        .catch(() => {
          // Offline and not cached — for navigations, fall back to the
          // cached app shell index so the app still opens.
          if (request.mode === "navigate") {
            return caches.match("./index.html");
          }
          return undefined;
        });
    })
  );
});
