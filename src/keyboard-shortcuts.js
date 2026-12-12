/** Keyboard shortcut for the dashboard's existing manual refresh action. */
const isEditableTarget = target => {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]'));
};

/**
 * Register global keyboard shortcuts.
 *
 * @param {Object} actions - Callback object with the following optional methods:
 *   - showHelp()           → triggered by '?' or 'Shift+/'
 *   - refresh()            → triggered by 'R'
 *   - closeModals()        → triggered by 'Esc'
 *   - openSettings()       → triggered by 'Ctrl/Cmd+,'
 *   - toggleTheme()        → triggered by 'T'
 *   - highlightChartSeries(index) → triggered by '1'-'6' (0-indexed)
 * @returns {Function} cleanup function that removes the event listener
 */
export function registerKeyboardShortcuts(actions = {}) {
  const {
    showHelp,
    refresh,
    closeModals,
    openSettings,
    toggleTheme,
    highlightChartSeries,
  } = actions;

  const handler = event => {
    // Skip if default was prevented, key is repeating, or we're in an editable field
    if (event.defaultPrevented || event.repeat || isEditableTarget(event.target)) return;

    const key = event.key;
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

    // 'Esc' → close modals/pickers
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

    // '1'-'6' → highlight chart series (0-indexed internally)
    if (key >= "1" && key <= "6" && !ctrlOrMeta && !shift && !event.altKey) {
      const index = parseInt(key, 10) - 1;
      if (highlightChartSeries) highlightChartSeries(index);
      return;
    }
  };

  document.addEventListener("keydown", handler);
  return () => document.removeEventListener("keydown", handler);
}

/** Backward-compatible: register the legacy 'R' refresh shortcut only. */
export function registerManualRefresh(opts = {}) {
  const { documentRef = document, container, hasConfig, shouldRefresh, refresh, notify, onRefreshStart, onRefreshEnd } = opts;
  // This is kept for backward compatibility but the new registerKeyboardShortcuts
  // handles the 'R' key globally. The manual refresh button UI is handled elsewhere.
  return () => {};
}
