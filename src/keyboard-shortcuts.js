/**
 * Keyboard shortcuts module.
 * Registers global hotkeys and exposes a compatibility export for the legacy manual refresh helper.
 */

/**
 * Determines whether a keydown event originated inside an editable element.
 * Uses `Element.closest()` so it works for nested inputs, textareas, selects,
 * contenteditable regions, and role="textbox" elements without relying on
 * a specific `Element` constructor (important for cross-realm test mocks).
 *
 * @param {EventTarget|null} target
 * @returns {boolean}
 */
export function isEditableTarget(target) {
  // Structural narrowing avoids relying on a realm-specific Element constructor.
  if (!target || !("closest" in target) || typeof target.closest !== "function") return false;
  return Boolean(
    target.closest(
      'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]'
    )
  );
}

/**
 * Register global keyboard shortcuts.
 *
 * @param {Object} actions - Callback object with the following optional methods:
 *   - showHelp()           → triggered by '?' or 'Shift+/'
 *   - refresh()            → triggered by 'R'
 *   - closeModals()        → triggered by 'Escape'
 *   - openSettings()       → triggered by 'Ctrl/Cmd+,'
 *   - toggleTheme()        → triggered by 'T'
 * @param {Document} [documentRef=document] - Document to attach the listener to (useful for testing).
 * @returns {Function} cleanup function that removes the event listener
 */
export function registerKeyboardShortcuts(actions = {}, documentRef = document) {
  const {
    showHelp,
    refresh,
    closeModals,
    openSettings,
    toggleTheme,
  } = actions;

  const handler = (event) => {
    // Skip if default was prevented, key is repeating, or we're in an editable field
    if (event.defaultPrevented || event.repeat || isEditableTarget(event.target)) return;

    const key = event.key || "";
    const ctrlOrMeta = event.ctrlKey || event.metaKey;
    const shift = event.shiftKey;

    // '?' or 'Shift+/' → show help
    if ((key === "?" || (key === "/" && shift)) && !ctrlOrMeta && !event.altKey) {
      event.preventDefault();
      if (showHelp) showHelp();
      return;
    }

    // 'R' → manual refresh
    if (key.toLowerCase() === "r" && !ctrlOrMeta && !shift && !event.altKey) {
      if (refresh) refresh();
      return;
    }

    // 'Escape' → close modals/pickers
    if (key === "Escape") {
      if (closeModals) closeModals();
      return;
    }

    // 'Ctrl/Cmd+,' → open settings
    if (key === "," && ctrlOrMeta && !shift && !event.altKey) {
      event.preventDefault();
      if (openSettings) openSettings();
      return;
    }

    // 'T' → toggle theme
    if (key.toLowerCase() === "t" && !ctrlOrMeta && !shift && !event.altKey) {
      if (toggleTheme) toggleTheme();
      return;
    }
  };

  documentRef.addEventListener("keydown", handler);
  return () => documentRef.removeEventListener("keydown", handler);
}

/**
 * Backward-compatible re-export of the real manual refresh helper.
 * Consumers that previously imported `registerManualRefresh` from this module
 * continue to receive the fully-featured implementation from `manual-refresh.js`.
 */
export { registerManualRefresh } from "./manual-refresh.js";
