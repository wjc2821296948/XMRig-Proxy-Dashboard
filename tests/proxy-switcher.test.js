import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = path => readFileSync(join(root, path), "utf8");

test("header exposes labelled Proxy and refresh-interval selectors", () => {
  const html = read("index.html");

  assert.match(html, /<label[^>]+for="proxySwitcher"/);
  assert.match(html, /<select[^>]+id="proxySwitcher"[^>]+aria-label="切换 Proxy"/);
  assert.match(html, /<select[^>]+id="refreshInterval"[^>]+aria-label="自动刷新间隔"/);
  for (const seconds of [5, 10, 30, 60, 120]) {
    assert.match(html, new RegExp(`<option value="${seconds}"[^>]*>${seconds}s</option>`));
  }
});

test("Proxy dropdown uses saved profiles and the shared reconnect flow", () => {
  const main = read("src/main.js");

  assert.match(main, /function populateProxySwitcher\(\)/);
  assert.match(main, /loadProfiles\(\)/);
  assert.match(main, /loadActiveProfileId\(\)/);
  assert.match(main, /option\.textContent = profile\.name/);
  assert.match(main, /option\.dataset\.userContent = "true"/);
  assert.match(main, /setActiveProfile\(requestedId\)/);
  assert.match(main, /await reconnectProfile\(profile\)/);
  assert.match(main, /openSettingsModal\("__new__"\)/);
  assert.match(main, /storageFailureMessage\(/);
});

test("refresh selector persists a valid interval and restarts polling", () => {
  const main = read("src/main.js");

  assert.match(main, /function syncRefreshIntervalSelector\(\)/);
  assert.match(main, /getActiveProfile\(\)/);
  assert.match(main, /Number\.isInteger\(refreshInterval\)/);
  assert.match(main, /refreshInterval < 1 \|\| refreshInterval > 120/);
  assert.match(main, /saveProfile\(\{ \.\.\.activeProfile, refreshInterval \}\)/);
  assert.match(main, /if \(!savedProfile\)/);
  assert.match(main, /stopAutoRefresh\(\);\s*startAutoRefresh\(\);/);
});

test("compact header selectors have responsive focusable styling", () => {
  const css = read("styles.css");

  assert.match(css, /\.input-field-sm\s*\{[^}]*min-height:\s*30px/s);
  assert.match(css, /\.input-field-sm:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--accent-copper\)/s);
  assert.match(css, /@media \(max-width: 768px\)[\s\S]*?\.header-actions \.input-field-sm\s*\{[^}]*width:\s*100%/s);
});
