import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import vm from "node:vm";
import * as keyboardShortcuts from "../src/keyboard-shortcuts.js";

const { registerKeyboardShortcuts } = keyboardShortcuts;
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = path => readFileSync(join(root, path), "utf8");
const originalDocument = globalThis.document;
const originalElement = globalThis.Element;

class FakeElement {
  constructor(editable = false) {
    this.editable = editable;
  }

  closest(selector) {
    return this.editable ? selector : null;
  }
}

class FakeRefreshButton extends EventTarget {
  disabled = false;
  clicks = 0;

  click() {
    this.clicks += 1;
    this.dispatchEvent(new Event("click"));
  }
}

class FakeDocument {
  listeners = new Set();
  refreshButton = new FakeRefreshButton();

  addEventListener(type, listener) {
    if (type === "keydown") this.listeners.add(listener);
  }

  removeEventListener(type, listener) {
    if (type === "keydown") this.listeners.delete(listener);
  }

  getElementById(id) {
    return id === "refreshDashboardButton" ? this.refreshButton : null;
  }

  dispatchKey(key, options = {}) {
    const event = {
      key,
      target: new FakeElement(),
      defaultPrevented: false,
      repeat: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      ...options,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    for (const listener of [...this.listeners]) listener(event);
    return event;
  }
}

function restoreGlobal(name, value) {
  if (value === undefined) delete globalThis[name];
  else globalThis[name] = value;
}

function setup(t, actionOverrides = {}) {
  const documentRef = new FakeDocument();
  globalThis.document = documentRef;
  globalThis.Element = FakeElement;

  const calls = {
    help: 0,
    close: 0,
    settings: 0,
    theme: 0,
    highlights: [],
  };
  const cleanup = registerKeyboardShortcuts({
    showHelp: () => { calls.help += 1; },
    closeModals: () => { calls.close += 1; },
    openSettings: () => { calls.settings += 1; },
    toggleTheme: () => { calls.theme += 1; },
    highlightChartSeries: index => { calls.highlights.push(index); },
    ...actionOverrides,
  });
  t.after(() => {
    cleanup();
    restoreGlobal("document", originalDocument);
    restoreGlobal("Element", originalElement);
  });
  return { documentRef, calls, cleanup, button: documentRef.refreshButton };
}

function assertNoActions({ calls, button }) {
  assert.equal(calls.help, 0);
  assert.equal(calls.close, 0);
  assert.equal(calls.settings, 0);
  assert.equal(calls.theme, 0);
  assert.deepEqual(calls.highlights, []);
  assert.equal(button.clicks, 0);
}

test("question mark and Shift+/ open the shortcut help and consume the event", t => {
  const env = setup(t);
  const question = env.documentRef.dispatchKey("?");
  const slash = env.documentRef.dispatchKey("/", { shiftKey: true });

  assert.equal(env.calls.help, 2);
  assert.equal(question.defaultPrevented, true);
  assert.equal(slash.defaultPrevented, true);
});

test("editable targets, repeats, and already-prevented events leave every shortcut untouched", t => {
  const env = setup(t);
  const editable = new FakeElement(true);
  const shortcuts = [
    ["?", {}],
    ["r", {}],
    ["Escape", {}],
    [",", { ctrlKey: true }],
    ["t", {}],
    ["1", {}],
  ];

  for (const [key, modifiers] of shortcuts) {
    for (const eventState of [
      { target: editable },
      { repeat: true },
      { defaultPrevented: true },
    ]) {
      const event = env.documentRef.dispatchKey(key, { ...modifiers, ...eventState });
      assert.equal(event.defaultPrevented, eventState.defaultPrevented ?? false);
    }
  }
  assertNoActions(env);
});

test("R preserves the legacy refresh behavior by clicking the real enabled control", t => {
  const env = setup(t);
  let clickEvents = 0;
  env.button.addEventListener("click", () => { clickEvents += 1; });

  const lower = env.documentRef.dispatchKey("r");
  const upper = env.documentRef.dispatchKey("R");

  assert.equal(env.button.clicks, 2);
  assert.equal(clickEvents, 2);
  assert.equal(lower.defaultPrevented, true);
  assert.equal(upper.defaultPrevented, true);
});

test("R does not consume the event when the legacy refresh control is missing or disabled", t => {
  const env = setup(t);
  env.documentRef.refreshButton = null;
  const missing = env.documentRef.dispatchKey("r");
  assert.equal(missing.defaultPrevented, false);

  env.documentRef.refreshButton = env.button;
  env.button.disabled = true;
  const disabled = env.documentRef.dispatchKey("r");
  assert.equal(disabled.defaultPrevented, false);
  assert.equal(env.button.clicks, 0);
});

test("plain R, Escape, T, digit, and help shortcuts reject unintended modifiers", t => {
  const env = setup(t);
  for (const modifier of ["ctrlKey", "metaKey", "altKey", "shiftKey"]) {
    for (const key of ["r", "Escape", "t", "1"]) {
      env.documentRef.dispatchKey(key, { [modifier]: true });
    }
  }
  for (const modifier of ["ctrlKey", "metaKey", "altKey"]) {
    env.documentRef.dispatchKey("?", { [modifier]: true });
  }

  assertNoActions(env);
});

test("unmodified Escape closes modals and pickers once", t => {
  const env = setup(t);
  env.documentRef.dispatchKey("Escape");
  assert.equal(env.calls.close, 1);
});

test("Ctrl+, and Cmd+, open settings while other comma combinations do not", t => {
  const env = setup(t);
  const ctrl = env.documentRef.dispatchKey(",", { ctrlKey: true });
  const meta = env.documentRef.dispatchKey(",", { metaKey: true });
  assert.equal(env.calls.settings, 2);
  assert.equal(ctrl.defaultPrevented, true);
  assert.equal(meta.defaultPrevented, true);

  for (const modifiers of [
    {},
    { shiftKey: true },
    { altKey: true },
    { ctrlKey: true, shiftKey: true },
    { ctrlKey: true, altKey: true },
    { metaKey: true, shiftKey: true },
    { metaKey: true, altKey: true },
  ]) {
    env.documentRef.dispatchKey(",", modifiers);
  }
  assert.equal(env.calls.settings, 2);
});

test("T toggles the theme without intercepting modified browser shortcuts", t => {
  const env = setup(t);
  env.documentRef.dispatchKey("t");
  env.documentRef.dispatchKey("T");
  assert.equal(env.calls.theme, 2);
});

test("digits 1 through 6 select the corresponding chart point index", t => {
  const env = setup(t);
  for (let digit = 1; digit <= 6; digit += 1) {
    env.documentRef.dispatchKey(String(digit));
  }
  env.documentRef.dispatchKey("0");
  env.documentRef.dispatchKey("7");
  assert.deepEqual(env.calls.highlights, [0, 1, 2, 3, 4, 5]);
});

test("cleanup removes the sole global keydown listener", t => {
  const env = setup(t);
  assert.equal(env.documentRef.listeners.size, 1);
  env.cleanup();
  assert.equal(env.documentRef.listeners.size, 0);

  env.documentRef.dispatchKey("?");
  env.documentRef.dispatchKey("r");
  env.documentRef.dispatchKey("Escape");
  env.documentRef.dispatchKey(",", { ctrlKey: true });
  env.documentRef.dispatchKey("t");
  env.documentRef.dispatchKey("1");
  assertNoActions(env);
});

test("the misleading no-op manual refresh compatibility API is not exported", () => {
  assert.equal(Object.hasOwn(keyboardShortcuts, "registerManualRefresh"), false);
});

test("main initializes shortcut cleanup before use and reuses it across repeated initialization", () => {
  const main = read("src/main.js");
  const globalState = main.slice(
    main.indexOf("// Global state"),
    main.indexOf("function disposeAdvancedHistoryChart"),
  );
  const registrationStart = main.indexOf("  cleanupKeyboardShortcuts?.();");
  const registrationEnd = main.indexOf("  // Background tabs", registrationStart);
  assert.notEqual(registrationStart, -1);
  assert.notEqual(registrationEnd, -1);
  const registration = main.slice(registrationStart, registrationEnd);
  assert.doesNotMatch(registration, /refresh:\s*fetchAndRender/);

  let registrations = 0;
  let cleanups = 0;
  const context = {
    createStatusTracker: () => ({}),
    registerKeyboardShortcuts: () => {
      registrations += 1;
      return () => { cleanups += 1; };
    },
    showHelp: () => {},
    closeAllModals: () => {},
    openSettingsModal: () => {},
    toggleTheme: () => {},
    highlightChartSeries: () => {},
  };
  vm.runInNewContext(`
    ${globalState}
    function initializeShortcuts() {
      ${registration}
    }
    this.initializeShortcuts = initializeShortcuts;
  `, context);

  context.initializeShortcuts();
  context.initializeShortcuts();
  assert.equal(registrations, 2);
  assert.equal(cleanups, 1);
});

test("chart highlighting uses each real session-trend point without exposing undefined data", () => {
  const main = read("src/main.js");
  const start = main.indexOf("function highlightChartSeries(index)");
  const end = main.indexOf("function closeAllModals()", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const functionSource = main.slice(start, end);
  const labels = ["会话采样点 1", "会话采样点 2", "会话采样点 3", "会话采样点 4", "会话采样点 5", "会话采样点 6"];

  for (let selectedIndex = 0; selectedIndex < labels.length; selectedIndex += 1) {
    const points = labels.map(() => ({
      classList: {
        highlighted: false,
        toggle(name, force) {
          if (name === "highlighted") this.highlighted = force;
        },
      },
    }));
    const toasts = [];
    const context = {
      document: {
        querySelectorAll(selector) {
          assert.equal(selector, ".session-hashrate-trend .history-chart-point");
          return points;
        },
      },
      showToast: (...args) => { toasts.push(args); },
    };
    vm.runInNewContext(`${functionSource}\nthis.highlight = highlightChartSeries;`, context);
    context.highlight(selectedIndex);

    assert.deepEqual(
      points.map(point => point.classList.highlighted),
      labels.map((_, index) => index === selectedIndex),
    );
    assert.equal(toasts.length, 1);
    assert.match(toasts[0][0], new RegExp(labels[selectedIndex]));
    assert.doesNotMatch(toasts[0][0], /undefined/);
  }
});

test("session-trend highlighting has a visible SVG treatment", () => {
  const styles = read("styles.css");
  assert.match(
    styles,
    /\.session-hashrate-trend \.history-chart-point\.highlighted\s*\{[^}]*stroke:\s*var\(--accent-copper\)[^}]*stroke-width:\s*3/s,
  );
});

test("the shortcut PR does not include chart, proxy-switcher, or refresh-selector feature branches", () => {
  const main = read("src/main.js");
  const styles = read("styles.css");
  assert.equal(/CHART_SERIES_KEY|chartSeriesVisibility|chartTimeRange|chart-series-toggle|populateProxySwitcher|els\.proxySwitcher|els\.refreshInterval/.test(main), false, "out-of-scope feature code remains in main.js");
  assert.equal(/^\.chart-(?:controls|series-toggle|series-item)\b/m.test(styles), false, "out-of-scope chart control styles remain in styles.css");
  assert.equal(/^\.input-field-sm\b/m.test(styles), false, "unused compact-selector styles remain in styles.css");
});
