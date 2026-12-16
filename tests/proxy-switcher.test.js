import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import vm from "node:vm";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = path => readFileSync(join(root, path), "utf8");
const mainSource = read("src/main.js");

class FakeSelect {
  constructor(values = []) {
    this.options = values.map(value => ({ value, textContent: `${value}s`, dataset: {} }));
    this.listeners = new Map();
    this.disabled = false;
    this.value = values[0] || "";
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  async dispatch(type) {
    for (const listener of this.listeners.get(type) || []) {
      await listener({ target: this });
    }
  }

  replaceChildren(...options) {
    this.options = options;
    this.value = options.find(option => option.selected)?.value || options[0]?.value || "";
  }

  appendChild(option) {
    this.options.push(option);
    return option;
  }

  querySelectorAll(selector) {
    assert.equal(selector, "option[data-custom]");
    return this.options.filter(option => option.dataset.custom);
  }

  get value() {
    return this._value;
  }

  set value(value) {
    this._value = this.options.some(option => option.value === value) ? value : "";
  }

  remove() {}

  get selectedIndex() {
    return this.options.findIndex(option => option.value === this.value);
  }
}

function deferred() {
  let resolvePromise;
  let rejectPromise;
  const promise = new Promise((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

function createHeaderHarness({
  profiles = [], activeId = null, reconnect, saveProfile, polling = true, liveConfig = null,
} = {}) {
  const events = [];
  const toasts = [];
  const opened = [];
  const saveCalls = [];
  const proxySwitcher = new FakeSelect();
  const refreshInterval = new FakeSelect(["5", "10", "30", "60", "120"]);
  const document = {
    createElement(tagName) {
      assert.equal(tagName, "option");
      return { value: "", textContent: "", dataset: {}, remove() {} };
    },
  };
  const currentProfiles = profiles.map(profile => ({ ...profile }));
  let currentActiveId = activeId;
  let currentLiveConfig = liveConfig
    ? { ...liveConfig }
    : { ...(currentProfiles.find(profile => profile.id === activeId) || {}) };
  const context = {
    document,
    cleanupAutoRefresh: polling ? {} : null,
    els: { proxySwitcher, refreshInterval },
    loadProfiles: () => currentProfiles.map(profile => ({ ...profile })),
    loadActiveProfileId: () => currentActiveId,
    getActiveProfile: () => currentProfiles.find(profile => profile.id === currentActiveId) || null,
    getConfig: () => Object.keys(currentLiveConfig).length > 0 ? { ...currentLiveConfig } : null,
    setActiveProfile(id) {
      events.push(`activate:${id}`);
      const profile = currentProfiles.find(item => item.id === id);
      if (!profile) return null;
      currentActiveId = id;
      currentLiveConfig = { ...profile };
      return { ...profile };
    },
    saveProfile(profile, options) {
      events.push(`save:${profile.refreshInterval}`);
      saveCalls.push({ profile: { ...profile }, options });
      if (saveProfile) return saveProfile(profile, options);
      const index = currentProfiles.findIndex(item => item.id === profile.id);
      if (index < 0) return null;
      currentProfiles[index] = { ...profile };
      if (options?.activate !== false) currentLiveConfig = { ...profile };
      else if (options?.updateLiveRefreshInterval) {
        currentLiveConfig = { ...currentLiveConfig, refreshInterval: profile.refreshInterval };
      }
      return { ...profile };
    },
    reconnectProfile: reconnect || (async profile => { events.push(`reconnect:${profile.id}`); }),
    openSettingsModal: id => { opened.push(id); },
    showToast: (message, type) => { toasts.push({ message, type }); },
    storageFailureMessage: message => message,
    stopAutoRefresh: () => { events.push("stop"); },
    startAutoRefresh: () => { events.push("start"); },
  };
  const start = mainSource.indexOf("function populateProxySwitcher() {");
  const end = mainSource.indexOf("\n/* ==========================================================================", start);
  assert.ok(start >= 0 && end > start, "Header controls must be extractable");
  const { initializeHeaderControls } = vm.runInNewContext(
    `${mainSource.slice(start, end)}\n({ initializeHeaderControls });`,
    context,
  );
  initializeHeaderControls();
  return {
    proxySwitcher,
    refreshInterval,
    events,
    toasts,
    opened,
    saveCalls,
    profiles: currentProfiles,
    getActiveId: () => currentActiveId,
    getLiveConfig: () => ({ ...currentLiveConfig }),
  };
}

function loadReconnect({
  request, events, toasts, forms, disconnects, probeWriteAccess, renderDashboard,
  extraContext = {}, extraSource = "", returnContext = false,
}) {
  const start = mainSource.indexOf("async function reconnectProfile(profile, overlay = null) {");
  const end = mainSource.indexOf("\nfunction profileRowHtml(", start);
  assert.ok(start >= 0 && end > start, "shared reconnectProfile must be extractable");
  const context = {
    els: { dashboard: {} },
    statusTracker: {},
    reconnectGeneration: 0,
    request,
    probeWriteAccess: probeWriteAccess || (async () => { events.push("probe"); return "restricted"; }),
    disposeAdvancedHistoryChart: () => { events.push("dispose"); },
    stopAutoRefresh: () => { events.push("stop"); },
    closeModal: () => { events.push("close"); },
    syncHeaderControls: () => { events.push("sync-header"); },
    showToast: (message, type) => { toasts.push({ message, type }); },
    renderSkeleton: () => { events.push("skeleton"); },
    resetStatusTracker: () => { events.push("reset-status"); },
    renderDashboard: renderDashboard || (data => { events.push(`render:${data.worker_id}`); }),
    applyProbeResult: () => { events.push("probe-result"); },
    setRibbonConnectState: state => { events.push(`ribbon:${state}`); },
    syncModePickerAltRow: () => { events.push("sync-mode"); },
    startAutoRefresh: () => { events.push("start"); },
    clearConfigWithWarning: () => { events.push("clear-config"); },
    markDisconnected: options => { disconnects.push({ clearWriteAccess: options.clearWriteAccess }); },
    renderConnectForm: prefill => { forms.push({ ...prefill }); },
    ...extraContext,
  };
  vm.runInNewContext(`${mainSource.slice(start, end)}\n${extraSource}`, context);
  return returnContext ? context : context.reconnectProfile;
}

function createReconnectHarness(error = null) {
  const events = [];
  const toasts = [];
  const forms = [];
  const disconnects = [];
  const request = async () => {
    events.push("request");
    if (error) throw error;
    return { worker_id: "new-proxy" };
  };
  const reconnectProfile = loadReconnect({ request, events, toasts, forms, disconnects });
  return { reconnectProfile, events, toasts, forms, disconnects };
}

function createOverlappingReconnectHarness() {
  const events = [];
  const toasts = [];
  const forms = [];
  const disconnects = [];
  const summaries = [deferred(), deferred()];
  let requestIndex = 0;
  const request = () => {
    events.push("request");
    return summaries[requestIndex++].promise;
  };
  const reconnectProfile = loadReconnect({ request, events, toasts, forms, disconnects });
  const stale = reconnectProfile(profileB);
  const current = reconnectProfile(profileA);
  return { summaries, stale, current, events, toasts, forms, disconnects };
}

const profileA = {
  id: "a", name: "Proxy A", apiUrl: "https://a.example", apiToken: "token-a",
  remember: true, refreshInterval: 10,
};
const profileB = {
  id: "b", name: "Proxy B", apiUrl: "https://b.example", apiToken: "token-b",
  remember: false, refreshInterval: 30,
};

test("header exposes labelled Proxy and refresh-interval selectors", () => {
  const html = read("index.html");

  assert.match(html, /<label[^>]+for="proxySwitcher"/);
  assert.match(html, /<select[^>]+id="proxySwitcher"[^>]+aria-label="切换 Proxy"/);
  assert.match(html, /<select[^>]+id="refreshInterval"[^>]+aria-label="自动刷新间隔"/);
  for (const seconds of [5, 10, 30, 60, 120]) {
    assert.match(html, new RegExp(`<option value="${seconds}"[^>]*>${seconds}s</option>`));
  }
});

test("Header change event activates exactly one profile and syncs controls after reconnect", async () => {
  const pending = deferred();
  const reconnectCalls = [];
  const harness = createHeaderHarness({
    profiles: [profileA, profileB],
    activeId: "a",
    reconnect: async profile => {
      reconnectCalls.push(profile.id);
      await pending.promise;
    },
  });

  assert.equal(harness.proxySwitcher.value, "a");
  assert.equal(harness.refreshInterval.value, "10");
  assert.deepEqual(harness.proxySwitcher.options.map(option => option.textContent), ["Proxy A", "Proxy B", "+ 新建 Proxy"]);

  harness.proxySwitcher.value = "b";
  const switching = harness.proxySwitcher.dispatch("change");
  assert.equal(harness.getActiveId(), "b");
  assert.equal(harness.proxySwitcher.disabled, true);
  assert.deepEqual(reconnectCalls, ["b"]);

  harness.proxySwitcher.value = "a";
  await harness.proxySwitcher.dispatch("change");
  assert.deepEqual(reconnectCalls, ["b"], "a concurrent change must not start another reconnect");

  pending.resolve();
  await switching;
  assert.equal(harness.proxySwitcher.disabled, false);
  assert.equal(harness.proxySwitcher.value, "b");
  assert.equal(harness.refreshInterval.value, "30");
});

test("Header new-Proxy entry restores selection and opens the real settings flow", async () => {
  const harness = createHeaderHarness({ profiles: [profileA], activeId: "a" });
  harness.proxySwitcher.value = "__new__";
  await harness.proxySwitcher.dispatch("change");

  assert.deepEqual(harness.opened, ["__new__"]);
  assert.equal(harness.proxySwitcher.value, "a");
  assert.equal(harness.events.includes("reconnect:a"), false);
});

test("Header switcher shows a disabled placeholder and remains usable without an active profile", async () => {
  const saved = createHeaderHarness({ profiles: [profileA], activeId: null });
  assert.equal(saved.proxySwitcher.value, "");
  assert.equal(saved.proxySwitcher.selectedIndex, 0);
  assert.equal(saved.proxySwitcher.options[0].textContent, "选择 Proxy");
  assert.equal(saved.proxySwitcher.options[0].disabled, true);

  saved.proxySwitcher.value = "a";
  await saved.proxySwitcher.dispatch("change");
  assert.equal(saved.getActiveId(), "a");
  assert.equal(saved.events.filter(event => event === "reconnect:a").length, 1);

  const empty = createHeaderHarness({ profiles: [], activeId: null });
  assert.equal(empty.proxySwitcher.value, "");
  assert.equal(empty.proxySwitcher.selectedIndex, 0);
  assert.equal(empty.proxySwitcher.options[0].textContent, "选择 Proxy");
  empty.proxySwitcher.value = "__new__";
  await empty.proxySwitcher.dispatch("change");
  assert.deepEqual(empty.opened, ["__new__"]);
  assert.equal(empty.proxySwitcher.value, "");
  assert.equal(empty.proxySwitcher.selectedIndex, 0);
});

test("Header refresh selector persists changes and restarts polling only after saving", async () => {
  const harness = createHeaderHarness({ profiles: [profileA], activeId: "a" });
  harness.refreshInterval.value = "60";
  await harness.refreshInterval.dispatch("change");

  assert.deepEqual(harness.events, ["save:60", "stop", "start"]);
  assert.equal(harness.profiles[0].refreshInterval, 60);
  assert.equal(harness.toasts.at(-1).message, "刷新间隔已更新为 60 秒");
});

test("Header refresh selector never restarts polling after a reconnect failure", async () => {
  const harness = createHeaderHarness({
    profiles: [profileA],
    activeId: "a",
    polling: false,
  });
  harness.refreshInterval.value = "60";
  await harness.refreshInterval.dispatch("change");

  assert.deepEqual(harness.events, ["save:60", "stop"]);
  assert.equal(harness.profiles[0].refreshInterval, 60);
  assert.equal(harness.refreshInterval.value, "60");
  assert.equal(harness.toasts.at(-1).message, "刷新间隔已更新为 60 秒");
});

test("Header refresh selector does not activate same-ID imported credentials", async () => {
  const imported = {
    ...profileA,
    name: "Imported Proxy A",
    apiUrl: "https://imported.example",
    apiToken: "imported-token",
  };
  const harness = createHeaderHarness({
    profiles: [imported],
    activeId: "a",
    liveConfig: profileA,
  });
  harness.refreshInterval.value = "60";
  await harness.refreshInterval.dispatch("change");

  assert.equal(harness.saveCalls.length, 1);
  assert.equal(harness.saveCalls[0].options?.activate, false);
  assert.equal(harness.saveCalls[0].options?.updateLiveRefreshInterval, true);
  assert.equal(harness.getLiveConfig().apiUrl, profileA.apiUrl);
  assert.equal(harness.getLiveConfig().apiToken, profileA.apiToken);
  assert.equal(harness.getLiveConfig().refreshInterval, 60);
  assert.equal(harness.profiles[0].apiUrl, imported.apiUrl);
  assert.equal(harness.profiles[0].apiToken, imported.apiToken);
  assert.equal(harness.profiles[0].refreshInterval, 60);
});

test("Header refresh selector displays and updates the live interval after a same-ID import", async () => {
  const imported = { ...profileA, refreshInterval: 30 };
  const harness = createHeaderHarness({
    profiles: [imported],
    activeId: "a",
    liveConfig: { ...profileA, refreshInterval: 10 },
  });

  assert.equal(harness.refreshInterval.value, "10", "the selector must reflect actual polling");
  harness.refreshInterval.value = "30";
  await harness.refreshInterval.dispatch("change");

  assert.deepEqual(harness.events, ["save:30", "stop", "start"]);
  assert.equal(harness.getLiveConfig().refreshInterval, 30);
  assert.equal(harness.refreshInterval.value, "30");
});

test("Header refresh selector restores saved state when persistence fails", async () => {
  const harness = createHeaderHarness({
    profiles: [profileA],
    activeId: "a",
    saveProfile: () => null,
  });
  harness.refreshInterval.value = "60";
  await harness.refreshInterval.dispatch("change");

  assert.deepEqual(harness.events, ["save:60"]);
  assert.equal(harness.refreshInterval.value, "10");
  assert.equal(harness.profiles[0].refreshInterval, 10);
  assert.equal(harness.toasts.at(-1).type, "error");
});

test("Header refresh selector represents a custom saved interval", () => {
  const harness = createHeaderHarness({
    profiles: [{ ...profileA, refreshInterval: 17 }],
    activeId: "a",
  });
  assert.equal(harness.refreshInterval.value, "17");
  assert.equal(harness.refreshInterval.options.at(-1).dataset.custom, "true");
});

test("reconnect stops old polling before requests and reports network failure state", async () => {
  const harness = createReconnectHarness(new Error("network offline"));
  await harness.reconnectProfile(profileB, {});

  const firstStop = harness.events.indexOf("stop");
  const request = harness.events.indexOf("request");
  assert.ok(firstStop >= 0 && firstStop < request, "polling must stop before new credentials are used");
  assert.equal(harness.events.filter(event => event === "stop").length, 2);
  assert.equal(harness.events.includes("start"), false);
  assert.deepEqual(harness.disconnects, [{ clearWriteAccess: false }]);
  assert.equal(harness.events.includes("clear-config"), false);
  assert.deepEqual(harness.forms, [{
    apiUrl: profileB.apiUrl,
    apiToken: profileB.apiToken,
    remember: profileB.remember,
  }]);
  const failure = harness.toasts.at(-1);
  assert.equal(failure.type, "error");
  assert.match(failure.message, /Proxy B/);
  assert.match(failure.message, /network offline/);
  assert.match(failure.message, /请检查配置后重试/);
});

test("reconnect authentication failure clears credentials after stopping polling", async () => {
  const error = Object.assign(new Error("unauthorized"), { status: 401 });
  const harness = createReconnectHarness(error);
  await harness.reconnectProfile(profileB);

  assert.equal(harness.events.filter(event => event === "stop").length, 2);
  assert.ok(harness.events.lastIndexOf("stop") < harness.events.indexOf("clear-config"));
  assert.deepEqual(harness.disconnects, [{ clearWriteAccess: true }]);
  assert.equal(harness.events.includes("start"), false);
  assert.equal(harness.forms.length, 1);
  assert.match(harness.toasts.at(-1).message, /Proxy B.*认证失败/);
});

test("successful reconnect closes an optional overlay and restarts polling", async () => {
  const harness = createReconnectHarness();
  await harness.reconnectProfile(profileB, {});

  assert.ok(harness.events.indexOf("stop") < harness.events.indexOf("close"));
  assert.ok(harness.events.indexOf("close") < harness.events.indexOf("request"));
  assert.equal(harness.events.at(-1), "start");
  assert.equal(harness.forms.length, 0);
  assert.equal(harness.disconnects.length, 0);
  assert.equal(harness.toasts.at(-1).message, "已切换到 Proxy B");
});

test("stale reconnect success cannot overwrite a newer profile dashboard", async () => {
  const harness = createOverlappingReconnectHarness();
  harness.summaries[1].resolve({ worker_id: "current-proxy" });
  await harness.current;
  harness.summaries[0].resolve({ worker_id: "stale-proxy" });
  await harness.stale;

  assert.deepEqual(
    harness.events.filter(event => event.startsWith("render:")),
    ["render:current-proxy"],
  );
  assert.equal(harness.events.filter(event => event === "start").length, 1);
  assert.equal(harness.forms.length, 0);
  assert.equal(harness.toasts.at(-1).message, "已切换到 Proxy A");
});

test("stale reconnect authentication failure cannot clear a newer live connection", async () => {
  const harness = createOverlappingReconnectHarness();
  harness.summaries[1].resolve({ worker_id: "current-proxy" });
  await harness.current;
  harness.summaries[0].reject(Object.assign(new Error("stale unauthorized"), { status: 401 }));
  await harness.stale;

  assert.equal(harness.events.includes("clear-config"), false);
  assert.equal(harness.forms.length, 0);
  assert.equal(harness.disconnects.length, 0);
  assert.deepEqual(
    harness.events.filter(event => event.startsWith("render:")),
    ["render:current-proxy"],
  );
  assert.equal(harness.events.filter(event => event === "start").length, 1);
  assert.equal(harness.toasts.at(-1).message, "已切换到 Proxy A");
});

test("stale reconnect probe cannot restart polling or overwrite newer success state", async () => {
  const events = [];
  const toasts = [];
  const forms = [];
  const disconnects = [];
  const summaries = [deferred(), deferred()];
  const probes = [deferred(), deferred()];
  const probeStarted = [deferred(), deferred()];
  const staleRendered = deferred();
  let requestIndex = 0;
  let probeIndex = 0;
  const request = () => {
    events.push("request");
    return summaries[requestIndex++].promise;
  };
  const probeWriteAccess = () => {
    const index = probeIndex++;
    events.push("probe");
    probeStarted[index].resolve();
    return probes[index].promise;
  };
  const renderDashboard = data => {
    events.push(`render:${data.worker_id}`);
    if (data.worker_id === "stale-proxy") staleRendered.resolve();
  };
  const reconnectProfile = loadReconnect({
    request, events, toasts, forms, disconnects, probeWriteAccess, renderDashboard,
  });

  const stale = reconnectProfile(profileB);
  summaries[0].resolve({ worker_id: "stale-proxy" });
  await staleRendered.promise;
  const current = reconnectProfile(profileA);
  summaries[1].resolve({ worker_id: "current-proxy" });
  await probeStarted[1].promise;
  probes[1].resolve("restricted");
  await current;
  probes[0].resolve("unrestricted");
  await stale;

  assert.deepEqual(
    events.filter(event => event.startsWith("render:")),
    ["render:stale-proxy", "render:current-proxy"],
  );
  assert.equal(events.filter(event => event === "probe-result").length, 1);
  assert.equal(events.filter(event => event === "start").length, 1);
  assert.equal(toasts.at(-1).message, "已切换到 Proxy A");
});

test("explicit logout invalidates a pending reconnect", async () => {
  const events = [];
  const toasts = [];
  const forms = [];
  const disconnects = [];
  const summary = deferred();
  const probe = deferred();
  let logoutHandler;
  const logoutStart = mainSource.indexOf('document.getElementById("logoutBtn").addEventListener("click", () => {');
  const logoutEnd = mainSource.indexOf("\n  const saveAlertSettingsButton", logoutStart);
  assert.ok(logoutStart >= 0 && logoutEnd > logoutStart, "logout handler must be extractable");

  const context = loadReconnect({
    request: () => summary.promise,
    probeWriteAccess: () => probe.promise,
    events, toasts, forms, disconnects,
    extraSource: mainSource.slice(logoutStart, logoutEnd),
    extraContext: {
      overlay: {},
      document: {
        getElementById(id) {
          assert.equal(id, "logoutBtn");
          return {
            addEventListener(type, handler) {
              assert.equal(type, "click");
              logoutHandler = handler;
            },
          };
        },
      },
      closeModePicker: () => { events.push("close-mode-picker"); },
      clearConfigWithWarning: () => { events.push("clear-config"); return true; },
    },
    returnContext: true,
  });

  const pending = context.reconnectProfile(profileB);
  assert.equal(typeof logoutHandler, "function");
  logoutHandler();
  summary.resolve({ worker_id: "stale-after-logout" });
  probe.resolve("unrestricted");
  await pending;

  assert.deepEqual(events.filter(event => event.startsWith("render:")), []);
  assert.equal(events.includes("probe-result"), false);
  assert.equal(events.includes("start"), false);
  assert.equal(forms.length, 1);
  assert.deepEqual(disconnects, [{ clearWriteAccess: true }]);
  assert.equal(toasts.at(-1).message, "已登出当前连接；已保存的 Proxy 配置及其记住的凭据仍保留");
});

test("accepted manual connection invalidates a pending reconnect", async () => {
  const events = [];
  const toasts = [];
  const forms = [];
  const disconnects = [];
  const summaries = [deferred(), deferred()];
  const probes = [deferred(), deferred()];
  let requestIndex = 0;
  let probeIndex = 0;
  const inputs = {
    apiUrlInput: { value: "https://manual.example/1/summary" },
    apiTokenInput: { value: "manual-token" },
    rememberMe: { checked: true },
    connectBtn: { disabled: false, textContent: "连接" },
  };
  const connectStart = mainSource.indexOf("async function handleConnect() {");
  const connectEnd = mainSource.indexOf("\n/**", connectStart);
  assert.ok(connectStart >= 0 && connectEnd > connectStart, "manual connect handler must be extractable");

  const context = loadReconnect({
    request: () => summaries[requestIndex++].promise,
    probeWriteAccess: () => probes[probeIndex++].promise,
    events, toasts, forms, disconnects,
    extraSource: mainSource.slice(connectStart, connectEnd),
    extraContext: {
      connectPending: false,
      els: { dashboard: {}, statusBadge: {} },
      document: { getElementById: id => inputs[id] || null },
      getApiUrlValidationError: () => null,
      showApiUrlValidationError: () => {},
      getActiveProfile: () => null,
      loadProfiles: () => [],
      saveProfile: profile => ({ ...profile, id: "manual" }),
      storageFailureMessage: message => message,
    },
    returnContext: true,
  });

  const stale = context.reconnectProfile(profileB);
  const current = context.handleConnect();
  summaries[1].resolve({ worker_id: "manual-proxy" });
  probes[1].resolve("restricted");
  await current;
  summaries[0].resolve({ worker_id: "stale-proxy" });
  probes[0].resolve("unrestricted");
  await stale;

  assert.deepEqual(
    events.filter(event => event.startsWith("render:")),
    ["render:manual-proxy"],
  );
  assert.equal(events.filter(event => event === "start").length, 1);
  assert.equal(events.includes("probe-result"), true);
  assert.equal(toasts.at(-1).message, "连接成功");
  assert.equal(toasts.some(toast => toast.message === "已切换到 Proxy B"), false);
});

for (const stage of ["summary", "probe"]) {
  test(`logout makes a pending manual ${stage} completion inert`, async () => {
    const events = [];
    const toasts = [];
    const forms = [];
    const disconnects = [];
    const summary = deferred();
    const probe = deferred();
    const rendered = deferred();
    let logoutHandler;
    const inputs = {
      apiUrlInput: { value: "https://manual.example/1/summary" },
      apiTokenInput: { value: "manual-token" },
      rememberMe: { checked: true },
      connectBtn: { disabled: false, textContent: "连接" },
      logoutBtn: {
        addEventListener(type, handler) {
          assert.equal(type, "click");
          logoutHandler = handler;
        },
      },
    };
    const connectStart = mainSource.indexOf("async function handleConnect() {");
    const connectEnd = mainSource.indexOf("\n/**", connectStart);
    const logoutStart = mainSource.indexOf('document.getElementById("logoutBtn").addEventListener("click", () => {');
    const logoutEnd = mainSource.indexOf("\n  const saveAlertSettingsButton", logoutStart);
    assert.ok(connectStart >= 0 && connectEnd > connectStart, "manual connect handler must be extractable");
    assert.ok(logoutStart >= 0 && logoutEnd > logoutStart, "logout handler must be extractable");

    const context = loadReconnect({
      request: () => summary.promise,
      probeWriteAccess: () => probe.promise,
      events, toasts, forms, disconnects,
      renderDashboard: data => {
        events.push(`render:${data.worker_id}`);
        rendered.resolve();
      },
      extraSource: `${mainSource.slice(connectStart, connectEnd)}\n${mainSource.slice(logoutStart, logoutEnd)}`,
      extraContext: {
        overlay: {},
        connectPending: false,
        els: { dashboard: {}, statusBadge: {} },
        document: { getElementById: id => inputs[id] || null },
        getApiUrlValidationError: () => null,
        showApiUrlValidationError: () => {},
        getActiveProfile: () => null,
        loadProfiles: () => [],
        saveProfile: profile => ({ ...profile, id: "manual" }),
        storageFailureMessage: message => message,
        closeModePicker: () => { events.push("close-mode-picker"); },
        clearConfigWithWarning: () => { events.push("clear-config"); return true; },
      },
      returnContext: true,
    });

    const pending = context.handleConnect();
    if (stage === "probe") {
      summary.resolve({ worker_id: "manual-before-logout" });
      await rendered.promise;
    }
    assert.equal(typeof logoutHandler, "function");
    logoutHandler();
    const eventCountAfterLogout = events.length;
    if (stage === "summary") summary.resolve({ worker_id: "stale-after-logout" });
    probe.resolve("unrestricted");
    await pending;

    assert.deepEqual(events.slice(eventCountAfterLogout), []);
    assert.equal(forms.length, 1);
    assert.deepEqual(disconnects, [{ clearWriteAccess: true }]);
    assert.equal(toasts.at(-1).message, "已登出当前连接；已保存的 Proxy 配置及其记住的凭据仍保留");
  });
}

test("stale manual authentication failure cannot clear a newer reconnect", async () => {
  const events = [];
  const toasts = [];
  const forms = [];
  const disconnects = [];
  const summaries = [deferred(), deferred()];
  const probes = [deferred(), deferred()];
  let requestIndex = 0;
  let probeIndex = 0;
  const inputs = {
    apiUrlInput: { value: "https://manual.example/1/summary" },
    apiTokenInput: { value: "manual-token" },
    rememberMe: { checked: true },
    connectBtn: { disabled: false, textContent: "连接" },
  };
  const connectStart = mainSource.indexOf("async function handleConnect() {");
  const connectEnd = mainSource.indexOf("\n/**", connectStart);
  assert.ok(connectStart >= 0 && connectEnd > connectStart, "manual connect handler must be extractable");

  const context = loadReconnect({
    request: () => summaries[requestIndex++].promise,
    probeWriteAccess: () => probes[probeIndex++].promise,
    events, toasts, forms, disconnects,
    extraSource: mainSource.slice(connectStart, connectEnd),
    extraContext: {
      connectPending: false,
      els: { dashboard: {}, statusBadge: {} },
      document: { getElementById: id => inputs[id] || null },
      getApiUrlValidationError: () => null,
      showApiUrlValidationError: () => {},
      getActiveProfile: () => null,
      loadProfiles: () => [],
      saveProfile: profile => ({ ...profile, id: "manual" }),
      storageFailureMessage: message => message,
    },
    returnContext: true,
  });

  const stale = context.handleConnect();
  const current = context.reconnectProfile(profileB);
  summaries[1].resolve({ worker_id: "new-reconnect" });
  probes[1].resolve("restricted");
  await current;
  summaries[0].reject(Object.assign(new Error("stale manual unauthorized"), { status: 401 }));
  probes[0].resolve("unrestricted");
  await stale;

  assert.equal(events.includes("clear-config"), false);
  assert.equal(forms.length, 0);
  assert.deepEqual(disconnects, []);
  assert.deepEqual(
    events.filter(event => event.startsWith("render:")),
    ["render:new-reconnect"],
  );
  assert.equal(events.filter(event => event === "start").length, 1);
  assert.equal(toasts.at(-1).message, "已切换到 Proxy B");
});

test("authentication-driven disconnect invalidates a pending reconnect", async () => {
  const events = [];
  const toasts = [];
  const forms = [];
  const disconnects = [];
  const summary = deferred();
  const probe = deferred();
  const authenticationError = Object.assign(new Error("expired"), { status: 401 });
  const fetchStart = mainSource.indexOf("async function fetchAndRender() {");
  const fetchEnd = mainSource.indexOf("\nfunction startAutoRefresh()", fetchStart);
  assert.ok(fetchStart >= 0 && fetchEnd > fetchStart, "refresh handler must be extractable");

  const context = loadReconnect({
    request: (path, options = {}) => options.signal
      ? Promise.reject(authenticationError)
      : summary.promise,
    probeWriteAccess: () => probe.promise,
    events, toasts, forms, disconnects,
    extraSource: mainSource.slice(fetchStart, fetchEnd),
    extraContext: {
      AbortController,
      fetchAbortController: null,
      processLocalAlerts: () => {},
      saveOfflineSnapshot: () => {},
      loadActiveProfileId: () => profileB.id,
      loadOfflineSnapshot: () => null,
    },
    returnContext: true,
  });

  const pending = context.reconnectProfile(profileB);
  const refresh = await context.fetchAndRender();
  assert.equal(refresh.status, "failed");
  assert.equal(refresh.notified, true);
  summary.resolve({ worker_id: "stale-after-expiry" });
  probe.resolve("unrestricted");
  await pending;

  assert.deepEqual(events.filter(event => event.startsWith("render:")), []);
  assert.equal(events.includes("probe-result"), false);
  assert.equal(events.includes("start"), false);
  assert.equal(forms.length, 1);
  assert.deepEqual(disconnects, [{ clearWriteAccess: true }]);
  assert.equal(toasts.at(-1).message, "会话过期，请重新登录");
});

test("deleting the active profile invalidates its pending reconnect", async () => {
  const events = [];
  const toasts = [];
  const forms = [];
  const disconnects = [];
  const summary = deferred();
  const probe = deferred();
  let deleteHandler;
  const deleteButton = {
    dataset: { profileId: profileB.id },
    addEventListener(type, handler) {
      assert.equal(type, "click");
      deleteHandler = handler;
    },
  };
  const deleteStart = mainSource.indexOf('overlay.querySelectorAll(\'[data-action="delete-profile"]\')');
  const deleteEnd = mainSource.indexOf('\n  document.getElementById("logoutBtn")', deleteStart);
  assert.ok(deleteStart >= 0 && deleteEnd > deleteStart, "profile deletion handler must be extractable");

  const context = loadReconnect({
    request: () => summary.promise,
    probeWriteAccess: () => probe.promise,
    events, toasts, forms, disconnects,
    extraSource: mainSource.slice(deleteStart, deleteEnd),
    extraContext: {
      overlay: {
        querySelectorAll(selector) {
          assert.equal(selector, '[data-action="delete-profile"]');
          return [deleteButton];
        },
      },
      loadProfiles: () => [profileA, profileB],
      confirm: () => true,
      translateUiText: text => text,
      loadActiveProfileId: () => profileB.id,
      deleteProfile: id => { events.push(`delete:${id}`); return true; },
      getActiveProfile: () => profileA,
      setActiveProfile: id => { events.push(`activate:${id}`); return profileA; },
      replaceSettingsModal: () => { events.push("replace-settings"); },
      storageFailureMessage: message => message,
    },
    returnContext: true,
  });

  const pending = context.reconnectProfile(profileB);
  deleteHandler();
  summary.resolve({ worker_id: "stale-deleted-profile" });
  probe.resolve("unrestricted");
  await pending;

  assert.deepEqual(events.filter(event => event.startsWith("render:")), []);
  assert.equal(events.includes("probe-result"), false);
  assert.equal(events.includes("start"), false);
  assert.equal(toasts.at(-1).message, "已删除 Proxy B");
});

test("importing over the active profile invalidates its pending reconnect", async () => {
  const events = [];
  const toasts = [];
  const forms = [];
  const disconnects = [];
  const summary = deferred();
  const probe = deferred();
  let importHandler;
  const profileImportFile = {
    files: [{ size: 100, text: async () => "{}" }],
    value: "chosen",
    addEventListener(type, handler) {
      assert.equal(type, "change");
      importHandler = handler;
    },
  };
  const importStart = mainSource.indexOf('profileImportFile.addEventListener("change", async () => {');
  const importEnd = mainSource.indexOf("\n  const backgroundInput", importStart);
  assert.ok(importStart >= 0 && importEnd > importStart, "profile import handler must be extractable");

  const context = loadReconnect({
    request: () => summary.promise,
    probeWriteAccess: () => probe.promise,
    events, toasts, forms, disconnects,
    extraSource: mainSource.slice(importStart, importEnd),
    extraContext: {
      overlay: {},
      profileImportFile,
      parseProfilesImportJson: () => ({ profiles: [profileB] }),
      confirm: () => true,
      translateUiText: text => text,
      importProfiles: () => ({ added: 0, updated: 1, total: 2 }),
      loadActiveProfileId: () => profileB.id,
      replaceSettingsModal: () => { events.push("replace-settings"); },
    },
    returnContext: true,
  });

  const pending = context.reconnectProfile(profileB);
  await importHandler();
  summary.resolve({ worker_id: "stale-pre-import-profile" });
  probe.resolve("unrestricted");
  await pending;

  assert.deepEqual(events.filter(event => event.startsWith("render:")), []);
  assert.equal(events.includes("probe-result"), false);
  assert.equal(events.includes("start"), false);
  assert.match(toasts.at(-1).message, /^导入完成：新增 0 个，更新 1 个。/);
});

test("compact header selectors have responsive focusable styling", () => {
  const css = read("styles.css");

  assert.match(css, /\.input-field-sm\s*\{[^}]*min-height:\s*30px/s);
  assert.match(css, /\.input-field-sm:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--accent-copper\)/s);
  assert.match(css, /@media \(max-width: 768px\)[\s\S]*?\.header-actions \.input-field-sm\s*\{[^}]*width:\s*100%/s);
});
