/** Keyboard shortcut for the dashboard's existing manual refresh action. */
const isEditableTarget = target => {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]'));
};

document.addEventListener("keydown", event => {
  if (event.defaultPrevented || event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (event.key.toLowerCase() !== "r" || isEditableTarget(event.target)) return;
  const refreshButton = document.getElementById("refreshDashboardButton");
  if (!refreshButton || refreshButton.disabled) return;
  event.preventDefault();
  refreshButton.click();
});

/**
 * Register optional global keyboard shortcut actions.
 *
 * @param {Object} actions - Optional callbacks for supported shortcuts.
 * @param {Function} [actions.showHelp] - Show help for '?' or Shift+/.
 * @param {Function} [actions.refresh] - Refresh for R.
 * @param {Function} [actions.closeModals] - Close dialogs for Escape.
 * @param {Function} [actions.openSettings] - Open settings for Ctrl/Cmd+,.
 * @param {Function} [actions.toggleTheme] - Toggle the theme for T.
 * @param {Function} [actions.highlightChartSeries] - Select series 1-6.
 * @returns {Function} Cleanup function that removes this registration.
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
    if (event.defaultPrevented || event.repeat || isEditableTarget(event.target)) return;

    const key = event.key;
    const ctrlOrMeta = event.ctrlKey || event.metaKey;
    const shift = event.shiftKey;

    if ((key === "?" || (key === "/" && shift)) && !ctrlOrMeta && !event.altKey) {
      event.preventDefault();
      showHelp?.();
      return;
    }

    if (key.toLowerCase() === "r" && !ctrlOrMeta && !shift && !event.altKey) {
      refresh?.();
      return;
    }

    if (key === "Escape") {
      closeModals?.();
      return;
    }

    if (key === "," && ctrlOrMeta && !shift && !event.altKey) {
      event.preventDefault();
      openSettings?.();
      return;
    }

    if (key.toLowerCase() === "t" && !ctrlOrMeta && !shift && !event.altKey) {
      toggleTheme?.();
      return;
    }

    if (key >= "1" && key <= "6" && !ctrlOrMeta && !shift && !event.altKey) {
      highlightChartSeries?.(parseInt(key, 10) - 1);
    }
  };

  document.addEventListener("keydown", handler);
  return () => document.removeEventListener("keydown", handler);
}
