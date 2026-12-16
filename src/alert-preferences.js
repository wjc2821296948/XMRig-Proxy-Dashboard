import { normalizeAlertConfig, testAlertRules } from "./alert-rules.js";

const ALERT_SETTINGS_KEY = "xmrig_proxy_alert_settings";

function normalizeAlertPreferences(input = {}) {
  const rules = normalizeAlertConfig(input);
  return { ...rules, notificationsEnabled: input?.notificationsEnabled === true };
}

/**
 * Parse an optional numeric threshold from a number input.
 * Browsers can sanitize an unparseable user entry to an empty value while
 * exposing the invalid state through validity.badInput. Keep that distinct
 * from an intentionally empty field, which means the threshold is disabled.
 */
export function readOptionalThresholdInput(input) {
  if (!input || input.validity?.badInput) return Number.NaN;
  const raw = String(input.value ?? "").trim();
  if (!raw) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : Number.NaN;
}

function resolveStorage(storageRef) {
  if (storageRef !== undefined) return storageRef;
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/**
 * Seconds value rendered into the settings modal's cooldown input.
 *
 * `loadAlertSettings()` normalizes persisted preferences, so a normally
 * saved entry always yields whole milliseconds. A manually edited or
 * partially written key can still hold a missing, non-numeric, negative,
 * or sub-second cooldown, and the input is declared `step="1"`, so it must
 * always show a whole number of seconds: a fractional value survives in the
 * DOM but fails `stepMismatch`, while a non-numeric one is sanitized to the
 * empty string of a required field. Either state blocks "保存告警设置" until
 * the operator guesses the previous value. Normalizing here reuses the
 * single `normalizeAlertConfig` implementation, which applies the documented
 * default cooldown and keeps the result inside its documented bound.
 *
 * @param {unknown} cooldownMs persisted cooldown in milliseconds
 * @returns {number} whole seconds inside the input's 0-86400 range
 */
export function alertCooldownSeconds(cooldownMs) {
  return Math.ceil(normalizeAlertConfig({ cooldownMs }).cooldownMs / 1000);
}

/** Load browser-local alert thresholds without ever reading connection credentials. */
export function loadAlertSettings(storageRef) {
  const storage = resolveStorage(storageRef);
  if (!storage) return normalizeAlertPreferences();
  try {
    const raw = storage.getItem(ALERT_SETTINGS_KEY);
    if (!raw) return normalizeAlertPreferences();
    return normalizeAlertPreferences(JSON.parse(raw));
  } catch {
    return normalizeAlertPreferences();
  }
}

/** Persist only normalized alert thresholds and cooldown; never Proxy connection data. */
export function saveAlertSettings(input, storageRef) {
  const storage = resolveStorage(storageRef);
  if (!storage || !input || typeof input !== "object") return false;
  try {
    const normalized = normalizeAlertPreferences(input);
    storage.setItem(ALERT_SETTINGS_KEY, JSON.stringify(normalized));
    return true;
  } catch {
    return false;
  }
}

/** Preview alert rules without modifying state or sending notifications. */
export { testAlertRules };
