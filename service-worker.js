const CACHE_PREFIX = "xmrig-proxy-dashboard-shell-";
const CACHE_NAME = `${CACHE_PREFIX}app-shell-v3`;
const APP_SHELL = [
  "./",
  "./index.html",
  "./styles.css",
  "./panel.png",
  "./manifest.webmanifest",
  "./icons/pwa-icon.svg",
  "./icons/pwa-192.png",
  "./icons/pwa-512.png",
  "./icons/apple-touch-icon-180.png",
  "./src/api.js",
  "./src/main.js",
  "./src/dashboard-bootstrap.js",
  "./src/alert-preferences.js",
  "./src/alert-notifications.js",
  "./src/alert-rules.js",
  "./src/status.js",
  "./src/storage.js",
  "./src/theme-color.js",
  "./src/keyboard-shortcuts.js",
  "./src/i18n.js",
  "./src/i18n-ui.js",
  "./src/locale-bootstrap.js",
  "./src/network-status.js",
  "./src/manual-refresh.js",
  "./src/visibility-refresh.js",
  "./src/visible-polling.js",
  "./src/escape-html.js",
  "./src/load-average.js",
  "./src/background-upload-guard.js",
  "./src/snapshot-export.js",
  "./src/metrics-history.js",
  "./src/offline-snapshot.js",
  "./src/ui.js",
  "./src/advanced-history-chart.js",
  "./vendor/uplot/uPlot.iife.min.js",
  "./vendor/uplot/uPlot.min.css",
];

const scopeUrl = new URL(self.registration.scope);
const indexUrl = new URL("./index.html", scopeUrl);
const rootUrl = new URL("./", scopeUrl);
const appShellUrls = new Set(APP_SHELL.map(path => new URL(path, scopeUrl).href));

/**
 * Cache reads are an optimization, not a prerequisite for serving the app.
 * A disabled or unavailable CacheStorage must therefore behave like a miss.
 */
async function matchCacheBestEffort(request) {
  try {
    const cache = await caches.open(CACHE_NAME);
    return await cache.match(request);
  } catch {
    return undefined;
  }
}

/** A failed cache write must never discard a successful network response. */
async function putCacheBestEffort(request, response) {
  try {
    const cache = await caches.open(CACHE_NAME);
    await cache.put(request, response);
  } catch {
    // Keep the network response usable when persistent storage is unavailable.
  }
}

self.addEventListener("install", event => {
  event.waitUntil((async () => {
    // Keep installation atomic: a missing app-shell asset must fail the update
    // rather than activate a worker that cannot serve the offline application.
    // The cache suffix versions its storage layout, not application content;
    // network-first fetches refresh app-shell files without manual cache bumps.
    const cache = await caches.open(CACHE_NAME);
    await cache.addAll(APP_SHELL);
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    try {
      const keys = await caches.keys();
      await Promise.all(keys
        .filter(key => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
        .map(async key => {
          try {
            await caches.delete(key);
          } catch {
            // An old cache that cannot be deleted must not prevent this worker
            // from taking control of the current page.
          }
        }));
    } catch {
      // Cache enumeration is best-effort; claiming clients is still useful.
    }
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", event => {
  const request = event.request;
  if (request.method !== "GET") return;

  const requestUrl = new URL(request.url);
  if (requestUrl.origin !== scopeUrl.origin) return;

  // Only the app's own entry points use the offline navigation fallback.
  if (
    request.mode === "navigate" &&
    (requestUrl.pathname === rootUrl.pathname || requestUrl.pathname === indexUrl.pathname)
  ) {
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        // Keep the offline navigation fallback current without requiring a
        // manual cache-name bump whenever index.html changes.
        if (response.ok && response.type === "basic") {
          await putCacheBestEffort(indexUrl.href, response.clone());
        }
        // A server-side failure may be temporary; keep explicit client errors
        // such as 403 and 404 visible instead of masking them with stale HTML.
        if (response.status < 500 || response.status > 599) return response;
      } catch {
        // Fall back to the app shell when the network request itself fails.
      }

      const cachedIndex = await matchCacheBestEffort(indexUrl.href);
      if (cachedIndex) return cachedIndex;
      const cachedRoot = await matchCacheBestEffort(rootUrl.href);
      return cachedRoot || Response.error();
    })());
    return;
  }

  // Proxy API calls, query-bearing URLs, and arbitrary same-origin resources
  // are deliberately excluded. Only exact app-shell URLs use this strategy.
  if (requestUrl.search || requestUrl.hash || !appShellUrls.has(requestUrl.href)) return;

  event.respondWith((async () => {
    try {
      const response = await fetch(request);
      if (response.ok && response.type === "basic") {
        await putCacheBestEffort(request, response.clone());
      } else if (response.status >= 500) {
        const cached = await matchCacheBestEffort(request);
        if (cached) return cached;
      }
      return response;
    } catch {
      const cached = await matchCacheBestEffort(request);
      return cached || Response.error();
    }
  })());
});
