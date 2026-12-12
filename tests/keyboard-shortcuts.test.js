import { test } from "node:test";
import assert from "node:assert/strict";

test("registerKeyboardShortcuts registers actions and removes them on cleanup", async () => {
  const previousDocument = globalThis.document;
  const previousElement = globalThis.Element;
  const listeners = new Set();
  const refreshButton = { disabled: false, click() {} };

  globalThis.Element = class Element {};
  globalThis.document = {
    addEventListener(type, handler) {
      if (type === "keydown") listeners.add(handler);
    },
    removeEventListener(type, handler) {
      if (type === "keydown") listeners.delete(handler);
    },
    getElementById(id) {
      return id === "refreshDashboardButton" ? refreshButton : null;
    },
  };

  try {
    const moduleUrl = new URL("../src/keyboard-shortcuts.js", import.meta.url);
    const { registerKeyboardShortcuts } = await import(moduleUrl.href);
    assert.equal(typeof registerKeyboardShortcuts, "function");

    let helpCalls = 0;
    const cleanup = registerKeyboardShortcuts({ showHelp: () => { helpCalls += 1; } });
    assert.equal(typeof cleanup, "function");

    const event = {
      key: "?",
      target: null,
      defaultPrevented: false,
      repeat: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      preventDefault() { this.defaultPrevented = true; },
    };
    for (const listener of listeners) listener(event);
    assert.equal(helpCalls, 1);
    assert.equal(event.defaultPrevented, true);

    cleanup();
    const registeredCount = listeners.size;
    for (const listener of listeners) listener({ ...event, preventDefault() {} });
    assert.equal(helpCalls, 1);
    assert.equal(listeners.size, registeredCount);
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previousElement === undefined) delete globalThis.Element;
    else globalThis.Element = previousElement;
  }
});
