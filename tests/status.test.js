import { test } from "node:test";
import assert from "node:assert/strict";

import {
  createStatusTracker,
  getStatusInfo,
} from "../src/status.js";

const sample = ({
  now,
  max,
  uptime,
  accepted = 0,
  rejected = 0,
}) => ({
  uptime,
  miners: { now, max },
  results: { accepted, rejected },
});

test("cold start is waiting instead of online", () => {
  const tracker = createStatusTracker();
  assert.deepEqual(
    getStatusInfo(sample({ now: 0, max: 0, uptime: 10 }), tracker, 0),
    { cls: "status-waiting", text: "等待中", detail: "Proxy 刚启动 10 秒，暂无矿工连接" },
  );
});

test("recent peak replaces the sticky lifetime max", () => {
  const tracker = createStatusTracker();
  assert.deepEqual(
    getStatusInfo(sample({ now: 100, max: 100, uptime: 100 }), tracker, 0),
    { cls: "status-online", text: "在线", detail: "当前矿工数 100，暂无份额统计" },
  );
  assert.deepEqual(
    getStatusInfo(sample({ now: 20, max: 100, uptime: 200 }), tracker, 10_000),
    { cls: "status-warning", text: "预警", detail: "当前矿工数 20，近期峰值 100，低于 50% 阈值" },
  );

  assert.deepEqual(
    getStatusInfo(sample({ now: 20, max: 100, uptime: 1_200 }), tracker, 16 * 60 * 1000),
    { cls: "status-online", text: "在线", detail: "当前矿工数 20，暂无份额统计" },
  );
});

test("brief zero-miner blips do not immediately go offline", () => {
  const tracker = createStatusTracker();
  getStatusInfo(sample({ now: 10, max: 10, uptime: 100 }), tracker, 0);

  assert.deepEqual(
    getStatusInfo(sample({ now: 0, max: 10, uptime: 110 }), tracker, 10_000),
    { cls: "status-online", text: "在线", detail: "矿工数为 0，宽限期内（20 秒后判离线）" },
  );

  assert.deepEqual(
    getStatusInfo(sample({ now: 0, max: 10, uptime: 130 }), tracker, 30_001),
    { cls: "status-offline", text: "离线", detail: "矿工数持续为 0 超过 20 秒" },
  );
});

test("restart is detected from uptime reset", () => {
  const tracker = createStatusTracker();
  getStatusInfo(sample({ now: 10, max: 10, uptime: 100 }), tracker, 0);

  assert.deepEqual(
    getStatusInfo(sample({ now: 0, max: 10, uptime: 1 }), tracker, 10_000),
    { cls: "status-restarting", text: "重启中", detail: "检测到 Proxy 进程重启（uptime 回退），正在等待矿工重新连接" },
  );

  assert.deepEqual(
    getStatusInfo(sample({ now: 0, max: 0, uptime: 31 }), tracker, 40_001),
    { cls: "status-offline", text: "离线", detail: "矿工数持续为 0 超过 20 秒" },
  );
});

test("restart detail reflects miners that reconnect during the grace period", () => {
  const tracker = createStatusTracker();
  getStatusInfo(sample({ now: 10, max: 10, uptime: 100 }), tracker, 0);
  getStatusInfo(sample({ now: 0, max: 10, uptime: 1 }), tracker, 10_000);

  assert.deepEqual(
    getStatusInfo(sample({ now: 5, max: 10, uptime: 11 }), tracker, 20_000),
    {
      cls: "status-restarting",
      text: "重启中",
      detail: "检测到 Proxy 进程重启（uptime 回退）；当前矿工数 5，重启提示剩余 20 秒",
    },
  );
});

test("restart is not shown when a long polling interval observes recovered miners", () => {
  const tracker = createStatusTracker();
  getStatusInfo(sample({ now: 10, max: 10, uptime: 100 }), tracker, 0);

  assert.deepEqual(
    getStatusInfo(sample({ now: 10, max: 10, uptime: 1 }), tracker, 120_000),
    { cls: "status-online", text: "在线", detail: "当前矿工数 10，暂无份额统计" },
  );
});

test("health uses accepted/rejected deltas from the results object", () => {
  const tracker = createStatusTracker();

  getStatusInfo(
    sample({ now: 10, max: 10, uptime: 100, accepted: 100, rejected: 0 }),
    tracker,
    0,
  );

  assert.deepEqual(
    getStatusInfo(
      sample({ now: 10, max: 10, uptime: 110, accepted: 100, rejected: 100 }),
      tracker,
      10_000,
    ),
    { cls: "status-warning", text: "预警", detail: "拒绝率 100.0% > 阈值 50.0%" },
  );
});

test("health still works with a 120-second refresh interval", () => {
  const tracker = createStatusTracker();

  getStatusInfo(
    sample({ now: 10, max: 10, uptime: 100, accepted: 100, rejected: 0 }),
    tracker,
    0,
  );

  assert.deepEqual(
    getStatusInfo(
      sample({ now: 10, max: 10, uptime: 220, accepted: 100, rejected: 100 }),
      tracker,
      120_000,
    ),
    { cls: "status-warning", text: "预警", detail: "拒绝率 100.0% > 阈值 50.0%" },
  );
});

test("small share counts do not create a health warning", () => {
  const tracker = createStatusTracker();

  getStatusInfo(
    sample({ now: 10, max: 10, uptime: 100, accepted: 1, rejected: 0 }),
    tracker,
    0,
  );

  assert.deepEqual(
    getStatusInfo(
      sample({ now: 10, max: 10, uptime: 110, accepted: 1, rejected: 1 }),
      tracker,
      10_000,
    ),
    { cls: "status-online", text: "在线", detail: "当前矿工数 10，累计接受率 50.00%" },
  );
});

test("recovery from offline requires two positive samples", () => {
  const tracker = createStatusTracker();

  getStatusInfo(sample({ now: 10, max: 10, uptime: 100 }), tracker, 0);
  getStatusInfo(sample({ now: 0, max: 10, uptime: 110 }), tracker, 10_000);

  assert.deepEqual(
    getStatusInfo(sample({ now: 0, max: 10, uptime: 140 }), tracker, 40_001),
    { cls: "status-offline", text: "离线", detail: "矿工数持续为 0 超过 20 秒" },
  );

  assert.deepEqual(
    getStatusInfo(sample({ now: 5, max: 10, uptime: 150 }), tracker, 50_000),
    { cls: "status-warning", text: "预警", detail: "矿工刚恢复连接（第 1/2 次确认样本）" },
  );

  assert.deepEqual(
    getStatusInfo(sample({ now: 5, max: 10, uptime: 160 }), tracker, 60_000),
    { cls: "status-online", text: "在线", detail: "当前矿工数 5，暂无份额统计" },
  );
});

test("fresh empty proxy stops waiting after the cold-start window", () => {
  const tracker = createStatusTracker();

  assert.deepEqual(
    getStatusInfo(sample({ now: 0, max: 0, uptime: 59 }), tracker, 0),
    { cls: "status-waiting", text: "等待中", detail: "Proxy 刚启动 59 秒，暂无矿工连接" },
  );

  assert.deepEqual(
    getStatusInfo(sample({ now: 0, max: 0, uptime: 61 }), tracker, 61_000),
    { cls: "status-offline", text: "离线", detail: "矿工数持续为 0 超过 20 秒" },
  );
});

test("rolling peak expires after the configured peak window", () => {
  const tracker = createStatusTracker();

  getStatusInfo(sample({ now: 100, max: 100, uptime: 100 }), tracker, 0);

  assert.deepEqual(
    getStatusInfo(sample({ now: 20, max: 100, uptime: 110 }), tracker, 10_000),
    { cls: "status-warning", text: "预警", detail: "当前矿工数 20，近期峰值 100，低于 50% 阈值" },
  );

  assert.deepEqual(
    getStatusInfo(sample({ now: 20, max: 100, uptime: 1_010 }), tracker, 16 * 60 * 1000),
    { cls: "status-online", text: "在线", detail: "当前矿工数 20，暂无份额统计" },
  );
});

test("counter resets do not create a false health warning", () => {
  const tracker = createStatusTracker();

  getStatusInfo(
    sample({ now: 10, max: 10, uptime: 100, accepted: 200, rejected: 10 }),
    tracker,
    0,
  );

  assert.deepEqual(
    getStatusInfo(
      sample({ now: 10, max: 10, uptime: 110, accepted: 5, rejected: 0 }),
      tracker,
      10_000,
    ),
    { cls: "status-online", text: "在线", detail: "当前矿工数 10，累计接受率 100.00%" },
  );
});

test("missing miner data is treated as offline without mutating tracker state", () => {
  const tracker = createStatusTracker();

  assert.deepEqual(
    getStatusInfo(undefined, tracker, 0),
    { cls: "status-offline", text: "离线", detail: "无法获取矿工数据，API 可能不可用或返回格式异常" },
  );
  assert.equal(tracker.samples.length, 0);
  assert.equal(tracker.previousUptime, null);
});

test("null uptime is not interpreted as a Proxy restart", () => {
  const tracker = createStatusTracker();
  getStatusInfo(sample({ now: 10, max: 10, uptime: 100 }), tracker, 0);

  assert.deepEqual(
    getStatusInfo(sample({ now: 0, max: 10, uptime: null }), tracker, 10_000),
    { cls: "status-online", text: "在线", detail: "矿工数为 0，宽限期内（20 秒后判离线）" },
  );
  assert.equal(tracker.previousUptime, 100);
});

test("null miner counts are invalid samples and do not mutate status history", () => {
  const tracker = createStatusTracker();
  getStatusInfo(sample({ now: 10, max: 10, uptime: 100 }), tracker, 0);
  const sampleCount = tracker.samples.length;

  assert.deepEqual(
    getStatusInfo(sample({ now: null, max: 10, uptime: 110 }), tracker, 10_000),
    { cls: "status-offline", text: "离线", detail: "无法获取矿工数据，API 可能不可用或返回格式异常" },
  );
  assert.equal(tracker.samples.length, sampleCount);
  assert.equal(tracker.previousUptime, 100);
});

test("null share counters do not create a false rejection-rate warning", () => {
  const tracker = createStatusTracker();
  getStatusInfo(sample({ now: 10, max: 10, uptime: 100, accepted: 0, rejected: 0 }), tracker, 0);

  assert.deepEqual(
    getStatusInfo(sample({ now: 10, max: 10, uptime: 110, accepted: null, rejected: 100 }), tracker, 10_000),
    { cls: "status-online", text: "在线", detail: "当前矿工数 10，暂无份额统计" },
  );
});

test("online detail reports an unknown acceptance rate before any shares", () => {
  const tracker = createStatusTracker();

  assert.deepEqual(
    getStatusInfo(sample({ now: 10, max: 10, uptime: 100 }), tracker, 0),
    { cls: "status-online", text: "在线", detail: "当前矿工数 10，暂无份额统计" },
  );

  assert.deepEqual(
    getStatusInfo(
      sample({ now: 10, max: 10, uptime: 110, accepted: 95, rejected: 5 }),
      tracker,
      10_000,
    ),
    { cls: "status-online", text: "在线", detail: "当前矿工数 10，累计接受率 95.00%" },
  );
});

test("online detail labels cumulative acceptance separately from recent health", () => {
  const tracker = createStatusTracker();
  getStatusInfo(
    sample({ now: 10, max: 10, uptime: 100, accepted: 0, rejected: 100 }),
    tracker,
    0,
  );

  // The latest delta is fully accepted, while the lifetime counters are 50%.
  // Keep the tooltip explicit about which value it displays.
  assert.deepEqual(
    getStatusInfo(
      sample({ now: 10, max: 10, uptime: 110, accepted: 100, rejected: 100 }),
      tracker,
      10_000,
    ),
    { cls: "status-online", text: "在线", detail: "当前矿工数 10，累计接受率 50.00%" },
  );
});

test("warning detail lists both the miner drop and the rejection spike", () => {
  const tracker = createStatusTracker();

  getStatusInfo(
    sample({ now: 100, max: 100, uptime: 100, accepted: 100, rejected: 0 }),
    tracker,
    0,
  );

  assert.deepEqual(
    getStatusInfo(
      sample({ now: 20, max: 100, uptime: 110, accepted: 100, rejected: 100 }),
      tracker,
      10_000,
    ),
    {
      cls: "status-warning",
      text: "预警",
      detail: "当前矿工数 20，近期峰值 100，低于 50% 阈值；拒绝率 100.0% > 阈值 50.0%",
    },
  );
});

test("status results always expose a non-empty detail tooltip", () => {
  const tracker = createStatusTracker();
  const seen = [
    getStatusInfo(undefined, tracker, 0),
    getStatusInfo(sample({ now: 0, max: 0, uptime: 10 }), tracker, 0),
    getStatusInfo(sample({ now: 10, max: 10, uptime: 100 }), tracker, 10_000),
  ];

  for (const info of seen) {
    assert.equal(typeof info.detail, "string");
    assert.ok(info.detail.length > 0, `${info.cls} must explain the badge`);
  }
});
