import { test } from "node:test";
import assert from "node:assert/strict";
import { registerKeyboardShortcuts, registerManualRefresh } from "../src/keyboard-shortcuts.js";
import { registerManualRefresh as manualRefreshImplementation } from "../src/manual-refresh.js";

class TestDocument {
  listeners = new Set();

  addEventListener(type, listener) {
    assert.equal(type, "keydown");
    this.listeners.add(listener);
  }

  removeEventListener(type, listener) {
    assert.equal(type, "keydown");
    this.listeners.delete(listener);
  }

  dispatch(event) {
    for (const listener of [...this.listeners]) listener(event);
  }
}

function createKeyEvent(key, overrides = {}) {
  return {
    key,
    target: { closest: () => null },
    defaultPrevented: false,
    repeat: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    preventDefaultCalls: 0,
    preventDefault() {
      this.preventDefaultCalls += 1;
      this.defaultPrevented = true;
    },
    ...overrides,
  };
}

function setup() {
  const documentRef = new TestDocument();
  const calls = [];
  const actions = {
    showHelp: () => calls.push("help"),
    refresh: () => calls.push("refresh"),
    closeModals: () => calls.push("close"),
    openSettings: () => calls.push("settings"),
    toggleTheme: () => calls.push("theme"),
  };
  const cleanup = registerKeyboardShortcuts(actions, documentRef);
  return { documentRef, calls, cleanup };
}

test("keyboard shortcuts expose the real manual refresh implementation", () => {
  assert.equal(registerManualRefresh, manualRefreshImplementation);
});

test("single-key shortcuts invoke their actions without firing in editable fields", () => {
  const { documentRef, calls, cleanup } = setup();

  documentRef.dispatch(createKeyEvent("r"));
  documentRef.dispatch(createKeyEvent("T"));
  documentRef.dispatch(createKeyEvent("Escape"));
  assert.deepEqual(calls, ["refresh", "theme", "close"]);

  const editableTarget = { closest: () => ({ tagName: "INPUT" }) };
  for (const key of ["r", "t", "?", "Escape", ","]) {
    documentRef.dispatch(createKeyEvent(key, { target: editableTarget, ctrlKey: key === "," }));
  }
  assert.deepEqual(calls, ["refresh", "theme", "close"]);
  cleanup();
});

test("help and settings combinations prevent their native browser actions", () => {
  const { documentRef, calls, cleanup } = setup();

  const question = createKeyEvent("?");
  const shiftedSlash = createKeyEvent("/", { shiftKey: true });
  const ctrlComma = createKeyEvent(",", { ctrlKey: true });
  const metaComma = createKeyEvent(",", { metaKey: true });
  documentRef.dispatch(question);
  documentRef.dispatch(shiftedSlash);
  documentRef.dispatch(ctrlComma);
  documentRef.dispatch(metaComma);

  assert.deepEqual(calls, ["help", "help", "settings", "settings"]);
  for (const event of [question, shiftedSlash, ctrlComma, metaComma]) {
    assert.equal(event.preventDefaultCalls, 1);
  }
  cleanup();
});

test("modified, repeated, and already-prevented keys do not trigger unrelated shortcuts", () => {
  const { documentRef, calls, cleanup } = setup();
  const ignoredEvents = [
    createKeyEvent("r", { ctrlKey: true }),
    createKeyEvent("r", { metaKey: true }),
    createKeyEvent("r", { altKey: true }),
    createKeyEvent("r", { shiftKey: true }),
    createKeyEvent("t", { ctrlKey: true }),
    createKeyEvent("/", { shiftKey: true, altKey: true }),
    createKeyEvent(",", { ctrlKey: true, shiftKey: true }),
    createKeyEvent(",", { metaKey: true, altKey: true }),
    createKeyEvent("r", { repeat: true }),
    createKeyEvent("?", { repeat: true }),
    createKeyEvent("Escape", { repeat: true }),
    createKeyEvent("t", { defaultPrevented: true }),
  ];

  for (const event of ignoredEvents) documentRef.dispatch(event);
  assert.deepEqual(calls, []);
  cleanup();
});

test("cleanup removes the keydown listener", () => {
  const { documentRef, calls, cleanup } = setup();
  assert.equal(documentRef.listeners.size, 1);

  cleanup();
  assert.equal(documentRef.listeners.size, 0);
  documentRef.dispatch(createKeyEvent("?"));
  documentRef.dispatch(createKeyEvent("r"));
  assert.deepEqual(calls, []);
});
