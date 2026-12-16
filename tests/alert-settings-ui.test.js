import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { translateUiText } from "../src/i18n-ui.js";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const main = readFileSync(join(root, "src/main.js"), "utf8").replace(/\r\n/g, "\n");
const css = readFileSync(join(root, "styles.css"), "utf8");

test("main imports every alert helper used by live updates and the settings modal", () => {
  const requiredImports = {
    "alert-preferences": [
      "loadAlertSettings",
      "readOptionalThresholdInput",
      "saveAlertSettings",
      "alertCooldownSeconds",
    ],
    "alert-rules": ["transitionAlertState"],
    "alert-notifications": [
      "getBrowserNotificationPermission",
      "requestBrowserNotificationPermission",
      "sendAlertNotification",
    ],
  };

  for (const [moduleName, names] of Object.entries(requiredImports)) {
    const importMatch = main.match(
      new RegExp(`import\\s*\\{([^}]+)\\}\\s*from\\s*"\\./${moduleName}\\.js";`),
    );
    assert.ok(importMatch, `missing import from ${moduleName}.js`);
    for (const name of names) {
      assert.match(importMatch[1], new RegExp(`\\b${name}\\b`), `missing imported binding ${name}`);
    }
  }
});

test("settings modal exposes all local alert thresholds and cooldown controls", () => {
  for (const id of ["sAlertHashrate", "sAlertMiners", "sAlertRejected", "sAlertCooldown", "saveAlertSettings"]) {
    assert.match(main, new RegExp(`id="${id}"`));
  }
  assert.match(main, /aria-labelledby="alertSettingsTitle"/);
  assert.match(main, /只在当前浏览器评估；不会上传 Proxy 地址、Token 或原始监控数据。/);
  assert.match(main, /saveAlertSettingsButton\.addEventListener\("click"/);
  assert.match(main, /readOptionalThresholdInput\(document\.getElementById\(id\)\)/);
  assert.match(main, /const cooldownSeconds = readOptionalThresholdInput\(cooldownInput\)/);
  assert.match(main, /if \(cooldownSeconds === null\)/);
  assert.match(main, /placeholder="0 表示不等待" required/);
});

test("all persisted alert values are escaped before insertion into HTML attributes", () => {
  assert.ok(main.includes('value="${escapeHtml(alertSettings.minimumHashrateKhS ?? "")}"'));
  assert.ok(main.includes('value="${escapeHtml(alertSettings.minimumMiners ?? "")}"'));
  assert.ok(main.includes('value="${escapeHtml(alertSettings.maximumRejectedSharePercent ?? "")}"'));
  assert.ok(main.includes('value="${escapeHtml(alertCooldownSeconds(alertSettings.cooldownMs))}"'));
});

test("saving thresholds preserves the browser notification opt-in", () => {
  assert.match(main, /const currentAlertSettings = loadAlertSettings\(\)/);
  assert.match(main, /\.\.\.currentAlertSettings/);
});

test("alert settings are saved separately from Proxy profile changes", () => {
  assert.match(main, /saveAlertSettings\(\{/);
  assert.match(main, /showToast\(\s*saved \? "本地告警设置已保存"/);
  assert.doesNotMatch(main, /Notification\.requestPermission/);
});

test("alert settings layout adapts to narrow screens", () => {
  assert.match(css, /\.alert-settings-grid\s*\{[^}]*display:\s*grid/s);
  assert.match(css, /@media\s*\(max-width:\s*520px\)\s*\{\s*\.alert-settings-grid\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/s);
});

test("alert settings copy is translated for English locale", () => {
  assert.equal(translateUiText("本地告警设置", "en"), "Local alert settings");
  assert.equal(translateUiText("最低总算力（KH/s）", "en"), "Minimum total hashrate (KH/s)");
  assert.equal(translateUiText("保存告警设置", "en"), "Save alert settings");
  assert.equal(translateUiText("请求浏览器通知权限", "en"), "Request browser notification permission");
  assert.equal(translateUiText("接收浏览器通知", "en"), "Receive browser notifications");
});

test("browser notification permission is requested only from the explicit settings button", () => {
  const handlerStart = main.indexOf('browserAlertPermissionButton.addEventListener("click"');
  const handlerEnd = main.indexOf('browserAlertToggle.addEventListener("change"', handlerStart);
  assert.notEqual(handlerStart, -1);
  assert.notEqual(handlerEnd, -1);
  const handler = main.slice(handlerStart, handlerEnd);
  assert.match(handler, /await requestBrowserNotificationPermission\(\)/);
  assert.match(main, /id="requestBrowserAlertPermission"/);
  assert.match(main, /id="enableBrowserAlertNotifications"/);
  assert.match(main, /browserAlertToggle\.addEventListener\("change"/);
});

test("enabling browser notifications rechecks permission before saving the opt-in", () => {
  const toggleStart = main.indexOf('browserAlertToggle.addEventListener("change"');
  const toggleEnd = main.indexOf("\n  updateBrowserAlertPermissionUI();\n", toggleStart);
  assert.notEqual(toggleStart, -1);
  assert.notEqual(toggleEnd, -1);
  const handler = main.slice(toggleStart, toggleEnd);
  assert.match(handler, /enabled && getBrowserNotificationPermission\(\) !== "granted"/);
  assert.match(handler, /updateBrowserAlertPermissionUI\(\)/);
  assert.match(handler, /return;/);
  assert.ok(handler.indexOf('getBrowserNotificationPermission() !== "granted"') < handler.indexOf("saveAlertSettings("));
});

test("fresh Proxy summaries enter local alert evaluation but offline cached snapshots do not", () => {
  const freshPath = main.slice(main.indexOf("async function fetchAndRender()"), main.indexOf("function startAutoRefresh()"));
  assert.match(freshPath, /await request\("\/1\/summary"/);
  assert.match(freshPath, /processLocalAlerts\(data\)/);
  assert.ok(freshPath.indexOf("controller.signal.aborted") < freshPath.indexOf("processLocalAlerts(data)"));
  assert.doesNotMatch(main.slice(main.indexOf("function renderCachedSummary"), main.indexOf("async function fetchAndRender()")), /processLocalAlerts/);
});


test("enabling or disabling browser notifications preserves tracked alert transitions", () => {
  const permissionStart = main.indexOf('browserAlertPermissionButton.addEventListener("click"');
  const toggleStart = main.indexOf('browserAlertToggle.addEventListener("change"', permissionStart);
  const toggleEnd = main.indexOf('updateBrowserAlertPermissionUI();', toggleStart);
  const permissionHandler = main.slice(permissionStart, toggleStart);
  const toggleHandler = main.slice(toggleStart, toggleEnd);
  assert.doesNotMatch(permissionHandler, /alertTransitionState\s*=\s*\{\}/);
  assert.doesNotMatch(toggleHandler, /alertTransitionState\s*=\s*\{\}/);

  const processStart = main.indexOf("function processLocalAlerts(data)");
  const processEnd = main.indexOf("function clearConfigWithWarning", processStart);
  const processHandler = main.slice(processStart, processEnd);
  assert.ok(processHandler.indexOf("alertTransitionState = result.nextState") < processHandler.indexOf("if (!preferences.notificationsEnabled"));
});

test("settings modal exposes an accessible alert test preview", () => {
  assert.match(main, /id="testAlertSettings"[^>]*>测试告警规则</);
  assert.match(main, /class="alert-preview" id="alertPreview" role="status" aria-live="polite"/);
  assert.match(css, /\.alert-preview\s*\{/);
  assert.match(css, /\.alert-preview:empty\s*\{\s*display:\s*none;/);
});

test("stale cache snapshot must not be used as real-time preview data", () => {
  const renderDashboardStart = main.indexOf("function renderDashboard(data, { stale = false, cachedAt = null } = {}) {");
  const renderDashboardEnd = main.indexOf("\n}\n", renderDashboardStart);
  assert.notEqual(renderDashboardStart, -1);
  assert.notEqual(renderDashboardEnd, -1);
  const renderBody = main.slice(renderDashboardStart, renderDashboardEnd);

  // renderDashboard must only assign latestSummaryData when stale is false
  assert.match(renderBody, /if \(!stale\) \{\s*latestSummaryData = data;/);
  assert.doesNotMatch(renderBody, /latestSummaryData = data;\s*const historySamples = stale/);

  // Preview handler must fetch fresh data when latestSummaryData is null (stale view)
  const handlerStart = main.indexOf('testAlertSettingsButton.addEventListener("click"');
  const handlerEnd = main.indexOf('const browserAlertToggle =', handlerStart);
  const handler = main.slice(handlerStart, handlerEnd);
  assert.match(handler, /无实时数据（当前为缓存视图），正在获取最新数据/);
  assert.match(handler, /data = await request\("\/1\/summary"\)/);
});

test("alert test preview uses current data without changing live alert state", () => {
  const handlerStart = main.indexOf('testAlertSettingsButton.addEventListener("click"');
  const handlerEnd = main.indexOf('const browserAlertToggle =', handlerStart);
  assert.notEqual(handlerStart, -1);
  assert.notEqual(handlerEnd, -1);
  const handler = main.slice(handlerStart, handlerEnd);

  assert.match(handler, /let data = latestSummaryData/);
  assert.match(handler, /data = await request\("\/1\/summary"\)/);
  assert.match(handler, /testAlertRules\(data, preferences, alertTransitionState\)/);
  assert.match(handler, /row\.textContent = message/);
  assert.match(handler, /alertPreview\.replaceChildren/);
  assert.doesNotMatch(handler, /alertTransitionState\s*=/);
  assert.doesNotMatch(handler, /processLocalAlerts|sendAlertNotification|saveAlertSettings/);
  assert.doesNotMatch(handler, /innerHTML/);
});
