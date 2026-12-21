import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { PUBLIC_ASSET_PATHS } from "../src/public-assets.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workerSource = readFileSync(join(root, "service-worker.js"), "utf8");
const SCOPE = "https://dashboard.example.test/app/";
const CACHE_PREFIX = "xmrig-proxy-dashboard-shell-";
const RESPONSE_ERROR = { type: "error", body: null };

function makeResponse(body, { ok = true, status = 200, type = "basic" } = {}) {
  return {
    body,
    ok,
    status,
    type,
    clone() {
      return makeResponse(body, { ok, status, type });
    },
  };
}

function createHarness(options = {}) {
  const listeners = new Map();
  const entries = new Map();
  const calls = {
    open: [],
    addAll: [],
    match: [],
    put: [],
    fetch: [],
    deleted: [],
  };
  const cache = {
    async addAll(paths) {
      calls.addAll.push(...paths);
      if (options.addAllError) throw options.addAllError;
      for (const path of paths) {
        const absoluteUrl = new URL(path, SCOPE);
        const relativePath = decodeURIComponent(absoluteUrl.pathname.slice(new URL(SCOPE).pathname.length));
        assert.ok(
          existsSync(join(root, relativePath)),
          `APP_SHELL asset does not exist: ${path}`,
        );
        entries.set(absoluteUrl.href, makeResponse(`cached:${path}`));
      }
    },
    async match(request) {
      calls.match.push(request);
      if (options.matchError) throw options.matchError;
      const key = typeof request === "string" ? new URL(request, SCOPE).href : request.url;
      return entries.get(key) ?? null;
    },
    async put(request, response) {
      calls.put.push(request);
      if (options.putError) throw options.putError;
      const key = typeof request === "string" ? new URL(request, SCOPE).href : request.url;
      entries.set(key, response);
    },
  };
  const cacheKeys = options.cacheKeys ?? [
    `${CACHE_PREFIX}v1`,
    `${CACHE_PREFIX}v2`,
    `${CACHE_PREFIX}v3`,
    `${CACHE_PREFIX}v4`,
    `${CACHE_PREFIX}app-shell-v2`,
    `${CACHE_PREFIX}app-shell-v3`,
    `${CACHE_PREFIX}app-shell-v0`,
    `${CACHE_PREFIX}app-shell-v1`,
    "unrelated-cache",
  ];
  const caches = {
    async open(name) {
      calls.open.push(name);
      if (options.openError) throw options.openError;
      return cache;
    },
    async keys() {
      return cacheKeys;
    },
    async delete(name) {
      calls.deleted.push(name);
      return true;
    },
  };
  const flags = { skipWaiting: false, claimed: false };
  const self = {
    registration: { scope: SCOPE },
    addEventListener(type, listener) {
      listeners.set(type, listener);
    },
    async skipWaiting() {
      flags.skipWaiting = true;
    },
    clients: {
      async claim() {
        flags.claimed = true;
      },
    },
  };
  const fetchImpl = options.fetch ?? (async request => {
    calls.fetch.push(request);
    return makeResponse(`network:${request.url}`);
  });
  const context = {
    self,
    caches,
    URL,
    Response: { error: () => RESPONSE_ERROR },
    fetch: async request => {
      calls.fetch.push(request);
      if (options.fetchError) throw options.fetchError;
      if (options.fetch) return options.fetch(request);
      return fetchImpl(request);
    },
  };

  vm.runInNewContext(workerSource, context, { filename: "service-worker.js" });

  async function runLifecycle(type) {
    let pending;
    const listener = listeners.get(type);
    assert.equal(typeof listener, "function", `missing ${type} listener`);
    listener({ waitUntil(promise) { pending = promise; } });
    assert.ok(pending, `${type} must register waitUntil()`);
    await pending;
  }

  async function runFetch(request) {
    let responsePromise;
    const listener = listeners.get("fetch");
    listener({
      request,
      respondWith(promise) {
        responsePromise = Promise.resolve(promise);
      },
    });
    return {
      intercepted: responsePromise !== undefined,
      response: responsePromise ? await responsePromise : undefined,
    };
  }

  return { listeners, entries, calls, flags, runLifecycle, runFetch };
}

test("install precaches every existing app-shell asset, including i18n and network status", async () => {
  const harness = createHarness();
  await harness.runLifecycle("install");

  assert.ok(harness.calls.addAll.includes("./src/i18n.js"));
  assert.ok(harness.calls.addAll.includes("./src/dashboard-bootstrap.js"));
  assert.ok(harness.calls.addAll.includes("./src/alert-preferences.js"));
  assert.ok(harness.calls.addAll.includes("./src/alert-notifications.js"));
  assert.ok(harness.calls.addAll.includes("./src/alert-rules.js"));
  assert.ok(harness.calls.addAll.includes("./src/i18n-ui.js"));
  assert.ok(harness.calls.addAll.includes("./src/locale-bootstrap.js"));
  assert.ok(harness.calls.addAll.includes("./src/network-status.js"));
  assert.ok(harness.calls.addAll.includes("./src/offline-snapshot.js"));
  assert.ok(harness.calls.addAll.includes("./index.html"));
  assert.equal(harness.flags.skipWaiting, true);
  assert.ok(harness.calls.open.every(name => name === `${CACHE_PREFIX}app-shell-v3`));
  assert.ok(harness.calls.addAll.includes("./icons/pwa-192.png"));
  assert.ok(harness.calls.addAll.includes("./icons/pwa-512.png"));
  assert.ok(harness.calls.addAll.includes("./icons/apple-touch-icon-180.png"));
  assert.ok(harness.calls.addAll.includes("./src/advanced-history-chart.js"));
  assert.ok(harness.calls.addAll.includes("./vendor/uplot/uPlot.iife.min.js"));
  assert.ok(harness.calls.addAll.includes("./vendor/uplot/uPlot.min.css"));
  const expectedAssets = [
    "./",
    ...PUBLIC_ASSET_PATHS
      .filter(asset => asset !== "service-worker.js")
      .map(asset => `./${asset}`),
  ].sort();
  assert.deepEqual(
    [...harness.calls.addAll].sort(),
    expectedAssets,
    "the active versioned shell cache must include every public asset except the worker script itself",
  );
});

test("offline interactive chart module and local uPlot assets are served from the app-shell cache", async () => {
  const harness = createHarness({ fetchError: new Error("offline") });
  await harness.runLifecycle("install");

  for (const path of [
    "./src/advanced-history-chart.js",
    "./vendor/uplot/uPlot.iife.min.js",
    "./vendor/uplot/uPlot.min.css",
  ]) {
    const url = new URL(path, SCOPE).href;
    const result = await harness.runFetch({ method: "GET", mode: "cors", url });

    assert.equal(result.intercepted, true, `${path} must be intercepted`);
    assert.equal(result.response.body, `cached:${path}`);
  }
});

test("installation fails rather than activating a partial app shell", async () => {
  const harness = createHarness({ addAllError: new Error("missing app-shell asset") });
  await assert.rejects(harness.runLifecycle("install"), /missing app-shell asset/);
  assert.equal(harness.flags.skipWaiting, false);
});

test("successful online navigation refreshes the cached index document", async () => {
  const networkResponse = makeResponse("fresh-index");
  const harness = createHarness({ fetch: async () => networkResponse });
  const request = {
    method: "GET",
    mode: "navigate",
    url: new URL("./", SCOPE).href,
  };

  const result = await harness.runFetch(request);

  assert.equal(result.intercepted, true);
  assert.equal(result.response, networkResponse);
  assert.equal(harness.calls.put.length, 1);
  assert.equal(harness.entries.get(new URL("./index.html", SCOPE).href).body, "fresh-index");
});

test("offline navigation falls back to the cached index document", async () => {
  const harness = createHarness({
    fetchError: new Error("offline"),
  });
  const cachedIndex = makeResponse("cached-index");
  harness.entries.set(new URL("./index.html", SCOPE).href, cachedIndex);

  const result = await harness.runFetch({
    method: "GET",
    mode: "navigate",
    url: new URL("./", SCOPE).href,
  });

  assert.equal(result.intercepted, true);
  assert.equal(result.response, cachedIndex);
});

test("offline navigation with a query string still falls back to the cached index document", async () => {
  const harness = createHarness({ fetchError: new Error("offline") });
  const cachedIndex = makeResponse("cached-index");
  harness.entries.set(new URL("./index.html", SCOPE).href, cachedIndex);

  const result = await harness.runFetch({
    method: "GET",
    mode: "navigate",
    url: new URL("./index.html?foo=bar", SCOPE).href,
  });

  assert.equal(result.intercepted, true);
  assert.equal(result.response, cachedIndex);
});

test("navigation falls back to the cached app shell for server-side 5xx responses", async () => {
  const cachedIndex = makeResponse("cached-index");
  const harness = createHarness({
    fetch: async () => makeResponse("server-error", { ok: false, status: 503 }),
  });
  harness.entries.set(new URL("./index.html", SCOPE).href, cachedIndex);

  const result = await harness.runFetch({
    method: "GET",
    mode: "navigate",
    url: new URL("./", SCOPE).href,
  });

  assert.equal(result.intercepted, true);
  assert.equal(result.response, cachedIndex);
});

test("navigation preserves client-side 4xx responses instead of masking them with cache", async t => {
  for (const status of [403, 404]) {
    await t.test(String(status), async () => {
      const clientError = makeResponse(`http-${status}`, { ok: false, status });
      const harness = createHarness({ fetch: async () => clientError });
      harness.entries.set(
        new URL("./index.html", SCOPE).href,
        makeResponse("cached-index"),
      );

      const result = await harness.runFetch({
        method: "GET",
        mode: "navigate",
        url: new URL("./", SCOPE).href,
      });

      assert.equal(result.intercepted, true);
      assert.equal(result.response, clientError);
      assert.equal(harness.calls.match.length, 0);
    });
  }
});

test("an app-shell cache miss fetches from the network and stores a successful response", async () => {
  const networkResponse = makeResponse("fresh-main");
  const harness = createHarness({ fetch: async () => networkResponse });
  const request = {
    method: "GET",
    mode: "cors",
    url: new URL("./src/main.js", SCOPE).href,
  };

  const result = await harness.runFetch(request);
  assert.equal(result.intercepted, true);
  assert.equal(result.response, networkResponse);
  assert.equal(harness.calls.fetch.length, 1);
  assert.equal(harness.calls.put.length, 1);
  assert.ok(harness.entries.has(request.url));
});

test("app-shell requests refresh cached files from the network while online", async () => {
  const cachedResponse = makeResponse("stale-main");
  const networkResponse = makeResponse("fresh-main");
  const harness = createHarness({ fetch: async () => networkResponse });
  const request = {
    method: "GET",
    mode: "cors",
    url: new URL("./src/main.js", SCOPE).href,
  };
  harness.entries.set(request.url, cachedResponse);

  const result = await harness.runFetch(request);

  assert.equal(result.intercepted, true);
  assert.equal(result.response, networkResponse);
  assert.equal(harness.calls.fetch.length, 1);
  assert.equal(harness.calls.match.length, 0);
  assert.equal(harness.calls.put.length, 1);
  assert.equal(harness.entries.get(request.url).body, "fresh-main");
});

test("app-shell requests use the cached file when the network is unavailable", async () => {
  const cachedResponse = makeResponse("cached-main");
  const harness = createHarness({ fetchError: new Error("offline") });
  const request = {
    method: "GET",
    mode: "cors",
    url: new URL("./src/main.js", SCOPE).href,
  };
  harness.entries.set(request.url, cachedResponse);

  const result = await harness.runFetch(request);

  assert.equal(result.intercepted, true);
  assert.equal(result.response, cachedResponse);
  assert.equal(harness.calls.fetch.length, 1);
  assert.equal(harness.calls.match.length, 1);
  assert.equal(harness.calls.put.length, 0);
});

test("app-shell requests fall back to cache on server-side 5xx responses", async () => {
  const cachedResponse = makeResponse("cached-main");
  const harness = createHarness({
    fetch: async () => makeResponse("server-error", { ok: false, status: 503 }),
  });
  const request = {
    method: "GET",
    mode: "cors",
    url: new URL("./src/main.js", SCOPE).href,
  };
  harness.entries.set(request.url, cachedResponse);

  const result = await harness.runFetch(request);

  assert.equal(result.response, cachedResponse);
  assert.equal(harness.calls.fetch.length, 1);
  assert.equal(harness.calls.match.length, 1);
  assert.equal(harness.calls.put.length, 0);
});

test("CacheStorage read failures do not break offline requests", async () => {
  const harness = createHarness({
    matchError: new Error("CacheStorage read denied"),
    fetchError: new Error("offline"),
  });
  const result = await harness.runFetch({
    method: "GET",
    mode: "cors",
    url: new URL("./src/main.js", SCOPE).href,
  });

  assert.equal(result.response, RESPONSE_ERROR);
  assert.equal(harness.calls.fetch.length, 1);
  assert.equal(harness.calls.match.length, 1);
});

test("CacheStorage write failures do not discard successful network responses", async () => {
  const networkResponse = makeResponse("network-survives-cache-write-error");
  const harness = createHarness({
    putError: new Error("CacheStorage write denied"),
    fetch: async () => networkResponse,
  });
  const result = await harness.runFetch({
    method: "GET",
    mode: "cors",
    url: new URL("./src/main.js", SCOPE).href,
  });

  assert.equal(result.response, networkResponse);
  assert.equal(harness.calls.fetch.length, 1);
  assert.equal(harness.calls.put.length, 1);
});

test("Proxy API and non-allowlisted same-origin resources bypass the Service Worker cache", async () => {
  const harness = createHarness();
  const requests = [
    {
      method: "GET",
      mode: "cors",
      url: new URL("./1/summary", SCOPE).href,
    },
    {
      method: "GET",
      mode: "cors",
      url: new URL("./not-in-app-shell.js", SCOPE).href,
    },
    {
      method: "POST",
      mode: "cors",
      url: new URL("./src/main.js", SCOPE).href,
    },
  ];

  for (const request of requests) {
    const result = await harness.runFetch(request);
    assert.equal(result.intercepted, false);
  }
  assert.equal(harness.calls.fetch.length, 0);
  assert.equal(harness.calls.match.length, 0);
  assert.equal(harness.calls.put.length, 0);
});

test("activation deletes only obsolete dashboard shell caches and claims clients", async () => {
  const harness = createHarness();
  await harness.runLifecycle("activate");

  assert.deepEqual(harness.calls.deleted, [
    `${CACHE_PREFIX}v1`,
    `${CACHE_PREFIX}v2`,
    `${CACHE_PREFIX}v3`,
    `${CACHE_PREFIX}v4`,
    `${CACHE_PREFIX}app-shell-v2`,
    `${CACHE_PREFIX}app-shell-v0`,
    `${CACHE_PREFIX}app-shell-v1`,
  ]);
  assert.ok(!harness.calls.deleted.includes(`${CACHE_PREFIX}app-shell-v3`), "the active cache must be retained");
  assert.ok(!harness.calls.deleted.includes("unrelated-cache"), "unrelated caches must be retained");
  assert.equal(harness.flags.claimed, true);
});
