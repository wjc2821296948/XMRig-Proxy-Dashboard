/**
 * Local alert evaluation primitives.
 *
 * These functions are deliberately side-effect-free: they never request
 * browser-notification permission, touch storage, or log the input payload.
 */
export const DEFAULT_ALERT_COOLDOWN_MS = 5 * 60 * 1000;
const MAX_ALERT_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const ALERT_IDS = new Set(["low-hashrate", "low-miners", "high-rejection-rate"]);

function nonNegativeFinite(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function optionalThreshold(value) {
  if (value === null || value === undefined || value === "") return null;
  return nonNegativeFinite(value);
}

export function normalizeAlertConfig(input = {}) {
  const config = input && typeof input === "object" ? input : {};
  const minimumHashrateKhS = optionalThreshold(config.minimumHashrateKhS);
  const minimumMinersRaw = optionalThreshold(config.minimumMiners);
  const maximumRejectedSharePercentRaw = optionalThreshold(config.maximumRejectedSharePercent);
  const cooldownRaw = nonNegativeFinite(config.cooldownMs);

  return {
    // null disables a rule; do not invent operator-specific mining thresholds.
    minimumHashrateKhS,
    minimumMiners: minimumMinersRaw !== null && Number.isInteger(minimumMinersRaw)
      ? minimumMinersRaw
      : null,
    maximumRejectedSharePercent: maximumRejectedSharePercentRaw !== null
      && maximumRejectedSharePercentRaw <= 100
      ? maximumRejectedSharePercentRaw
      : null,
    cooldownMs: cooldownRaw !== null && cooldownRaw <= MAX_ALERT_COOLDOWN_MS
      ? Math.floor(cooldownRaw)
      : DEFAULT_ALERT_COOLDOWN_MS,
  };
}

export function evaluateAlertConditions(data, inputConfig = {}) {
  const config = normalizeAlertConfig(inputConfig);
  const alerts = [];
  const hashrate = Array.isArray(data?.hashrate?.total)
    ? nonNegativeFinite(data.hashrate.total[0])
    : null;

  if (config.minimumHashrateKhS !== null
      && hashrate !== null
      && hashrate < config.minimumHashrateKhS) {
    alerts.push({
      id: "low-hashrate",
      severity: "warning",
      metric: "hashrate",
      value: hashrate,
      threshold: config.minimumHashrateKhS,
      message: "Hashrate is below the configured threshold.",
    });
  }

  const miners = nonNegativeFinite(data?.miners?.now);
  if (config.minimumMiners !== null && miners !== null && miners < config.minimumMiners) {
    alerts.push({
      id: "low-miners",
      severity: "warning",
      metric: "miners",
      value: miners,
      threshold: config.minimumMiners,
      message: "Active miner count is below the configured threshold.",
    });
  }

  const accepted = nonNegativeFinite(data?.results?.accepted);
  const rejected = nonNegativeFinite(data?.results?.rejected);
  if (config.maximumRejectedSharePercent !== null
      && accepted !== null
      && rejected !== null
      && accepted + rejected > 0) {
    const rejectedSharePercent = rejected / (accepted + rejected) * 100;
    if (rejectedSharePercent > config.maximumRejectedSharePercent) {
      alerts.push({
        id: "high-rejection-rate",
        severity: "warning",
        metric: "rejectedSharePercent",
        value: rejectedSharePercent,
        threshold: config.maximumRejectedSharePercent,
        message: "Rejected-share ratio is above the configured threshold.",
      });
    }
  }

  return alerts;
}

/**
 * Preview alert-rule transitions without mutating state or sending notifications.
 *
 * @param {Object} data summary data from /1/summary
 * @param {Object} preferences normalized or unnormalized alert preferences
 * @param {Object} previousState current alert transition state; never modified
 * @param {number} now timestamp used for deterministic cooldown evaluation
 * @returns {{wouldTrigger: boolean, reasons: string[], cooldownRemaining: number}}
 *   Notification eligibility, human-readable rule comparisons, and the longest
 *   remaining cooldown among active breaches that are currently suppressed.
 */
export function testAlertRules(data, preferences = {}, previousState = {}, now = Date.now()) {
  const config = normalizeAlertConfig(preferences);
  const timestamp = nonNegativeFinite(now) ?? Date.now();
  const result = transitionAlertState(data, config, previousState, timestamp);
  const currentAlerts = evaluateAlertConditions(data, config);
  const currentAlertIds = new Set(currentAlerts.map(alert => alert.id));
  const notificationIds = new Set(result.notifications.map(alert => alert.id));
  const reasons = [];

  const hashrate = Array.isArray(data?.hashrate?.total)
    ? nonNegativeFinite(data.hashrate.total[0])
    : null;
  if (config.minimumHashrateKhS !== null && hashrate !== null) {
    const breached = currentAlertIds.has("low-hashrate");
    const verb = notificationIds.has("low-hashrate") ? "将触发" : "不会触发";
    reasons.push(
      `算力 ${hashrate.toLocaleString()} KH/s ${breached ? "<" : "≥"} 阈值 ${config.minimumHashrateKhS} KH/s（${verb}）`,
    );
  }

  const miners = nonNegativeFinite(data?.miners?.now);
  if (config.minimumMiners !== null && miners !== null) {
    const breached = currentAlertIds.has("low-miners");
    const verb = notificationIds.has("low-miners") ? "将触发" : "不会触发";
    reasons.push(
      `活跃矿工 ${miners} ${breached ? "<" : "≥"} 阈值 ${config.minimumMiners}（${verb}）`,
    );
  }

  const accepted = nonNegativeFinite(data?.results?.accepted);
  const rejected = nonNegativeFinite(data?.results?.rejected);
  if (config.maximumRejectedSharePercent !== null
      && accepted !== null
      && rejected !== null
      && accepted + rejected > 0) {
    const rejectedSharePercent = rejected / (accepted + rejected) * 100;
    const breached = currentAlertIds.has("high-rejection-rate");
    const verb = notificationIds.has("high-rejection-rate") ? "将触发" : "不会触发";
    reasons.push(
      `拒绝率 ${rejectedSharePercent.toFixed(1)}% ${breached ? ">" : "≤"} 阈值 ${config.maximumRejectedSharePercent}%（${verb}）`,
    );
  }

  // A notification emitted by this preview has no prior cooldown. Only use
  // timestamps from the supplied state for active, currently suppressed rules.
  let cooldownRemaining = 0;
  for (const alert of currentAlerts) {
    if (notificationIds.has(alert.id)) continue;
    const lastNotifiedAt = nonNegativeFinite(previousState?.lastNotifiedAt?.[alert.id]);
    if (lastNotifiedAt === null) continue;
    const remaining = config.cooldownMs - (timestamp - lastNotifiedAt);
    if (remaining > cooldownRemaining) cooldownRemaining = remaining;
  }

  return {
    wouldTrigger: result.notifications.length > 0,
    reasons,
    cooldownRemaining,
  };
}

/**
 * Return transition-only notifications and an immutable state snapshot.
 * An alert that has already been notified is not emitted on every refresh.
 * Cooldown is measured from the last actual notification, not from recovery.
 * A breach suppressed during cooldown remains pending and is emitted once the
 * cooldown expires if the breach is still active.
 */
export function transitionAlertState(data, inputConfig = {}, previousState = {}, now = Date.now()) {
  const config = normalizeAlertConfig(inputConfig);
  const timestamp = nonNegativeFinite(now) ?? Date.now();
  const currentAlerts = evaluateAlertConditions(data, config);
  const activeIds = currentAlerts.map(alert => alert.id);
  const activeSet = new Set(activeIds);
  const previousActive = new Set(
    Array.isArray(previousState?.activeIds)
      ? previousState.activeIds.filter(id => ALERT_IDS.has(id))
      : [],
  );
  // Older snapshots did not distinguish active alerts that were actually
  // notified from alerts suppressed by cooldown. Treat their active IDs as
  // notified for backward compatibility; new snapshots track this explicitly.
  const previousNotifiedActive = new Set(
    Array.isArray(previousState?.notifiedActiveIds)
      ? previousState.notifiedActiveIds.filter(id => ALERT_IDS.has(id))
      : previousActive,
  );

  const lastNotifiedAt = {};
  const previousTimes = previousState?.lastNotifiedAt;
  if (previousTimes && typeof previousTimes === "object") {
    for (const id of ALERT_IDS) {
      const previousTime = nonNegativeFinite(previousTimes[id]);
      if (previousTime !== null) lastNotifiedAt[id] = previousTime;
    }
  }

  const notifications = currentAlerts.filter(alert => {
    if (previousNotifiedActive.has(alert.id)) return false;
    const previousTime = lastNotifiedAt[alert.id];
    return previousTime === undefined || timestamp - previousTime >= config.cooldownMs;
  });

  for (const alert of notifications) lastNotifiedAt[alert.id] = timestamp;

  const notifiedThisRound = new Set(notifications.map(alert => alert.id));
  const notifiedActiveIds = activeIds.filter(id =>
    previousNotifiedActive.has(id) || notifiedThisRound.has(id));
  const recoveredIds = [...previousActive].filter(id => !activeSet.has(id));
  return {
    activeIds,
    notifications,
    recoveredIds,
    nextState: { activeIds: [...activeIds], notifiedActiveIds, lastNotifiedAt },
  };
}
