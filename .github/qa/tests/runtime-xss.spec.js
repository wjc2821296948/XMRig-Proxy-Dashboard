import { test, expect } from "@playwright/test";
import { createSummary } from "../fixtures/xmrig-summary.js";
import { connectDashboard, mockProxyApi } from "../fixtures/dashboard.js";

test("hostile /1/summary strings render as text and never create executable DOM nodes", async ({ page }) => {
  const hostile = '<img data-qa-xss="payload" src=x onerror="window.__qa_xss_executed = true">';
  const summary = createSummary();
  summary.workers = hostile;
  summary.resources.hardware_concurrency = hostile;
  summary.upstreams.active = hostile;
  summary.upstreams.sleep = hostile;
  summary.upstreams.error = hostile;
  summary.upstreams.total = hostile;
  summary.results.latency = hostile;
  summary.results.avg_time = hostile;

  await mockProxyApi(page, summary);
  await connectDashboard(page);

  const rendered = await page.locator("#dashboard").evaluate(element => ({
    text: element.textContent || "",
    injectedNodes: element.querySelectorAll('[data-qa-xss="payload"]').length,
    executed: Boolean(window.__qa_xss_executed),
  }));

  expect(rendered.text.split(hostile).length - 1).toBe(8);
  expect(rendered.injectedNodes).toBe(0);
  expect(rendered.executed).toBe(false);
});
