/**
 * Bounded, in-memory metrics history for the current dashboard session.
 * Only numeric samples are kept; credentials, Proxy URLs, and API payloads
 * are deliberately never persisted.
 */
export const MAX_HISTORY_SAMPLES = 30;

let samples = [];
let activeScope = null;

function finiteNonNegative(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function cloneSample(sample) {
  return { ...sample, hashrates: [...sample.hashrates] };
}

export function recordMetricSample(data, timestamp = Date.now(), scope = "default") {
  const nextScope = typeof scope === "string" && scope.length > 0 ? scope : "default";
  if (activeScope !== nextScope) {
    samples = [];
    activeScope = nextScope;
  }

  if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp < 0) {
    return getMetricHistory();
  }

  const rawHashrate = Array.isArray(data?.hashrate?.total) ? data.hashrate.total[0] : null;
  const hashrate = finiteNonNegative(rawHashrate);
  if (hashrate === null) return getMetricHistory();

  // Store all 6 hashrate values for series computation
  const rawTotal = data?.hashrate?.total;
  const hashrates = Array.isArray(rawTotal)
    ? Array.from({ length: 6 }, (_, i) => finiteNonNegative(rawTotal[i]) ?? 0)
    : [hashrate, 0, 0, 0, 0, 0];

  const last = samples[samples.length - 1];
  // An older response must not roll the chart backward.
  if (last && timestamp < last.timestamp) {
    console.debug("Ignoring out-of-order metric sample.", {
      timestamp,
      lastTimestamp: last.timestamp,
    });
    return getMetricHistory();
  }

  const sample = {
    timestamp,
    hashrate,
    hashrates,
    miners: finiteNonNegative(data?.miners?.now),
    workers: finiteNonNegative(data?.workers),
  };

  if (last && timestamp === last.timestamp) {
    samples[samples.length - 1] = sample;
  } else {
    samples.push(sample);
  }

  if (samples.length > MAX_HISTORY_SAMPLES) {
    samples = samples.slice(-MAX_HISTORY_SAMPLES);
  }
  return getMetricHistory();
}

export function getMetricHistory() {
  return samples.map(cloneSample);
}

export function clearMetricHistory() {
  samples = [];
  activeScope = null;
}

/**
 * Return all session samples (shallow clones).
 */
export function getAllSamples() {
  return samples.map(cloneSample);
}

/**
 * Return samples within the last `rangeMs` milliseconds.
 * @param {number} rangeMs - Time range in milliseconds (e.g., 3600000 for 1h)
 */
export function getSamplesInRange(rangeMs) {
  if (!Number.isFinite(rangeMs) || rangeMs <= 0) {
    return getAllSamples();
  }
  const cutoff = Date.now() - rangeMs;
  return samples
    .filter(sample => sample.timestamp >= cutoff)
    .map(sample => ({ ...sample }));
}
