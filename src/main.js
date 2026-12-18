/**
 * main.js – Application bootstrap and core logic.
 *
 * Responsibilities:
 *  1. Load saved configuration (API URL + Token) from storage.
 *  2. If missing → show connection form.
 *  3. If present → fetch data and render dashboard.
 *  4. Set up auto-refresh interval (10s).
 *  5. Wire UI events: Settings, Logout, Connect form.
 */

import { request, probeWriteAccess } from "./api.js";
import { initializeDashboard } from "./dashboard-bootstrap.js";
import { registerManualRefresh, triggerManualRefreshShortcut } from "./manual-refresh.js";
import { registerVisibilityRefresh } from "./visibility-refresh.js";
import { registerVisiblePolling } from "./visible-polling.js";
import { registerKeyboardShortcuts } from "./keyboard-shortcuts.js";
import {
  loadConfig, clearConfig, getConfig, consumeConfigCleanupWarning, consumeStorageRecoveryWarning,
  loadProfiles, getProfileById, saveProfile, deleteProfile, setActiveProfile,
  createProfilesExport, parseProfilesImportJson, importProfiles,
  loadActiveProfileId, getActiveProfile,
  loadTheme, saveTheme, loadBackgroundImage, saveBackgroundImage, normalizeBackgroundImageUrl,
  MAX_BACKGROUND_DATA_URL_LENGTH,
  saveWriteAccess, loadWriteAccess, clearWriteAccess,
} from "./storage.js";
import {
  showToast,
  renderSkeleton,
  formatHashrate,
  formatBytes,
  formatUptime,
  formatNumber,
} from "./ui.js";
import {
  createStatusTracker,
  resetStatusTracker,
  getStatusInfo,
} from "./status.js";
import { escapeHtml } from "./escape-html.js";
import { formatLoadAverage } from "./load-average.js";
import { createBackgroundUploadGuard } from "./background-upload-guard.js";
import { registerSnapshotExport } from "./snapshot-export.js";
import { clearMetricHistory, getMetricHistory, recordMetricSample, getAllSamples, getSamplesInRange } from "./metrics-history.js";
import { loadOfflineSnapshot, saveOfflineSnapshot } from "./offline-snapshot.js";
import { applyLocale, setLocalizedText, translateUiText } from "./i18n-ui.js";
import { loadAlertSettings, readOptionalThresholdInput, saveAlertSettings, alertCooldownSeconds, testAlertRules } from "./alert-preferences.js";
import { transitionAlertState } from "./alert-rules.js";
import {
  getBrowserNotificationPermission,
  requestBrowserNotificationPermission,
  sendAlertNotification,
} from "./alert-notifications.js";

function processLocalAlerts(data) {
  const profileId = loadActiveProfileId() || "current";
  if (alertStateProfileId !== profileId) {
    alertTransitionState = {};
    alertStateProfileId = profileId;
  }

  const preferences = loadAlertSettings();
  const result = transitionAlertState(data, preferences, alertTransitionState);
  alertTransitionState = result.nextState;
  if (!preferences.notificationsEnabled || getBrowserNotificationPermission() !== "granted") return;

  for (const alert of result.notifications) sendAlertNotification(alert);
}

function clearConfigWithWarning({ showWarning = true } = {}) {
  const cleared = clearConfig();
  if (!cleared && showWarning) {
    showToast("浏览器拒绝清理部分连接状态；请清理此站点的浏览数据后重试", "error");
  }
  return cleared;
}

function storageFailureMessage(defaultMessage, rollbackFailureMessage) {
  return consumeStorageRecoveryWarning() ? rollbackFailureMessage : defaultMessage;
}

// Global state
let cleanupAutoRefresh = null;
let fetchAbortController = null;
let latestSummaryData = null;
let cleanupVisibilityRefresh = null;
let cleanupManualRefresh = null;
let cleanupKeyboardShortcuts = null;
let connectPending = false;
let advancedHistoryChartEnabled = false;
let advancedHistoryChartModulePromise = null;
let advancedHistoryChartCleanup = null;
let advancedHistoryChartMountController = null;
let advancedHistoryChartRenderId = 0;
let alertTransitionState = {};
let alertStateProfileId = null;
let reconnectGeneration = 0;
const statusTracker = createStatusTracker();

// Chart interaction state (persisted in sessionStorage)
const CHART_SERIES_KEY = "chartSeriesVisibility";
const CHART_TIME_RANGE_KEY = "chartTimeRange";
let chartSeriesVisibility = [true, true, true, true, true, true]; // 10s, 1m, 15m, 1h, 12h, 24h
let chartTimeRangeMs = 0; // Default: every sample retained for this session.
// Thirty samples cover at least 30 seconds even at the fastest 1s refresh interval.
const TIME_RANGE_OPTIONS = [
  { value: 0, label: "全部会话" },
  { value: 30000, label: "30s" },
];
const SERIES_LABELS = ["10s", "1m", "15m", "1h", "12h", "24h"];
const CHART_COLORS = [
  "var(--chart-blue)",
  "var(--chart-cyan)",
  "var(--chart-yellow)",
  "var(--chart-green)",
  "var(--chart-purple)",
  "var(--chart-red)",
];

/**
 * Load chart series visibility and time range from sessionStorage.
 * Called once during initialization.
 */
function loadChartState() {
  try {
    const series = sessionStorage.getItem(CHART_SERIES_KEY);
    if (series) {
      const parsed = JSON.parse(series);
      if (Array.isArray(parsed) && parsed.length === 6 && parsed.every(value => typeof value === "boolean")) {
        chartSeriesVisibility = [...parsed];
      }
    }
    const timeRange = sessionStorage.getItem(CHART_TIME_RANGE_KEY);
    if (timeRange) {
      const parsed = Number(timeRange);
      if (TIME_RANGE_OPTIONS.some(option => option.value === parsed)) {
        chartTimeRangeMs = parsed;
      }
    }
  } catch {
    // Ignore corrupted sessionStorage
  }
}

/**
 * Save chart series visibility to sessionStorage.
 */
function saveChartSeriesVisibility() {
  try {
    sessionStorage.setItem(CHART_SERIES_KEY, JSON.stringify(chartSeriesVisibility));
  } catch {
    // Ignore storage errors
  }
}

/**
 * Save chart time range to sessionStorage.
 */
function saveChartTimeRange() {
  try {
    sessionStorage.setItem(CHART_TIME_RANGE_KEY, String(chartTimeRangeMs));
  } catch {
    // Ignore storage errors
  }
}

function disposeAdvancedHistoryChart() {
  advancedHistoryChartRenderId += 1;
  advancedHistoryChartMountController?.abort();
  advancedHistoryChartMountController = null;
  if (advancedHistoryChartCleanup) {
    try {
      advancedHistoryChartCleanup();
    } catch {
      // Chart cleanup must never block login, logout, or dashboard rendering.
    }
    advancedHistoryChartCleanup = null;
  }
}

function restoreSessionHistoryFallback(container, fallbackNodes) {
  container.replaceChildren(...fallbackNodes.map(node => node.cloneNode(true)));
}


/** Return a localized validation reason for a Proxy API URL, or null when valid. */
function getApiUrlValidationError(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return "invalid";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "protocol";
  if (parsed.username || parsed.password) return "credentials";
  return null;
}

function showApiUrlValidationError(reason, invalidMessage = "无效的 URL 格式") {
  const messages = {
    invalid: invalidMessage,
    protocol: "API URL 必须使用 HTTP 或 HTTPS",
    credentials: "请勿在 API URL 中填写用户名或密码",
  };
  showToast(messages[reason] || invalidMessage, "error");
}

/* ==========================================================================
   Theme Management
   The theme is owned by storage.js — never read or write localStorage
   directly here.
   ========================================================================== */
let systemThemeMediaQuery = null;
let systemThemeChangeHandler = null;

function resolveThemePreference(preference) {
  if (preference !== "system") return preference === "light" ? "light" : "dark";
  if (typeof window.matchMedia !== "function") return "dark";
  return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

function applyResolvedTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  syncViewModeBadgeText(theme);
  // The mode picker has theme-dependent copy; close it rather than leave
  // stale language/labels visible when the OS changes appearance.
  modePickerTheme = null;
  if (modePickerEl?.classList.contains("open")) closeModePicker();
}

function syncSystemThemeListener(preference) {
  if (systemThemeMediaQuery && systemThemeChangeHandler) {
    try {
      if (typeof systemThemeMediaQuery.removeEventListener === "function") {
        systemThemeMediaQuery.removeEventListener("change", systemThemeChangeHandler);
      } else if (typeof systemThemeMediaQuery.removeListener === "function") {
        systemThemeMediaQuery.removeListener(systemThemeChangeHandler);
      }
    } catch {
      // A stale listener may be impossible to detach in a non-standard
      // MediaQueryList implementation; its identity guard below makes it inert.
    }
  }
  systemThemeMediaQuery = null;
  systemThemeChangeHandler = null;
  if (preference !== "system" || typeof window.matchMedia !== "function") return;

  const query = window.matchMedia("(prefers-color-scheme: light)");
  const handler = event => {
    // Ignore callbacks from a previous preference/listener if cleanup failed.
    if (systemThemeMediaQuery !== query || systemThemeChangeHandler !== handler) return;
    applyResolvedTheme(event.matches ? "light" : "dark");
  };
  systemThemeMediaQuery = query;
  systemThemeChangeHandler = handler;
  if (typeof query.addEventListener === "function") query.addEventListener("change", handler);
  else if (typeof query.addListener === "function") query.addListener(handler);
}

function applyThemePreference(preference, { persist = false } = {}) {
  const themePreference = ["dark", "light", "system"].includes(preference) ? preference : "dark";
  if (persist && !saveTheme(themePreference)) {
    showToast("主题已切换，但浏览器存储不可用，刷新后不会保留该设置", "warning");
  }
  applyResolvedTheme(resolveThemePreference(themePreference));
  syncSystemThemeListener(themePreference);
  return themePreference;
}


const MAX_BACKGROUND_FILE_BYTES = 10 * 1024 * 1024;
const MAX_BACKGROUND_IMAGE_EDGE = 1920;

/**
 * Decode and compress an uploaded image before saving it in localStorage.
 * The output size is bounded so background preferences cannot consume all
 * of the browser's per-origin storage quota.
 */
async function encodeBackgroundImageFile(file) {
  const supportedTypes = new Set(["image/png", "image/jpeg", "image/webp"]);
  if (!file || !supportedTypes.has(file.type)) {
    throw new Error("请选择 PNG、JPG 或 WebP 图片");
  }
  if (file.size > MAX_BACKGROUND_FILE_BYTES) {
    throw new Error("原始图片不能超过 10 MB");
  }
  if (typeof createImageBitmap !== "function") {
    throw new Error("当前浏览器不支持本地图片处理，请改用 HTTPS 图片链接");
  }

  const bitmap = await createImageBitmap(file);
  try {
    if (!bitmap.width || !bitmap.height || bitmap.width * bitmap.height > 40_000_000) {
      throw new Error("图片尺寸过大，请先缩小图片后再上传");
    }

    let scale = Math.min(1, MAX_BACKGROUND_IMAGE_EDGE / bitmap.width, MAX_BACKGROUND_IMAGE_EDGE / bitmap.height);
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const context = canvas.getContext("2d");
      if (!context) throw new Error("无法处理图片，请改用 HTTPS 图片链接");
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);

      for (const quality of [0.84, 0.74, 0.64, 0.54, 0.44]) {
        let dataUrl = canvas.toDataURL("image/webp", quality);
        if (!dataUrl.startsWith("data:image/webp;base64,")) {
          dataUrl = canvas.toDataURL("image/jpeg", quality);
        }
        if (
          dataUrl.length <= MAX_BACKGROUND_DATA_URL_LENGTH
          && normalizeBackgroundImageUrl(dataUrl) !== null
        ) return dataUrl;
      }
      scale *= 0.8;
    }
    throw new Error("压缩后图片仍然过大，请选择更小的图片");
  } finally {
    bitmap.close?.();
  }
}

function applyBackgroundImage(value) {
  const backgroundImage = normalizeBackgroundImageUrl(value);
  if (backgroundImage === null || !document.body) return false;

  if (!backgroundImage) {
    document.body.classList.remove("has-custom-background");
    document.body.style.removeProperty("--custom-background-image");
    return true;
  }

  document.body.style.setProperty("--custom-background-image", `url("${backgroundImage}")`);
  document.body.classList.add("has-custom-background");
  return true;
}

function initTheme() {
  applyThemePreference(loadTheme());
  applyBackgroundImage(loadBackgroundImage());
}

function toggleTheme() {
  const currentTheme = document.documentElement.getAttribute("data-theme") || "dark";
  const newTheme = currentTheme === "dark" ? "light" : "dark";
  applyThemePreference(newTheme, { persist: true });
  showToast(`已切换到${newTheme === "dark" ? "深色" : "浅色"}模式`, "info");
}

/**
 * Show keyboard shortcuts help modal.
 */
function showHelp() {
  // If a help modal is already open, close it
  const existing = document.getElementById("shortcutsHelpModal");
  if (existing) {
    closeModal(existing);
    return;
  }

  const shortcutsModalHtml = `
    <div class="modal-overlay" id="shortcutsHelpModal" role="dialog" aria-labelledby="shortcuts-help-title" aria-modal="true">
      <div class="modal shortcuts-help-modal">
        <div class="modal-header">
          <h3 class="modal-title" id="shortcuts-help-title">键盘快捷键</h3>
          <button class="modal-close" aria-label="关闭">&times;</button>
        </div>
        <div class="modal-body">
          <table class="shortcuts-table">
            <thead>
              <tr>
                <th>快捷键</th>
                <th>功能</th>
                <th>分组</th>
              </tr>
            </thead>
            <tbody>
              <tr><td class="key">R</td><td>手动刷新</td><td class="group">导航</td></tr>
              <tr><td class="key">? / Shift+/</td><td>显示帮助</td><td class="group">导航</td></tr>
              <tr><td class="key">Esc</td><td>关闭弹窗/选择器</td><td class="group">导航</td></tr>
              <tr><td class="key">Ctrl/Cmd + ,</td><td>打开设置</td><td class="group">导航</td></tr>
              <tr><td class="key">T</td><td>切换深/浅主题</td><td class="group">视图</td></tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  `;

  document.body.insertAdjacentHTML("beforeend", shortcutsModalHtml);
  applyLocale();
  const overlay = document.getElementById("shortcutsHelpModal");
  requestAnimationFrame(() => overlay.classList.add("open"));

  overlay.querySelector(".modal-close").addEventListener("click", () => closeModal(overlay));
  overlay.addEventListener("click", e => { if (e.target === overlay) closeModal(overlay); });
}

/**
 * Close all modals and pickers (for Escape key).
 */
function closeAllModals() {
  closeModePicker();
  const modals = document.querySelectorAll(".modal-overlay.open");
  modals.forEach(modal => closeModal(modal));
}

/**
 * Update the persistent "view-only" ribbon's text to match the active theme.
 * Kept as a single helper so both `initTheme`, `toggleTheme`, and the
 * settings-modal save branch call the same source of truth.
 *
 * The label goes through `setLocalizedText` — the same helper every other
 * dynamic label in this file uses — so the ribbon already shows the active
 * locale instead of relying on the MutationObserver repair pass that runs
 * after a raw `textContent` assignment. This runs on every refresh, so a
 * direct assignment would momentarily repaint the untranslated Chinese
 * source string for English users.
 *
 * @param {"dark"|"light"} theme
 */
function syncViewModeBadgeText(_theme) {
  const label = document.getElementById("viewModeBadgeText");
  if (!label) return;
  setLocalizedText(label, "只读视图");
}

/**
 * Re-tint the header ribbon to reflect the current login state:
 *   - "connected" (green dot)   — a connection succeeded and we are live.
 *   - "disconnected" (yellow)   — no config saved, or the operator logged out.
 * The status badge stays responsible for miner health (online/warning/offline);
 * the ribbon only answers "is the panel actually talking to *something*?"
 *
 * @param {"connected"|"disconnected"} state
 */
function setRibbonConnectState(state) {
  const badge = document.getElementById("viewModeBadge");
  if (!badge) return;
  badge.dataset.connectState = state;
  // Repaint the open picker in lockstep so the dots and active marker
  // never sit on a stale color if the connection flips while the
  // picker is showing.
  syncModePickerConnectState();
}

/**
 * Centralised disconnect sequence. Three callers used to repeat this
 * pattern (logout, auth failure in fetchAndRender, auth failure in
 * settings-save). Keeping it here makes the policy a single line —
 * e.g. the decision to keep or clear the write-access flag is now
 * documented in one place instead of scattered across the file.
 *
 * @param {{clearWriteAccess?: boolean}} [opts] When true, also clears the
 *                                          persisted write-access flag.
 *                                          Defaults to false (keep the
 *                                          previously-probed state across
 *                                          transient disconnects).
 */
function markDisconnected({ clearWriteAccess: shouldClear = false } = {}) {
  if (shouldClear && !clearWriteAccess()) {
    showToast("无法保存写入权限状态：浏览器存储不可用", "warning");
  }
  setRibbonConnectState("disconnected");
  // Only repaint the alt row when the persisted flag actually changed;
  // a transient disconnect (network blip) should not reflash the picker.
  if (shouldClear) syncModePickerAltRow();
}

/**
 * Apply a tri-state probe result. Persists the flag for the picker and
 * surfaces non-restricted failures so the operator gets a real reason
 * instead of a silent downgrade to "disabled".
 *
 * @param {"unrestricted" | "restricted" | "unknown"} state
 * @param {boolean} [showUnknownToast] When true, an "unknown" result also
 *                                     fires a toast. False suppresses it
 *                                     (e.g. when the caller already showed
 *                                     a connection-level error toast).
 */
function applyProbeResult(state, showUnknownToast = true) {
  if (!saveWriteAccess(state === "unrestricted")) {
    showToast("无法保存 Proxy 权限状态：浏览器存储不可用，刷新后可能需要重新检测", "warning");
  }
  if (state === "unknown" && showUnknownToast) {
    showToast("无法确认 Proxy 写入权限，配置模式已禁用（请检查网络或 CORS）", "warning");
  }
}

/* ==========================================================================
   DOM Element References (cached)
   ========================================================================== */
const els = {
  dashboard: document.getElementById("dashboard"),
  statusBadge: document.getElementById("statusBadge"),
  workerId: document.getElementById("workerId"),
  lastUpdate: document.getElementById("lastUpdate"),
  editUrl: document.getElementById("editUrl"),
  viewModeBadge: document.getElementById("viewModeBadge"),
  proxySwitcher: document.getElementById("proxySwitcher"),
  refreshInterval: document.getElementById("refreshInterval"),
};

/* ==========================================================================
   Mode picker (header ribbon popover)

   The ribbon advertises that it opens a menu (role="button",
   aria-haspopup="menu" in index.html). Clicking or pressing Enter/Space
   on the ribbon opens a small popover anchored to it that lists the
   currently-active mode (jade dot, not clickable) and the alternative
   mode (jade chevron when enabled, gray text + red dot when disabled).

   The alternative mode is the operator's only path to write capability,
   so it carries the most information: when the connected proxy runs
   restricted mode the alt row is locked out and its title= attribute
   tells the operator exactly which config line to flip on the server.
   ========================================================================== */

let modePickerEl = null;
let modePickerEscHandler = null;
let modePickerOutsideClickHandler = null;
let modePickerResizeHandler = null;
let modePickerResizeFrame = null;
let modePickerTheme = null;

// The dashboard currently renders in only one mode; tracking the active
// one in module-level state keeps the picker logic obvious to read.
// Stage 2 will add a 'config' branch that swaps the dashboard body.
let activeDashboardMode = "readonly";

/**
 * Open the mode picker anchored to the header ribbon.
 * Idempotent — repeated calls while it is already open are no-ops so a
 * stray re-open from the ESC handler cannot strand the popover open.
 */
function openModePicker() {
  if (modePickerEl && modePickerEl.classList.contains("open")) return;
  const currentTheme = document.documentElement.getAttribute("data-theme") || "dark";
  // Rebuild the picker when the theme changed since the last build, so
  // the language and disabled-row title stay in sync without us having
  // to translate nodes in place.
  if (modePickerEl && modePickerTheme !== currentTheme) {
    modePickerEl.remove();
    modePickerEl = null;
  }
  if (!modePickerEl) {
    modePickerEl = buildModePicker();
    modePickerTheme = currentTheme;
  }
  syncModePickerAltRow();
  syncModePickerConnectState();
  positionModePicker();
  modePickerEl.classList.add("open");
  els.viewModeBadge?.setAttribute("aria-expanded", "true");

  if (!modePickerEscHandler) {
    modePickerEscHandler = e => {
      if (e.key === "Escape") closeModePicker();
    };
    document.addEventListener("keydown", modePickerEscHandler);
  }
  if (!modePickerOutsideClickHandler) {
    modePickerOutsideClickHandler = e => {
      // Defensive: a stale listener could fire after the picker node was
      // removed (e.g. during a theme-toggle rebuild). isConnected is the
      // canonical check for "still attached to the document tree".
      if (!modePickerEl || !modePickerEl.isConnected) return;
      if (modePickerEl.contains(e.target)) return;
      if (els.viewModeBadge && els.viewModeBadge.contains(e.target)) return;
      closeModePicker();
    };
    document.addEventListener("click", modePickerOutsideClickHandler);
  }
  if (!modePickerResizeHandler) {
    // Coalesce rapid resize events into one layout update per animation frame.
    modePickerResizeHandler = () => {
      if (modePickerResizeFrame !== null) return;
      modePickerResizeFrame = window.requestAnimationFrame(() => {
        modePickerResizeFrame = null;
        if (modePickerEl?.classList.contains("open")) positionModePicker();
      });
    };
    window.addEventListener("resize", modePickerResizeHandler);
  }
}

/** Close the picker and tear down its document-level listeners. */
function closeModePicker() {
  // Only touch the picker if it's still attached to the document; a
  // theme-toggle rebuild may have detached it between open and close.
  if (modePickerEl && modePickerEl.isConnected) {
    modePickerEl.classList.remove("open");
  }
  els.viewModeBadge?.setAttribute("aria-expanded", "false");
  if (modePickerEscHandler) {
    document.removeEventListener("keydown", modePickerEscHandler);
    modePickerEscHandler = null;
  }
  if (modePickerOutsideClickHandler) {
    document.removeEventListener("click", modePickerOutsideClickHandler);
    modePickerOutsideClickHandler = null;
  }
  if (modePickerResizeHandler) {
    window.removeEventListener("resize", modePickerResizeHandler);
    modePickerResizeHandler = null;
  }
  if (modePickerResizeFrame !== null) {
    window.cancelAnimationFrame(modePickerResizeFrame);
    modePickerResizeFrame = null;
  }
}

/**
 * Build the picker DOM once and re-use the node across opens. The
 * "active" and "alternative" rows are static text — only their state
 * classes flip based on the persisted write-access flag — so there is
 * nothing in the picker that needs to be re-rendered per open.
 *
 * @returns {HTMLElement}
 */
function buildModePicker() {
  const labelActive = "只读视图";
  const labelAlt    = "配置模式";
  const title       = "选择模式";

  const wrap = document.createElement("div");
  wrap.className = "mode-picker";
  wrap.setAttribute("role", "menu");
  wrap.innerHTML = `
    <div class="mode-picker-title">${escapeHtml(title)}</div>
    <div class="mode-picker-item is-active" role="menuitem" aria-disabled="true" data-mode="readonly">
      <span class="mode-picker-item-dot" aria-hidden="true"></span>
      <span class="mode-picker-item-label">${escapeHtml(labelActive)}</span>
    </div>
    <div class="mode-picker-item" role="menuitem" data-mode="config">
      <span class="mode-picker-item-dot" aria-hidden="true"></span>
      <span class="mode-picker-item-label">${escapeHtml(labelAlt)}</span>
    </div>
  `;
  document.body.appendChild(wrap);

  // Wire the alt row's behavior. The active row is intentionally
  // non-interactive (no listener) — clicking it does nothing, and the
  // cursor:default styling in CSS carries that intent.
  const altRow = wrap.querySelector('.mode-picker-item[data-mode="config"]');
  altRow.addEventListener("click", () => onAltModeRowClicked(altRow));

  return wrap;
}

/**
 * Position the picker just below the header ribbon, right-aligned.
 * getBoundingClientRect() already accounts for any page scroll, so we
 * add window scroll offsets into the fixed-position coordinates.
 */
function positionModePicker() {
  if (!modePickerEl || !els.viewModeBadge) return;
  const r = els.viewModeBadge.getBoundingClientRect();
  const margin = 8;
  const desiredLeft = window.scrollX + r.right - modePickerEl.offsetWidth;
  const minLeft = window.scrollX + margin;
  const maxLeft = Math.max(minLeft, window.scrollX + window.innerWidth - modePickerEl.offsetWidth - margin);
  modePickerEl.style.top  = `${window.scrollY + r.bottom + 6}px`;
  modePickerEl.style.left = `${Math.max(minLeft, Math.min(desiredLeft, maxLeft))}px`;
}

/**
 * Click handler for the alternative-mode row. Two outcomes:
 *  - writeAccess = true  → the row was styled .is-enabled; switch the
 *    dashboard into config mode and close the picker.
 *  - writeAccess = false → the row was styled .is-disabled; do nothing
 *    (the native title= tooltip already explains the restriction).
 */
function onAltModeRowClicked(row) {
  if (row.classList.contains("is-disabled")) return;
  closeModePicker();
  switchDashboardMode(row.dataset.mode);
}

/**
 * Re-paint the alt-mode row to reflect the most recently probed
 * write-access state. Called from openModePicker() and from any
 * connect/probe site that flips the persisted flag.
 */
function syncModePickerAltRow() {
  if (!modePickerEl) return;
  const altRow = modePickerEl.querySelector('.mode-picker-item[data-mode="config"]');
  if (!altRow) return;
  altRow.classList.remove("is-enabled", "is-disabled");
  if (loadWriteAccess()) {
    altRow.classList.add("is-enabled");
    altRow.removeAttribute("aria-disabled");
    altRow.removeAttribute("title");
  } else {
    altRow.classList.add("is-disabled");
    altRow.setAttribute("aria-disabled", "true");
    altRow.title = "本 Proxy 启用了 restricted 模式，需在 XMRig-Proxy 配置文件中将 \"restricted\" 设为 false 才能切换";
  }
}

/**
 * Mirror the ribbon's connection state onto the picker. The picker's
 * own dots, active marker, and enabled-row labels read this attribute
 * so a disconnected ribbon never sits next to a green-on-yellow
 * mismatch inside the popover.
 */
function syncModePickerConnectState() {
  if (!modePickerEl) return;
  const ribbon = els.viewModeBadge;
  const state = ribbon?.dataset?.connectState === "connected" ? "connected" : "disconnected";
  modePickerEl.dataset.state = state;
}

/**
 * Switch the dashboard body into the requested mode. For stage 1 only
 * the 'readonly' branch actually exists; 'config' is wired up to a
 * placeholder that will be replaced by the real config surface in
 * stage 2.
 *
 * @param {"readonly" | "config"} mode
 */
function switchDashboardMode(mode) {
  if (mode === activeDashboardMode) return;
  activeDashboardMode = mode;
  if (mode === "readonly") {
    // Re-render the dashboard with the last successful /1/summary payload
    // by re-fetching — keeps the chart, cards, and status all in sync
    // without us having to cache the data elsewhere.
    showToast("已切换到只读视图", "info");
    fetchAndRender().then(() => {
      if (getConfig() && activeDashboardMode === "readonly") startAutoRefresh();
    }).catch(() => {
      showToast("无法恢复只读视图，请刷新页面", "error");
    });
  } else if (mode === "config") {
    stopAutoRefresh();
    showToast("配置模式 — 占位 (即将推出)", "info");
    renderConfigPlaceholder();
  }
}

/**
 * Stage-1 placeholder for the config mode. Renders inside the same
 * dashboard container so the layout does not jump when the real config
 * UI lands in stage 2.
 */
function renderConfigPlaceholder() {
  els.dashboard.innerHTML = `
    <div class="config-panel config-mode-placeholder" role="region" aria-labelledby="config-mode-title">
      <p class="config-eyebrow">配置模式</p>
      <h2 id="config-mode-title" class="config-title">配置模式即将推出</h2>
      <p style="font-size:0.75rem;color:var(--text-secondary);text-align:center;margin-bottom:1rem;">
        将在下一阶段提供 XMRig-Proxy <code>/1/config</code> 的可视化编辑与 <code>PUT /1/config</code> 保存。
      </p>
      <div class="config-actions">
        <button class="btn btn-secondary" id="backToReadonly">返回只读视图</button>
      </div>
    </div>
  `;
  document.getElementById("backToReadonly")?.addEventListener("click", () => {
    switchDashboardMode("readonly");
  });
}

/** Populate the header Proxy switcher with saved profiles and the current selection. */
function populateProxySwitcher() {
  const select = els.proxySwitcher;
  if (!select) return;
  const profiles = loadProfiles();
  const activeId = loadActiveProfileId();

  const options = profiles.map(profile => {
    const option = document.createElement("option");
    option.value = profile.id;
    option.textContent = profile.name;
    option.dataset.userContent = "true";
    if (profile.id === activeId) option.selected = true;
    return option;
  });

  const newOption = document.createElement("option");
  newOption.value = "__new__";
  newOption.textContent = "+ 新建 Proxy";
  options.push(newOption);

  if (!activeId) {
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = "选择 Proxy";
    placeholder.disabled = true;
    options.unshift(placeholder);
  }

  select.replaceChildren(...options);
  select.value = activeId || "";
}

/** Sync the refresh-interval selector with the live connection's polling value. */
function syncRefreshIntervalSelector() {
  const select = els.refreshInterval;
  if (!select) return;
  const activeProfile = getActiveProfile();
  select.disabled = !activeProfile;
  const value = getConfig()?.refreshInterval ?? activeProfile?.refreshInterval ?? 10;

  // Represent custom values allowed by the settings editor without accumulating options.
  select.querySelectorAll("option[data-custom]").forEach(option => option.remove());
  const presetValues = ["5", "10", "30", "60", "120"];
  if (!presetValues.includes(String(value))) {
    const option = document.createElement("option");
    option.value = String(value);
    option.textContent = `${value}s`;
    option.dataset.custom = "true";
    select.appendChild(option);
  }
  select.value = String(value);
}

/** Refresh both header controls from the current profile state. */
function syncHeaderControls() {
  populateProxySwitcher();
  syncRefreshIntervalSelector();
}

let proxySwitchPending = false;

/** Bind the persistent header controls once during application startup. */
function initializeHeaderControls() {
  syncHeaderControls();

  els.proxySwitcher?.addEventListener("change", async () => {
    if (proxySwitchPending) return;
    const requestedId = els.proxySwitcher.value;
    if (requestedId === "__new__") {
      populateProxySwitcher();
      openSettingsModal("__new__");
      return;
    }
    if (requestedId === loadActiveProfileId()) return;

    proxySwitchPending = true;
    els.proxySwitcher.disabled = true;
    try {
      const profile = setActiveProfile(requestedId);
      if (!profile) {
        showToast(storageFailureMessage(
          "无法切换配置：浏览器存储不可用或空间不足，原连接状态已尽力保留",
          "切换失败，而且浏览器存储未能完整恢复原连接状态。请清理此站点的浏览数据后重新配置",
        ), "error");
        populateProxySwitcher();
        return;
      }
      await reconnectProfile(profile);
    } finally {
      proxySwitchPending = false;
      els.proxySwitcher.disabled = false;
      syncHeaderControls();
    }
  });

  els.refreshInterval?.addEventListener("change", () => {
    const activeProfile = getActiveProfile();
    if (!activeProfile) {
      syncRefreshIntervalSelector();
      return;
    }

    const refreshInterval = Number(els.refreshInterval.value);
    if (!Number.isInteger(refreshInterval) || refreshInterval < 1 || refreshInterval > 120) {
      syncRefreshIntervalSelector();
      showToast("刷新间隔必须在 1-120 秒之间", "error");
      return;
    }
    const liveRefreshInterval = getConfig()?.refreshInterval ?? activeProfile.refreshInterval;
    if (refreshInterval === liveRefreshInterval) return;

    const savedProfile = saveProfile(
      { ...activeProfile, refreshInterval },
      { activate: false, updateLiveRefreshInterval: true },
    );
    if (!savedProfile) {
      syncRefreshIntervalSelector();
      showToast(storageFailureMessage(
        "配置保存失败：浏览器存储不可用或空间不足，请检查存储设置后重试",
        "配置保存失败，而且浏览器存储未能完整恢复之前的状态。配置或凭据可能不一致，请清理此站点的浏览数据后重新配置",
      ), "error");
      return;
    }

    const restartPolling = cleanupAutoRefresh !== null;
    stopAutoRefresh();
    if (restartPolling) startAutoRefresh();
    syncRefreshIntervalSelector();
    showToast(`刷新间隔已更新为 ${refreshInterval} 秒`, "info");
  });
}

/* ==========================================================================
   Connection Form Rendering
   ========================================================================== */
function renderConnectForm(prefill = {}) {
  disposeAdvancedHistoryChart();
  latestSummaryData = null;
  clearMetricHistory();
  syncHeaderControls();
  const { apiUrl = "", apiToken = "", remember = true } = prefill;

  // Only a genuinely new connection needs setup guidance. Failed logins and
  // saved configurations retain the compact form so the error stays visible.
  const showOnboarding = !getConfig() && !Boolean(apiUrl || apiToken);
  const onboardingPanelHtml = `
    <section class="onboarding-panel" aria-labelledby="onboarding-title">
      <h3 id="onboarding-title" class="onboarding-title">快速开始</h3>
      <ol class="onboarding-steps">
        <li>
          <span class="onboarding-step-number" aria-hidden="true"></span>
          <div class="onboarding-step-content">
            <strong>步骤 1：</strong>当前上游 XMRig Proxy 的 <code>config.json</code> 使用 <code>http</code> 节点：
            <pre class="onboarding-code"><code>{
  "http": {
    "enabled": true,
    "host": "0.0.0.0",
    "port": 8080,
    "access-token": "your-secure-token-here",
    "restricted": true
  }
}</code></pre>
            将 Token 替换为强随机值；绑定 <code>0.0.0.0</code> 会监听所有网卡，请用防火墙限制为可信来源。
          </div>
        </li>
        <li>
          <span class="onboarding-step-number" aria-hidden="true"></span>
          <div class="onboarding-step-content">
            <strong>步骤 2：</strong>保持 <code>restricted: true</code>（默认只读模式），本面板仅需读取 <code>GET /1/summary</code>。
          </div>
        </li>
        <li>
          <span class="onboarding-step-number" aria-hidden="true"></span>
          <div class="onboarding-step-content">
            <strong>步骤 3：</strong>按部署方式处理 CORS：当前上游 Proxy 直连响应已包含跨域头；若经反向代理，保留 <code>Access-Control-Allow-Origin</code>，支持 <code>OPTIONS</code> 预检及 <code>Authorization</code> 请求头，或将面板与 <code>/1/summary</code> 部署为同一 HTTPS 源。
          </div>
        </li>
        <li>
          <span class="onboarding-step-number" aria-hidden="true"></span>
          <div class="onboarding-step-content">
            <strong>步骤 4：</strong>在下方填入 API URL（<code>http://host:8080/1/summary</code>）与 Token
          </div>
        </li>
      </ol>
      <details class="onboarding-faq">
        <summary class="onboarding-faq-summary">常见问题</summary>
        <div class="onboarding-faq-body">
          <dl class="onboarding-faq-list">
            <dt>跨域报错</dt>
            <dd>检查 HTTPS 混合内容、网络可达性，以及反向代理是否保留上游 CORS 响应并转发 <code>OPTIONS</code> 与 <code>Authorization</code>；同源反向代理可避免跨域。不要在 Proxy 配置中添加跨域字段。</dd>
            <dt>401 Unauthorized</dt>
            <dd>Token 不匹配或 Proxy 未配置 <code>access-token</code>。请确认两边填写的 Token 完全一致。</dd>
            <dt>高级选项：<code>restricted: false</code></dt>
            <dd><strong>安全警告：</strong>本面板不需要关闭受限模式。只有其他工具确需远程配置时才考虑；这会开放敏感信息和远程修改能力，必须使用强 Token，并通过可信网络、防火墙或访问控制限制来源。</dd>
          </dl>
        </div>
      </details>
    </section>
  `;

  const connectFormHtml = `
    <div class="config-panel" role="dialog" aria-labelledby="connect-title">
      <p class="config-eyebrow">只读监控面板</p>
      <h2 id="connect-title" class="config-title">连接 XMRig Proxy</h2>
      ${showOnboarding ? onboardingPanelHtml : ""}
      <div class="input-group">
        <label class="input-label" for="apiUrlInput">API URL</label>
        <input type="url" class="input-field" id="apiUrlInput" placeholder="http://your-proxy:8080/1/summary" value="${escapeHtml(apiUrl)}" required autocomplete="url">
      </div>
      <div class="input-group">
        <label class="input-label" for="apiTokenInput">Access Token <span class="input-label-suffix">· 只读</span></label>
        <input type="password" class="input-field" id="apiTokenInput" placeholder="留空表示无需 Token" value="${escapeHtml(apiToken)}" autocomplete="password">
      </div>
      <div class="checkbox-group">
        <input type="checkbox" id="rememberMe" ${remember ? "checked" : ""}>
        <label for="rememberMe">记住我 (localStorage)</label>
      </div>
      <div class="config-actions">
        <button class="btn" id="connectBtn">连接</button>
      </div>
      <p class="config-disclaimer">
        本面板为只读视图 — Proxy 配置请直接在服务端修改
        <span class="config-disclaimer-meta">(HTTP API 受 <code>restricted</code> 控制)</span>
      </p>
      <p class="config-disclaimer-sub">
        所有数据仅保存在浏览器本地，部署服务器无法访问。
      </p>
    </div>
  `;
  els.dashboard.innerHTML = connectFormHtml;

  // Event listeners
  document.getElementById("connectBtn").addEventListener("click", handleConnect);
  document.getElementById("apiUrlInput").addEventListener("keydown", e => e.key === "Enter" && handleConnect());
  document.getElementById("apiTokenInput").addEventListener("keydown", e => e.key === "Enter" && handleConnect());
}

/* ==========================================================================
   Connect Handler
   ========================================================================== */
async function handleConnect() {
  resetStatusTracker(statusTracker);
  const url = document.getElementById("apiUrlInput").value.trim();
  const token = document.getElementById("apiTokenInput").value.trim();
  const remember = document.getElementById("rememberMe").checked;

  if (/[\u0000-\u001F\u007F]/.test(token)) {
    showToast("Token 不能包含控制字符", "error");
    return;
  }
  if (!url) {
    showToast("请输入 API URL", "error");
    return;
  }

  const urlError = getApiUrlValidationError(url);
  if (urlError) {
    showApiUrlValidationError(urlError);
    return;
  }
  if (connectPending) return;
  connectPending = true;
  const connectButton = document.getElementById("connectBtn");
  if (connectButton) {
    connectButton.disabled = true;
    connectButton.textContent = "连接中...";
  }

  try {
  // Save the connection as a profile so the current single-config flow
  // automatically participates in the multi-Proxy profile list.
  const existingProfile = getActiveProfile() || loadProfiles()[0] || null;
  const profileName = existingProfile?.name || "Proxy 1";
  const savedProfile = saveProfile({
    ...(existingProfile || {}),
    name: profileName,
    apiUrl: url,
    apiToken: token,
    remember,
    refreshInterval: existingProfile?.refreshInterval ?? 10,
  });
  if (!savedProfile) {
    showToast(storageFailureMessage(
      "浏览器存储不可用或空间不足，连接配置未保存。请检查存储设置后重试",
      "连接配置保存失败，而且浏览器存储未能完整恢复之前的状态。部分配置可能不一致，请清理此站点的浏览数据后重新配置",
    ), "error");
    return;
  }

  // The saved manual connection supersedes any pending profile reconnect.
  const generation = ++reconnectGeneration;
  syncHeaderControls();

  // Show loading skeleton
  disposeAdvancedHistoryChart();
  renderSkeleton(els.dashboard, 6);
  els.statusBadge.textContent = "连接中...";
  els.statusBadge.className = "status-badge status-warning";
  // Do not keep the previous status rationale on the transitional badge.
  els.statusBadge.title = "";

  try {
    // Kick off the write-access probe in parallel with the first /1/summary
    // so we don't pay an extra 8s round-trip on every connect. Both
    // requests share the same Authorization header and have independent
    // failure modes, so parallel is safe.
    const summaryPromise  = request("/1/summary");
    const probePromise    = probeWriteAccess();
    const data = await summaryPromise;
    if (generation !== reconnectGeneration) return;
    showToast("连接成功", "success");
    renderDashboard(data);
    // The probe result is persisted so the mode picker does not need to
    // re-probe on every render, and so it survives a tab refresh. We await
    // it here only to surface non-restricted failures (network/5xx) as a
    // toast — "unknown" still disables the config-mode row but the
    // operator gets a clear reason instead of a silent downgrade.
    const probeResult = await probePromise;
    if (generation !== reconnectGeneration) return;
    applyProbeResult(probeResult, /* showUnknownToast */ true);
    setRibbonConnectState("connected");
    syncModePickerAltRow();
    startAutoRefresh();
  } catch (err) {
    if (generation !== reconnectGeneration) return;
    // Clear invalid config on auth failure
    if (err.status === 401 || err.status === 403) {
      clearConfigWithWarning();
      resetStatusTracker(statusTracker);
      showToast("认证失败：Token 无效或已过期", "error");
    } else if (err.message.includes("timed out")) {
      showToast("连接超时，请检查地址和网络", "error");
    } else {
      showToast(`连接失败: ${err.message}`, "error");
    }
    // Probe result is only stale on auth failure — the operator's token
    // no longer matches the proxy, so any previously persisted write flag
    // belongs to a session we no longer trust. For other errors
    // (network, 5xx, timeout) we deliberately keep the old flag so a
    // transient hiccup doesn't silently downgrade the picker.
    markDisconnected({ clearWriteAccess: err.status === 401 || err.status === 403 });
    renderConnectForm({ apiUrl: url, apiToken: token, remember });
  }
  } finally {
    connectPending = false;
    const currentButton = document.getElementById("connectBtn");
    if (currentButton) {
      currentButton.disabled = false;
      currentButton.textContent = "连接";
    }
  }
}

/**
 * Render a small trend chart from the bounded session-local metric samples.
 * All chart coordinates come from validated numeric samples.
 */
function renderSessionHashrateTrend(samples, visibleSeries = [true, true, true, true, true, true], timeRangeMs = 0) {
  if (!Array.isArray(samples) || samples.length === 0) {
    return '<p class="history-empty">等待有效的算力采样…</p>';
  }

  // Apply time range filter
  let filteredSamples = samples;
  if (Number.isFinite(timeRangeMs) && timeRangeMs > 0) {
    const cutoff = Date.now() - timeRangeMs;
    filteredSamples = samples.filter(sample => sample.timestamp >= cutoff);
  }
  if (filteredSamples.length === 0) {
    return '<p class="history-empty">所选时间范围内无采样数据</p>';
  }

  const width = 840;
  const height = 170;
  const padding = 34;

  // Compute max across ALL visible series values, not just primary hashrate
  const allVisibleValues = [];
  filteredSamples.forEach(sample => {
    SERIES_LABELS.forEach((_, seriesIndex) => {
      if (visibleSeries[seriesIndex]) {
        const hr = (sample.hashrates && sample.hashrates[seriesIndex] != null)
          ? sample.hashrates[seriesIndex]
          : (seriesIndex === 0 ? sample.hashrate : 0);
        if (Number.isFinite(hr) && hr >= 0) allVisibleValues.push(hr);
      }
    });
  });
  const maxHashrate = Math.max(...allVisibleValues, 1);

  // Compute x positions shared across all series
  const xPositions = filteredSamples.map((_, index) =>
    filteredSamples.length === 1
      ? width / 2
      : padding + (index / (filteredSamples.length - 1)) * (width - padding * 2)
  );

  // Compute 6 separate series lines from the 6 hashrate values per sample
  const seriesPaths = SERIES_LABELS.map((_, seriesIndex) => {
    const seriesPoints = filteredSamples.map((sample, sampleIndex) => {
      const hr = (sample.hashrates && sample.hashrates[seriesIndex] != null)
        ? sample.hashrates[seriesIndex]
        : (seriesIndex === 0 ? sample.hashrate : 0);
      return {
        x: xPositions[sampleIndex],
        y: height - padding - (hr / maxHashrate) * (height - padding * 2),
      };
    });
    const line = seriesPoints.map((point, index) =>
      `${index === 0 ? "M" : "L"} ${point.x.toFixed(2)} ${point.y.toFixed(2)}`
    ).join(" ");
    const first = seriesPoints[0];
    const last = seriesPoints[seriesPoints.length - 1];
    const area = `${line} L ${last.x.toFixed(2)} ${height - padding} L ${first.x.toFixed(2)} ${height - padding} Z`;
    return { line, area };
  });

  // Build points for circles — one per visible series per sample
  const points = [];
  filteredSamples.forEach((sample, sampleIndex) => {
    SERIES_LABELS.forEach((_, seriesIndex) => {
      if (!visibleSeries[seriesIndex]) return;
      const hr = (sample.hashrates && sample.hashrates[seriesIndex] != null)
        ? sample.hashrates[seriesIndex]
        : (seriesIndex === 0 ? sample.hashrate : 0);
      if (!Number.isFinite(hr) || hr < 0) return;
      points.push({
        ...sample,
        sampleIndex,
        seriesIndex,
        x: xPositions[sampleIndex],
        y: height - padding - (hr / maxHashrate) * (height - padding * 2),
        displayHashrate: hr,
      });
    });
  });

  const chartColors = CHART_COLORS;

  return `
    <svg class="session-hashrate-trend" viewBox="0 0 ${width} ${height}" role="img"
         aria-label="最近 ${filteredSamples.length} 次成功刷新的算力趋势">
      <title>最近算力趋势（当前配置、本次页面会话）</title>
      <defs>
        <linearGradient id="sessionHashrateFill" x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stop-color="var(--accent-copper)" stop-opacity="0.35"/>
          <stop offset="100%" stop-color="var(--accent-copper)" stop-opacity="0.02"/>
        </linearGradient>
      </defs>
      <g class="history-chart-grid">
        <line x1="${padding}" y1="${padding}" x2="${width - padding}" y2="${padding}"/>
        <line x1="${padding}" y1="${height / 2}" x2="${width - padding}" y2="${height / 2}"/>
        <line x1="${padding}" y1="${height - padding}" x2="${width - padding}" y2="${height - padding}"/>
      </g>
      <!-- Area under curve (only for the first visible series) -->
      ${visibleSeries.some(v => v) ? (() => {
        const firstVisibleIndex = visibleSeries.findIndex(v => v);
        return firstVisibleIndex >= 0 ? `<path class="history-chart-area" d="${seriesPaths[firstVisibleIndex].area}"/>` : '';
      })() : ''}
      <!-- Line segments with different colors (only visible series) -->
      ${visibleSeries.map((vis, i) => vis ? `
        <path class="history-chart-line" d="${seriesPaths[i].line}" stroke="${chartColors[i]}" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round" stroke-dasharray="${i === 3 ? '8,4' : 'none'}"/>
      ` : '').join('')}
      <!-- Data points with individual colors per visible series -->
      ${points.map((point, index) => `
        <circle class="history-chart-point" cx="${point.x.toFixed(2)}" cy="${point.y.toFixed(2)}"
                r="${index === points.length - 1 ? 4.5 : 2.8}"
                fill="${chartColors[point.seriesIndex]}"
                data-timestamp="${point.timestamp}" data-hashrate="${point.displayHashrate}"
                data-series-index="${point.seriesIndex}"
                data-sample-index="${point.sampleIndex}"
                data-miners="${point.miners ?? ''}" data-workers="${point.workers ?? ''}">
          <title>${escapeHtml(SERIES_LABELS[point.seriesIndex])}: ${escapeHtml(formatHashrate(point.displayHashrate))} · ${escapeHtml(new Date(point.timestamp).toLocaleTimeString())}</title>
        </circle>
      `).join("")}
      <text class="history-axis-label" x="${padding}" y="${height - 5}">较早</text>
      <text class="history-axis-label" x="${width - padding}" y="${height - 5}" text-anchor="end">最近</text>
    </svg>
  `;
}

/* ==========================================================================
   Optional interactive session-history chart
   ========================================================================== */
async function showAdvancedHistoryChart(samples, fallbackNodes) {
  const container = document.getElementById("sessionHistoryChart");
  const button = document.getElementById("toggleAdvancedHistoryChart");
  const status = document.getElementById("sessionHistoryChartStatus");
  if (!container || !button || !status || !advancedHistoryChartEnabled) return;

  const renderId = ++advancedHistoryChartRenderId;
  const mountController = new AbortController();
  advancedHistoryChartMountController = mountController;
  status.textContent = "正在加载本地图表库…";

  try {
    advancedHistoryChartModulePromise ??= import("./advanced-history-chart.js").catch(error => {
      advancedHistoryChartModulePromise = null;
      throw error;
    });
    const chartModule = await advancedHistoryChartModulePromise;
    if (renderId !== advancedHistoryChartRenderId || !advancedHistoryChartEnabled) return;

    const cleanup = await chartModule.mountAdvancedHistoryChart(
      container, samples, formatHashrate, mountController.signal
    );
    if (renderId !== advancedHistoryChartRenderId || !advancedHistoryChartEnabled) {
      cleanup();
      return;
    }

    advancedHistoryChartCleanup = cleanup;
    status.textContent = samples.length < 2
      ? "至少需要两次成功刷新才能绘制交互式趋势图。"
      : "uPlot 交互式趋势图已启用；悬停可查看数据。";
  } catch {
    if (renderId !== advancedHistoryChartRenderId) return;
    advancedHistoryChartEnabled = false;
    restoreSessionHistoryFallback(container, fallbackNodes);
    button.setAttribute("aria-pressed", "false");
    button.textContent = "重试交互式图表";
    status.textContent = "增强图表加载失败，已恢复轻量图表。";
    showToast("交互式图表加载失败，默认图表仍可使用", "warning");
  } finally {
    if (advancedHistoryChartMountController === mountController) {
      advancedHistoryChartMountController = null;
    }
  }
}

function initSessionHistoryChart(samples) {
  const container = document.getElementById("sessionHistoryChart");
  const button = document.getElementById("toggleAdvancedHistoryChart");
  const status = document.getElementById("sessionHistoryChartStatus");
  if (!container || !button || !status) return;

  const fallbackNodes = Array.from(container.childNodes, node => node.cloneNode(true));

  button.textContent = advancedHistoryChartEnabled ? "切换到轻量图表" : "启用交互式图表";
  button.setAttribute("aria-pressed", String(advancedHistoryChartEnabled));
  button.addEventListener("click", () => {
    if (advancedHistoryChartEnabled) {
      advancedHistoryChartEnabled = false;
      disposeAdvancedHistoryChart();
      restoreSessionHistoryFallback(container, fallbackNodes);
      status.textContent = "当前使用轻量 SVG 图表。";
      button.textContent = "启用交互式图表";
      button.setAttribute("aria-pressed", "false");
      return;
    }

    advancedHistoryChartEnabled = true;
    button.textContent = "切换到轻量图表";
    button.setAttribute("aria-pressed", "true");
    void showAdvancedHistoryChart(samples, fallbackNodes);
  });

  if (advancedHistoryChartEnabled) {
    void showAdvancedHistoryChart(samples, fallbackNodes);
  } else {
    status.textContent = "当前使用轻量 SVG 图表。";
  }
}

/**
 * Initialize chart series toggle and time range event listeners.
 * Called once after the dashboard is first rendered.
 */
function initHistoryChartControls() {
  // Series toggle checkboxes (desktop)
  const seriesContainer = document.querySelector(".chart-series-toggle");
  if (seriesContainer) {
    seriesContainer.addEventListener("change", e => {
      const checkbox = e.target.closest('input[type="checkbox"]');
      if (!checkbox) return;
      const index = parseInt(checkbox.value, 10);
      if (Number.isFinite(index) && index >= 0 && index < chartSeriesVisibility.length) {
        chartSeriesVisibility[index] = checkbox.checked;
        saveChartSeriesVisibility();
        rerenderHistoryChart();
      }
    });
  }

  // Time range selector
  const timeRangeSelect = document.getElementById("chartTimeRange");
  if (timeRangeSelect) {
    timeRangeSelect.addEventListener("change", () => {
      const value = Number(timeRangeSelect.value);
      if (TIME_RANGE_OPTIONS.some(option => option.value === value)) {
        chartTimeRangeMs = value;
        saveChartTimeRange();
        rerenderHistoryChart();
      }
    });
  }

  // Click on history chart points to show detailed tooltip
  const historyChart = document.getElementById("sessionHistoryChart");
  if (historyChart) {
    historyChart.addEventListener("click", e => {
      const point = e.target.closest(".history-chart-point");
      if (!point) return;
      const timestamp = parseInt(point.dataset.timestamp, 10);
      const hashrate = parseFloat(point.dataset.hashrate);
      const miners = point.dataset.miners;
      const workers = point.dataset.workers;
      if (!Number.isFinite(timestamp) || !Number.isFinite(hashrate)) return;

      const date = new Date(timestamp);
      const timeStr = date.toLocaleTimeString();
      const dateStr = date.toLocaleDateString();
      const minersStr = miners !== "" ? `矿工: ${miners}` : "";
      const workersStr = workers !== "" ? `工人: ${workers}` : "";
      const details = [minersStr, workersStr].filter(Boolean).join(" · ");

      showToast(`${timeStr} ${dateStr} — ${formatHashrate(hashrate)}${details ? ` (${details})` : ""}`, "info", 5000);
    });
  }
}

/**
 * Re-render only the session history chart without a full dashboard refresh.
 * If uPlot is currently enabled, dispose it first and switch back to lightweight SVG mode.
 */
function rerenderHistoryChart() {
  const historySamples = getAllSamples();
  const container = document.getElementById("sessionHistoryChart");
  const button = document.getElementById("toggleAdvancedHistoryChart");
  const status = document.getElementById("sessionHistoryChartStatus");
  if (!container) return;

  // If uPlot is enabled, dispose it and switch to lightweight SVG mode
  if (advancedHistoryChartEnabled) {
    advancedHistoryChartEnabled = false;
    disposeAdvancedHistoryChart();
    if (button) {
      button.textContent = "启用交互式图表";
      button.setAttribute("aria-pressed", "false");
    }
    if (status) {
      status.textContent = "当前使用轻量 SVG 图表。";
    }
  }

  container.innerHTML = renderSessionHashrateTrend(historySamples, chartSeriesVisibility, chartTimeRangeMs);
}

/* ==========================================================================
   Dashboard Rendering
   ========================================================================== */
function renderDashboard(data, { stale = false, cachedAt = null } = {}) {
  disposeAdvancedHistoryChart();
  // Only live (non-stale) responses should become the preview's source of truth.
  // Cached snapshots are for display only and must not be mistaken for real-time data.
  if (!stale) {
    latestSummaryData = data;
  }
  const historySamples = stale
    ? getMetricHistory()
    : recordMetricSample(data, Date.now(), loadActiveProfileId() || "current");
  const sessionHashrateTrend = renderSessionHashrateTrend(historySamples, chartSeriesVisibility, chartTimeRangeMs);
  // Header info
  const status = stale
    ? { cls: "status-warning", text: "离线缓存" }
    : getStatusInfo(data, statusTracker);
  els.statusBadge.textContent = status.text;
  els.statusBadge.className = `status-badge ${status.cls}`;
  els.statusBadge.title = status.detail || "";
  els.workerId.textContent = `Worker: ${data.worker_id || "未知"} | 版本: ${data.version || "未知"}`;
  els.lastUpdate.textContent = stale
    ? `缓存时间: ${new Date(cachedAt).toLocaleString()}`
    : new Date().toLocaleTimeString();

  // Re-sync the view-mode ribbon on every render. Defensive against any
  // race where initTheme() ran before this element existed in the DOM.
  syncViewModeBadgeText(document.documentElement.getAttribute("data-theme") || "dark");
  // A successful render is the strongest signal that we are talking to a
  // live proxy — paint the ribbon green now (handleConnect also does this,
  // but a successful auto-refresh re-confirms it for any caller that
  // reached renderDashboard through fetchAndRender).
  setRibbonConnectState(stale ? "disconnected" : "connected");

  // Hashrate data
  const rawHashrates = data.hashrate?.total;
  const hashrates = Array.isArray(rawHashrates) && rawHashrates.length
    ? rawHashrates.map(value => Number.isFinite(value) && value >= 0 ? value : 0)
    : [0,0,0,0,0,0];
  // Use a positive floor so an all-zero series never produces NaN coordinates.
  const maxHr = Math.max(...hashrates, 1);
  const timeLabels = ["10秒", "1分钟", "15分钟", "1小时", "12小时", "24小时"];

  // Color palette for different time periods — pulled from CSS variables
  // so light theme and any future theme can override them in one place.
  const chartColors = CHART_COLORS;

  // Line chart data points for SVG
  const chartVPWidth = 1000;
  const chartVPHeight = 200;
  const padding = 50;
  const points = hashrates.map((h, i) => {
    const x = hashrates.length <= 1 ? chartVPWidth / 2 : padding + (i / (hashrates.length - 1)) * (chartVPWidth - 2 * padding);
    const y = chartVPHeight - padding - ((h / maxHr) * (chartVPHeight - 2 * padding));
    return { x, y, value: formatHashrate(h), label: timeLabels[i], color: chartColors[i] };
  });
  const pathData = points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x} ${p.y}`).join(' ');
  const lineChart = `
    <svg class="hashrate-line-chart" viewBox="0 0 ${chartVPWidth} ${chartVPHeight}" width="100%" height="100%" preserveAspectRatio="xMidYMid meet">
      <defs>
        <linearGradient id="hrGradient" x1="0%" y1="100%" x2="0%" y2="0%">
          <stop offset="0%" stop-color="var(--accent-copper-deep)" stop-opacity="0.3"/>
          <stop offset="100%" stop-color="var(--accent-copper)" stop-opacity="0.85"/>
        </linearGradient>
        ${points.map((p, i) => `
          <linearGradient id="pointGradient${i}" x1="0%" y1="100%" x2="0%" y2="0%">
            <stop offset="0%" stop-color="${p.color}" stop-opacity="0.3"/>
            <stop offset="100%" stop-color="${p.color}" stop-opacity="0.8"/>
          </linearGradient>
        `).join('')}
      </defs>
      <!-- Grid lines -->
      <g class="chart-grid" stroke="var(--border-light)" stroke-width="0.5">
        <line x1="${padding}" y1="${padding}" x2="${chartVPWidth - padding}" y2="${padding}"/>
        <line x1="${padding}" y1="${chartVPHeight / 2}" x2="${chartVPWidth - padding}" y2="${chartVPHeight / 2}"/>
        <line x1="${padding}" y1="${chartVPHeight - padding}" x2="${chartVPWidth - padding}" y2="${chartVPHeight - padding}"/>
      </g>
      <!-- Area under curve -->
      <path d="${pathData} L ${chartVPWidth - padding} ${chartVPHeight - padding} L ${padding} ${chartVPHeight - padding} Z"
            fill="url(#hrGradient)" stroke="none"/>
      <!-- Line segments with different colors -->
      ${points.slice(1).map((p, i) => `
        <path d="M ${points[i].x} ${points[i].y} L ${p.x} ${p.y}" stroke="${p.color}" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/>
      `).join('')}
      <!-- Data points with individual colors -->
      ${points.map((p, i) => `
        <circle class="chart-point" cx="${p.x}" cy="${p.y}" r="6"
                fill="${p.color}" stroke="var(--bg-card)" stroke-width="2"
                data-label="${escapeHtml(p.label)}" data-value="${escapeHtml(p.value)}" />
      `).join('')}
      <!-- X-axis labels -->
      ${points.map(p => `
        <text x="${p.x}" y="${chartVPHeight - 4}" text-anchor="middle"
              font-size="0.7rem" fill="var(--text-muted)" class="chart-label">${escapeHtml(p.label)}</text>
      `).join('')}
    </svg>
  `;

  // Memory usage
  // Precedence-safe: clamp the difference to >= 0 because malformed or
  // transient readings where `total < free` would otherwise leak a
  // negative number (or NaN) into the UI.
  const memTotal = data.resources?.memory?.total ?? 0;
  const memFree  = data.resources?.memory?.free  ?? memTotal;
  const memUsed  = Math.max(0, memTotal - memFree);
  const memPct   = memTotal > 0 ? ((memUsed / memTotal) * 100).toFixed(1) : "0.0";

  // Acceptance rate
  const accepted = data.results?.accepted || 0;
  const rejected = data.results?.rejected || 0;
  const totalShares = accepted + rejected;
  const acceptance = totalShares ? ((accepted / totalShares) * 100).toFixed(2) : "0.00";

  // Upstream ratio
  const rawUpstreamRatio = data.upstreams?.ratio;
  const upstreamRatio = Number.isFinite(rawUpstreamRatio) && rawUpstreamRatio >= 0
    ? rawUpstreamRatio.toFixed(1)
    : "0.0";

  // Build HTML
  const html = `
    <div class="grid">
      <div class="card">
        <div class="card-title">当前算力</div>
        <div class="card-value highlight-green">${formatHashrate(hashrates[0])}</div>
        <div class="card-label">10秒平均</div>
        <div class="hashrate-chart">${lineChart}</div>
      </div>

      <div class="card">
        <div class="card-title">活跃矿工</div>
        <div class="card-value ${data.miners?.now > 0 ? "highlight-green" : "highlight-red"}">${formatNumber(data.miners?.now || 0)}</div>
        <div class="card-label">峰值: ${formatNumber(data.miners?.max || 0)} 矿工</div>
        <div class="progress-bar"><div class="progress-fill" style="width:${(data.miners?.max ? Math.min(100, Math.max(0, (data.miners.now || 0) / data.miners.max * 100)) : 0).toFixed(1)}%"></div></div>
      </div>

      <div class="card">
        <div class="card-title">连接工人</div>
        <div class="card-value highlight-blue">${escapeHtml(data.workers || 0)}</div>
        <div class="card-label">比率: ${upstreamRatio} 矿工/上游</div>
      </div>

      <div class="card">
        <div class="card-title">运行时间</div>
        <div class="card-value">${formatUptime(data.uptime || 0)}</div>
        <div class="card-label">自上次重启</div>
      </div>
    </div>

    <div class="grid">
      <div class="card large-card history-card">
        <div class="history-chart-toolbar">
          <div>
            <div class="card-title">会话算力趋势</div>
            <div class="card-label">最近 30 次成功刷新 · 切换配置或重新连接后重置 · 仅保留在当前页面会话</div>
          </div>
          <div class="chart-controls">
            <div class="chart-series-toggle" aria-label="显示/隐藏时间窗口">
              ${SERIES_LABELS.map((label, i) => `
                <label class="chart-series-item">
                  <input type="checkbox" value="${i}" ${chartSeriesVisibility[i] ? "checked" : ""}>
                  <span class="chart-series-swatch" style="--series-color:${CHART_COLORS[i]}" aria-hidden="true"></span>
                  <span>${label}</span>
                </label>
              `).join("")}
            </div>
            <select id="chartTimeRange" class="input-field input-field-sm" aria-label="图表时间范围">
              ${TIME_RANGE_OPTIONS.map(opt => `
                <option value="${opt.value}" ${chartTimeRangeMs === opt.value ? "selected" : ""}>${opt.label}</option>
              `).join("")}
            </select>
            <button class="history-chart-toggle" id="toggleAdvancedHistoryChart" type="button"
                    aria-pressed="false">启用交互式图表</button>
          </div>
        </div>
        <div class="history-chart" id="sessionHistoryChart">${sessionHashrateTrend}</div>
        <p class="history-chart-status" id="sessionHistoryChartStatus" role="status" aria-live="polite"></p>
      </div>
    </div>

    <div class="grid">
      <div class="card large-card">
        <div class="card-title">算力表现</div>
        <div class="metrics-grid">
          <div class="metric-item"><div class="metric-value highlight-green">${formatHashrate(hashrates[0])}</div><div class="metric-label">10 秒</div></div>
          <div class="metric-item"><div class="metric-value">${formatHashrate(hashrates[1])}</div><div class="metric-label">1 分钟</div></div>
          <div class="metric-item"><div class="metric-value">${formatHashrate(hashrates[2])}</div><div class="metric-label">15 分钟</div></div>
          <div class="metric-item"><div class="metric-value">${formatHashrate(hashrates[3])}</div><div class="metric-label">1 小时</div></div>
          <div class="metric-item"><div class="metric-value">${formatHashrate(hashrates[4])}</div><div class="metric-label">12 小时</div></div>
          <div class="metric-item"><div class="metric-value">${formatHashrate(hashrates[5])}</div><div class="metric-label">24 小时</div></div>
        </div>
      </div>
    </div>

    <div class="grid">
      <div class="card">
        <div class="card-title">系统资源</div>
        <div class="stat-row"><span class="stat-label">内存使用</span><span class="stat-value">${formatBytes(memUsed)} / ${formatBytes(memTotal)}</span></div>
        <div class="progress-bar"><div class="progress-fill" style="width:${memPct}%"></div></div>
        <div class="stat-row" style="margin-top:0.75rem"><span class="stat-label">RSS 内存</span><span class="stat-value">${formatBytes(data.resources?.memory?.resident_set_memory || 0)}</span></div>
        <div class="stat-row"><span class="stat-label">负载均值</span><span class="stat-value">${formatLoadAverage(data.resources?.load_average)}</span></div>
        <div class="stat-row"><span class="stat-label">CPU 核心</span><span class="stat-value">${escapeHtml(data.resources?.hardware_concurrency || "未知")}</span></div>
      </div>

      <div class="card">
        <div class="card-title">上游矿池</div>
        <div class="stat-row"><span class="stat-label">活跃</span><span class="stat-value highlight-green">${escapeHtml(data.upstreams?.active || 0)}</span></div>
        <div class="stat-row"><span class="stat-label">休眠</span><span class="stat-value">${escapeHtml(data.upstreams?.sleep || 0)}</span></div>
        <div class="stat-row"><span class="stat-label">错误</span><span class="stat-value ${(data.upstreams?.error || 0) > 0 ? "highlight-red" : ""}">${escapeHtml(data.upstreams?.error || 0)}</span></div>
        <div class="stat-row"><span class="stat-label">总计</span><span class="stat-value">${escapeHtml(data.upstreams?.total || 0)}</span></div>
        <div class="stat-row"><span class="stat-label">平均矿工/池</span><span class="stat-value">${upstreamRatio}</span></div>
      </div>
    </div>

    <div class="grid">
      <div class="card large-card">
        <div class="card-title">挖矿结果</div>
        <div class="metrics-grid">
          <div class="metric-item"><div class="metric-value highlight-green">${formatNumber(accepted)}</div><div class="metric-label">已接受</div></div>
          <div class="metric-item"><div class="metric-value highlight-red">${formatNumber(rejected)}</div><div class="metric-label">已拒绝</div></div>
          <div class="metric-item"><div class="metric-value highlight-yellow">${formatNumber(data.results?.invalid || 0)}</div><div class="metric-label">无效</div></div>
          <div class="metric-item"><div class="metric-value">${formatNumber(data.results?.expired || 0)}</div><div class="metric-label">过期</div></div>
          <div class="metric-item"><div class="metric-value highlight-blue">${acceptance}%</div><div class="metric-label">接受率</div></div>
          <div class="metric-item"><div class="metric-value">${escapeHtml(data.results?.latency || 0)} ms</div><div class="metric-label">延迟</div></div>
        </div>
        <div class="stat-row" style="margin-top:1rem"><span class="stat-label">总哈希数</span><span class="stat-value">${formatNumber(data.results?.hashes_total || 0)}</span></div>
        <div class="stat-row"><span class="stat-label">平均提交时间</span><span class="stat-value">${escapeHtml(data.results?.avg_time || 0)} 秒</span></div>
      </div>
    </div>
  `;

  els.dashboard.innerHTML = html;
  els.dashboard.className = "";
  initSessionHistoryChart(historySamples);
  initHistoryChartControls();

  // Initialize chart point tooltips (one delegated listener per chart,
  // instead of one per data point per render).
  initChartTooltips();
}

/**
 * Wire a single delegated tooltip handler onto every render's chart
 * container. The chart container is re-created on every renderDashboard,
 * so the delegated listener is per-instance — both the chart container
 * and its tooltip node die together when `innerHTML` wipes the parent,
 * which keeps the listener count bounded at exactly one per render.
 *
 * @returns {void}
 */
function initChartTooltips() {
  const chartContainer = document.querySelector(".hashrate-chart");
  if (!chartContainer) return;

  let tooltip = chartContainer.querySelector(".chart-point-tooltip");
  if (!tooltip) {
    tooltip = document.createElement("div");
    tooltip.className = "chart-point-tooltip";
    chartContainer.appendChild(tooltip);
  }

  chartContainer.addEventListener("mouseover", e => {
    const point = e.target.closest(".chart-point");
    if (!point || !chartContainer.contains(point)) return;
    tooltip.textContent = `${point.dataset.label}: ${point.dataset.value}`;
    const rect = point.getBoundingClientRect();
    const containerRect = chartContainer.getBoundingClientRect();
    tooltip.style.left = `${rect.left - containerRect.left + rect.width / 2}px`;
    tooltip.style.top  = `${rect.top  - containerRect.top  - 8}px`;
    tooltip.classList.add("visible");
  });
  chartContainer.addEventListener("mouseout", e => {
    if (!e.relatedTarget || !e.relatedTarget.closest?.(".chart-point")) {
      tooltip.classList.remove("visible");
    }
  });
}

/* ==========================================================================
   Settings Modal
   ========================================================================== */
/**
 * Stop the previous profile's polling/request and connect to an already-active
 * profile. Shared by the settings dialog and the header Proxy switcher.
 */
async function reconnectProfile(profile, overlay = null) {
  const generation = ++reconnectGeneration;
  // Stop old work before issuing requests with the newly selected credentials.
  disposeAdvancedHistoryChart();
  stopAutoRefresh();
  if (overlay) closeModal(overlay);
  syncHeaderControls();
  showToast("正在连接 " + profile.name + "...", "info");
  renderSkeleton(els.dashboard, 6);
  resetStatusTracker(statusTracker);
  try {
    const summaryPromise = request("/1/summary");
    const probePromise = probeWriteAccess();
    const data = await summaryPromise;
    if (generation !== reconnectGeneration) return;
    renderDashboard(data);
    const probeResult = await probePromise;
    if (generation !== reconnectGeneration) return;
    applyProbeResult(probeResult, true);
    setRibbonConnectState("connected");
    syncModePickerAltRow();
    startAutoRefresh();
    showToast("已切换到 " + profile.name, "success");
  } catch (err) {
    if (generation !== reconnectGeneration) return;
    stopAutoRefresh();
    const authenticationFailed = err.status === 401 || err.status === 403;
    if (authenticationFailed) clearConfigWithWarning();
    markDisconnected({ clearWriteAccess: authenticationFailed });
    showToast(
      authenticationFailed
        ? "无法连接到 " + profile.name + "：认证失败，请检查 Token"
        : "无法连接到 " + profile.name + "：" + err.message + "；请检查配置后重试",
      "error",
    );
    // Keep the selected profile's editable credentials in the connection form;
    // polling stays stopped until a connection succeeds.
    renderConnectForm({ apiUrl: profile.apiUrl, apiToken: profile.apiToken, remember: profile.remember });
  }
}


function profileRowHtml(profile, activeId) {
  const active = profile.id === activeId;
  return `
    <div class="profile-row ${active ? "is-active" : ""}" data-profile-id="${escapeHtml(profile.id)}">
      <button class="profile-select" type="button" data-action="select-profile" data-profile-id="${escapeHtml(profile.id)}">
        <span class="profile-status-dot" aria-hidden="true"></span>
        <span class="profile-info">
          <strong class="profile-name">${escapeHtml(profile.name)}</strong>
          <span class="profile-url">${escapeHtml(profile.apiUrl)}</span>
        </span>
      </button>
      <button class="profile-delete btn btn-danger" type="button" data-action="delete-profile" data-profile-id="${escapeHtml(profile.id)}" aria-label="删除 ${escapeHtml(profile.name)}" ${loadProfiles().length <= 1 ? "disabled" : ""}>删除</button>
    </div>
  `;
}

function openSettingsModal(selectedProfileId = null) {
  const profiles = loadProfiles();
  const activeId = loadActiveProfileId();
  const selectedId = selectedProfileId || activeId || profiles[0]?.id || null;
  const selected = selectedId === "__new__" ? null : (profiles.find(profile => profile.id === selectedId) || null);
  const cfg = selected || {
    id: "",
    name: "",
    apiUrl: "",
    apiToken: "",
    remember: true,
    refreshInterval: 10,
  };
  const themePreference = loadTheme();
  const backgroundImage = loadBackgroundImage();
  const backgroundImageUrl = backgroundImage.startsWith("https://") ? backgroundImage : "";
  const alertSettings = loadAlertSettings();
  const notificationPermission = getBrowserNotificationPermission();
  const notificationPermissionText = {
    unsupported: "当前浏览器环境不支持系统通知。",
    default: "浏览器通知权限尚未授予；点击按钮后，浏览器会询问是否允许。",
    granted: "浏览器通知已获授权。",
    denied: "浏览器通知已被拒绝；请在浏览器站点设置中重新允许。",
  }[notificationPermission];

  const modalHtml = `
    <div class="modal-overlay" id="settingsModal" role="dialog" aria-labelledby="modal-title" aria-modal="true">
      <div class="modal profile-modal">
        <div class="modal-header">
          <h3 class="modal-title" id="modal-title">Proxy 配置</h3>
          <button class="modal-close" aria-label="关闭">&times;</button>
        </div>
        <div class="modal-body">
          <div class="profile-list-header">
            <span class="input-label">已保存的 Proxy</span>
            <button class="btn btn-secondary btn-sm" id="newProfile">+ 新建 Proxy</button>
          </div>
          <div class="profile-transfer-actions">
            <button class="btn btn-secondary btn-sm" id="exportProfiles" type="button">导出配置</button>
            <button class="btn btn-secondary btn-sm" id="importProfiles" type="button">导入配置</button>
            <input id="profileImportFile" type="file" accept=".json,application/json" aria-label="选择要导入的 Proxy 配置 JSON 文件" hidden>
          </div>
          <p class="input-hint profile-transfer-warning">导出文件可能包含访问 Token；请妥善保管。导入会合并配置，同 ID 项目将被覆盖。文件只在本机处理，不会上传。</p>
          <div class="profile-list" id="profileList">
            ${profiles.length ? profiles.map(profile => profileRowHtml(profile, activeId)).join("") : '<p class="profile-empty">暂无保存的 Proxy 配置</p>'}
          </div>
          <div class="profile-editor" id="profileEditor">
            <div class="profile-editor-heading">
              <span class="input-label">${selected ? "编辑配置" : "新建配置"}</span>
              ${selected && selected.id === activeId ? '<span class="profile-active-label">当前使用</span>' : ""}
            </div>
            <div class="input-group">
              <label class="input-label" for="sProfileName">配置名称</label>
              <input type="text" class="input-field" id="sProfileName" value="${escapeHtml(cfg.name)}" maxlength="64" placeholder="例如：主 Proxy">
            </div>
            <div class="input-group">
              <label class="input-label" for="sApiUrl">API URL</label>
              <input type="url" class="input-field" id="sApiUrl" value="${escapeHtml(cfg.apiUrl)}" required>
            </div>
            <div class="input-group">
              <label class="input-label" for="sApiToken">Access Token</label>
              <input type="password" class="input-field" id="sApiToken" value="${escapeHtml(cfg.apiToken)}" autocomplete="password">
            </div>
            <div class="input-group">
              <label class="input-label" for="sRefreshInterval">自动刷新间隔 (秒)</label>
              <input type="number" class="input-field" id="sRefreshInterval" value="${cfg.refreshInterval ?? 10}" min="1" max="120" required>
              <span class="input-hint">最小 1 秒，最大 120 秒</span>
            </div>
            <div class="checkbox-group">
              <input type="checkbox" id="sRemember" ${cfg.remember ? "checked" : ""}>
              <label for="sRemember">记住我 (localStorage)</label>
            </div>
            <div class="input-group">
              <label class="input-label" for="sTheme">外观主题</label>
              <select class="input-field" id="sTheme">
                <option value="system" ${themePreference === "system" ? "selected" : ""}>跟随系统</option>
                <option value="dark" ${themePreference === "dark" ? "selected" : ""}>深色模式</option>
                <option value="light" ${themePreference === "light" ? "selected" : ""}>浅色模式</option>
              </select>
              <span class="input-hint">选择“跟随系统”后，面板会随设备的明暗外观自动切换。</span>
            </div>
            <div class="input-group">
              <label class="input-label" for="sBackgroundImage">背景图片链接（可选）</label>
              <input type="url" class="input-field" id="sBackgroundImage" value="${escapeHtml(backgroundImageUrl)}" maxlength="2048" placeholder="https://example.com/background.jpg">
              <span class="input-label">或上传本地图片</span>
              <div class="background-file-picker">
                <button type="button" class="btn btn-secondary btn-sm" id="chooseBackgroundFile">选择文件</button>
                <span id="backgroundFileName" class="background-file-name" aria-live="polite">未选择任何文件</span>
              </div>
              <input type="file" class="sr-only" id="sBackgroundFile" accept="image/png,image/jpeg,image/webp" aria-label="选择背景图片文件">
              <span class="input-hint">支持 PNG、JPG、WebP，原图最大 10 MB；上传后会自动缩放压缩并存储在当前浏览器 localStorage，不会上传到服务器。</span>
              <img id="backgroundPreview" class="background-preview ${backgroundImage ? "" : "hidden"}" src="${escapeHtml(backgroundImage)}" alt="背景图片预览">
              <span id="backgroundImageStatus" class="input-hint">${backgroundImage.startsWith("data:image/") ? "当前使用已保存的本地图片。" : backgroundImage ? "当前使用已保存的图片链接。" : "未使用自定义背景。"}</span>
              <div class="background-url-row">
                <button type="button" class="btn btn-secondary btn-sm" id="clearBackgroundImage">恢复默认背景</button>
              </div>
            </div>
            <section class="alert-settings" aria-labelledby="alertSettingsTitle">
              <div class="alert-settings-heading">
                <h4 id="alertSettingsTitle">本地告警设置</h4>
                <p class="input-hint">只在当前浏览器评估；不会上传 Proxy 地址、Token 或原始监控数据。</p>
              </div>
              <div class="alert-settings-grid">
                <div class="input-group">
                  <label class="input-label" for="sAlertHashrate">最低总算力（KH/s）</label>
                  <input class="input-field" type="number" id="sAlertHashrate" min="0" step="any" value="${escapeHtml(alertSettings.minimumHashrateKhS ?? "")}" placeholder="留空表示关闭">
                  <span class="input-hint">低于此值时触发告警；留空表示关闭。</span>
                </div>
                <div class="input-group">
                  <label class="input-label" for="sAlertMiners">最低活跃矿工数</label>
                  <input class="input-field" type="number" id="sAlertMiners" min="0" step="1" value="${escapeHtml(alertSettings.minimumMiners ?? "")}" placeholder="留空表示关闭">
                  <span class="input-hint">低于此数量时触发告警；留空表示关闭。</span>
                </div>
                <div class="input-group">
                  <label class="input-label" for="sAlertRejected">最高拒绝份额比例（%）</label>
                  <input class="input-field" type="number" id="sAlertRejected" min="0" max="100" step="any" value="${escapeHtml(alertSettings.maximumRejectedSharePercent ?? "")}" placeholder="留空表示关闭">
                  <span class="input-hint">高于此比例时触发告警；留空表示关闭。</span>
                </div>
                <div class="input-group">
                  <label class="input-label" for="sAlertCooldown">告警冷却时间（秒）</label>
                  <input class="input-field" type="number" id="sAlertCooldown" min="0" max="86400" step="1" value="${escapeHtml(alertCooldownSeconds(alertSettings.cooldownMs))}" placeholder="0 表示不等待" required>
                  <span class="input-hint">同一告警再次触发前的最短间隔；0 表示不等待。</span>
                </div>
              </div>
              <div class="alert-settings-actions">
                <button class="btn btn-secondary btn-sm" id="saveAlertSettings" type="button">保存告警设置</button>
                <button class="btn btn-secondary btn-sm" id="testAlertSettings" type="button">测试告警规则</button>
              </div>
              <div class="alert-preview" id="alertPreview" role="status" aria-live="polite" aria-atomic="true"></div>
              <div class="alert-notification-settings">
                <div class="checkbox-group">
                  <input type="checkbox" id="enableBrowserAlertNotifications" ${alertSettings.notificationsEnabled && notificationPermission === "granted" ? "checked" : ""} ${notificationPermission === "granted" ? "" : "disabled"}>
                  <label for="enableBrowserAlertNotifications">接收浏览器通知</label>
                </div>
                <button class="btn btn-secondary btn-sm" id="requestBrowserAlertPermission" type="button" ${notificationPermission === "default" ? "" : "disabled"}>请求浏览器通知权限</button>
                <span class="input-hint" id="browserAlertPermissionStatus" role="status">${notificationPermissionText}</span>
              </div>
            </section>
            <div class="config-actions">
              <button class="btn btn-secondary" id="cancelSettings">取消</button>
              <button class="btn btn-danger" id="logoutBtn">登出</button>
              <button class="btn" id="saveSettings">保存并切换</button>
            </div>
          </div>
        </div>
      </div>
    </div>
  `;

  document.body.insertAdjacentHTML("beforeend", modalHtml);
  // Translate the complete dynamically-created settings dialog immediately.
  applyLocale();
  const overlay = document.getElementById("settingsModal");
  requestAnimationFrame(() => overlay.classList.add("open"));

  overlay.querySelector(".modal-close").addEventListener("click", () => closeModal(overlay));
  document.getElementById("cancelSettings").addEventListener("click", () => closeModal(overlay));
  document.getElementById("newProfile").addEventListener("click", () => {
    closeModal(overlay);
    openSettingsModal("__new__");
  });
  document.getElementById("exportProfiles").addEventListener("click", () => {
    const existingChoice = document.getElementById("profileExportModeModal");
    if (existingChoice) existingChoice.remove();

    const choiceHtml = `
      <div class="modal-overlay" id="profileExportModeModal" role="dialog" aria-modal="true" aria-labelledby="profile-export-mode-title">
        <div class="modal" style="max-width: 560px">
          <div class="modal-header">
            <h2 id="profile-export-mode-title">选择备份内容</h2>
            <button class="modal-close" type="button" aria-label="关闭">×</button>
          </div>
          <div class="modal-body">
            <p>请选择是否把 Proxy 访问 Token 一并写入备份文件。文件只会在本机生成并下载，不会上传。</p>
            <div class="form-actions" style="display:grid; gap:10px; margin-top:16px">
              <button class="btn btn-danger" type="button" data-export-sensitive="yes">
                完整备份（包含 Token）
              </button>
              <button class="btn" type="button" data-export-sensitive="no">
                脱敏备份（不包含 Token）
              </button>
              <button class="btn btn-secondary" type="button" data-export-sensitive="cancel">取消</button>
            </div>
            <p class="form-hint" style="margin-top:12px">
              完整备份可直接迁移连接凭据；脱敏备份会把所有 Token 留空，导入后需要重新填写。
            </p>
          </div>
        </div>
      </div>
    `;
    document.body.insertAdjacentHTML("beforeend", choiceHtml);
    // This nested export dialog is created after the settings dialog.
    applyLocale();
    const choiceOverlay = document.getElementById("profileExportModeModal");
    requestAnimationFrame(() => choiceOverlay.classList.add("open"));

    const closeChoice = () => closeModal(choiceOverlay);
    choiceOverlay.querySelector(".modal-close").addEventListener("click", closeChoice);
    choiceOverlay.addEventListener("click", event => {
      if (event.target === choiceOverlay) closeChoice();
    });

    const exportBundle = includeSensitiveData => {
      try {
        const bundle = createProfilesExport({ includeSensitiveData });
        const json = JSON.stringify(bundle, null, 2);
        if (new TextEncoder().encode(json).byteLength > 1024 * 1024) {
          showToast("导出文件超过 1 MB 限制，请减少配置数量或 Token 长度后重试", "error");
          return;
        }
        const blob = new Blob([json], { type: "application/json;charset=utf-8" });
        const downloadUrl = URL.createObjectURL(blob);
        const link = document.createElement("a");
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        link.href = downloadUrl;
        link.download = "xmrig-proxy-profiles-" + stamp + ".json";
        link.hidden = true;
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(downloadUrl), 30000);
        showToast(
          includeSensitiveData
            ? "完整配置已导出。文件包含访问 Token，请妥善保管"
            : "脱敏配置已导出。所有访问 Token 均已从备份中移除",
          "success",
        );
      } catch (error) {
        showToast(error?.message || "导出配置失败，请检查浏览器存储", "error");
      }
    };

    choiceOverlay.querySelectorAll("[data-export-sensitive]").forEach(button => {
      button.addEventListener("click", () => {
        const mode = button.dataset.exportSensitive;
        closeChoice();
        if (mode === "cancel") return;
        exportBundle(mode === "yes");
      });
    });
  });

  const profileImportFile = document.getElementById("profileImportFile");
  document.getElementById("importProfiles").addEventListener("click", () => {
    profileImportFile.click();
  });
  profileImportFile.addEventListener("change", async () => {
    const file = profileImportFile.files?.[0];
    if (!file) return;

    try {
      if (file.size > 1024 * 1024) {
        throw new Error("导入文件超过 1 MB 限制");
      }
      const bundle = parseProfilesImportJson(await file.text());
      const accepted = confirm(translateUiText(
        "已验证 " + bundle.profiles.length + " 个配置。导入将按配置 ID 合并；相同 ID 的现有配置会被覆盖，其他配置保留。文件可能包含访问 Token，仅会写入本地浏览器存储。继续导入？",
      ));
      if (!accepted) return;

      const previousActiveProfileId = loadActiveProfileId();
      let result;
      try {
        result = importProfiles(bundle.profiles);
      } catch (error) {
        if (error?.code !== "ACTIVE_PROFILE_FALLBACK_CONSENT_REQUIRED") throw error;
        const allowFallback = confirm(translateUiText(
          "检测到当前活动配置已失效。继续导入将自动选择第一个可用配置作为当前配置。是否继续？",
        ));
        if (!allowFallback) return;
        result = importProfiles(bundle.profiles, { allowActiveProfileFallback: true });
      }
      if (result.activeProfileFallback || bundle.profiles.some(profile => profile.id === previousActiveProfileId)) {
        reconnectGeneration += 1;
      }
      const fallbackNotice = result.activeProfileFallback
        ? " 原活动配置已失效，已按你的确认自动选择第一个可用配置。"
        : "";
      showToast(
        "导入完成：新增 " + result.added + " 个，更新 " + result.updated + " 个。" + fallbackNotice + " 请检查配置列表",
        "success",
      );
      replaceSettingsModal(overlay);
    } catch (error) {
      showToast(error?.message || "导入失败：文件无效或浏览器存储不可用", "error");
    } finally {
      profileImportFile.value = "";
    }
  });

  const backgroundInput = document.getElementById("sBackgroundImage");
  const backgroundFileInput = document.getElementById("sBackgroundFile");
  const backgroundFileButton = document.getElementById("chooseBackgroundFile");
  const backgroundFileName = document.getElementById("backgroundFileName");
  const backgroundPreview = document.getElementById("backgroundPreview");
  const backgroundImageStatus = document.getElementById("backgroundImageStatus");
  const backgroundUploadGuard = createBackgroundUploadGuard();
  // Keep a persisted upload selected when opening settings, even though its
  // data URL is intentionally not placed in the URL input.
  let uploadedBackgroundImage = backgroundImage.startsWith("data:image/") ? backgroundImage : null;

  const resetBackgroundFileName = () => {
    backgroundFileName.removeAttribute("data-user-content");
    setLocalizedText(backgroundFileName, "未选择任何文件");
  };
  const updateBackgroundPreview = value => {
    const previewUrl = normalizeBackgroundImageUrl(value);
    if (previewUrl) {
      backgroundPreview.src = previewUrl;
      backgroundPreview.classList.remove("hidden");
      setLocalizedText(
        backgroundImageStatus,
        previewUrl.startsWith("data:image/")
          ? "已选择本地图片；保存后会保留在此浏览器。"
          : "已填写图片链接；保存后应用。",
      );
    } else {
      backgroundPreview.removeAttribute("src");
      backgroundPreview.classList.add("hidden");
      setLocalizedText(backgroundImageStatus, "将恢复默认渐变背景；保存后生效。");
    }
  };

  backgroundInput.addEventListener("input", () => {
    // A user-edited link takes precedence over any unfinished local upload.
    backgroundUploadGuard.invalidate();
    backgroundFileInput.disabled = false;
    backgroundFileButton.disabled = false;
    uploadedBackgroundImage = null;
    backgroundFileInput.value = "";
    resetBackgroundFileName();
    updateBackgroundPreview(backgroundInput.value);
  });

  backgroundFileButton.addEventListener("click", () => {
    if (!backgroundFileButton.disabled) backgroundFileInput.click();
  });

  backgroundFileInput.addEventListener("change", async () => {
    const file = backgroundFileInput.files?.[0];
    if (!file) return;

    backgroundFileName.dataset.userContent = "true";
    backgroundFileName.textContent = file.name;
    const requestId = backgroundUploadGuard.begin();
    backgroundFileInput.disabled = true;
    backgroundFileButton.disabled = true;
    try {
      const encodedImage = await encodeBackgroundImageFile(file);
      // Ignore stale work if the user cleared the image or chose a link while
      // this async compression was still running.
      if (!backgroundUploadGuard.isCurrent(requestId)) return;
      uploadedBackgroundImage = encodedImage;
      backgroundInput.value = "";
      updateBackgroundPreview(uploadedBackgroundImage);
      showToast("图片已处理；点击“保存并切换”后应用", "success");
    } catch (err) {
      if (!backgroundUploadGuard.isCurrent(requestId)) return;
      uploadedBackgroundImage = null;
      backgroundFileInput.value = "";
      resetBackgroundFileName();
      showToast(err?.message || "处理图片失败，请重试", "error");
    } finally {
      if (backgroundUploadGuard.isCurrent(requestId)) {
        backgroundFileInput.disabled = false;
        backgroundFileButton.disabled = false;
      }
    }
  });

  document.getElementById("clearBackgroundImage").addEventListener("click", () => {
    // Invalidate any image compression already in progress so it cannot
    // re-apply the cleared image when its promise resolves.
    backgroundUploadGuard.invalidate();
    backgroundFileInput.disabled = false;
    backgroundFileButton.disabled = false;
    backgroundInput.value = "";
    backgroundFileInput.value = "";
    resetBackgroundFileName();
    uploadedBackgroundImage = null;
    updateBackgroundPreview("");
    backgroundInput.focus();
  });

  overlay.querySelectorAll('[data-action="select-profile"]').forEach(button => {
    button.addEventListener("click", async () => {
      const requestedId = button.dataset.profileId;
      if (requestedId === loadActiveProfileId()) {
        showToast("当前已在使用该 Proxy 配置", "info");
        return;
      }
      const lookup = getProfileById(requestedId);
      if (lookup.status === "storage-unavailable") {
        showToast("无法读取 Proxy 配置：浏览器存储不可用，请检查存储设置后重试", "error");
        return;
      }
      if (lookup.status === "not-found") {
        showToast("该 Proxy 配置已不存在，请刷新配置列表后重试", "warning");
        return;
      }
      const profile = setActiveProfile(requestedId);
      if (!profile) {
        showToast(storageFailureMessage(
          "无法切换配置：浏览器存储不可用或空间不足，原连接状态已尽力保留",
          "切换失败，而且浏览器存储未能完整恢复原连接状态。请清理此站点的浏览数据后重新配置",
        ), "error");
        return;
      }
      await reconnectProfile(profile, overlay);
    });
  });

  overlay.querySelectorAll('[data-action="delete-profile"]').forEach(button => {
    button.addEventListener("click", () => {
      const id = button.dataset.profileId;
      const profile = loadProfiles().find(item => item.id === id);
      if (!profile) return;
      if (loadProfiles().length <= 1) {
        showToast("至少保留一个 Proxy 配置", "warning");
        return;
      }
      if (!confirm(translateUiText("确定删除「" + profile.name + "」？"))) return;
      const wasActive = id === loadActiveProfileId();
      if (!deleteProfile(id)) {
        showToast(storageFailureMessage(
          "删除配置失败：浏览器存储不可用或空间不足，未能完成删除。请检查存储设置后重试",
          "删除失败，而且浏览器存储未能完整恢复之前的状态。配置或凭据可能不一致，请清理此站点的浏览数据后重新配置",
        ), "error");
        return;
      }
      if (wasActive) {
        reconnectGeneration += 1;
        const next = getActiveProfile();
        if (next && !setActiveProfile(next.id)) {
          showToast("配置已删除，但无法切换当前配置：浏览器存储不可用", "error");
          return;
        }
      }
      replaceSettingsModal(overlay);
      showToast("已删除 " + profile.name, "info");
    });
  });

  document.getElementById("logoutBtn").addEventListener("click", () => {
    reconnectGeneration += 1;
    const cleared = clearConfigWithWarning({ showWarning: false });
    resetStatusTracker(statusTracker);
    markDisconnected({ clearWriteAccess: true });
    closeModePicker();
    closeModal(overlay);
    showToast(
      cleared
        ? "已登出当前连接；已保存的 Proxy 配置及其记住的凭据仍保留"
        : "浏览器拒绝清理部分连接状态；请清理此站点的浏览数据后重试",
      cleared ? "info" : "error",
    );
    renderConnectForm();
    stopAutoRefresh();
  });

  const saveAlertSettingsButton = document.getElementById("saveAlertSettings");
  saveAlertSettingsButton.addEventListener("click", () => {
    const readOptionalThreshold = id => readOptionalThresholdInput(document.getElementById(id));
    const minimumHashrateKhS = readOptionalThreshold("sAlertHashrate");
    const minimumMiners = readOptionalThreshold("sAlertMiners");
    const maximumRejectedSharePercent = readOptionalThreshold("sAlertRejected");
    const cooldownInput = document.getElementById("sAlertCooldown");
    const cooldownSeconds = readOptionalThresholdInput(cooldownInput);
    if (cooldownSeconds === null) {
      showToast("请输入冷却时间；0 表示不等待", "warning");
      cooldownInput.focus();
      return;
    }

    if (minimumHashrateKhS !== null && Number.isNaN(minimumHashrateKhS)) {
      showToast("请输入有效的最低算力，且不能小于 0", "warning");
      document.getElementById("sAlertHashrate").focus();
      return;
    }
    if (minimumMiners !== null && (!Number.isInteger(minimumMiners) || minimumMiners < 0)) {
      showToast("最低矿工数必须是非负整数", "warning");
      document.getElementById("sAlertMiners").focus();
      return;
    }
    if (Number.isNaN(maximumRejectedSharePercent)
        || (maximumRejectedSharePercent !== null && maximumRejectedSharePercent > 100)) {
      showToast("拒绝份额比例必须在 0 到 100 之间", "warning");
      document.getElementById("sAlertRejected").focus();
      return;
    }
    if (!Number.isInteger(cooldownSeconds) || cooldownSeconds < 0 || cooldownSeconds > 86400) {
      showToast("冷却时间必须是 0 到 86400 的整数秒", "warning");
      document.getElementById("sAlertCooldown").focus();
      return;
    }

    const currentAlertSettings = loadAlertSettings();
    const saved = saveAlertSettings({
      ...currentAlertSettings,
      minimumHashrateKhS,
      minimumMiners,
      maximumRejectedSharePercent,
      cooldownMs: cooldownSeconds * 1000,
    });
    showToast(
      saved ? "本地告警设置已保存" : "本地告警设置保存失败：浏览器存储不可用或空间不足",
      saved ? "success" : "error",
    );
  });

  const testAlertSettingsButton = document.getElementById("testAlertSettings");
  const alertPreview = document.getElementById("alertPreview");
  testAlertSettingsButton.addEventListener("click", async () => {
    if (testAlertSettingsButton.disabled) return;
    testAlertSettingsButton.disabled = true;
    testAlertSettingsButton.setAttribute("aria-busy", "true");

    try {
      let data = latestSummaryData;
      // latestSummaryData is null when the last render was a stale cache snapshot.
      // In that case we must fetch fresh data instead of previewing stale values.
      if (!data) {
        showToast("无实时数据（当前为缓存视图），正在获取最新数据...", "info");
        data = await request("/1/summary");
      }

      const preferences = loadAlertSettings();
      const result = testAlertRules(data, preferences, alertTransitionState);
      const rows = [];
      const addRow = (message, tone = "muted", summary = false) => {
        const row = document.createElement("div");
        row.className = `alert-preview-${tone}${summary ? " alert-preview-summary" : ""}`;
        row.textContent = message;
        rows.push(row);
      };

      if (result.reasons.length === 0) {
        const hasEnabledRules = [
          preferences.minimumHashrateKhS,
          preferences.minimumMiners,
          preferences.maximumRejectedSharePercent,
        ].some(threshold => threshold !== null);
        addRow(hasEnabledRules
          ? "当前数据无效或不完整，无法评估已启用的告警规则。"
          : "未启用任何告警规则。");
      } else {
        for (const reason of result.reasons) {
          addRow(reason, reason.includes("将触发") ? "trigger" : "safe");
        }
      }

      if (result.wouldTrigger) {
        addRow("有规则将立即触发。", "trigger", true);
      }
      if (result.cooldownRemaining > 0) {
        const minutes = Math.ceil(result.cooldownRemaining / 60000);
        addRow(`部分规则仍在冷却，最多剩余 ${minutes} 分钟。`, "muted", true);
      }
      addRow("仅预览，不会发送通知或修改告警状态。", "muted", true);
      alertPreview.replaceChildren(...rows);
    } catch (err) {
      showToast("获取数据失败: " + err.message, "error");
    } finally {
      testAlertSettingsButton.disabled = false;
      testAlertSettingsButton.removeAttribute("aria-busy");
    }
  });

  const browserAlertToggle = document.getElementById("enableBrowserAlertNotifications");
  const browserAlertPermissionButton = document.getElementById("requestBrowserAlertPermission");
  const browserAlertPermissionStatus = document.getElementById("browserAlertPermissionStatus");
  const updateBrowserAlertPermissionUI = () => {
    const permission = getBrowserNotificationPermission();
    const messages = {
      unsupported: "当前浏览器环境不支持系统通知。",
      default: "浏览器通知权限尚未授予；点击按钮后，浏览器会询问是否允许。",
      granted: "浏览器通知已获授权。",
      denied: "浏览器通知已被拒绝；请在浏览器站点设置中重新允许。",
    };
    browserAlertPermissionStatus.textContent = messages[permission];
    browserAlertToggle.disabled = permission !== "granted";
    if (permission !== "granted") browserAlertToggle.checked = false;
    browserAlertPermissionButton.disabled = permission !== "default";
  };

  browserAlertPermissionButton.addEventListener("click", async () => {
    browserAlertPermissionButton.disabled = true;
    const permission = await requestBrowserNotificationPermission();
    updateBrowserAlertPermissionUI();
    if (permission === "granted") {
      const current = loadAlertSettings();
      const saved = saveAlertSettings({ ...current, notificationsEnabled: true });
      if (saved) {
        browserAlertToggle.checked = true;
        showToast("浏览器通知已启用", "success");
      } else {
        showToast("无法保存通知设置：浏览器存储不可用或空间不足", "error");
      }
    } else if (permission === "denied") {
      showToast("浏览器通知已被拒绝；请在浏览器站点设置中重新允许。", "warning");
    } else if (permission === "unsupported") {
      showToast("当前浏览器环境不支持系统通知。", "warning");
    } else {
      showToast("请求通知权限失败，请重试。", "warning");
    }
    updateBrowserAlertPermissionUI();
  });

  browserAlertToggle.addEventListener("change", () => {
    const enabled = browserAlertToggle.checked;
    if (enabled && getBrowserNotificationPermission() !== "granted") {
      updateBrowserAlertPermissionUI();
      showToast("浏览器通知权限不可用；请在浏览器站点设置中重新允许。", "warning");
      return;
    }
    const current = loadAlertSettings();
    const saved = saveAlertSettings({ ...current, notificationsEnabled: enabled });
    if (!saved) {
      browserAlertToggle.checked = !enabled;
      showToast("无法保存通知设置：浏览器存储不可用或空间不足", "error");
      return;
    }
    showToast(enabled ? "浏览器通知已启用" : "浏览器通知已关闭", "info");
  });
  updateBrowserAlertPermissionUI();

  const saveSettingsButton = document.getElementById("saveSettings");
  saveSettingsButton.addEventListener("click", async () => {
    if (saveSettingsButton.disabled) return;
    const name = document.getElementById("sProfileName").value.trim();
    const url = document.getElementById("sApiUrl").value.trim();
    const token = document.getElementById("sApiToken").value.trim();
    const remember = document.getElementById("sRemember").checked;
    const themePreference = document.getElementById("sTheme").value;
    const backgroundInput = document.getElementById("sBackgroundImage");
    const backgroundImage = uploadedBackgroundImage ?? normalizeBackgroundImageUrl(backgroundInput.value);
    const backgroundFileInput = document.getElementById("sBackgroundFile");
    const refreshInput = document.getElementById("sRefreshInterval");
    const refreshInterval = Number.isFinite(parseInt(refreshInput?.value, 10)) ? parseInt(refreshInput.value, 10) : 10;

    if (backgroundFileInput.disabled && backgroundFileInput.files?.length) {
      showToast("图片仍在处理中，请处理完成后再保存", "warning");
      return;
    }
    if (backgroundImage === null) {
      showToast("背景图片必须是有效的 HTTPS 图片链接，或通过本地图片上传选择", "error");
      backgroundInput.focus();
      return;
    }
    if (!name) { showToast("请输入配置名称", "error"); return; }
    if (!url) { showToast("请输入 API URL", "error"); return; }
    const urlError = getApiUrlValidationError(url);
    if (urlError) {
      showApiUrlValidationError(urlError, "无效的 URL");
      return;
    }
    if (refreshInterval < 1 || refreshInterval > 120) {
      showToast("刷新间隔必须在 1-120 秒之间", "error");
      return;
    }
    if (/[\u0000-\u001F\u007F]/.test(name) || /[\u0000-\u001F\u007F]/.test(token)) {
      showToast("配置名称和 Token 不能包含控制字符", "error");
      return;
    }

    saveSettingsButton.disabled = true;
    saveSettingsButton.textContent = "保存中...";

    const profile = saveProfile({
      id: selectedId === "__new__" ? undefined : selectedId,
      name,
      apiUrl: url,
      apiToken: token,
      remember,
      refreshInterval,
    });
    if (!profile) {
      showToast(storageFailureMessage(
        "配置保存失败：浏览器存储不可用或空间不足，请检查存储设置后重试",
        "配置保存失败，而且浏览器存储未能完整恢复之前的状态。配置或凭据可能不一致，请清理此站点的浏览数据后重新配置",
      ), "error");
      saveSettingsButton.disabled = false;
      saveSettingsButton.textContent = "保存并切换";
      return;
    }

    try {
      const backgroundSaved = saveBackgroundImage(backgroundImage);
      if (backgroundSaved) {
        applyBackgroundImage(backgroundImage);
      } else {
        showToast("Proxy 配置已保存，但背景设置保存失败；请检查浏览器 localStorage 空间或权限", "warning");
      }
      applyThemePreference(themePreference, { persist: true });
      await reconnectProfile(profile, overlay);
    } catch (err) {
      showToast("配置已保存，但切换连接失败: " + (err?.message || "未知错误"), "error");
    } finally {
      saveSettingsButton.disabled = false;
      saveSettingsButton.textContent = "保存并切换";
    }
  });

  overlay.addEventListener("click", e => { if (e.target === overlay) closeModal(overlay); });
  const escHandler = e => { if (e.key === "Escape" && overlay.parentNode) closeModal(overlay); };
  document.addEventListener("keydown", escHandler);
  overlay._escHandler = escHandler;
}

function replaceSettingsModal(overlay, selectedProfileId = null) {
  // This is a content replacement, not a user-requested animated close.
  // Remove the old node synchronously to avoid duplicate modal IDs while
  // the refreshed profile list is rendered.
  if (overlay._escHandler) {
    document.removeEventListener("keydown", overlay._escHandler);
    overlay._escHandler = null;
  }
  if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
  syncHeaderControls();
  openSettingsModal(selectedProfileId);
}

function closeModal(overlay) {
  if (!overlay.parentNode) {
    // Already detached — still need to release the ESC handler, which
    // lives on `document` and would otherwise leak across opens.
    if (overlay._escHandler) {
      document.removeEventListener("keydown", overlay._escHandler);
      overlay._escHandler = null;
    }
    return;
  }
  overlay.classList.remove("open");
  // Detach listener registered by openSettingsModal so the document does
  // not accumulate one stale ESC handler per settings open.
  if (overlay._escHandler) {
    document.removeEventListener("keydown", overlay._escHandler);
    overlay._escHandler = null;
  }
  // .modal-overlay defines `transition: opacity var(--transition-normal)`,
  // so a single `transitionend` (for `opacity`) removes the node as soon
  // as the fade finishes. When the user has `prefers-reduced-motion:
  // reduce` the transition has zero duration and `transitionend` fires
  // synchronously inside the class-removal step, which is still fine.
  overlay.addEventListener("transitionend", () => {
    if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
  }, { once: true });
}

/* ==========================================================================
   Auto-refresh Management
   ========================================================================== */
function renderCachedSummary(profileId = loadActiveProfileId() || "current") {
  const cached = loadOfflineSnapshot(profileId);
  if (!cached) return false;
  renderDashboard(cached.data, { stale: true, cachedAt: cached.savedAt });
  return true;
}

async function fetchAndRender() {
  // Abort older requests so slow responses cannot overwrite newer dashboard data.
  if (fetchAbortController) fetchAbortController.abort();
  const controller = new AbortController();
  fetchAbortController = controller;

  try {
    const data = await request("/1/summary", { signal: controller.signal });
    if (controller.signal.aborted) return { status: "cancelled" };
    processLocalAlerts(data);
    saveOfflineSnapshot(loadActiveProfileId() || "current", data);
    renderDashboard(data);
    return true;
  } catch (err) {
    if (controller.signal.aborted || err.name === "AbortError" || err.name === "CancellationError") {
      return { status: "cancelled" };
    }
    if (err.status === 401 || err.status === 403) {
      reconnectGeneration += 1;
      clearConfigWithWarning();
      resetStatusTracker(statusTracker);
      // Auth failure invalidates the persisted write flag (the token no
      // longer matches), but a transient network/5xx does not — see
      // markDisconnected docs.
      markDisconnected({ clearWriteAccess: true });
      showToast("会话过期，请重新登录", "error");
      renderConnectForm();
      stopAutoRefresh();
    } else {
      const cached = loadOfflineSnapshot(loadActiveProfileId() || "current");
      if (cached) {
        renderDashboard(cached.data, { stale: true, cachedAt: cached.savedAt });
      }
      showToast(`刷新失败: ${err.message}`, "error");
    }
    return { status: "failed", notified: true };
  } finally {
    if (fetchAbortController === controller) fetchAbortController = null;
  }
}

function startAutoRefresh() {
  stopAutoRefresh();
  const cfg = getConfig();
  if (!cfg) return;
  // visible-polling.js owns interval clamping so there is one source of bounds.
  const intervalMs = (cfg.refreshInterval ?? 10) * 1000;
  cleanupAutoRefresh = registerVisiblePolling({
    documentRef: document,
    intervalMs,
    shouldRun: () => Boolean(getConfig()) && activeDashboardMode === "readonly",
    refresh: fetchAndRender,
    onError: error => showToast(`刷新失败: ${error?.message || "未知错误"}`, "error"),
  });
}

function stopAutoRefresh() {
  if (cleanupAutoRefresh) {
    cleanupAutoRefresh();
    cleanupAutoRefresh = null;
  }
  if (fetchAbortController) {
    fetchAbortController.abort();
    fetchAbortController = null;
  }
}

/* ==========================================================================
   Initialization
   ========================================================================== */
async function init() {
  // Initialize theme
  initTheme();

  // Load chart interaction state from sessionStorage
  loadChartState();

  // Wire settings button
  els.editUrl.addEventListener("click", openSettingsModal);
  cleanupManualRefresh?.();
  cleanupManualRefresh = registerManualRefresh({
    documentRef: document,
    container: document.querySelector("#manualRefreshSlot"),
    hasConfig: () => Boolean(getConfig()),
    shouldRefresh: () => activeDashboardMode === "readonly",
    refresh: fetchAndRender,
    notify: showToast,
    onRefreshStart: stopAutoRefresh,
    onRefreshEnd: () => {
      // A profile switch or authentication failure may abort a manual refresh.
      // Do not restart polling until the current dashboard is actually connected.
      if (
        getConfig()
        && activeDashboardMode === "readonly"
        && els.viewModeBadge?.dataset?.connectState === "connected"
      ) startAutoRefresh();
    },
  });

  // Wire the view-mode ribbon: click or keyboard activation opens the
  // mode picker. The ribbon itself never closes the picker — that lives
  // on document-level listeners owned by openModePicker().
  if (els.viewModeBadge) {
    els.viewModeBadge.addEventListener("click", e => {
      e.stopPropagation();
      if (modePickerEl?.classList.contains("open")) {
        closeModePicker();
      } else {
        openModePicker();
      }
    });
    els.viewModeBadge.addEventListener("keydown", e => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        els.viewModeBadge.click();
      }
    });
  }

  // Initial ribbon state: until a successful render proves otherwise, the
  // panel is not actually talking to anything — paint it yellow so the
  // operator sees the not-connected state at a glance.
  setRibbonConnectState("disconnected");

  initializeHeaderControls();

  // Wire shortcuts help button
  const shortcutsHelpBtn = document.getElementById("shortcutsHelp");
  if (shortcutsHelpBtn) {
    shortcutsHelpBtn.addEventListener("click", showHelp);
  }

  // Register global keyboard shortcuts, removing the previous listener first
  // so repeated initialization cannot accumulate duplicate keydown handlers.
  cleanupKeyboardShortcuts?.();
  cleanupKeyboardShortcuts = registerKeyboardShortcuts({
    showHelp,
    refresh: () => triggerManualRefreshShortcut(document),
    closeModals: closeAllModals,
    openSettings: openSettingsModal,
    toggleTheme,
  });

  // Background tabs throttle timers, so refresh immediately when the user
  // returns. fetchAndRender() owns in-flight request deduplication. Keep the
  // handler scoped to read-only mode so it cannot replace an open settings UI.
  cleanupVisibilityRefresh?.();
  cleanupVisibilityRefresh = registerVisibilityRefresh({
    documentRef: document,
    hasConfig: () => Boolean(getConfig()),
    shouldRefresh: () => activeDashboardMode === "readonly",
    refresh: fetchAndRender,
  });

  // Load the saved connection and run the testable startup decision flow.
  await initializeDashboard({
    loadConfig,
    consumeConfigCleanupWarning,
    onConfigCleanupWarning: () => {
      showToast("发现损坏的连接配置，但浏览器阻止清理；请清理此站点的浏览数据后重试", "warning");
      disposeAdvancedHistoryChart();
    },
    loadActiveProfileId,
    renderCachedSummary,
    renderSkeleton,
    dashboard: els.dashboard,
    fetchAndRender,
    onFetchError: error => showToast(`刷新失败: ${error?.message || "未知错误"}`, "error"),
    getConfig,
    startAutoRefresh,
    renderConnectForm,
  });
}


/* ==========================================================================
   Bootstrap
   ========================================================================== */
let serviceWorkerRegistrationPromise;

function registerServiceWorker() {
  if (!window.isSecureContext || !("serviceWorker" in navigator)) return;
  serviceWorkerRegistrationPromise ??= navigator.serviceWorker
    .register("./service-worker.js", { scope: "./" })
    .catch(error => {
      console.warn("PWA service worker registration failed:", error?.message || "unknown error");
    });
  return serviceWorkerRegistrationPromise;
}

document.addEventListener("DOMContentLoaded", () => {
  registerServiceWorker();
  registerSnapshotExport({
    documentRef: document,
    container: document.querySelector("#snapshotExportSlot"),
    getData: () => latestSummaryData,
    notify: showToast,
  });
  init();
});
