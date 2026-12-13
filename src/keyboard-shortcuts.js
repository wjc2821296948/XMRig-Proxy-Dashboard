/** Keyboard shortcuts for the dashboard's existing controls and views. */
const isEditableTarget = target => {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]'));
};

/**
 * Register global keyboard shortcuts.
 *
 * @param {Object} actions - Callback object with the following optional methods:
 *   - showHelp()           → triggered by '?' or 'Shift+/'
 *   - closeModals()        → triggered by unmodified 'Esc'
 *   - openSettings()       → triggered by 'Ctrl/Cmd+,'
 *   - toggleTheme()        → triggered by 'T'
 *   - highlightChartSeries(index) → triggered by '1'-'6' (0-indexed)
 *
 * 'R' deliberately activates the existing manual refresh button so its
 * connection, view-mode, busy-state, and polling lifecycle guards stay intact.
 *
 * @returns {Function} cleanup function that removes the event listener
 */
export function registerKeyboardShortcuts(actions = {}) {
  const {
    showHelp,
    closeModals,
    openSettings,
    toggleTheme,
    highlightChartSeries,
  } = actions;
  const documentRef = document;

  const handler = event => {
    // Never replace text editing, key auto-repeat, or another handler's event.
    if (event.defaultPrevented || event.repeat || isEditableTarget(event.target)) return;

    const key = event.key;
    const ctrlOrMeta = event.ctrlKey || event.metaKey;
    const shift = event.shiftKey;
    const unmodified = !ctrlOrMeta && !shift && !event.altKey;

    // '?' or 'Shift+/' → show help
    if ((key === "?" || (key === "/" && shift)) && !ctrlOrMeta && !event.altKey) {
      event.preventDefault();
      if (showHelp) showHelp();
      return;
    }

    // 'R' → the dashboard's existing manual refresh control
    if (key.toLowerCase() === "r" && unmodified) {
      const refreshButton = documentRef.getElementById("refreshDashboardButton");
      if (!refreshButton || refreshButton.disabled) return;
      event.preventDefault();
      refreshButton.click();
      return;
    }

    // Unmodified 'Esc' → close modals/pickers; modified combinations belong to
    // the browser or operating system and must remain untouched.
    if (key === "Escape" && unmodified) {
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
    if (key.toLowerCase() === "t" && unmodified) {
      if (toggleTheme) toggleTheme();
      return;
    }

    // '1'-'6' → highlight chart points (0-indexed internally)
    if (key >= "1" && key <= "6" && unmodified) {
      const index = Number.parseInt(key, 10) - 1;
      if (highlightChartSeries) highlightChartSeries(index);
    }
  };

  documentRef.addEventListener("keydown", handler);
  return () => documentRef.removeEventListener("keydown", handler);
}
