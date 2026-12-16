import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createContext, runInContext } from "node:vm";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const read = relativePath => readFileSync(join(root, relativePath), "utf8");
const mainSource = read("src/main.js");

// Extract chart-related constants and functions from main.js
const chartStart = mainSource.indexOf("const CHART_SERIES_KEY = \"chartSeriesVisibility\";");
const chartEnd = mainSource.indexOf("function disposeAdvancedHistoryChart() {");
assert.ok(chartStart >= 0 && chartEnd > chartStart, "chart state block not found");
const chartSource = mainSource.slice(chartStart, chartEnd);

// Extract renderSessionHashrateTrend function
const renderStart = mainSource.indexOf("function renderSessionHashrateTrend(samples");
const renderEnd = mainSource.indexOf("/* ==========================================================================",
  renderStart);
assert.ok(renderStart >= 0 && renderEnd > renderStart, "render function not found");
const renderSource = mainSource.slice(renderStart, renderEnd);

// Extract initHistoryChartControls and rerenderHistoryChart
const initControlsStart = mainSource.indexOf("function initHistoryChartControls() {");
const initControlsEnd = mainSource.indexOf("/* ==========================================================================",
  initControlsStart);
assert.ok(initControlsStart >= 0 && initControlsEnd > initControlsStart, "initControls not found");
const initControlsSource = mainSource.slice(initControlsStart, initControlsEnd);

// Helper: create a fresh VM context with sessionStorage shim and required stubs
function createChartContext() {
  const store = new Map();
  const sessionStorage = {
    getItem(key) { return store.get(key) ?? null; },
    setItem(key, value) { store.set(key, String(value)); },
    removeItem(key) { store.delete(key); },
    clear() { store.clear(); },
  };
  const escapeHtml = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  const formatHashrate = h => `${h} H/s`;
  const showToast = () => {}; // no-op

  const ctx = createContext({
    sessionStorage,
    escapeHtml,
    formatHashrate,
    showToast,
    console: { debug: () => {} },
    Date,
    Array,
    Object,
    Math,
    String,
    Number,
    JSON,
  });

  // Execute chart state block + render + initControls in same context so they share state
  const combined = `
    ${chartSource}
    ${renderSource}
    ${initControlsSource}
    // expose for tests
    this.chartApi = {
      getSeries: () => chartSeriesVisibility,
      getTimeRange: () => chartTimeRangeMs,
      getLabels: () => SERIES_LABELS,
      loadChartState,
      saveChartSeriesVisibility,
      saveChartTimeRange,
      initHistoryChartControls,
      rerenderHistoryChart,
      renderSessionHashrateTrend,
    };
  `;
  runInContext(combined, ctx, { filename: "main-chart.js" });
  return { ctx, sessionStorage };
}

test("loadChartState restores series visibility and time range from sessionStorage", t => {
  const { ctx, sessionStorage } = createChartContext();
  sessionStorage.setItem("chartSeriesVisibility", JSON.stringify([true, false, true, false, true, false]));
  sessionStorage.setItem("chartTimeRange", "30000");
  runInContext("chartApi.loadChartState();", ctx);
  assert.deepEqual(Array.from(ctx.chartApi.getSeries()), [true, false, true, false, true, false]);
  assert.equal(ctx.chartApi.getTimeRange(), 30000);
});

test("loadChartState ignores corrupted sessionStorage values", t => {
  const { ctx, sessionStorage } = createChartContext();
  sessionStorage.setItem("chartSeriesVisibility", "not json");
  sessionStorage.setItem("chartTimeRange", "abc");
  // should not throw
  runInContext("chartApi.loadChartState();", ctx);
  // defaults preserved
  assert.strictEqual(JSON.stringify(ctx.chartApi.getSeries()), JSON.stringify([true, true, true, true, true, true]));
  assert.strictEqual(ctx.chartApi.getTimeRange(), 0);
});

test("loadChartState rejects non-boolean series entries instead of coercing them", t => {
  const { ctx, sessionStorage } = createChartContext();
  sessionStorage.setItem("chartSeriesVisibility", JSON.stringify(["false", false, true, true, true, true]));
  runInContext("chartApi.loadChartState();", ctx);
  assert.deepEqual(Array.from(ctx.chartApi.getSeries()), [true, true, true, true, true, true]);
});

test("loadChartState accepts only the supported all-session and 30-second ranges", t => {
  for (const [stored, expected] of [["0", 0], ["30000", 30000], ["3600000", 0], ["86400000", 0], ["-1", 0]]) {
    const { ctx, sessionStorage } = createChartContext();
    sessionStorage.setItem("chartTimeRange", stored);
    runInContext("chartApi.loadChartState();", ctx);
    assert.equal(ctx.chartApi.getTimeRange(), expected, `stored range ${stored}`);
  }
});

test("time range options are limited to coverage the session store can provide", t => {
  const { ctx } = createChartContext();
  const options = runInContext("TIME_RANGE_OPTIONS.map(option => option.value)", ctx);
  assert.deepEqual(Array.from(options), [0, 30000]);
});

test("renderSessionHashrateTrend produces six separate series lines when hashrates present", t => {
  const { ctx } = createChartContext();
  // five samples, each with six hashrate windows
  const samples = [
    { timestamp: 1000, hashrate: 10, hashrates: [10, 20, 30, 40, 50, 60], miners: 1, workers: 1 },
    { timestamp: 2000, hashrate: 15, hashrates: [15, 25, 35, 45, 55, 65], miners: 1, workers: 1 },
    { timestamp: 3000, hashrate: 12, hashrates: [12, 22, 32, 42, 52, 62], miners: 1, workers: 1 },
    { timestamp: 4000, hashrate: 18, hashrates: [18, 28, 38, 48, 58, 68], miners: 1, workers: 1 },
    { timestamp: 5000, hashrate: 14, hashrates: [14, 24, 34, 44, 54, 64], miners: 1, workers: 1 },
  ];
  const allVisible = [true, true, true, true, true, true];
  // Use timeRangeMs = 0 to disable filtering (Date.now is far in future)
  const svg = runInContext(`chartApi.renderSessionHashrateTrend(${JSON.stringify(samples)}, ${JSON.stringify(allVisible)}, 0)`, ctx);
  // Should contain six distinct line paths with different stroke colours (CSS var)
  assert.match(svg, /var\(--chart-blue\)/);
  assert.match(svg, /var\(--chart-purple\)/);
  assert.match(svg, /var\(--chart-cyan\)/);
  assert.match(svg, /var\(--chart-green\)/);
  assert.match(svg, /var\(--chart-yellow\)/);
  assert.match(svg, /var\(--chart-red\)/);
  // Area path from first visible series
  assert.ok(svg.includes('class="history-chart-area"'));
});

test("renderSessionHashrateTrend hides series lines when visibility is false", t => {
  const { ctx } = createChartContext();
  const samples = [
    { timestamp: 1000, hashrate: 10, hashrates: [10, 20, 30, 40, 50, 60], miners: 1, workers: 1 },
    { timestamp: 2000, hashrate: 15, hashrates: [15, 25, 35, 45, 55, 65], miners: 1, workers: 1 },
  ];
  const hidden = [true, false, true, false, true, false];
  // Use timeRangeMs = 0 to disable filtering
  const svg = runInContext(`chartApi.renderSessionHashrateTrend(${JSON.stringify(samples)}, ${JSON.stringify(hidden)}, 0)`, ctx);
  // Only visible series have stroke attributes
  assert.match(svg, /var\(--chart-blue\)/);
  assert.match(svg, /var\(--chart-purple\)/);
  assert.doesNotMatch(svg, /var\(--chart-cyan\)/);
  assert.doesNotMatch(svg, /var\(--chart-green\)/);
  assert.match(svg, /var\(--chart-yellow\)/);
  assert.doesNotMatch(svg, /var\(--chart-red\)/);
});

test("rendered series colors are not overridden by shared chart CSS", t => {
  const { ctx } = createChartContext();
  const samples = [
    { timestamp: 1000, hashrate: 10, hashrates: [10, 20, 30, 40, 50, 60], miners: 1, workers: 1 },
    { timestamp: 2000, hashrate: 15, hashrates: [15, 25, 35, 45, 55, 65], miners: 1, workers: 1 },
  ];
  const svg = runInContext(`chartApi.renderSessionHashrateTrend(${JSON.stringify(samples)}, [true,true,true,true,true,true], 0)`, ctx);
  const colors = ["blue", "purple", "cyan", "green", "yellow", "red"];
  for (const color of colors) {
    assert.ok(svg.includes(`stroke="var(--chart-${color})"`), `${color} line`);
    assert.ok(svg.includes(`fill="var(--chart-${color})"`), `${color} point`);
  }

  const css = read("styles.css");
  const lineRule = css.match(/\.history-chart-line\s*\{[^}]*\}/s)?.[0];
  const pointRule = css.match(/\.history-chart-point\s*\{[^}]*\}/s)?.[0];
  assert.ok(lineRule && pointRule, "shared chart rules must exist");
  assert.doesNotMatch(lineRule, /stroke\s*:/);
  assert.doesNotMatch(pointRule, /fill\s*:/);
});

test("series legend uses the same validated fixed palette as chart marks", () => {
  assert.match(mainSource, /const CHART_COLORS = \[\s*"var\(--chart-blue\)",\s*"var\(--chart-cyan\)",\s*"var\(--chart-yellow\)",\s*"var\(--chart-green\)",\s*"var\(--chart-purple\)",\s*"var\(--chart-red\)",\s*\]/);
  assert.match(mainSource, /class="chart-series-swatch" style="--series-color:\$\{CHART_COLORS\[i\]\}" aria-hidden="true"><\/span>/);
  const css = read("styles.css");
  assert.match(css, /\.chart-series-swatch\s*\{[^}]*background:\s*var\(--series-color\)/s);
});

test("renderSessionHashrateTrend filters samples by time range", t => {
  const { ctx } = createChartContext();
  const now = Date.now();
  const samples = [
    { timestamp: now - 7200000, hashrate: 5, hashrates: [5,0,0,0,0,0], miners: 1, workers: 1 }, // 2h ago
    { timestamp: now - 3540000, hashrate: 10, hashrates: [10,0,0,0,0,0], miners: 1, workers: 1 }, // 59m ago
    { timestamp: now - 1800000, hashrate: 15, hashrates: [15,0,0,0,0,0], miners: 1, workers: 1 }, // 30m ago
  ];
  // 1h range -> only last two
  const svg1h = runInContext(`chartApi.renderSessionHashrateTrend(${JSON.stringify(samples)}, [true,true,true,true,true,true], 3600000)`, ctx);
  // 6h range -> all three
  const svg6h = runInContext(`chartApi.renderSessionHashrateTrend(${JSON.stringify(samples)}, [true,true,true,true,true,true], 21600000)`, ctx);
  // Count circle points — each visible series gets one point per sample
  // Samples have hashrates [value,0,0,0,0,0], so only series 0 has non-zero values,
  // but all 6 series are visible and should render points (including zero values)
  const circles1h = (svg1h.match(/class="history-chart-point"/g) || []).length;
  const circles6h = (svg6h.match(/class="history-chart-point"/g) || []).length;
  assert.equal(circles1h, 12); // 6 series × 2 samples in 1h range
  assert.equal(circles6h, 18); // 6 series × 3 samples in 6h range
});

test("saveChartSeriesVisibility persists toggles", t => {
  const { ctx, sessionStorage } = createChartContext();
  // mutate internal state via context
  runInContext("chartSeriesVisibility[1] = false; chartApi.saveChartSeriesVisibility();", ctx);
  const stored = JSON.parse(sessionStorage.getItem("chartSeriesVisibility"));
  assert.deepEqual(stored, [true, false, true, true, true, true]);
});

test("saveChartTimeRange persists selection", t => {
  const { ctx, sessionStorage } = createChartContext();
  runInContext("chartTimeRangeMs = 30000; chartApi.saveChartTimeRange();", ctx);
  assert.equal(sessionStorage.getItem("chartTimeRange"), "30000");
});

test("direct state mutation reflects in getters", t => {
  const { ctx } = createChartContext();
  // mutate internal state directly
  runInContext("chartSeriesVisibility[1] = false; chartTimeRangeMs = 30000;", ctx);
  assert.strictEqual(JSON.stringify(ctx.chartApi.getSeries()), JSON.stringify([true, false, true, true, true, true]));
  assert.strictEqual(ctx.chartApi.getTimeRange(), 30000);
});

test("rerenderHistoryChart disposes uPlot and updates button/status when filters change", () => {
  const main = read("src/main.js");
  const rerenderStart = main.indexOf("function rerenderHistoryChart()");
  const rerenderEnd = main.indexOf("/* ==========================================================================", rerenderStart);
  assert.notEqual(rerenderStart, -1);
  assert.notEqual(rerenderEnd, -1);
  const rerenderBody = main.slice(rerenderStart, rerenderEnd);

  // Must dispose uPlot when enabled
  assert.match(rerenderBody, /if \(advancedHistoryChartEnabled\)/);
  assert.match(rerenderBody, /advancedHistoryChartEnabled = false/);
  assert.match(rerenderBody, /disposeAdvancedHistoryChart\(\)/);

  // Must update button text and aria-pressed
  assert.match(rerenderBody, /button\.textContent = "启用交互式图表"/);
  assert.match(rerenderBody, /button\.setAttribute\("aria-pressed", "false"\)/);

  // Must update status text
  assert.match(rerenderBody, /status\.textContent = "当前使用轻量 SVG 图表。"/);
});

test("history chart markers retain their source sample index", () => {
  const main = read("src/main.js");
  const renderStart = main.indexOf("function renderSessionHashrateTrend");
  const renderEnd = main.indexOf("/* ==========================================================================", renderStart);
  assert.notEqual(renderStart, -1);
  assert.notEqual(renderEnd, -1);
  const renderBody = main.slice(renderStart, renderEnd);

  // Markers retain sampleIndex so each point stays tied to its source sample.
  assert.match(renderBody, /sampleIndex,/);
  assert.match(renderBody, /data-sample-index="\$\{point\.sampleIndex\}"/);
});

test("SVG aria-label uses filteredSamples.length not points.length", () => {
  const main = read("src/main.js");
  const renderStart = main.indexOf("function renderSessionHashrateTrend");
  const renderEnd = main.indexOf("/* ==========================================================================", renderStart);
  assert.notEqual(renderStart, -1);
  assert.notEqual(renderEnd, -1);
  const renderBody = main.slice(renderStart, renderEnd);

  // aria-label must use filteredSamples.length (actual sample count, not marker count)
  assert.match(renderBody, /aria-label="最近 \$\{filteredSamples\.length\} 次成功刷新的算力趋势"/);
  assert.doesNotMatch(renderBody, /aria-label="最近 \$\{points\.length\} 次成功刷新的算力趋势"/);
});
