import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const css = readFileSync(join(root, "styles.css"), "utf8");
const main = readFileSync(join(root, "src/main.js"), "utf8");
const statusSource = readFileSync(join(root, "src/status.js"), "utf8");

const BADGE_ICONS = {
  "status-online": "●",
  "status-offline": "■",
  "status-warning": "▲",
  "status-waiting": "◆",
  "status-restarting": "⟳",
};

function iconRule(cls) {
  const match = css.match(new RegExp(`\\.${cls}::before\\s*\\{([^}]*)\\}`));
  assert.ok(match, `missing ::before icon rule for ${cls}`);
  return match[1];
}

test("each business status badge has a distinct semantic icon", () => {
  const seen = new Set();

  for (const [cls, icon] of Object.entries(BADGE_ICONS)) {
    const body = iconRule(cls);
    const content = body.match(/content:\s*"([^"]+)"/);
    assert.ok(content, `${cls} icon must be text content`);
    assert.equal(content[1], icon);
    assert.match(body, /color:\s*inherit/, `${cls} icon follows the badge color`);
    seen.add(content[1]);
  }

  assert.equal(
    seen.size,
    Object.keys(BADGE_ICONS).length,
    "icons must stay distinguishable without relying on color",
  );
});

test("every status class returned by the state machine has an icon", () => {
  const classes = new Set(
    [...statusSource.matchAll(/status\("(status-[a-z]+)"/g)].map(match => match[1]),
  );

  assert.ok(classes.size >= Object.keys(BADGE_ICONS).length);
  for (const cls of classes) {
    assert.ok(BADGE_ICONS[cls], `${cls} has no semantic icon`);
  }
});

test("restarting icon reuses the shared spin keyframes and honors reduced motion", () => {
  assert.match(iconRule("status-restarting"), /animation:\s*spin\s+1s\s+linear\s+infinite/);
  assert.match(css, /@keyframes\s+spin\b/);
  assert.match(
    css,
    /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{\s*\.status-restarting::before\s*\{\s*animation:\s*none;?\s*\}\s*\}/,
  );
});

test("badge layout blockifies the icon so the spin transform can apply", () => {
  const badge = css.match(/\.status-badge\s*\{([^}]*)\}/);
  assert.ok(badge, "status badge rule must exist");
  assert.match(badge[1], /display:\s*inline-flex/);
});

test("dashboard exposes the status detail as the badge tooltip", () => {
  assert.match(main, /els\.statusBadge\.title = status\.detail \|\| "";/);
});

test("reconnecting clears the previous status tooltip", () => {
  const connectStart = main.indexOf('els.statusBadge.textContent = "连接中...";');
  assert.notEqual(connectStart, -1, "transitional badge text must exist");
  const connectBlock = main.slice(connectStart, connectStart + 400);
  assert.match(connectBlock, /els\.statusBadge\.title = "";/);
});
