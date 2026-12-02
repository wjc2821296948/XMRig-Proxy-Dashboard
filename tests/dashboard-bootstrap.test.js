import { test } from "node:test";
import assert from "node:assert/strict";
import { initializeDashboard } from "../src/dashboard-bootstrap.js";

function createHarness(options = {}) {
  const events = [];
  let savedConfig = options.config === undefined ? { apiUrl: "http://proxy.test" } : options.config;
  const result = {
    events,
    get savedConfig() { return savedConfig; },
    set savedConfig(value) { savedConfig = value; },
    initialize: overrides => initializeDashboard({
      loadConfig: () => { events.push("load-config"); return savedConfig; },
      consumeConfigCleanupWarning: () => {
        events.push("consume-cleanup-warning");
        return options.cleanupWarning ?? false;
      },
      onConfigCleanupWarning: () => events.push("show-cleanup-warning"),
      loadActiveProfileId: () => {
        events.push("load-profile-id");
        return Object.hasOwn(options, "profileId") ? options.profileId : "profile-1";
      },
      renderCachedSummary: profileId => {
        events.push(`render-cache:${profileId}`);
        return options.hasCachedSummary ?? true;
      },
      renderSkeleton: (dashboard, count) => events.push(`render-skeleton:${dashboard}:${count}`),
      dashboard: "dashboard-element",
      fetchAndRender: async () => {
        events.push("fetch-and-render");
        await options.afterFetch?.(result);
      },
      onFetchError: error => events.push(`fetch-error:${error?.message || "unknown"}`),
      getConfig: () => { events.push("get-config"); return savedConfig; },
      startAutoRefresh: () => events.push("start-auto-refresh"),
      renderConnectForm: () => events.push("render-connect-form"),
      ...overrides,
    }),
  };
  return result;
}

test("startup with no saved connection renders the connect form without fetching", async () => {
  const harness = createHarness({ config: null });

  const result = await harness.initialize();

  assert.deepEqual(result, { status: "disconnected" });
  assert.deepEqual(harness.events, [
    "load-config",
    "consume-cleanup-warning",
    "render-connect-form",
  ]);
});

test("startup displays the cached profile before fetching and then starts polling", async () => {
  const harness = createHarness();

  const result = await harness.initialize();

  assert.deepEqual(result, { status: "connected" });
  assert.deepEqual(harness.events, [
    "load-config",
    "consume-cleanup-warning",
    "load-profile-id",
    "render-cache:profile-1",
    "fetch-and-render",
    "get-config",
    "start-auto-refresh",
  ]);
});

test("startup renders the loading skeleton before fetching when no cached summary exists", async () => {
  const harness = createHarness({ hasCachedSummary: false });

  await harness.initialize();

  assert.deepEqual(harness.events, [
    "load-config",
    "consume-cleanup-warning",
    "load-profile-id",
    "render-cache:profile-1",
    "render-skeleton:dashboard-element:6",
    "fetch-and-render",
    "get-config",
    "start-auto-refresh",
  ]);
});

test("startup falls back to the current profile when no profile is active", async () => {
  const harness = createHarness({ profileId: null });

  await harness.initialize();

  assert.ok(harness.events.includes("render-cache:current"));
});

test("startup does not restart polling when the initial fetch clears an invalid connection", async () => {
  const harness = createHarness({
    afterFetch: current => { current.savedConfig = null; },
  });

  const result = await harness.initialize();

  assert.deepEqual(result, { status: "disconnected" });
  assert.ok(harness.events.includes("fetch-and-render"));
  assert.ok(harness.events.indexOf("get-config") > harness.events.indexOf("fetch-and-render"));
  assert.equal(harness.events.includes("start-auto-refresh"), false);
});

test("startup reports unexpected fetch errors and keeps a saved connection eligible for retry", async () => {
  const failure = new Error("Unexpected render failure");
  const harness = createHarness({
    afterFetch: () => { throw failure; },
  });

  const result = await harness.initialize();

  // A transient internal failure does not invalidate saved credentials. Keep
  // auto-refresh enabled so the next attempt can recover the dashboard.
  assert.deepEqual(result, { status: "connected" });
  assert.ok(harness.events.includes("fetch-and-render"));
  assert.ok(harness.events.includes("fetch-error:Unexpected render failure"));
  assert.ok(harness.events.includes("start-auto-refresh"));
});

test("startup handles the saved-config cleanup warning before choosing the connection view", async () => {
  const harness = createHarness({ config: null, cleanupWarning: true });

  await harness.initialize();

  assert.deepEqual(harness.events, [
    "load-config",
    "consume-cleanup-warning",
    "show-cleanup-warning",
    "render-connect-form",
  ]);
});
