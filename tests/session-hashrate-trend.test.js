import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import vm from "node:vm";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const main = readFileSync(join(root, "src/main.js"), "utf8");

function loadRenderer() {
  const start = main.indexOf("function renderSessionHashrateTrend(");
  const end = main.indexOf("\n/* ==========================================================================", start);
  assert.ok(start >= 0 && end > start, "lightweight chart renderer must be extractable");
  const declaration = main.slice(start, end);
  return vm.runInNewContext(`(${declaration})`, {
    SERIES_LABELS: ["10s", "1m", "15m", "1h", "12h", "24h"],
    escapeHtml: value => String(value),
    formatHashrate: value => `${value} H/s`,
    Date,
  });
}

test("lightweight chart computes six independent series from every sample", () => {
  const render = loadRenderer();
  const samples = [
    { timestamp: 1000, hashrate: 10, hashrates: [10, 20, 30, 40, 50, 60] },
    { timestamp: 2000, hashrate: 15, hashrates: [15, 25, 35, 45, 55, 65] },
  ];
  const svg = render(samples, [true, true, true, true, true, true], 0);
  const pathTags = svg.match(/<path class="history-chart-line"\s[\s\S]*?\/>/g) || [];
  const paths = pathTags.map(tag => ({
    series: tag.match(/data-series="(\d+)"/)?.[1],
    d: tag.match(/d="([^"]+)"/)?.[1],
  }));

  assert.equal(paths.length, 6);
  assert.deepEqual(paths.map(path => path.series), ["0", "1", "2", "3", "4", "5"]);
  assert.equal(new Set(paths.map(path => path.d)).size, 6, "each time window needs its own coordinates");
  assert.equal((svg.match(/class="history-chart-point"/g) || []).length, 12);
});

test("series toggles bind at document scope and hidden series are omitted", () => {
  assert.match(main, /document\.querySelectorAll\("\.chart-series-toggle input\[type=checkbox\]"\)/);
  assert.doesNotMatch(main, /container\.querySelectorAll\("\.chart-series-toggle/);

  const render = loadRenderer();
  const svg = render([
    { timestamp: 1000, hashrate: 10, hashrates: [10, 20, 30, 40, 50, 60] },
  ], [true, false, true, false, false, false], 0);
  const series = [...svg.matchAll(/class="history-chart-line"\s+data-series="(\d+)"/g)].map(match => match[1]);
  assert.deepEqual(series, ["0", "2"]);
});
