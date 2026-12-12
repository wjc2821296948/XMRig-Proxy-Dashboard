/**
 * main.js 鈥?Application bootstrap and core logic.
 *
 * Responsibilities:
 *  1. Load saved configuration (API URL + Token) from storage.
 *  2. If missing 鈫?show connection form.
 *  3. If present 鈫?fetch data and render dashboard.
 *  4. Set up auto-refresh interval (10s).
 *  5. Wire UI events: Settings, Logout, Connect form.
 */

import { request, probeWriteAccess } from "./api.js";
import { initializeDashboard } from "./dashboard-bootstrap.js";
import { registerManualRefresh } from "./manual-refresh.js";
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
import { loadAlertSettings, readOptionalThresholdInput, saveAlertSettings, alertCooldownSeconds } from "./alert-preferences.js";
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
    showToast("娴忚鍣ㄦ嫆缁濇竻鐞嗛儴鍒嗚繛鎺ョ姸鎬侊紱璇锋竻鐞嗘绔欑偣鐨勬祻瑙堟暟鎹悗閲嶈瘯", "error");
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
let connectPending = false;
let advancedHistoryChartEnabled = false;
let advancedHistoryChartModulePromise = null;
let advancedHistoryChartCleanup = null;
let advancedHistoryChartMountController = null;
let advancedHistoryChartRenderId = 0;
let alertTransitionState = {};
let alertStateProfileId = null;
const statusTracker = createStatusTracker();

// Chart interaction state (persisted in sessionStorage)
const CHART_SERIES_KEY = "chartSeriesVisibility";
const CHART_TIME_RANGE_KEY = "chartTimeRange";
let chartSeriesVisibility = [true, true, true, true, true, true]; // 10s, 1m, 15m, 1h, 12h, 24h
let chartTimeRangeMs = 3600000; // default 1h
const TIME_RANGE_OPTIONS = [
  { value: 3600000, label: "1h" },
  { value: 21600000, label: "6h" },
  { value: 86400000, label: "24h" },
  { value: 604800000, label: "7d" },
];
const SERIES_LABELS = ["10s", "1m", "15m", "1h", "12h", "24h"];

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

/** Return a localized validation reason for a Proxy API URL, or null when valid. */function getApiUrlValidationError(value) {  let parsed;  try {    parsed = new URL(value);  } catch {    return "invalid";  }  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "protocol";  if (parsed.username || parsed.password) return "credentials";  return null;}function showApiUrlValidationError(reason, invalidMessage = "无效的 URL 格式") {  const messages = {    invalid: invalidMessage,    protocol: "API URL 必须使用 HTTP 或 HTTPS",    credentials: "请勿在 API URL 中填写用户名或密码",  };  showToast(messages[reason] || invalidMessage, "error");}

/* ==========================================================================
   Theme Management
   The theme is owned by storage.js 鈥?never read or write localStorage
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
    showToast("涓婚宸插垏鎹紝浣嗘祻瑙堝櫒瀛樺偍涓嶅彲鐢紝鍒锋柊鍚庝笉浼氫繚鐣欒璁剧疆", "warning");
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
    throw new Error("璇烽€夋嫨 PNG銆丣PG 鎴?WebP 鍥剧墖");
  }
  if (file.size > MAX_BACKGROUND_FILE_BYTES) {
    throw new Error("鍘熷鍥剧墖涓嶈兘瓒呰繃 10 MB");
  }
  if (typeof createImageBitmap !== "function") {
    throw new Error("褰撳墠娴忚鍣ㄤ笉鏀寔鏈湴鍥剧墖澶勭悊锛岃鏀圭敤 HTTPS 鍥剧墖閾炬帴");
  }

  const bitmap = await createImageBitmap(file);
  try {
    if (!bitmap.width || !bitmap.height || bitmap.width * bitmap.height > 40_000_000) {
      throw new Error("鍥剧墖灏哄杩囧ぇ锛岃鍏堢缉灏忓浘鐗囧悗鍐嶄笂浼?);
    }

    let scale = Math.min(1, MAX_BACKGROUND_IMAGE_EDGE / bitmap.width, MAX_BACKGROUND_IMAGE_EDGE / bitmap.height);
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const context = canvas.getContext("2d");
      if (!context) throw new Error("鏃犳硶澶勭悊鍥剧墖锛岃鏀圭敤 HTTPS 鍥剧墖閾炬帴");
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
    throw new Error("鍘嬬缉鍚庡浘鐗囦粛鐒惰繃澶э紝璇烽€夋嫨鏇村皬鐨勫浘鐗?);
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
  showToast(`宸插垏鎹㈠埌${newTheme === "dark" ? "娣辫壊" : "娴呰壊"}妯″紡`, "info");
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

  const modalHtml = `
    <div class="modal-overlay" id="shortcutsHelpModal" role="dialog" aria-labelledby="shortcuts-help-title" aria-modal="true">
      <div class="modal shortcuts-help-modal">
        <div class="modal-header">
          <h3 class="modal-title" id="shortcuts-help-title">閿洏蹇嵎閿?/h3>
          <button class="modal-close" aria-label="鍏抽棴">&times;</button>
        </div>
        <div class="modal-body">
          <table class="shortcuts-table">
            <thead>
              <tr>
                <th>蹇嵎閿?/th>
                <th>鍔熻兘</th>
                <th>鍒嗙粍</th>
              </tr>
            </thead>
            <tbody>
              <tr><td class="key">R</td><td>鎵嬪姩鍒锋柊</td><td class="group">瀵艰埅</td></tr>
              <tr><td class="key">? / Shift+/</td><td>鏄剧ず甯姪</td><td class="group">瀵艰埅</td></tr>
              <tr><td class="key">Esc</td><td>鍏抽棴寮圭獥/閫夋嫨鍣?/td><td class="group">瀵艰埅</td></tr>
              <tr><td class="key">Ctrl/Cmd + ,</td><td>鎵撳紑璁剧疆</td><td class="group">瀵艰埅</td></tr>
              <tr><td class="key">T</td><td>鍒囨崲娣?娴呬富棰?/td><td class="group">瑙嗗浘</td></tr>
              <tr><td class="key">1-6</td><td>楂樹寒绠楀姏鍥捐〃鏃堕棿绐楀彛</td><td class="group">鏁版嵁</td></tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  `;

  document.body.insertAdjacentHTML("beforeend", modalHtml);
  applyLocale();
  const overlay = document.getElementById("shortcutsHelpModal");
  requestAnimationFrame(() => overlay.classList.add("open"));

  overlay.querySelector(".modal-close").addEventListener("click", () => closeModal(overlay));
  overlay.addEventListener("click", e => { if (e.target === overlay) closeModal(overlay); });
  const escHandler = e => { if (e.key === "Escape" && overlay.parentNode) closeModal(overlay); };
  document.addEventListener("keydown", escHandler);
  overlay._escHandler = escHandler;
}

/**
 * Highlight a specific chart series (time window) in the hashrate chart.
 * @param {number} index - 0-based index (0-5 for 10s, 1m, 15m, 1h, 12h, 24h)
 */
function highlightChartSeries(index) {
  const points = document.querySelectorAll(".hashrate-chart .chart-point");
  if (!points.length) return;

  // Remove existing highlights
  points.forEach((point, i) => {
    point.classList.toggle("highlighted", i === index);
  });

  // Show a toast with the selected time window info
  const timeLabels = ["10绉?, "1鍒嗛挓", "15鍒嗛挓", "1灏忔椂", "12灏忔椂", "24灏忔椂"];
  if (index >= 0 && index < timeLabels.length) {
    const point = points[index];
    if (point) {
      showToast(`楂樹寒: ${timeLabels[index]} (${point.dataset.value})`, "info", 1500);
    }
  }
}

/**
 * Update the persistent "view-only" ribbon's text to match the active theme.
 * Kept as a single helper so both `initTheme`, `toggleTheme`, and the
 * settings-modal save branch call the same source of truth.
 *
 * The label goes through `setLocalizedText` 鈥?the same helper every other
 * dynamic label in this file uses 鈥?so the ribbon already shows the active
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
  setLocalizedText(label, "鍙瑙嗗浘");
}

/**
 * Re-tint the header ribbon to reflect the current login state:
 *   - "connected" (green dot)   鈥?a connection succeeded and we are live.
 *   - "disconnected" (yellow)   鈥?no config saved, or the operator logged out.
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
 * settings-save). Keeping it here makes the policy a single line 鈥?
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
    showToast("鏃犳硶淇濆瓨鍐欏叆鏉冮檺鐘舵€侊細娴忚鍣ㄥ瓨鍌ㄤ笉鍙敤", "warning");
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
    showToast("鏃犳硶淇濆瓨 Proxy 鏉冮檺鐘舵€侊細娴忚鍣ㄥ瓨鍌ㄤ笉鍙敤锛屽埛鏂板悗鍙兘闇€瑕侀噸鏂版娴?, "warning");
  }
  if (state === "unknown" && showUnknownToast) {
    showToast("鏃犳硶纭 Proxy 鍐欏叆鏉冮檺锛岄厤缃ā寮忓凡绂佺敤锛堣妫€鏌ョ綉缁滄垨 CORS锛?, "warning");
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
 * Idempotent 鈥?repeated calls while it is already open are no-ops so a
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
 * "active" and "alternative" rows are static text 鈥?only their state
 * classes flip based on the persisted write-access flag 鈥?so there is
 * nothing in the picker that needs to be re-rendered per open.
 *
 * @returns {HTMLElement}
 */
function buildModePicker() {
  const labelActive = "鍙瑙嗗浘";
  const labelAlt    = "閰嶇疆妯″紡";
  const title       = "閫夋嫨妯″紡";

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
  // non-interactive (no listener) 鈥?clicking it does nothing, and the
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
 *  - writeAccess = true  鈫?the row was styled .is-enabled; switch the
 *    dashboard into config mode and close the picker.
 *  - writeAccess = false 鈫?the row was styled .is-disabled; do nothing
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
    altRow.title = "鏈?Proxy 鍚敤浜?restricted 妯″紡锛岄渶鍦?XMRig-Proxy 閰嶇疆鏂囦欢涓皢 \"restricted\" 璁句负 false 鎵嶈兘鍒囨崲";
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
    // by re-fetching 鈥?keeps the chart, cards, and status all in sync
    // without us having to cache the data elsewhere.
    showToast("宸插垏鎹㈠埌鍙瑙嗗浘", "info");
    fetchAndRender().then(() => {
      if (getConfig() && activeDashboardMode === "readonly") startAutoRefresh();
    }).catch(() => {
      showToast("鏃犳硶鎭㈠鍙瑙嗗浘锛岃鍒锋柊椤甸潰", "error");
    });
  } else if (mode === "config") {
    stopAutoRefresh();
    showToast("閰嶇疆妯″紡 鈥?鍗犱綅 (鍗冲皢鎺ㄥ嚭)", "info");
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
      <p class="config-eyebrow">閰嶇疆妯″紡</p>
      <h2 id="config-mode-title" class="config-title">閰嶇疆妯″紡鍗冲皢鎺ㄥ嚭</h2>
      <p style="font-size:0.75rem;color:var(--text-secondary);text-align:center;margin-bottom:1rem;">
        灏嗗湪涓嬩竴闃舵鎻愪緵 XMRig-Proxy <code>/1/config</code> 鐨勫彲瑙嗗寲缂栬緫涓?<code>PUT /1/config</code> 淇濆瓨銆?
      </p>
      <div class="config-actions">
        <button class="btn btn-secondary" id="backToReadonly">杩斿洖鍙瑙嗗浘</button>
      </div>
    </div>
  `;
  document.getElementById("backToReadonly")?.addEventListener("click", () => {
    switchDashboardMode("readonly");
  });
}

/* ==========================================================================
   Connection Form Rendering
   ========================================================================== */
function renderConnectForm(prefill = {}) {
  disposeAdvancedHistoryChart();
  latestSummaryData = null;
  clearMetricHistory();
  const { apiUrl = "", apiToken = "", remember = true } = prefill;
  els.dashboard.innerHTML = `
    <div class="config-panel" role="dialog" aria-labelledby="connect-title">
      <p class="config-eyebrow">鍙鐩戞帶闈㈡澘</p>
      <h2 id="connect-title" class="config-title">杩炴帴 XMRig Proxy</h2>
      <div class="input-group">
        <label class="input-label" for="apiUrlInput">API URL</label>
        <input type="url" class="input-field" id="apiUrlInput" placeholder="http://your-proxy:8080/1/summary" value="${escapeHtml(apiUrl)}" required autocomplete="url">
      </div>
      <div class="input-group">
        <label class="input-label" for="apiTokenInput">Access Token <span class="input-label-suffix">路 鍙</span></label>
        <input type="password" class="input-field" id="apiTokenInput" placeholder="鐣欑┖琛ㄧず鏃犻渶 Token" value="${escapeHtml(apiToken)}" autocomplete="password">
      </div>
      <div class="checkbox-group">
        <input type="checkbox" id="rememberMe" ${remember ? "checked" : ""}>
        <label for="rememberMe">璁颁綇鎴?(localStorage)</label>
      </div>
      <div class="config-actions">
        <button class="btn" id="connectBtn">杩炴帴</button>
      </div>
      <p class="config-disclaimer">
        鏈潰鏉夸负鍙瑙嗗浘 鈥?Proxy 閰嶇疆璇风洿鎺ュ湪鏈嶅姟绔慨鏀?
        <span class="config-disclaimer-meta">(HTTP API 鍙?<code>restricted</code> 鎺у埗)</span>
      </p>
      <p class="config-disclaimer-sub">
        鎵€鏈夋暟鎹粎淇濆瓨鍦ㄦ祻瑙堝櫒鏈湴锛岄儴缃叉湇鍔″櫒鏃犳硶璁块棶銆?
      </p>
    </div>
  `;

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
    showToast("Token 涓嶈兘鍖呭惈鎺у埗瀛楃", "error");
    return;
  }
  if (!url) {
    showToast("璇疯緭鍏?API URL", "error");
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
    connectButton.textContent = "杩炴帴涓?..";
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
      "娴忚鍣ㄥ瓨鍌ㄤ笉鍙敤鎴栫┖闂翠笉瓒筹紝杩炴帴閰嶇疆鏈繚瀛樸€傝妫€鏌ュ瓨鍌ㄨ缃悗閲嶈瘯",
      "杩炴帴閰嶇疆淇濆瓨澶辫触锛岃€屼笖娴忚鍣ㄥ瓨鍌ㄦ湭鑳藉畬鏁存仮澶嶄箣鍓嶇殑鐘舵€併€傞儴鍒嗛厤缃彲鑳戒笉涓€鑷达紝璇锋竻鐞嗘绔欑偣鐨勬祻瑙堟暟鎹悗閲嶆柊閰嶇疆",
    ), "error");
    return;
  }

  // Show loading skeleton
  disposeAdvancedHistoryChart();
  renderSkeleton(els.dashboard, 6);
  els.statusBadge.textContent = "杩炴帴涓?..";
  els.statusBadge.className = "status-badge status-warning";

  try {
    // Kick off the write-access probe in parallel with the first /1/summary
    // so we don't pay an extra 8s round-trip on every connect. Both
    // requests share the same Authorization header and have independent
    // failure modes, so parallel is safe.
    const summaryPromise  = request("/1/summary");
    const probePromise    = probeWriteAccess();
    const data = await summaryPromise;
    showToast("杩炴帴鎴愬姛", "success");
    renderDashboard(data);
    // The probe result is persisted so the mode picker does not need to
    // re-probe on every render, and so it survives a tab refresh. We await
    // it here only to surface non-restricted failures (network/5xx) as a
    // toast 鈥?"unknown" still disables the config-mode row but the
    // operator gets a clear reason instead of a silent downgrade.
    applyProbeResult(await probePromise, /* showUnknownToast */ true);
    setRibbonConnectState("connected");
    syncModePickerAltRow();
    startAutoRefresh();
  } catch (err) {
    // Clear invalid config on auth failure
    if (err.status === 401 || err.status === 403) {
      clearConfigWithWarning();
      resetStatusTracker(statusTracker);
      showToast("璁よ瘉澶辫触锛歍oken 鏃犳晥鎴栧凡杩囨湡", "error");
    } else if (err.message.includes("timed out")) {
      showToast("杩炴帴瓒呮椂锛岃妫€鏌ュ湴鍧€鍜岀綉缁?, "error");
    } else {
      showToast(`杩炴帴澶辫触: ${err.message}`, "error");
    }
    // Probe result is only stale on auth failure 鈥?the operator's token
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
      currentButton.textContent = "杩炴帴";
    }
  }
}

/**
 * Render a small trend chart from the bounded session-local metric samples.
 * All chart coordinates come from validated numeric samples.
 */
function renderSessionHashrateTrend(samples) {
  if (!Array.isArray(samples) || samples.length === 0) {
    return '<p class="history-empty">绛夊緟鏈夋晥鐨勭畻鍔涢噰鏍封€?/p>';
  }

  const width = 840;
  const height = 170;
  const padding = 34;
  const maxHashrate = Math.max(...samples.map(sample => sample.hashrate), 1);
  const points = samples.map((sample, index) => ({
    ...sample,
    x: samples.length === 1
      ? width / 2
      : padding + (index / (samples.length - 1)) * (width - padding * 2),
    y: height - padding - (sample.hashrate / maxHashrate) * (height - padding * 2),
  }));
  const line = points.map((point, index) =>
    `${index === 0 ? "M" : "L"} ${point.x.toFixed(2)} ${point.y.toFixed(2)}`
  ).join(" ");
  const first = points[0];
  const last = points[points.length - 1];
  const area = `${line} L ${last.x.toFixed(2)} ${height - padding} L ${first.x.toFixed(2)} ${height - padding} Z`;

  return `
    <svg class="session-hashrate-trend" viewBox="0 0 ${width} ${height}" role="img"
         aria-label="鏈€杩?${points.length} 娆℃垚鍔熷埛鏂扮殑绠楀姏瓒嬪娍">
      <title>鏈€杩戠畻鍔涜秼鍔匡紙褰撳墠閰嶇疆銆佹湰娆￠〉闈細璇濓級</title>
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
      <path class="history-chart-area" d="${area}"/>
      <path class="history-chart-line" d="${line}"/>
      ${points.map((point, index) => `
        <circle class="history-chart-point" cx="${point.x.toFixed(2)}" cy="${point.y.toFixed(2)}"
                r="${index === points.length - 1 ? 4.5 : 2.8}">
          <title>${escapeHtml(formatHashrate(point.hashrate))} 路 ${escapeHtml(new Date(point.timestamp).toLocaleTimeString())}</title>
        </circle>
      `).join("")}
      <text class="history-axis-label" x="${padding}" y="${height - 5}">杈冩棭</text>
      <text class="history-axis-label" x="${width - padding}" y="${height - 5}" text-anchor="end">鏈€杩?/text>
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
  status.textContent = "姝ｅ湪鍔犺浇鏈湴鍥捐〃搴撯€?;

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
      ? "鑷冲皯闇€瑕佷袱娆℃垚鍔熷埛鏂版墠鑳界粯鍒朵氦浜掑紡瓒嬪娍鍥俱€?
      : "uPlot 浜や簰寮忚秼鍔垮浘宸插惎鐢紱鎮仠鍙煡鐪嬫暟鎹€?;
  } catch {
    if (renderId !== advancedHistoryChartRenderId) return;
    advancedHistoryChartEnabled = false;
    restoreSessionHistoryFallback(container, fallbackNodes);
    button.setAttribute("aria-pressed", "false");
    button.textContent = "閲嶈瘯浜や簰寮忓浘琛?;
    status.textContent = "澧炲己鍥捐〃鍔犺浇澶辫触锛屽凡鎭㈠杞婚噺鍥捐〃銆?;
    showToast("浜や簰寮忓浘琛ㄥ姞杞藉け璐ワ紝榛樿鍥捐〃浠嶅彲浣跨敤", "warning");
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

  button.textContent = advancedHistoryChartEnabled ? "鍒囨崲鍒拌交閲忓浘琛? : "鍚敤浜や簰寮忓浘琛?;
  button.setAttribute("aria-pressed", String(advancedHistoryChartEnabled));
  button.addEventListener("click", () => {
    if (advancedHistoryChartEnabled) {
      advancedHistoryChartEnabled = false;
      disposeAdvancedHistoryChart();
      restoreSessionHistoryFallback(container, fallbackNodes);
      status.textContent = "褰撳墠浣跨敤杞婚噺 SVG 鍥捐〃銆?;
      button.textContent = "鍚敤浜や簰寮忓浘琛?;
      button.setAttribute("aria-pressed", "false");
      return;
    }

    advancedHistoryChartEnabled = true;
    button.textContent = "鍒囨崲鍒拌交閲忓浘琛?;
    button.setAttribute("aria-pressed", "true");
    void showAdvancedHistoryChart(samples, fallbackNodes);
  });

  if (advancedHistoryChartEnabled) {
    void showAdvancedHistoryChart(samples, fallbackNodes);
  } else {
    status.textContent = "褰撳墠浣跨敤杞婚噺 SVG 鍥捐〃銆?;
  }
}

/* ==========================================================================
   Dashboard Rendering
   ========================================================================== */
function renderDashboard(data, { stale = false, cachedAt = null } = {}) {
  disposeAdvancedHistoryChart();
  latestSummaryData = data;
  const historySamples = stale
    ? getMetricHistory()
    : recordMetricSample(data, Date.now(), loadActiveProfileId() || "current");
  const sessionHashrateTrend = renderSessionHashrateTrend(historySamples);
  // Header info
  const status = stale
    ? { cls: "status-warning", text: "绂荤嚎缂撳瓨" }
    : getStatusInfo(data, statusTracker);
  els.statusBadge.textContent = status.text;
  els.statusBadge.className = `status-badge ${status.cls}`;
  els.workerId.textContent = `Worker: ${data.worker_id || "鏈煡"} | 鐗堟湰: ${data.version || "鏈煡"}`;
  els.lastUpdate.textContent = stale
    ? `缂撳瓨鏃堕棿: ${new Date(cachedAt).toLocaleString()}`
    : new Date().toLocaleTimeString();

  // Re-sync the view-mode ribbon on every render. Defensive against any
  // race where initTheme() ran before this element existed in the DOM.
  syncViewModeBadgeText(document.documentElement.getAttribute("data-theme") || "dark");
  // A successful render is the strongest signal that we are talking to a
  // live proxy 鈥?paint the ribbon green now (handleConnect also does this,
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
  const timeLabels = ["10绉?, "1鍒嗛挓", "15鍒嗛挓", "1灏忔椂", "12灏忔椂", "24灏忔椂"];

  // Color palette for different time periods 鈥?pulled from CSS variables
  // so light theme and any future theme can override them in one place.
  const chartColors = [
    "var(--chart-blue)",
    "var(--chart-purple)",
    "var(--chart-cyan)",
    "var(--chart-green)",
    "var(--chart-yellow)",
    "var(--chart-red)",
  ];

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
        <div class="card-title">褰撳墠绠楀姏</div>
        <div class="card-value highlight-green">${formatHashrate(hashrates[0])}</div>
        <div class="card-label">10绉掑钩鍧?/div>
        <div class="hashrate-chart">${lineChart}</div>
      </div>

      <div class="card">
        <div class="card-title">娲昏穬鐭垮伐</div>
        <div class="card-value ${data.miners?.now > 0 ? "highlight-green" : "highlight-red"}">${formatNumber(data.miners?.now || 0)}</div>
        <div class="card-label">宄板€? ${formatNumber(data.miners?.max || 0)} 鐭垮伐</div>
        <div class="progress-bar"><div class="progress-fill" style="width:${(data.miners?.max ? Math.min(100, Math.max(0, (data.miners.now || 0) / data.miners.max * 100)) : 0).toFixed(1)}%"></div></div>
      </div>

      <div class="card">
        <div class="card-title">杩炴帴宸ヤ汉</div>
        <div class="card-value highlight-blue">${escapeHtml(data.workers || 0)}</div>
        <div class="card-label">姣旂巼: ${upstreamRatio} 鐭垮伐/涓婃父</div>
      </div>

      <div class="card">
        <div class="card-title">杩愯鏃堕棿</div>
        <div class="card-value">${formatUptime(data.uptime || 0)}</div>
        <div class="card-label">鑷笂娆￠噸鍚?/div>
      </div>
    </div>

    <div class="grid">
      <div class="card large-card history-card">
        <div class="history-chart-toolbar">
          <div>
            <div class="card-title">浼氳瘽绠楀姏瓒嬪娍</div>
            <div class="card-label">鏈€杩?30 娆℃垚鍔熷埛鏂?路 鍒囨崲閰嶇疆鎴栭噸鏂拌繛鎺ュ悗閲嶇疆 路 浠呬繚鐣欏湪褰撳墠椤甸潰浼氳瘽</div>
          </div>
          <button class="history-chart-toggle" id="toggleAdvancedHistoryChart" type="button"
                  aria-pressed="false">鍚敤浜や簰寮忓浘琛?/button>
        </div>
        <div class="history-chart" id="sessionHistoryChart">${sessionHashrateTrend}</div>
        <p class="history-chart-status" id="sessionHistoryChartStatus" role="status" aria-live="polite"></p>
      </div>
    </div>

    <div class="grid">
      <div class="card large-card">
        <div class="card-title">绠楀姏琛ㄧ幇</div>
        <div class="metrics-grid">
          <div class="metric-item"><div class="metric-value highlight-green">${formatHashrate(hashrates[0])}</div><div class="metric-label">10 绉?/div></div>
          <div class="metric-item"><div class="metric-value">${formatHashrate(hashrates[1])}</div><div class="metric-label">1 鍒嗛挓</div></div>
          <div class="metric-item"><div class="metric-value">${formatHashrate(hashrates[2])}</div><div class="metric-label">15 鍒嗛挓</div></div>
          <div class="metric-item"><div class="metric-value">${formatHashrate(hashrates[3])}</div><div class="metric-label">1 灏忔椂</div></div>
          <div class="metric-item"><div class="metric-value">${formatHashrate(hashrates[4])}</div><div class="metric-label">12 灏忔椂</div></div>
          <div class="metric-item"><div class="metric-value">${formatHashrate(hashrates[5])}</div><div class="metric-label">24 灏忔椂</div></div>
        </div>
      </div>
    </div>

    <div class="grid">
      <div class="card">
        <div class="card-title">绯荤粺璧勬簮</div>
        <div class="stat-row"><span class="stat-label">鍐呭瓨浣跨敤</span><span class="stat-value">${formatBytes(memUsed)} / ${formatBytes(memTotal)}</span></div>
        <div class="progress-bar"><div class="progress-fill" style="width:${memPct}%"></div></div>
        <div class="stat-row" style="margin-top:0.75rem"><span class="stat-label">RSS 鍐呭瓨</span><span class="stat-value">${formatBytes(data.resources?.memory?.resident_set_memory || 0)}</span></div>
        <div class="stat-row"><span class="stat-label">璐熻浇鍧囧€?/span><span class="stat-value">${formatLoadAverage(data.resources?.load_average)}</span></div>
        <div class="stat-row"><span class="stat-label">CPU 鏍稿績</span><span class="stat-value">${escapeHtml(data.resources?.hardware_concurrency || "鏈煡")}</span></div>
      </div>

      <div class="card">
        <div class="card-title">涓婃父鐭挎睜</div>
        <div class="stat-row"><span class="stat-label">娲昏穬</span><span class="stat-value highlight-green">${escapeHtml(data.upstreams?.active || 0)}</span></div>
        <div class="stat-row"><span class="stat-label">浼戠湢</span><span class="stat-value">${escapeHtml(data.upstreams?.sleep || 0)}</span></div>
        <div class="stat-row"><span class="stat-label">閿欒</span><span class="stat-value ${(data.upstreams?.error || 0) > 0 ? "highlight-red" : ""}">${escapeHtml(data.upstreams?.error || 0)}</span></div>
        <div class="stat-row"><span class="stat-label">鎬昏</span><span class="stat-value">${escapeHtml(data.upstreams?.total || 0)}</span></div>
        <div class="stat-row"><span class="stat-label">骞冲潎鐭垮伐/姹?/span><span class="stat-value">${upstreamRatio}</span></div>
      </div>
    </div>

    <div class="grid">
      <div class="card large-card">
        <div class="card-title">鎸栫熆缁撴灉</div>
        <div class="metrics-grid">
          <div class="metric-item"><div class="metric-value highlight-green">${formatNumber(accepted)}</div><div class="metric-label">宸叉帴鍙?/div></div>
          <div class="metric-item"><div class="metric-value highlight-red">${formatNumber(rejected)}</div><div class="metric-label">宸叉嫆缁?/div></div>
          <div class="metric-item"><div class="metric-value highlight-yellow">${formatNumber(data.results?.invalid || 0)}</div><div class="metric-label">鏃犳晥</div></div>
          <div class="metric-item"><div class="metric-value">${formatNumber(data.results?.expired || 0)}</div><div class="metric-label">杩囨湡</div></div>
          <div class="metric-item"><div class="metric-value highlight-blue">${acceptance}%</div><div class="metric-label">鎺ュ彈鐜?/div></div>
          <div class="metric-item"><div class="metric-value">${escapeHtml(data.results?.latency || 0)} ms</div><div class="metric-label">寤惰繜</div></div>
        </div>
        <div class="stat-row" style="margin-top:1rem"><span class="stat-label">鎬诲搱甯屾暟</span><span class="stat-value">${formatNumber(data.results?.hashes_total || 0)}</span></div>
        <div class="stat-row"><span class="stat-label">骞冲潎鎻愪氦鏃堕棿</span><span class="stat-value">${escapeHtml(data.results?.avg_time || 0)} 绉?/span></div>
      </div>
    </div>
  `;

  els.dashboard.innerHTML = html;
  els.dashboard.className = "";
  initSessionHistoryChart(historySamples);

  // Initialize chart point tooltips (one delegated listener per chart,
  // instead of one per data point per render).
  initChartTooltips();
}

/**
 * Wire a single delegated tooltip handler onto every render's chart
 * container. The chart container is re-created on every renderDashboard,
 * so the delegated listener is per-instance 鈥?both the chart container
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
   
/**
 * Initialize history chart controls (series toggles and time range selector).
 * Called after each renderDashboard to wire up the new DOM elements.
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
        // Re-render the history chart only
        rerenderHistoryChart();
      }
    });
  }

  // Series toggle select multiple (mobile)
  const mobileSelect = document.getElementById("chartSeriesToggleMobile");
  if (mobileSelect) {
    mobileSelect.addEventListener("change", () => {
      const selected = Array.from(mobileSelect.selectedOptions).map(opt => parseInt(opt.value, 10));
      chartSeriesVisibility = chartSeriesVisibility.map((_, i) => selected.includes(i));
      saveChartSeriesVisibility();
      // Re-render the history chart only
      rerenderHistoryChart();
    });
  }

  // Time range selector
  const timeRangeSelect = document.getElementById("chartTimeRange");
  if (timeRangeSelect) {
    timeRangeSelect.addEventListener("change", () => {
      const value = parseInt(timeRangeSelect.value, 10);
      if (Number.isFinite(value) && value > 0) {
        chartTimeRangeMs = value;
        saveChartTimeRange();
        // Re-render the history chart only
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
      const minersStr = miners !== "" ? `鐭垮伐: ${miners}` : "";
      const workersStr = workers !== "" ? `宸ヤ汉: ${workers}` : "";
      const details = [minersStr, workersStr].filter(Boolean).join(" 路 ");

      showToast(`${timeStr} ${dateStr} 鈥?${formatHashrate(hashrate)}${details ? ` (${details})` : ""}`, "info", 5000);
    });
  }
}

/**
 * Re-render only the session history chart without a full dashboard refresh.
 */
function rerenderHistoryChart() {
  const historySamples = getAllSamples();
  const container = document.getElementById("sessionHistoryChart");
  if (!container) return;
  container.innerHTML = renderSessionHashrateTrend(historySamples, chartSeriesVisibility, chartTimeRangeMs);
}
Settings Modal
   ========================================================================== */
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
      <button class="profile-delete btn btn-danger" type="button" data-action="delete-profile" data-profile-id="${escapeHtml(profile.id)}" aria-label="鍒犻櫎 ${escapeHtml(profile.name)}" ${loadProfiles().length <= 1 ? "disabled" : ""}>鍒犻櫎</button>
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
    unsupported: "褰撳墠娴忚鍣ㄧ幆澧冧笉鏀寔绯荤粺閫氱煡銆?,
    default: "娴忚鍣ㄩ€氱煡鏉冮檺灏氭湭鎺堜簣锛涚偣鍑绘寜閽悗锛屾祻瑙堝櫒浼氳闂槸鍚﹀厑璁搞€?,
    granted: "娴忚鍣ㄩ€氱煡宸茶幏鎺堟潈銆?,
    denied: "娴忚鍣ㄩ€氱煡宸茶鎷掔粷锛涜鍦ㄦ祻瑙堝櫒绔欑偣璁剧疆涓噸鏂板厑璁搞€?,
  }[notificationPermission];

  const modalHtml = `
    <div class="modal-overlay" id="settingsModal" role="dialog" aria-labelledby="modal-title" aria-modal="true">
      <div class="modal profile-modal">
        <div class="modal-header">
          <h3 class="modal-title" id="modal-title">Proxy 閰嶇疆</h3>
          <button class="modal-close" aria-label="鍏抽棴">&times;</button>
        </div>
        <div class="modal-body">
          <div class="profile-list-header">
            <span class="input-label">宸蹭繚瀛樼殑 Proxy</span>
            <button class="btn btn-secondary btn-sm" id="newProfile">+ 鏂板缓 Proxy</button>
          </div>
          <div class="profile-transfer-actions">
            <button class="btn btn-secondary btn-sm" id="exportProfiles" type="button">瀵煎嚭閰嶇疆</button>
            <button class="btn btn-secondary btn-sm" id="importProfiles" type="button">瀵煎叆閰嶇疆</button>
            <input id="profileImportFile" type="file" accept=".json,application/json" aria-label="閫夋嫨瑕佸鍏ョ殑 Proxy 閰嶇疆 JSON 鏂囦欢" hidden>
          </div>
          <p class="input-hint profile-transfer-warning">瀵煎嚭鏂囦欢鍙兘鍖呭惈璁块棶 Token锛涜濡ュ杽淇濈銆傚鍏ヤ細鍚堝苟閰嶇疆锛屽悓 ID 椤圭洰灏嗚瑕嗙洊銆傛枃浠跺彧鍦ㄦ湰鏈哄鐞嗭紝涓嶄細涓婁紶銆?/p>
          <div class="profile-list" id="profileList">
            ${profiles.length ? profiles.map(profile => profileRowHtml(profile, activeId)).join("") : '<p class="profile-empty">鏆傛棤淇濆瓨鐨?Proxy 閰嶇疆</p>'}
          </div>
          <div class="profile-editor" id="profileEditor">
            <div class="profile-editor-heading">
              <span class="input-label">${selected ? "缂栬緫閰嶇疆" : "鏂板缓閰嶇疆"}</span>
              ${selected && selected.id === activeId ? '<span class="profile-active-label">褰撳墠浣跨敤</span>' : ""}
            </div>
            <div class="input-group">
              <label class="input-label" for="sProfileName">閰嶇疆鍚嶇О</label>
              <input type="text" class="input-field" id="sProfileName" value="${escapeHtml(cfg.name)}" maxlength="64" placeholder="渚嬪锛氫富 Proxy">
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
              <label class="input-label" for="sRefreshInterval">鑷姩鍒锋柊闂撮殧 (绉?</label>
              <input type="number" class="input-field" id="sRefreshInterval" value="${cfg.refreshInterval ?? 10}" min="1" max="120" required>
              <span class="input-hint">鏈€灏?1 绉掞紝鏈€澶?120 绉?/span>
            </div>
            <div class="checkbox-group">
              <input type="checkbox" id="sRemember" ${cfg.remember ? "checked" : ""}>
              <label for="sRemember">璁颁綇鎴?(localStorage)</label>
            </div>
            <div class="input-group">
              <label class="input-label" for="sTheme">澶栬涓婚</label>
              <select class="input-field" id="sTheme">
                <option value="system" ${themePreference === "system" ? "selected" : ""}>璺熼殢绯荤粺</option>
                <option value="dark" ${themePreference === "dark" ? "selected" : ""}>娣辫壊妯″紡</option>
                <option value="light" ${themePreference === "light" ? "selected" : ""}>娴呰壊妯″紡</option>
              </select>
              <span class="input-hint">閫夋嫨鈥滆窡闅忕郴缁熲€濆悗锛岄潰鏉夸細闅忚澶囩殑鏄庢殫澶栬鑷姩鍒囨崲銆?/span>
            </div>
            <div class="input-group">
              <label class="input-label" for="sBackgroundImage">鑳屾櫙鍥剧墖閾炬帴锛堝彲閫夛級</label>
              <input type="url" class="input-field" id="sBackgroundImage" value="${escapeHtml(backgroundImageUrl)}" maxlength="2048" placeholder="https://example.com/background.jpg">
              <span class="input-label">鎴栦笂浼犳湰鍦板浘鐗?/span>
              <div class="background-file-picker">
                <button type="button" class="btn btn-secondary btn-sm" id="chooseBackgroundFile">閫夋嫨鏂囦欢</button>
                <span id="backgroundFileName" class="background-file-name" aria-live="polite">鏈€夋嫨浠讳綍鏂囦欢</span>
              </div>
              <input type="file" class="sr-only" id="sBackgroundFile" accept="image/png,image/jpeg,image/webp" aria-label="閫夋嫨鑳屾櫙鍥剧墖鏂囦欢">
              <span class="input-hint">鏀寔 PNG銆丣PG銆乄ebP锛屽師鍥炬渶澶?10 MB锛涗笂浼犲悗浼氳嚜鍔ㄧ缉鏀惧帇缂╁苟瀛樺偍鍦ㄥ綋鍓嶆祻瑙堝櫒 localStorage锛屼笉浼氫笂浼犲埌鏈嶅姟鍣ㄣ€?/span>
              <img id="backgroundPreview" class="background-preview ${backgroundImage ? "" : "hidden"}" src="${escapeHtml(backgroundImage)}" alt="鑳屾櫙鍥剧墖棰勮">
              <span id="backgroundImageStatus" class="input-hint">${backgroundImage.startsWith("data:image/") ? "褰撳墠浣跨敤宸蹭繚瀛樼殑鏈湴鍥剧墖銆? : backgroundImage ? "褰撳墠浣跨敤宸蹭繚瀛樼殑鍥剧墖閾炬帴銆? : "鏈娇鐢ㄨ嚜瀹氫箟鑳屾櫙銆?}</span>
              <div class="background-url-row">
                <button type="button" class="btn btn-secondary btn-sm" id="clearBackgroundImage">鎭㈠榛樿鑳屾櫙</button>
              </div>
            </div>
            <section class="alert-settings" aria-labelledby="alertSettingsTitle">
              <div class="alert-settings-heading">
                <h4 id="alertSettingsTitle">鏈湴鍛婅璁剧疆</h4>
                <p class="input-hint">鍙湪褰撳墠娴忚鍣ㄨ瘎浼帮紱涓嶄細涓婁紶 Proxy 鍦板潃銆乀oken 鎴栧師濮嬬洃鎺ф暟鎹€?/p>
              </div>
              <div class="alert-settings-grid">
                <div class="input-group">
                  <label class="input-label" for="sAlertHashrate">鏈€浣庢€荤畻鍔涳紙KH/s锛?/label>
                  <input class="input-field" type="number" id="sAlertHashrate" min="0" step="any" value="${escapeHtml(alertSettings.minimumHashrateKhS ?? "")}" placeholder="鐣欑┖琛ㄧず鍏抽棴">
                  <span class="input-hint">浣庝簬姝ゅ€兼椂瑙﹀彂鍛婅锛涚暀绌鸿〃绀哄叧闂€?/span>
                </div>
                <div class="input-group">
                  <label class="input-label" for="sAlertMiners">鏈€浣庢椿璺冪熆宸ユ暟</label>
                  <input class="input-field" type="number" id="sAlertMiners" min="0" step="1" value="${escapeHtml(alertSettings.minimumMiners ?? "")}" placeholder="鐣欑┖琛ㄧず鍏抽棴">
                  <span class="input-hint">浣庝簬姝ゆ暟閲忔椂瑙﹀彂鍛婅锛涚暀绌鸿〃绀哄叧闂€?/span>
                </div>
                <div class="input-group">
                  <label class="input-label" for="sAlertRejected">鏈€楂樻嫆缁濅唤棰濇瘮渚嬶紙%锛?/label>
                  <input class="input-field" type="number" id="sAlertRejected" min="0" max="100" step="any" value="${escapeHtml(alertSettings.maximumRejectedSharePercent ?? "")}" placeholder="鐣欑┖琛ㄧず鍏抽棴">
                  <span class="input-hint">楂樹簬姝ゆ瘮渚嬫椂瑙﹀彂鍛婅锛涚暀绌鸿〃绀哄叧闂€?/span>
                </div>
                <div class="input-group">
                  <label class="input-label" for="sAlertCooldown">鍛婅鍐峰嵈鏃堕棿锛堢锛?/label>
                  <input class="input-field" type="number" id="sAlertCooldown" min="0" max="86400" step="1" value="${escapeHtml(alertCooldownSeconds(alertSettings.cooldownMs))}" placeholder="0 琛ㄧず涓嶇瓑寰? required>
                  <span class="input-hint">鍚屼竴鍛婅鍐嶆瑙﹀彂鍓嶇殑鏈€鐭棿闅旓紱0 琛ㄧず涓嶇瓑寰呫€?/span>
                </div>
              </div>
              <button class="btn btn-secondary btn-sm" id="saveAlertSettings" type="button">淇濆瓨鍛婅璁剧疆</button>
              <div class="alert-notification-settings">
                <div class="checkbox-group">
                  <input type="checkbox" id="enableBrowserAlertNotifications" ${alertSettings.notificationsEnabled && notificationPermission === "granted" ? "checked" : ""} ${notificationPermission === "granted" ? "" : "disabled"}>
                  <label for="enableBrowserAlertNotifications">鎺ユ敹娴忚鍣ㄩ€氱煡</label>
                </div>
                <button class="btn btn-secondary btn-sm" id="requestBrowserAlertPermission" type="button" ${notificationPermission === "default" ? "" : "disabled"}>璇锋眰娴忚鍣ㄩ€氱煡鏉冮檺</button>
                <span class="input-hint" id="browserAlertPermissionStatus" role="status">${notificationPermissionText}</span>
              </div>
            </section>
            <div class="config-actions">
              <button class="btn btn-secondary" id="cancelSettings">鍙栨秷</button>
              <button class="btn btn-danger" id="logoutBtn">鐧诲嚭</button>
              <button class="btn" id="saveSettings">淇濆瓨骞跺垏鎹?/button>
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

  const reconnectProfile = async profile => {
    // Stop the previous profile's polling/request before issuing requests with
    // the newly selected profile, so a late response cannot overwrite it.
    disposeAdvancedHistoryChart();
    stopAutoRefresh();
    closeModal(overlay);
    showToast("姝ｅ湪杩炴帴 " + profile.name + "...", "info");
    renderSkeleton(els.dashboard, 6);
    resetStatusTracker(statusTracker);
    try {
      const summaryPromise = request("/1/summary");
      const probePromise = probeWriteAccess();
      const data = await summaryPromise;
      renderDashboard(data);
      applyProbeResult(await probePromise, true);
      setRibbonConnectState("connected");
      syncModePickerAltRow();
      startAutoRefresh();
      showToast("宸插垏鎹㈠埌 " + profile.name, "success");
    } catch (err) {
      if (err.status === 401 || err.status === 403) {
        // The previous profile's timer may still be active while switching.
        // Stop it before clearing credentials to avoid repeated config errors.
        stopAutoRefresh();
        clearConfigWithWarning();
        markDisconnected({ clearWriteAccess: true });
        showToast("璁よ瘉澶辫触锛岃妫€鏌?Token", "error");
        renderConnectForm({ apiUrl: profile.apiUrl, apiToken: profile.apiToken, remember: profile.remember });
      } else {
        showToast("杩炴帴澶辫触: " + err.message, "error");
        stopAutoRefresh();
        // The selected profile is already active. Restore an actionable
        // connection form instead of leaving the dashboard on a skeleton.
        renderConnectForm({ apiUrl: profile.apiUrl, apiToken: profile.apiToken, remember: profile.remember });
      }
    }
  };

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
            <h2 id="profile-export-mode-title">閫夋嫨澶囦唤鍐呭</h2>
            <button class="modal-close" type="button" aria-label="鍏抽棴">脳</button>
          </div>
          <div class="modal-body">
            <p>璇烽€夋嫨鏄惁鎶?Proxy 璁块棶 Token 涓€骞跺啓鍏ュ浠芥枃浠躲€傛枃浠跺彧浼氬湪鏈満鐢熸垚骞朵笅杞斤紝涓嶄細涓婁紶銆?/p>
            <div class="form-actions" style="display:grid; gap:10px; margin-top:16px">
              <button class="btn btn-danger" type="button" data-export-sensitive="yes">
                瀹屾暣澶囦唤锛堝寘鍚?Token锛?
              </button>
              <button class="btn" type="button" data-export-sensitive="no">
                鑴辨晱澶囦唤锛堜笉鍖呭惈 Token锛?
              </button>
              <button class="btn btn-secondary" type="button" data-export-sensitive="cancel">鍙栨秷</button>
            </div>
            <p class="form-hint" style="margin-top:12px">
              瀹屾暣澶囦唤鍙洿鎺ヨ縼绉昏繛鎺ュ嚟鎹紱鑴辨晱澶囦唤浼氭妸鎵€鏈?Token 鐣欑┖锛屽鍏ュ悗闇€瑕侀噸鏂板～鍐欍€?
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
          showToast("瀵煎嚭鏂囦欢瓒呰繃 1 MB 闄愬埗锛岃鍑忓皯閰嶇疆鏁伴噺鎴?Token 闀垮害鍚庨噸璇?, "error");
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
            ? "瀹屾暣閰嶇疆宸插鍑恒€傛枃浠跺寘鍚闂?Token锛岃濡ュ杽淇濈"
            : "鑴辨晱閰嶇疆宸插鍑恒€傛墍鏈夎闂?Token 鍧囧凡浠庡浠戒腑绉婚櫎",
          "success",
        );
      } catch (error) {
        showToast(error?.message || "瀵煎嚭閰嶇疆澶辫触锛岃妫€鏌ユ祻瑙堝櫒瀛樺偍", "error");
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
        throw new Error("瀵煎叆鏂囦欢瓒呰繃 1 MB 闄愬埗");
      }
      const bundle = parseProfilesImportJson(await file.text());
      const accepted = confirm(translateUiText(
        "宸查獙璇?" + bundle.profiles.length + " 涓厤缃€傚鍏ュ皢鎸夐厤缃?ID 鍚堝苟锛涚浉鍚?ID 鐨勭幇鏈夐厤缃細琚鐩栵紝鍏朵粬閰嶇疆淇濈暀銆傛枃浠跺彲鑳藉寘鍚闂?Token锛屼粎浼氬啓鍏ユ湰鍦版祻瑙堝櫒瀛樺偍銆傜户缁鍏ワ紵",
      ));
      if (!accepted) return;

      let result;
      try {
        result = importProfiles(bundle.profiles);
      } catch (error) {
        if (error?.code !== "ACTIVE_PROFILE_FALLBACK_CONSENT_REQUIRED") throw error;
        const allowFallback = confirm(translateUiText(
          "妫€娴嬪埌褰撳墠娲诲姩閰嶇疆宸插け鏁堛€傜户缁鍏ュ皢鑷姩閫夋嫨绗竴涓彲鐢ㄩ厤缃綔涓哄綋鍓嶉厤缃€傛槸鍚︾户缁紵",
        ));
        if (!allowFallback) return;
        result = importProfiles(bundle.profiles, { allowActiveProfileFallback: true });
      }
      const fallbackNotice = result.activeProfileFallback
        ? " 鍘熸椿鍔ㄩ厤缃凡澶辨晥锛屽凡鎸変綘鐨勭‘璁よ嚜鍔ㄩ€夋嫨绗竴涓彲鐢ㄩ厤缃€?
        : "";
      showToast(
        "瀵煎叆瀹屾垚锛氭柊澧?" + result.added + " 涓紝鏇存柊 " + result.updated + " 涓€? + fallbackNotice + " 璇锋鏌ラ厤缃垪琛?,
        "success",
      );
      replaceSettingsModal(overlay);
    } catch (error) {
      showToast(error?.message || "瀵煎叆澶辫触锛氭枃浠舵棤鏁堟垨娴忚鍣ㄥ瓨鍌ㄤ笉鍙敤", "error");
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
    setLocalizedText(backgroundFileName, "鏈€夋嫨浠讳綍鏂囦欢");
  };
  const updateBackgroundPreview = value => {
    const previewUrl = normalizeBackgroundImageUrl(value);
    if (previewUrl) {
      backgroundPreview.src = previewUrl;
      backgroundPreview.classList.remove("hidden");
      setLocalizedText(
        backgroundImageStatus,
        previewUrl.startsWith("data:image/")
          ? "宸查€夋嫨鏈湴鍥剧墖锛涗繚瀛樺悗浼氫繚鐣欏湪姝ゆ祻瑙堝櫒銆?
          : "宸插～鍐欏浘鐗囬摼鎺ワ紱淇濆瓨鍚庡簲鐢ㄣ€?,
      );
    } else {
      backgroundPreview.removeAttribute("src");
      backgroundPreview.classList.add("hidden");
      setLocalizedText(backgroundImageStatus, "灏嗘仮澶嶉粯璁ゆ笎鍙樿儗鏅紱淇濆瓨鍚庣敓鏁堛€?);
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
      showToast("鍥剧墖宸插鐞嗭紱鐐瑰嚮鈥滀繚瀛樺苟鍒囨崲鈥濆悗搴旂敤", "success");
    } catch (err) {
      if (!backgroundUploadGuard.isCurrent(requestId)) return;
      uploadedBackgroundImage = null;
      backgroundFileInput.value = "";
      resetBackgroundFileName();
      showToast(err?.message || "澶勭悊鍥剧墖澶辫触锛岃閲嶈瘯", "error");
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
        showToast("褰撳墠宸插湪浣跨敤璇?Proxy 閰嶇疆", "info");
        return;
      }
      const lookup = getProfileById(requestedId);
      if (lookup.status === "storage-unavailable") {
        showToast("鏃犳硶璇诲彇 Proxy 閰嶇疆锛氭祻瑙堝櫒瀛樺偍涓嶅彲鐢紝璇锋鏌ュ瓨鍌ㄨ缃悗閲嶈瘯", "error");
        return;
      }
      if (lookup.status === "not-found") {
        showToast("璇?Proxy 閰嶇疆宸蹭笉瀛樺湪锛岃鍒锋柊閰嶇疆鍒楄〃鍚庨噸璇?, "warning");
        return;
      }
      const profile = setActiveProfile(requestedId);
      if (!profile) {
        showToast(storageFailureMessage(
          "鏃犳硶鍒囨崲閰嶇疆锛氭祻瑙堝櫒瀛樺偍涓嶅彲鐢ㄦ垨绌洪棿涓嶈冻锛屽師杩炴帴鐘舵€佸凡灏藉姏淇濈暀",
          "鍒囨崲澶辫触锛岃€屼笖娴忚鍣ㄥ瓨鍌ㄦ湭鑳藉畬鏁存仮澶嶅師杩炴帴鐘舵€併€傝娓呯悊姝ょ珯鐐圭殑娴忚鏁版嵁鍚庨噸鏂伴厤缃?,
        ), "error");
        return;
      }
      await reconnectProfile(profile);
    });
  });

  overlay.querySelectorAll('[data-action="delete-profile"]').forEach(button => {
    button.addEventListener("click", () => {
      const id = button.dataset.profileId;
      const profile = loadProfiles().find(item => item.id === id);
      if (!profile) return;
      if (loadProfiles().length <= 1) {
        showToast("鑷冲皯淇濈暀涓€涓?Proxy 閰嶇疆", "warning");
        return;
      }
      if (!confirm(translateUiText("纭畾鍒犻櫎銆? + profile.name + "銆嶏紵"))) return;
      const wasActive = id === loadActiveProfileId();
      if (!deleteProfile(id)) {
        showToast(storageFailureMessage(
          "鍒犻櫎閰嶇疆澶辫触锛氭祻瑙堝櫒瀛樺偍涓嶅彲鐢ㄦ垨绌洪棿涓嶈冻锛屾湭鑳藉畬鎴愬垹闄ゃ€傝妫€鏌ュ瓨鍌ㄨ缃悗閲嶈瘯",
          "鍒犻櫎澶辫触锛岃€屼笖娴忚鍣ㄥ瓨鍌ㄦ湭鑳藉畬鏁存仮澶嶄箣鍓嶇殑鐘舵€併€傞厤缃垨鍑嵁鍙兘涓嶄竴鑷达紝璇锋竻鐞嗘绔欑偣鐨勬祻瑙堟暟鎹悗閲嶆柊閰嶇疆",
        ), "error");
        return;
      }
      if (wasActive) {
        const next = getActiveProfile();
        if (next && !setActiveProfile(next.id)) {
          showToast("閰嶇疆宸插垹闄わ紝浣嗘棤娉曞垏鎹㈠綋鍓嶉厤缃細娴忚鍣ㄥ瓨鍌ㄤ笉鍙敤", "error");
          return;
        }
      }
      replaceSettingsModal(overlay);
      showToast("宸插垹闄?" + profile.name, "info");
    });
  });

  document.getElementById("logoutBtn").addEventListener("click", () => {
    const cleared = clearConfigWithWarning({ showWarning: false });
    resetStatusTracker(statusTracker);
    markDisconnected({ clearWriteAccess: true });
    closeModePicker();
    closeModal(overlay);
    showToast(
      cleared
        ? "宸茬櫥鍑哄綋鍓嶈繛鎺ワ紱宸蹭繚瀛樼殑 Proxy 閰嶇疆鍙婂叾璁颁綇鐨勫嚟鎹粛淇濈暀"
        : "娴忚鍣ㄦ嫆缁濇竻鐞嗛儴鍒嗚繛鎺ョ姸鎬侊紱璇锋竻鐞嗘绔欑偣鐨勬祻瑙堟暟鎹悗閲嶈瘯",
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
      showToast("璇疯緭鍏ュ喎鍗存椂闂达紱0 琛ㄧず涓嶇瓑寰?, "warning");
      cooldownInput.focus();
      return;
    }

    if (minimumHashrateKhS !== null && Number.isNaN(minimumHashrateKhS)) {
      showToast("璇疯緭鍏ユ湁鏁堢殑鏈€浣庣畻鍔涳紝涓斾笉鑳藉皬浜?0", "warning");
      document.getElementById("sAlertHashrate").focus();
      return;
    }
    if (minimumMiners !== null && (!Number.isInteger(minimumMiners) || minimumMiners < 0)) {
      showToast("鏈€浣庣熆宸ユ暟蹇呴』鏄潪璐熸暣鏁?, "warning");
      document.getElementById("sAlertMiners").focus();
      return;
    }
    if (Number.isNaN(maximumRejectedSharePercent)
        || (maximumRejectedSharePercent !== null && maximumRejectedSharePercent > 100)) {
      showToast("鎷掔粷浠介姣斾緥蹇呴』鍦?0 鍒?100 涔嬮棿", "warning");
      document.getElementById("sAlertRejected").focus();
      return;
    }
    if (!Number.isInteger(cooldownSeconds) || cooldownSeconds < 0 || cooldownSeconds > 86400) {
      showToast("鍐峰嵈鏃堕棿蹇呴』鏄?0 鍒?86400 鐨勬暣鏁扮", "warning");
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
      saved ? "鏈湴鍛婅璁剧疆宸蹭繚瀛? : "鏈湴鍛婅璁剧疆淇濆瓨澶辫触锛氭祻瑙堝櫒瀛樺偍涓嶅彲鐢ㄦ垨绌洪棿涓嶈冻",
      saved ? "success" : "error",
    );
  });

  const browserAlertToggle = document.getElementById("enableBrowserAlertNotifications");
  const browserAlertPermissionButton = document.getElementById("requestBrowserAlertPermission");
  const browserAlertPermissionStatus = document.getElementById("browserAlertPermissionStatus");
  const updateBrowserAlertPermissionUI = () => {
    const permission = getBrowserNotificationPermission();
    const messages = {
      unsupported: "褰撳墠娴忚鍣ㄧ幆澧冧笉鏀寔绯荤粺閫氱煡銆?,
      default: "娴忚鍣ㄩ€氱煡鏉冮檺灏氭湭鎺堜簣锛涚偣鍑绘寜閽悗锛屾祻瑙堝櫒浼氳闂槸鍚﹀厑璁搞€?,
      granted: "娴忚鍣ㄩ€氱煡宸茶幏鎺堟潈銆?,
      denied: "娴忚鍣ㄩ€氱煡宸茶鎷掔粷锛涜鍦ㄦ祻瑙堝櫒绔欑偣璁剧疆涓噸鏂板厑璁搞€?,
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
        showToast("娴忚鍣ㄩ€氱煡宸插惎鐢?, "success");
      } else {
        showToast("鏃犳硶淇濆瓨閫氱煡璁剧疆锛氭祻瑙堝櫒瀛樺偍涓嶅彲鐢ㄦ垨绌洪棿涓嶈冻", "error");
      }
    } else if (permission === "denied") {
      showToast("娴忚鍣ㄩ€氱煡宸茶鎷掔粷锛涜鍦ㄦ祻瑙堝櫒绔欑偣璁剧疆涓噸鏂板厑璁搞€?, "warning");
    } else if (permission === "unsupported") {
      showToast("褰撳墠娴忚鍣ㄧ幆澧冧笉鏀寔绯荤粺閫氱煡銆?, "warning");
    } else {
      showToast("璇锋眰閫氱煡鏉冮檺澶辫触锛岃閲嶈瘯銆?, "warning");
    }
    updateBrowserAlertPermissionUI();
  });

  browserAlertToggle.addEventListener("change", () => {
    const enabled = browserAlertToggle.checked;
    if (enabled && getBrowserNotificationPermission() !== "granted") {
      updateBrowserAlertPermissionUI();
      showToast("娴忚鍣ㄩ€氱煡鏉冮檺涓嶅彲鐢紱璇峰湪娴忚鍣ㄧ珯鐐硅缃腑閲嶆柊鍏佽銆?, "warning");
      return;
    }
    const current = loadAlertSettings();
    const saved = saveAlertSettings({ ...current, notificationsEnabled: enabled });
    if (!saved) {
      browserAlertToggle.checked = !enabled;
      showToast("鏃犳硶淇濆瓨閫氱煡璁剧疆锛氭祻瑙堝櫒瀛樺偍涓嶅彲鐢ㄦ垨绌洪棿涓嶈冻", "error");
      return;
    }
    showToast(enabled ? "娴忚鍣ㄩ€氱煡宸插惎鐢? : "娴忚鍣ㄩ€氱煡宸插叧闂?, "info");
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
      showToast("鍥剧墖浠嶅湪澶勭悊涓紝璇峰鐞嗗畬鎴愬悗鍐嶄繚瀛?, "warning");
      return;
    }
    if (backgroundImage === null) {
      showToast("鑳屾櫙鍥剧墖蹇呴』鏄湁鏁堢殑 HTTPS 鍥剧墖閾炬帴锛屾垨閫氳繃鏈湴鍥剧墖涓婁紶閫夋嫨", "error");
      backgroundInput.focus();
      return;
    }
    if (!name) { showToast("璇疯緭鍏ラ厤缃悕绉?, "error"); return; }
    if (!url) { showToast("璇疯緭鍏?API URL", "error"); return; }
    const urlError = getApiUrlValidationError(url);
    if (urlError) {
      showApiUrlValidationError(urlError, "鏃犳晥鐨?URL");
      return;
    }
    if (refreshInterval < 1 || refreshInterval > 120) {
      showToast("鍒锋柊闂撮殧蹇呴』鍦?1-120 绉掍箣闂?, "error");
      return;
    }
    if (/[\u0000-\u001F\u007F]/.test(name) || /[\u0000-\u001F\u007F]/.test(token)) {
      showToast("閰嶇疆鍚嶇О鍜?Token 涓嶈兘鍖呭惈鎺у埗瀛楃", "error");
      return;
    }

    saveSettingsButton.disabled = true;
    saveSettingsButton.textContent = "淇濆瓨涓?..";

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
        "閰嶇疆淇濆瓨澶辫触锛氭祻瑙堝櫒瀛樺偍涓嶅彲鐢ㄦ垨绌洪棿涓嶈冻锛岃妫€鏌ュ瓨鍌ㄨ缃悗閲嶈瘯",
        "閰嶇疆淇濆瓨澶辫触锛岃€屼笖娴忚鍣ㄥ瓨鍌ㄦ湭鑳藉畬鏁存仮澶嶄箣鍓嶇殑鐘舵€併€傞厤缃垨鍑嵁鍙兘涓嶄竴鑷达紝璇锋竻鐞嗘绔欑偣鐨勬祻瑙堟暟鎹悗閲嶆柊閰嶇疆",
      ), "error");
      saveSettingsButton.disabled = false;
      saveSettingsButton.textContent = "淇濆瓨骞跺垏鎹?;
      return;
    }

    try {
      const backgroundSaved = saveBackgroundImage(backgroundImage);
      if (backgroundSaved) {
        applyBackgroundImage(backgroundImage);
      } else {
        showToast("Proxy 閰嶇疆宸蹭繚瀛橈紝浣嗚儗鏅缃繚瀛樺け璐ワ紱璇锋鏌ユ祻瑙堝櫒 localStorage 绌洪棿鎴栨潈闄?, "warning");
      }
      applyThemePreference(themePreference, { persist: true });
      await reconnectProfile(profile);
    } catch (err) {
      showToast("閰嶇疆宸蹭繚瀛橈紝浣嗗垏鎹㈣繛鎺ュけ璐? " + (err?.message || "鏈煡閿欒"), "error");
    } finally {
      saveSettingsButton.disabled = false;
      saveSettingsButton.textContent = "淇濆瓨骞跺垏鎹?;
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
  openSettingsModal(selectedProfileId);
}

function closeModal(overlay) {
  if (!overlay.parentNode) {
    // Already detached 鈥?still need to release the ESC handler, which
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
      clearConfigWithWarning();
      resetStatusTracker(statusTracker);
      // Auth failure invalidates the persisted write flag (the token no
      // longer matches), but a transient network/5xx does not 鈥?see
      // markDisconnected docs.
      markDisconnected({ clearWriteAccess: true });
      showToast("浼氳瘽杩囨湡锛岃閲嶆柊鐧诲綍", "error");
      renderConnectForm();
      stopAutoRefresh();
    } else {
      const cached = loadOfflineSnapshot(loadActiveProfileId() || "current");
      if (cached) {
        renderDashboard(cached.data, { stale: true, cachedAt: cached.savedAt });
      }
      showToast(`鍒锋柊澶辫触: ${err.message}`, "error");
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
    onError: error => showToast(`鍒锋柊澶辫触: ${error?.message || "鏈煡閿欒"}`, "error"),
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

  // Close all modals and pickers (for Esc key)
  function closeAllModals() {
    closeModePicker();
    const modals = document.querySelectorAll(".modal-overlay.open");
    modals.forEach(modal => closeModal(modal));
  }

  // Wire shortcuts help button
  const shortcutsHelpBtn = document.getElementById("shortcutsHelp");
  if (shortcutsHelpBtn) {
    shortcutsHelpBtn.addEventListener("click", showHelp);
  }

  // Register global keyboard shortcuts
  registerKeyboardShortcuts({
    showHelp,
    refresh: fetchAndRender,
    closeModals: closeAllModals,
    openSettings: openSettingsModal,
    toggleTheme,
    highlightChartSeries,
  });

  // Initial ribbon state: until a successful render proves otherwise, the
  // panel is not actually talking to anything 鈥?paint it yellow so the
  // operator sees the not-connected state at a glance.
  setRibbonConnectState("disconnected");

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
      showToast("鍙戠幇鎹熷潖鐨勮繛鎺ラ厤缃紝浣嗘祻瑙堝櫒闃绘娓呯悊锛涜娓呯悊姝ょ珯鐐圭殑娴忚鏁版嵁鍚庨噸璇?, "warning");
      disposeAdvancedHistoryChart();
    },
    loadActiveProfileId,
    renderCachedSummary,
    renderSkeleton,
    dashboard: els.dashboard,
    fetchAndRender,
    onFetchError: error => showToast(`鍒锋柊澶辫触: ${error?.message || "鏈煡閿欒"}`, "error"),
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



