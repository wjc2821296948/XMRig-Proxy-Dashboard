import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_ALERT_COOLDOWN_MS,
  evaluateAlertConditions,
  normalizeAlertConfig,
  testAlertRules,
  transitionAlertState,
} from "../src/alert-rules.js";

const payload = ({ hashrate = 100, miners = 3, accepted = 100, rejected = 0 } = {}) => ({
  hashrate: { total: [hashrate] },
  miners: { now: miners },
  results: { accepted, rejected },
});

test("alert rules are disabled until an operator supplies thresholds", () => {
  assert.deepEqual(evaluateAlertConditions(payload()), []);
  assert.deepEqual(normalizeAlertConfig({}), {
    minimumHashrateKhS: null,
    minimumMiners: null,
    maximumRejectedSharePercent: null,
    cooldownMs: DEFAULT_ALERT_COOLDOWN_MS,
  });
});

test("threshold comparisons use explicit strict boundaries", () => {
  const config = { minimumHashrateKhS: 100, minimumMiners: 3 };
  assert.deepEqual(evaluateAlertConditions(payload({ hashrate: 100, miners: 3 }), config), []);
  assert.deepEqual(
    evaluateAlertConditions(payload({ hashrate: 99.9, miners: 2 }), config).map(a => a.id),
    ["low-hashrate", "low-miners"],
  );
});

test("rejected share ratio only fires when valid counters exceed the configured percentage", () => {
  const config = { maximumRejectedSharePercent: 10 };
  assert.deepEqual(evaluateAlertConditions(payload({ accepted: 9, rejected: 1 }), config), []);
  assert.deepEqual(
    evaluateAlertConditions(payload({ accepted: 10, rejected: 1 }), config).map(a => a.id),
    [],
  );
  assert.deepEqual(
    evaluateAlertConditions(payload({ accepted: 7, rejected: 3 }), config).map(a => a.id),
    ["high-rejection-rate"],
  );
  assert.deepEqual(evaluateAlertConditions(payload({ accepted: 0, rejected: 0 }), config), []);
});

test("missing, negative, and non-finite metrics do not produce false alerts", () => {
  const config = {
    minimumHashrateKhS: 50,
    minimumMiners: 2,
    maximumRejectedSharePercent: 5,
  };
  assert.deepEqual(evaluateAlertConditions(payload({ hashrate: Number.NaN, miners: -1 }), config), []);
  assert.deepEqual(evaluateAlertConditions({ hashrate: { total: [] }, results: {} }, config), []);
  assert.equal(normalizeAlertConfig({
    minimumHashrateKhS: -1,
    minimumMiners: 1.5,
    maximumRejectedSharePercent: 101,
    cooldownMs: Infinity,
  }).minimumHashrateKhS, null);
});

test("messages contain only generic status text and numeric thresholds", () => {
  const alerts = evaluateAlertConditions({
    ...payload({ hashrate: 1 }),
    apiUrl: "https://sensitive.example",
    apiToken: "secret-token",
  }, { minimumHashrateKhS: 10 });
  assert.equal(alerts.length, 1);
  assert.doesNotMatch(JSON.stringify(alerts), /sensitive\.example|secret-token/);
});

test("notifications are transition-only and report recovery", () => {
  const config = { minimumHashrateKhS: 50, cooldownMs: 100 };
  const first = transitionAlertState(payload({ hashrate: 20 }), config, {}, 1000);
  assert.deepEqual(first.notifications.map(a => a.id), ["low-hashrate"]);

  const repeated = transitionAlertState(payload({ hashrate: 20 }), config, first.nextState, 1010);
  assert.deepEqual(repeated.notifications, []);

  const recovered = transitionAlertState(payload({ hashrate: 60 }), config, repeated.nextState, 1020);
  assert.deepEqual(recovered.recoveredIds, ["low-hashrate"]);
  assert.deepEqual(recovered.activeIds, []);
});

test("cooldown suppresses a quick re-trigger but permits a later new transition", () => {
  const config = { minimumHashrateKhS: 50, cooldownMs: 100 };
  const first = transitionAlertState(payload({ hashrate: 20 }), config, {}, 1000);
  const recovered = transitionAlertState(payload({ hashrate: 60 }), config, first.nextState, 1010);
  const suppressed = transitionAlertState(payload({ hashrate: 20 }), config, recovered.nextState, 1050);
  assert.deepEqual(suppressed.notifications, []);

  const recoveredAgain = transitionAlertState(payload({ hashrate: 60 }), config, suppressed.nextState, 1060);
  const allowed = transitionAlertState(payload({ hashrate: 20 }), config, recoveredAgain.nextState, 1110);
  assert.deepEqual(allowed.notifications.map(a => a.id), ["low-hashrate"]);
});


test("a cooldown-suppressed alert fires once when the same breach remains active past cooldown", () => {
  const config = { minimumHashrateKhS: 50, cooldownMs: 100 };
  const first = transitionAlertState(payload({ hashrate: 20 }), config, {}, 1000);
  assert.deepEqual(first.notifications.map(alert => alert.id), ["low-hashrate"]);

  const recovered = transitionAlertState(payload({ hashrate: 60 }), config, first.nextState, 1050);
  assert.deepEqual(recovered.recoveredIds, ["low-hashrate"]);

  const suppressed = transitionAlertState(payload({ hashrate: 20 }), config, recovered.nextState, 1060);
  assert.deepEqual(suppressed.notifications, []);
  assert.deepEqual(suppressed.nextState.notifiedActiveIds, []);

  const stillSuppressed = transitionAlertState(payload({ hashrate: 20 }), config, suppressed.nextState, 1099);
  assert.deepEqual(stillSuppressed.notifications, []);

  const released = transitionAlertState(payload({ hashrate: 20 }), config, stillSuppressed.nextState, 1100);
  assert.deepEqual(released.notifications.map(alert => alert.id), ["low-hashrate"]);
  assert.deepEqual(released.nextState.notifiedActiveIds, ["low-hashrate"]);

  const repeated = transitionAlertState(payload({ hashrate: 20 }), config, released.nextState, 1200);
  assert.deepEqual(repeated.notifications, []);
});

test("configuration normalization rejects invalid thresholds and bounds cooldown values", () => {
  assert.deepEqual(normalizeAlertConfig({
    minimumHashrateKhS: "10",
    minimumMiners: 1.5,
    maximumRejectedSharePercent: 100.01,
    cooldownMs: 24 * 60 * 60 * 1000 + 1,
  }), {
    minimumHashrateKhS: null,
    minimumMiners: null,
    maximumRejectedSharePercent: null,
    cooldownMs: DEFAULT_ALERT_COOLDOWN_MS,
  });

  assert.deepEqual(normalizeAlertConfig({
    minimumHashrateKhS: 0,
    minimumMiners: 0,
    maximumRejectedSharePercent: 100,
    cooldownMs: 1500.9,
  }), {
    minimumHashrateKhS: 0,
    minimumMiners: 0,
    maximumRejectedSharePercent: 100,
    cooldownMs: 1500,
  });
});

test("each metric is evaluated independently when another metric is missing or invalid", () => {
  const data = {
    hashrate: { total: [Number.NaN] },
    miners: { now: 0 },
    results: { accepted: 100, rejected: 5 },
  };
  const alerts = evaluateAlertConditions(data, {
    minimumHashrateKhS: 10,
    minimumMiners: 1,
    maximumRejectedSharePercent: 4.7,
  });

  assert.deepEqual(alerts.map(alert => alert.id), ["low-miners", "high-rejection-rate"]);
  assert.ok(alerts.every(alert => !Object.hasOwn(alert, "apiUrl") && !Object.hasOwn(alert, "apiToken")));
});

test("multiple active rules produce stable IDs and transition notifications", () => {
  const config = {
    minimumHashrateKhS: 50,
    minimumMiners: 2,
    maximumRejectedSharePercent: 5,
  };
  const data = payload({ hashrate: 10, miners: 0, accepted: 90, rejected: 10 });
  const first = transitionAlertState(data, config, {}, 5000);

  assert.deepEqual(first.activeIds, ["low-hashrate", "low-miners", "high-rejection-rate"]);
  assert.deepEqual(first.notifications.map(alert => alert.id), first.activeIds);
  assert.deepEqual(first.recoveredIds, []);

  const repeated = transitionAlertState(data, config, first.nextState, 6000);
  assert.deepEqual(repeated.notifications, []);
  assert.deepEqual(repeated.recoveredIds, []);
});

test("transition handling ignores unknown prior IDs and reports only valid recoveries", () => {
  const previousState = {
    activeIds: ["low-hashrate", "unknown-alert"],
    notifiedActiveIds: ["low-hashrate", "unknown-alert"],
    lastNotifiedAt: { "low-hashrate": 1000, "unknown-alert": 2000 },
  };
  const result = transitionAlertState(payload({ hashrate: 100, miners: 0 }), {
    minimumHashrateKhS: 50,
    minimumMiners: 1,
  }, previousState, 3000);

  assert.deepEqual(result.recoveredIds, ["low-hashrate"]);
  assert.deepEqual(result.activeIds, ["low-miners"]);
  assert.deepEqual(result.notifications.map(alert => alert.id), ["low-miners"]);
  assert.deepEqual(result.nextState.notifiedActiveIds, ["low-miners"]);
});

test("alert previews use strict threshold boundaries and report immediate first breaches", () => {
  const config = {
    minimumHashrateKhS: 100,
    minimumMiners: 3,
    maximumRejectedSharePercent: 10,
    cooldownMs: 60_000,
  };
  const atBoundary = testAlertRules(
    payload({ hashrate: 100, miners: 3, accepted: 9, rejected: 1 }),
    config,
    {},
    1000,
  );
  assert.equal(atBoundary.wouldTrigger, false);
  assert.equal(atBoundary.cooldownRemaining, 0);
  assert.equal(atBoundary.reasons.length, 3);
  assert.ok(atBoundary.reasons.every(reason => reason.includes("不会触发")));

  const breached = testAlertRules(
    payload({ hashrate: 99, miners: 2, accepted: 7, rejected: 3 }),
    config,
    {},
    1000,
  );
  assert.equal(breached.wouldTrigger, true);
  assert.equal(breached.cooldownRemaining, 0);
  assert.equal(breached.reasons.length, 3);
  assert.ok(breached.reasons.every(reason => reason.includes("将触发")));
});

test("alert previews ignore missing, negative, and non-finite metrics", () => {
  const config = {
    minimumHashrateKhS: 50,
    minimumMiners: 2,
    maximumRejectedSharePercent: 5,
  };
  for (const data of [
    null,
    payload({ hashrate: Number.NaN, miners: -1, accepted: -1, rejected: Infinity }),
    { hashrate: { total: [] }, miners: {}, results: {} },
  ]) {
    assert.deepEqual(testAlertRules(data, config, {}, 1000), {
      wouldTrigger: false,
      reasons: [],
      cooldownRemaining: 0,
    });
  }
});

test("alert previews report cooldown without changing its release boundary", () => {
  const config = { minimumHashrateKhS: 50, cooldownMs: 100 };
  const first = transitionAlertState(payload({ hashrate: 20 }), config, {}, 1000);
  const recovered = transitionAlertState(payload({ hashrate: 60 }), config, first.nextState, 1010);

  const suppressed = testAlertRules(payload({ hashrate: 20 }), config, recovered.nextState, 1050);
  assert.equal(suppressed.wouldTrigger, false);
  assert.equal(suppressed.cooldownRemaining, 50);
  assert.match(suppressed.reasons[0], /不会触发/);

  const released = testAlertRules(payload({ hashrate: 20 }), config, recovered.nextState, 1100);
  assert.equal(released.wouldTrigger, true);
  assert.equal(released.cooldownRemaining, 0);
  assert.match(released.reasons[0], /将触发/);
});

test("alert previews have no side effects on data, preferences, or transition state", () => {
  const data = Object.freeze({
    hashrate: Object.freeze({ total: Object.freeze([20]) }),
    miners: Object.freeze({ now: 3 }),
    results: Object.freeze({ accepted: 100, rejected: 0 }),
  });
  const config = Object.freeze({ minimumHashrateKhS: 50, cooldownMs: 100 });
  const previousState = Object.freeze({
    activeIds: Object.freeze([]),
    notifiedActiveIds: Object.freeze([]),
    lastNotifiedAt: Object.freeze({}),
  });
  const snapshot = JSON.stringify(previousState);

  const first = testAlertRules(data, config, previousState, 1000);
  const repeated = testAlertRules(data, config, previousState, 1000);
  assert.deepEqual(repeated, first);
  assert.equal(repeated.wouldTrigger, true);
  assert.equal(JSON.stringify(previousState), snapshot);
  assert.deepEqual(previousState.activeIds, []);
  assert.deepEqual(previousState.notifiedActiveIds, []);
  assert.deepEqual(previousState.lastNotifiedAt, {});
});

test("evaluation and transition handling do not mutate frozen metric or state snapshots", () => {
  const data = Object.freeze({
    hashrate: Object.freeze({ total: Object.freeze([10]) }),
    miners: Object.freeze({ now: 0 }),
    results: Object.freeze({ accepted: 90, rejected: 10 }),
  });
  const previousState = Object.freeze({
    activeIds: Object.freeze([]),
    notifiedActiveIds: Object.freeze([]),
    lastNotifiedAt: Object.freeze({}),
  });
  const config = Object.freeze({
    minimumHashrateKhS: 50,
    minimumMiners: 1,
    maximumRejectedSharePercent: 5,
    cooldownMs: 100,
  });

  assert.doesNotThrow(() => evaluateAlertConditions(data, config));
  assert.doesNotThrow(() => transitionAlertState(data, config, previousState, 1000));
  assert.deepEqual(previousState.activeIds, []);
  assert.deepEqual(previousState.notifiedActiveIds, []);
  assert.deepEqual(previousState.lastNotifiedAt, {});
});
