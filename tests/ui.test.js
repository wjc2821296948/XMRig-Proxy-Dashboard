import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  formatBytes,
  formatHashrate,
  formatNumber,
  formatUptime,
  TOAST_TYPES,
  normalizeToastType,
} from "../src/ui.js";
import { escapeHtml } from "../src/escape-html.js";

test("hashrate formatting handles zero, kilo, and mega ranges", () => {
  assert.equal(formatHashrate(0), "0 H/s");
  assert.equal(formatHashrate(42.5), "42.50 KH/s");
  assert.equal(formatHashrate(1000), "1.00 MH/s");
  assert.equal(formatHashrate(2500), "2.50 MH/s");
});

test("byte formatting switches units at binary thresholds", () => {
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(1024), "1.00 KB");
  assert.equal(formatBytes(1048576), "1.00 MB");
  assert.equal(formatBytes(1073741824), "1.00 GB");
});

test("uptime formatting drops seconds and carries across days", () => {
  assert.equal(formatUptime(0), "0d 0h 0m");
  assert.equal(formatUptime(3661), "0d 1h 1m");
  assert.equal(formatUptime(90061), "1d 1h 1m");
});

test("number formatting inserts thousands separators", () => {
  assert.equal(formatNumber(0), "0");
  assert.equal(formatNumber(999), "999");
  assert.equal(formatNumber(1234567), "1,234,567");
});

test("normalizeToastType resolves legacy aliases and rejects unknown types", () => {
  assert.equal(Object.isFrozen(TOAST_TYPES), true, "exported toast vocabulary must be immutable");
  assert.throws(() => TOAST_TYPES.push("critical"), TypeError);

  for (const type of TOAST_TYPES) {
    assert.equal(normalizeToastType(type), type, `supported type ${type} must pass through`);
  }

  // Legacy alias used by early call sites before the vocabulary was finalized.
  assert.equal(normalizeToastType("warn"), "warning");
  assert.equal(normalizeToastType("critical"), "info", "unsupported values must not enter the private lookup set");

  // Unsupported, partial, and non-string inputs fall back to a styled type
  // instead of emitting a class with no matching CSS rule.
  for (const input of ["critical", "warnings", "", undefined, null, 42, {}]) {
    assert.equal(normalizeToastType(input), "info", `unsupported ${String(input)} must fall back to info`);
  }
});

function hasToastSelectorRule(css, type) {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const escapedType = type.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const selectorPattern = new RegExp(
    `(^|[^\\w-])\\.toast-${escapedType}(?![\\w-])(?=[\\s.:#\\[>+~,{])[^{}]*\\{`,
    "m",
  );
  return selectorPattern.test(withoutComments);
}

test("toast vocabulary matches the styles defined in styles.css", () => {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const css = readFileSync(join(root, "styles.css"), "utf8");

  for (const type of TOAST_TYPES) {
    assert.equal(
      hasToastSelectorRule(css, type),
      true,
      `styles.css must define an actual .toast-${type} selector rule`,
    );
  }
});

test("toast CSS guard rejects prefix classes and commented-out rules", () => {
  assert.equal(hasToastSelectorRule(".toast-warning { color: red; }", "warning"), true);
  assert.equal(hasToastSelectorRule(".toast-warning:hover { color: red; }", "warning"), true);
  assert.equal(hasToastSelectorRule(".toast-warning-large { color: red; }", "warning"), false);
  assert.equal(hasToastSelectorRule("/* .toast-warning { color: red; } */", "warning"), false);
});

test("toast notifications announce status and have a removal fallback", async () => {
  const { showToast } = await import("../src/ui.js");
  const originalDocument = globalThis.document;
  const originalAnimationFrame = globalThis.requestAnimationFrame;
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const nodes = [];

  class FakeElement {
    constructor() {
      this.children = [];
      this.attributes = {};
      this.className = "";
      this.textContent = "";
      this.classList = {
        add() {},
        remove() {},
      };
    }
    setAttribute(name, value) { this.attributes[name] = value; }
    appendChild(child) { child.parentNode = this; this.children.push(child); }
    addEventListener() {}
    remove() {
      this.removed = true;
      if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(node => node !== this);
    }
  }

  const body = new FakeElement();
  globalThis.document = {
    body,
    createElement() { const element = new FakeElement(); nodes.push(element); return element; },
  };
  globalThis.requestAnimationFrame = callback => callback();
  globalThis.setTimeout = callback => { callback(); return 1; };
  globalThis.clearTimeout = () => {};

  try {
    await showToast("test notice", "info", 0);
    const container = body.children[0];
    assert.equal(container.attributes.role, "status");
    assert.equal(container.attributes["aria-live"], "polite");
    assert.equal(container.attributes["aria-atomic"], "true");
    assert.equal(container.children.length, 0);
    assert.equal(nodes.some(node => node.className === "toast toast-info" && node.removed), true);

    // A legacy alias resolves to the styled class, not the raw input.
    await showToast("legacy alias", "warn", 0);
    assert.equal(nodes.some(node => node.className === "toast toast-warning"), true);
  } finally {
    globalThis.document = originalDocument;
    globalThis.requestAnimationFrame = originalAnimationFrame;
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
});


test("metric formatters safely handle invalid API values", () => {
  for (const value of [NaN, Infinity, -Infinity, -1]) {
    assert.equal(formatHashrate(value), "—");
    assert.equal(formatBytes(value), "—");
    assert.equal(formatUptime(value), "—");
  }
  for (const value of [NaN, Infinity, -Infinity, -1, null, undefined]) {
    assert.equal(formatNumber(value), "—");
  }
});

test("zero metrics remain distinct from unavailable metrics", () => {
  assert.equal(formatHashrate(0), "0 H/s");
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatUptime(0), "0d 0h 0m");
  assert.equal(formatNumber(0), "0");
});


test("escapeHtml escapes HTML metacharacters while preserving ordinary URL slashes", () => {
  assert.equal(
    escapeHtml('<script>alert("xss")</script>&"\'/path'),
    "&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;&amp;&quot;&#039;/path",
  );
});

test("escapeHtml preserves numeric API metrics including zero", () => {
  assert.equal(escapeHtml(0), "0");
  assert.equal(escapeHtml(42), "42");
  assert.equal(escapeHtml(-1.5), "-1.5");
});

test("escapeHtml handles null and undefined", () => {
  assert.equal(escapeHtml(null), "");
  assert.equal(escapeHtml(undefined), "");
});
