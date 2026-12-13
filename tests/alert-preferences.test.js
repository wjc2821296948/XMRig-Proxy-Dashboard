import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  alertCooldownSeconds,
  loadAlertSettings,
  readAlertSettingsInputs,
  readOptionalThresholdInput,
  saveAlertSettings,
} from "../src/alert-preferences.js";
import { DEFAULT_ALERT_COOLDOWN_MS } from "../src/alert-rules.js";

class MemoryStorage {
  #items = new Map();
  getItem(key) { return this.#items.get(key) ?? null; }
  setItem(key, value) { this.#items.set(String(key), String(value)); }
}

let storage;
beforeEach(() => { storage = new MemoryStorage(); });

test("optional threshold input distinguishes invalid browser input from an intentionally blank field", () => {
  assert.equal(readOptionalThresholdInput({ value: "", validity: { badInput: false } }), null);
  assert.ok(Number.isNaN(readOptionalThresholdInput({ value: "", validity: { badInput: true } })));
  assert.equal(readOptionalThresholdInput({ value: " 12.5 ", validity: { badInput: false } }), 12.5);
  assert.ok(Number.isNaN(readOptionalThresholdInput({ value: "-1", validity: { badInput: false } })));
  assert.ok(Number.isNaN(readOptionalThresholdInput({ value: "1e999", validity: { badInput: false } })));
});

function formInputs({ hashrate = "", miners = "", rejected = "", cooldown = "0" } = {}) {
  return {
    minimumHashrateKhS: { value: hashrate, validity: { badInput: false } },
    minimumMiners: { value: miners, validity: { badInput: false } },
    maximumRejectedSharePercent: { value: rejected, validity: { badInput: false } },
    cooldown: { value: cooldown, validity: { badInput: false } },
  };
}

test("current alert form values are parsed for preview without reading or changing saved preferences", () => {
  saveAlertSettings({
    minimumHashrateKhS: 10,
    minimumMiners: 1,
    maximumRejectedSharePercent: 2,
    cooldownMs: 300000,
  }, storage);
  const persistedBefore = storage.getItem("xmrig_proxy_alert_settings");

  const result = readAlertSettingsInputs(formInputs({ hashrate: " 75.5 ", miners: "4", rejected: "12.5", cooldown: "0" }));
  assert.deepEqual(result, {
    preferences: {
      minimumHashrateKhS: 75.5,
      minimumMiners: 4,
      maximumRejectedSharePercent: 12.5,
      cooldownMs: 0,
    },
    error: null,
  });
  assert.equal(storage.getItem("xmrig_proxy_alert_settings"), persistedBefore);
  assert.equal(loadAlertSettings(storage).minimumHashrateKhS, 10);
});

test("alert form validation accepts disabled rules and strict threshold/cooldown boundaries", () => {
  assert.deepEqual(readAlertSettingsInputs(formInputs()).preferences, {
    minimumHashrateKhS: null,
    minimumMiners: null,
    maximumRejectedSharePercent: null,
    cooldownMs: 0,
  });
  assert.deepEqual(readAlertSettingsInputs(formInputs({
    hashrate: "0",
    miners: "0",
    rejected: "100",
    cooldown: "86400",
  })).preferences, {
    minimumHashrateKhS: 0,
    minimumMiners: 0,
    maximumRejectedSharePercent: 100,
    cooldownMs: 86400000,
  });
});

test("invalid alert form values return the input to focus and the existing validation message", () => {
  const cases = [
    [{ hashrate: "-1" }, "minimumHashrateKhS", "请输入有效的最低算力，且不能小于 0"],
    [{ miners: "1.5" }, "minimumMiners", "最低矿工数必须是非负整数"],
    [{ rejected: "100.1" }, "maximumRejectedSharePercent", "拒绝份额比例必须在 0 到 100 之间"],
    [{ cooldown: "" }, "cooldown", "请输入冷却时间；0 表示不等待"],
    [{ cooldown: "1.5" }, "cooldown", "冷却时间必须是 0 到 86400 的整数秒"],
    [{ cooldown: "86401" }, "cooldown", "冷却时间必须是 0 到 86400 的整数秒"],
  ];

  for (const [overrides, field, message] of cases) {
    const inputs = formInputs(overrides);
    const result = readAlertSettingsInputs(inputs);
    assert.equal(result.preferences, null);
    assert.equal(result.error.input, inputs[field]);
    assert.equal(result.error.message, message);
  }

  const inputs = formInputs();
  inputs.minimumHashrateKhS.validity.badInput = true;
  assert.equal(readAlertSettingsInputs(inputs).error.input, inputs.minimumHashrateKhS);
});

test("alert preferences default to disabled rules and the standard cooldown", () => {
  assert.deepEqual(loadAlertSettings(storage), {
    minimumHashrateKhS: null,
    minimumMiners: null,
    maximumRejectedSharePercent: null,
    cooldownMs: DEFAULT_ALERT_COOLDOWN_MS,
    notificationsEnabled: false,
  });
});

test("alert preferences persist only normalized threshold and cooldown fields", () => {
  assert.equal(saveAlertSettings({
    minimumHashrateKhS: 12.5,
    minimumMiners: 2,
    maximumRejectedSharePercent: 3,
    cooldownMs: 45000,
    notificationsEnabled: true,
    apiUrl: "https://private.example",
    apiToken: "must-not-persist",
  }, storage), true);

  assert.deepEqual(loadAlertSettings(storage), {
    minimumHashrateKhS: 12.5,
    minimumMiners: 2,
    maximumRejectedSharePercent: 3,
    cooldownMs: 45000,
    notificationsEnabled: true,
  });
  const serialized = storage.getItem("xmrig_proxy_alert_settings");
  assert.doesNotMatch(serialized, /private\.example|must-not-persist|apiUrl|apiToken/);
});

test("malformed stored preferences safely fall back to defaults", () => {
  storage.setItem("xmrig_proxy_alert_settings", "{broken json");
  assert.deepEqual(loadAlertSettings(storage), {
    minimumHashrateKhS: null,
    minimumMiners: null,
    maximumRejectedSharePercent: null,
    cooldownMs: DEFAULT_ALERT_COOLDOWN_MS,
    notificationsEnabled: false,
  });
});

test("cooldown seconds rendered into the settings input stay a whole number inside the documented range", () => {
  assert.equal(alertCooldownSeconds(DEFAULT_ALERT_COOLDOWN_MS), 300);
  assert.equal(alertCooldownSeconds(86400000), 86400);
  assert.equal(alertCooldownSeconds(45000), 45);
  assert.equal(alertCooldownSeconds(0), 0);
  // Round up so rendering the integer cannot shorten the configured minimum cooldown.
  assert.equal(alertCooldownSeconds(1234), 2);
  assert.equal(alertCooldownSeconds(1), 1);
  // A missing or malformed persisted value falls back to the documented
  // default instead of leaving the required cooldown field unrenderable.
  assert.equal(alertCooldownSeconds(undefined), 300);
  assert.equal(alertCooldownSeconds(null), 300);
  assert.equal(alertCooldownSeconds(Number.NaN), 300);
  assert.equal(alertCooldownSeconds(-1000), 300);
  assert.equal(alertCooldownSeconds("60000"), 300);
  assert.equal(alertCooldownSeconds(99999999999), 300);
});

test("storage failures return defaults or a failed save result", () => {
  const blockedStorage = {
    getItem() { throw new Error("blocked"); },
    setItem() { throw new Error("quota exceeded"); },
  };
  assert.equal(loadAlertSettings(blockedStorage).cooldownMs, DEFAULT_ALERT_COOLDOWN_MS);
  assert.equal(saveAlertSettings({ minimumMiners: 1 }, blockedStorage), false);
  assert.equal(saveAlertSettings({ minimumMiners: 1 }, null), false);
});
