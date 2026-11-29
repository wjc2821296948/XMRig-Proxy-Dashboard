/**
 * ui.js – UI utilities and rendering functions.
 *
 * Provides:
 *  - Toast notifications
 *  - Skeleton loading placeholders
 *  - Formatting utilities (hashrate, bytes, uptime, numbers)
 */

import { setLocalizedText } from "./i18n-ui.js";

// Toast notification system
let toastContainer = null;
let toastContainerPromise = null;

function ensureToastContainer() {
  if (toastContainer) return Promise.resolve(toastContainer);
  if (!toastContainerPromise) {
    toastContainerPromise = new Promise((resolve) => {
      const container = document.createElement("div");
      container.id = "toast-container";
      container.setAttribute("role", "status");
      container.setAttribute("aria-live", "polite");
      container.setAttribute("aria-atomic", "true");
      document.body.appendChild(container);
      toastContainer = container;
      resolve(container);
    });
  }
  return toastContainerPromise;
}

/**
 * Supported toast types — the single source of truth for the toast vocabulary.
 * Every `type` argument must resolve to one of these keys, and each key must
 * have a matching `.toast-<type>` rule in styles.css.
 * @type {ReadonlyArray<"info" | "success" | "error" | "warning">}
 */
export const TOAST_TYPES = Object.freeze(["info", "success", "error", "warning"]);

// Keep the lookup Set private: Object.freeze() does not make Set contents immutable.
const TOAST_TYPE_SET = new Set(TOAST_TYPES);

/**
 * Legacy aliases kept for backwards compatibility. Early call sites passed
 * `"warn"` before the vocabulary was finalized; without this mapping they
 * would emit a `.toast-warn` class that has no CSS rule, leaving the toast
 * unstyled (no background or text color).
 * @type {ReadonlyMap<string, string>}
 */
const TOAST_TYPE_ALIASES = new Map([["warn", "warning"]]);

/**
 * Resolve a caller-supplied toast type to the supported vocabulary.
 *
 * @param {string} [type] Requested toast type; may be missing, an alias,
 *                       or an unsupported value.
 * @returns {"info"|"success"|"error"|"warning"} A type that is guaranteed
 *          to have a matching `.toast-<type>` rule in styles.css.
 */
export function normalizeToastType(type) {
  if (typeof type !== "string") return "info";
  const resolved = TOAST_TYPE_ALIASES.get(type) || type;
  return TOAST_TYPE_SET.has(resolved) ? resolved : "info";
}

/**
 * Show a toast notification.
 * @param {string} message
 * @param {"info"|"success"|"error"|"warning"} type Legacy aliases (e.g.
 *        `"warn"`) and unsupported values are normalized by
 *        {@link normalizeToastType}.
 * @param {number} durationMs
 */
export async function showToast(message, type = "info", durationMs = 3000) {
  await ensureToastContainer();
  const toast = document.createElement("div");
  toast.className = `toast toast-${normalizeToastType(type)}`;
  setLocalizedText(toast, message);
  toastContainer.appendChild(toast);
  // Force reflow for animation
  requestAnimationFrame(() => toast.classList.add("show"));
  setTimeout(() => {
    toast.classList.remove("show");
    // A transitionend event is not guaranteed (e.g. reduced motion or a
    // detached document), so always provide a bounded cleanup fallback.
    const removalTimer = setTimeout(() => toast.remove(), 500);
    toast.addEventListener("transitionend", () => {
      clearTimeout(removalTimer);
      toast.remove();
    }, { once: true });
  }, durationMs);
}

/**
 * Create a skeleton placeholder for a card.
 * @param {number} lines Number of text lines to simulate.
 */
function createSkeletonCard(lines = 3) {
  const card = document.createElement("div");
  card.className = "card skeleton";
  for (let i = 0; i < lines; i++) {
    const line = document.createElement("div");
    line.className = "skeleton-line";
    card.appendChild(line);
  }
  return card;
}

/**
 * Render skeleton placeholders while data is loading.
 * @param {HTMLElement} container Target container.
 * @param {number} count Number of skeleton cards.
 */
export function renderSkeleton(container, count = 6) {
  container.textContent = "";
  const grid = document.createElement("div");
  grid.className = "grid";
  for (let i = 0; i < count; i++) {
    grid.appendChild(createSkeletonCard(i < 4 ? 2 : 4));
  }
  container.appendChild(grid);
}

/**
 * Format hashrate from KH/s to human readable.
 */
export function formatHashrate(kh) {
  if (!Number.isFinite(kh) || kh < 0) return "—";
  if (kh === 0) return "0 H/s";
  if (kh >= 1000) return `${(kh / 1000).toFixed(2)} MH/s`;
  return `${kh.toFixed(2)} KH/s`;
}

/**
 * Format bytes to human readable.
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes >= 1073741824) return `${(bytes / 1073741824).toFixed(2)} GB`;
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(2)} KB`;
  return `${bytes} B`;
}

/**
 * Format uptime seconds to "Xd Yh Zm".
 */
export function formatUptime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "—";
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return `${d}d ${h}h ${m}m`;
}

/**
 * Format number with thousand separators.
 */
export function formatNumber(num) {
  if (!Number.isFinite(num) || num < 0) return "—";
  return num.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}
