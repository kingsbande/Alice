// SPECTRA's service worker. It exists so the browser can install the app and so
// the interface still opens when the network is gone.
//
// Only the app's own static files are cached. `/api/` is never touched: a cached
// search result, verse or email draft would be a stale answer presented as a fresh
// one, and every API call is authenticated per request.

const VERSION = "spectra-v1";
const SHELL_CACHE = `${VERSION}-shell`;
const SHELL_FILES = [
  "/",
  "/index.html",
  "/styles.css",
  "/app.js",
  "/live.js",
  "/live-protocol.js",
  "/live-worklet.js",
  "/manifest.webmanifest",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/icon-maskable-512.png",
  "/icons/apple-touch-icon.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      // One missing file must not fail the whole install, which would leave the
      // app uninstallable over a single typo in this list.
      await Promise.allSettled(SHELL_FILES.map((file) => cache.add(file)));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(
        names
          .filter((name) => name.startsWith("spectra-") && name !== SHELL_CACHE)
          .map((name) => caches.delete(name)),
      );
      await self.clients.claim();
    })(),
  );
});

function isApiRequest(url) {
  return url.pathname === "/api" || url.pathname.startsWith("/api/");
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (isApiRequest(url)) return;

  if (request.mode === "navigate") {
    event.respondWith(navigationResponse(request));
    return;
  }

  event.respondWith(staleWhileRevalidate(request));
});

// Pages go to the network first so a fresh deploy is seen immediately, and fall
// back to the cached shell only when the network fails.
async function navigationResponse(request) {
  try {
    return await fetch(request);
  } catch {
    const cache = await caches.open(SHELL_CACHE);
    const cached = (await cache.match("/index.html")) || (await cache.match("/"));
    if (cached) return cached;
    return Response.error();
  }
}

// Static files are served from the cache at once and refreshed in the
// background, so the next load has the new version without a blank first paint.
async function staleWhileRevalidate(request) {
  const cache = await caches.open(SHELL_CACHE);
  const cached = await cache.match(request);

  const network = fetch(request)
    .then((response) => {
      if (response.ok && response.type === "basic") {
        cache.put(request, response.clone());
      }
      return response;
    })
    .catch(() => null);

  if (cached) return cached;

  const response = await network;
  return response || Response.error();
}
