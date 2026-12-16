import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { escapeHtml } from "../src/escape-html.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = path => readFileSync(join(root, path), "utf8");

/**
 * Extract the content of a template literal assigned at a distinctive source
 * anchor. These smoke tests validate rendered markup, not JavaScript function
 * boundaries, so they should not depend on declaration order or function names.
 */
function extractTemplateLiteral(source, assignment) {
  const assignmentIndex = source.indexOf(assignment);
  assert.notEqual(assignmentIndex, -1, `template assignment not found: ${assignment}`);
  assert.equal(
    source.indexOf(assignment, assignmentIndex + assignment.length),
    -1,
    `expected one template assignment: ${assignment}`,
  );

  const openingBacktick = source.indexOf("`", assignmentIndex + assignment.length);
  assert.notEqual(openingBacktick, -1, `template literal not found after: ${assignment}`);

  for (let index = openingBacktick + 1; index < source.length; index++) {
    if (source[index] === "\\") {
      index++;
      continue;
    }
    if (source[index] === "`") {
      return source.slice(openingBacktick + 1, index);
    }
  }

  assert.fail(`unterminated template literal after: ${assignment}`);
}

/** Render the real connection-form function with only its browser dependencies stubbed. */
function renderConnectForm({ config = null, prefill = {} } = {}) {
  const main = read("src/main.js");
  const start = main.indexOf("function renderConnectForm(prefill = {}) {");
  assert.notEqual(start, -1, "connection-form renderer not found");
  const nextSection = main.indexOf("   Connect Handler", start);
  const end = main.lastIndexOf("/*", nextSection);
  assert.ok(nextSection > start && end > start, "connection-form renderer boundary not found");

  const dashboard = { innerHTML: "" };
  const context = {
    clearMetricHistory() {},
    disposeAdvancedHistoryChart() {},
    document: { getElementById: () => ({ addEventListener() {} }) },
    els: { dashboard },
    escapeHtml,
    getConfig: () => config,
    handleConnect() {},
    latestSummaryData: null,
    syncHeaderControls() {},
  };
  runInNewContext(`${main.slice(start, end)}\nthis.render = renderConnectForm;`, context);
  context.render(prefill);
  return dashboard.innerHTML;
}

test("template extraction is independent of surrounding declarations", () => {
  const source = [
    'function before() { return "}"; }',
    "const markup = `markup with { braces }`;",
    "function after() { return false; }",
  ].join("\n");

  assert.equal(extractTemplateLiteral(source, "const markup ="), "markup with { braces }");
  assert.throws(
    () => extractTemplateLiteral(source, "const missing ="),
    /template assignment not found/,
  );
});

test("connection flow exposes labeled controls and keyboard submission", () => {
  const main = read("src/main.js");
  const connect = extractTemplateLiteral(main, "const connectFormHtml =");

  assert.match(connect, /role="dialog" aria-labelledby="connect-title"/);
  assert.match(connect, /<h2 id="connect-title"/);
  for (const [id, type] of [["apiUrlInput", "url"], ["apiTokenInput", "password"]]) {
    assert.match(connect, new RegExp('<label[^>]+for="' + id + '"'));
    assert.match(connect, new RegExp('<input[^>]+type="' + type + '"[^>]+id="' + id + '"'));
    assert.match(main, new RegExp('getElementById\\("' + id + '"\\)\\.addEventListener\\("keydown"'));
  }
  assert.match(connect, /<label for="rememberMe">/);
});

test("onboarding renders for a first-time connection", () => {
  const html = renderConnectForm();
  assert.match(html, /<section class="onboarding-panel" aria-labelledby="onboarding-title">/);
  assert.match(html, /<h3 id="onboarding-title"/);
});

test("onboarding stays hidden when a saved configuration exists", () => {
  const html = renderConnectForm({
    config: { apiUrl: "https://proxy.example:8080/1/summary", apiToken: "saved-token" },
  });
  assert.doesNotMatch(html, /class="onboarding-panel"/);
});

test("onboarding stays hidden for edit prefill and preserves escaped values", () => {
  const html = renderConnectForm({
    prefill: {
      apiUrl: "https://proxy.example:8080/1/summary?a=1&b=2",
      apiToken: 'saved-<token>-\"value\"',
      remember: false,
    },
  });
  assert.doesNotMatch(html, /class="onboarding-panel"/);
  assert.match(html, /value="https:\/\/proxy\.example:8080\/1\/summary\?a=1&amp;b=2"/);
  assert.match(html, /value="saved-&lt;token&gt;-&quot;value&quot;"/);
  assert.doesNotMatch(html, /id="rememberMe" checked/);
});

test("onboarding uses the current upstream HTTP configuration", () => {
  const main = read("src/main.js");
  const onboarding = extractTemplateLiteral(main, "const onboardingPanelHtml =");
  const snippets = [...onboarding.matchAll(/<pre class="onboarding-code"><code>([\s\S]*?)<\/code><\/pre>/g)];
  assert.ok(snippets.length > 0, "HTTP configuration example not found");

  const config = JSON.parse(snippets[0][1]);
  assert.deepEqual(config, {
    http: {
      enabled: true,
      host: "0.0.0.0",
      port: 8080,
      "access-token": "your-secure-token-here",
      restricted: true,
    },
  });
  assert.equal(snippets.length, 1, "only the supported Proxy configuration should be shown");
  assert.match(onboarding, /保持 <code>restricted: true<\/code>/);
  assert.match(onboarding, /GET \/1\/summary/);
  assert.doesNotMatch(onboarding, /"api"\s*:\s*\{\s*"enabled"/);
});

test("CORS guidance describes direct and reverse-proxy deployment without invented Proxy keys", () => {
  const onboarding = extractTemplateLiteral(read("src/main.js"), "const onboardingPanelHtml =");
  assert.doesNotMatch(onboarding, /cors_origins/);
  assert.match(onboarding, /当前上游 Proxy 直连响应已包含跨域头/);
  assert.match(onboarding, /Access-Control-Allow-Origin/);
  assert.match(onboarding, /OPTIONS/);
  assert.match(onboarding, /Authorization/);
  assert.match(onboarding, /同一 HTTPS 源/);
});

test("unrestricted mode is only an advanced warning, never a setup step", () => {
  const onboarding = extractTemplateLiteral(read("src/main.js"), "const onboardingPanelHtml =");
  assert.match(onboarding, /高级选项：[\s\S]*?<code>restricted: false<\/code>/);
  assert.match(onboarding, /安全警告：/);
  assert.match(onboarding, /远程配置/);
  assert.match(onboarding, /强 Token/);
  assert.match(onboarding, /限制来源/);
  assert.doesNotMatch(onboarding, /设置 <code>restricted: false<\/code>/);
});

test("FAQ uses native keyboard-accessible disclosure semantics", () => {
  const onboarding = extractTemplateLiteral(read("src/main.js"), "const onboardingPanelHtml =");
  assert.match(
    onboarding,
    /<details class="onboarding-faq">\s*<summary class="onboarding-faq-summary">常见问题<\/summary>\s*<div class="onboarding-faq-body">/,
  );
  assert.doesNotMatch(onboarding, /<summary[^>]+(?:role|tabindex|aria-expanded)=/);
  assert.match(onboarding, /401 Unauthorized/);
  assert.doesNotMatch(onboarding, /锟|鈥|�/);
});

test("settings dialog has a name, modal semantics, and labeled form controls", () => {
  const main = read("src/main.js");
  const settings = extractTemplateLiteral(main, "const modalHtml =");

  assert.match(settings, /role="dialog"[^>]+aria-labelledby="modal-title" aria-modal="true"/);
  assert.match(settings, /<h3[^>]+id="modal-title"/);
  for (const id of ["sProfileName", "sApiUrl", "sApiToken", "sRefreshInterval", "sTheme"]) {
    assert.match(settings, new RegExp('<label[^>]+for="' + id + '"'));
  }
  assert.match(settings, /<button class="modal-close" aria-label="关闭"/);
  assert.match(main, /getElementById\("cancelSettings"\)\.addEventListener\("click"/);
  assert.match(main, /addEventListener\("keydown", escHandler\)/);
});

test("view-mode control is keyboard-focusable and handles keyboard activation", () => {
  const html = read("index.html");
  const main = read("src/main.js");

  assert.match(html, /id="viewModeBadge"[^>]+role="button" tabindex="0"[^>]+aria-haspopup="menu"[^>]+aria-expanded="false"[^>]+aria-label="只读视图"/);
  assert.match(main, /viewModeBadge\.addEventListener\("keydown"/);
  assert.match(main, /event\.key === "Enter"|e\.key === "Enter"/);
  assert.match(main, /event\.key === " "|e\.key === " "/);
});

test("toast announcements and focus indicators remain accessible", () => {
  const ui = read("src/ui.js");
  const css = read("styles.css");

  assert.match(ui, /setAttribute\("role", "status"\)/);
  assert.match(ui, /setAttribute\("aria-live", "polite"\)/);
  assert.match(ui, /setAttribute\("aria-atomic", "true"\)/);
  assert.match(ui, /removalTimer/);
  for (const selector of ["button:focus-visible", "input:focus-visible", "select:focus-visible", "textarea:focus-visible", "summary:focus-visible"]) {
    assert.ok(css.includes(selector), "missing keyboard focus style: " + selector);
  }
});
