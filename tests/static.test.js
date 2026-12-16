import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { PUBLIC_ASSET_PATHS, matchesAllowlistedPath } from "../src/public-assets.js";

// Keep this suite focused on repository-wide static/security contracts and
// cross-file wiring. Runtime behavior belongs in focused tests that exercise
// the exported modules or launch the real server, rather than matching source
// literals already covered by those tests.

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const read = relativePath =>
  readFileSync(join(root, relativePath), "utf8").replace(/\r\n/g, "\n");

test("index references the expected local application entry points", () => {
  const html = read("index.html");

  assert.match(html, /<link[^>]+href="styles\.css"/i);
  assert.match(
    html,
    /<script[^>]+type="module"[^>]+src="src\/main\.js"[^>]*><\/script>/i,
  );

  assert.equal(existsSync(join(root, "styles.css")), true);
  assert.equal(existsSync(join(root, "src/main.js")), true);
});

test("theme muted text tokens use higher-contrast colors in both palettes", () => {
  const css = read("styles.css");
  assert.match(css, /--text-muted:\s*#7f88ad;/, "dark theme muted text should remain legible on indigo surfaces");
  assert.match(css, /--text-muted:\s*#786b54;/, "light theme muted text should remain legible on cream surfaces");
});

test("index keeps the dashboard CSP security boundaries intact", () => {
  const html = read("index.html");
  const match = html.match(
    /<meta[^>]+http-equiv="Content-Security-Policy"[^>]+content="([^"]+)"/i,
  );

  assert.ok(match, "index.html must define an explicit Content Security Policy");
  const csp = match[1];

  for (const directive of [
    "default-src 'self'",
    "script-src 'self'",
    "font-src 'self' data:",
    "img-src 'self' data: https:",
    "connect-src http: https:",
    "base-uri 'self'",
    "form-action 'self'",
  ]) {
    assert.ok(csp.includes(directive), `missing CSP directive: ${directive}`);
  }
});

test("browser theme-color metadata tracks the active dashboard theme", () => {
  const html = read("index.html");
  const source = read("src/theme-color.js");
  assert.match(html, /<meta name="theme-color" content="#0e0f1a">/);
  assert.match(html, /<script[^>]+src="src\/theme-color\.js"[^>]*><\/script>/);
  assert.match(source, /dark:\s*"#0e0f1a"/);
  assert.match(source, /light:\s*"#f4eee5"/);
  assert.match(source, /MutationObserver/);
  assert.match(source, /attributeFilter:\s*\["data-theme"\]/);
});

test("anti-framing policy is delivered through HTTP response headers", () => {
  const staticHeaders = read("_headers");
  const server = read("bin/server.js");

  assert.match(staticHeaders, /Content-Security-Policy:\s*frame-ancestors 'none'/);
  assert.match(staticHeaders, /X-Frame-Options:\s*DENY/i);
  assert.match(server, /"Content-Security-Policy":\s*"frame-ancestors 'none';/);
  assert.match(server, /"X-Frame-Options":\s*"DENY"/);
});

test("interactive controls expose a theme-aware keyboard focus ring", () => {
  const css = read("styles.css");
  for (const selector of [
    "button:focus-visible",
    "input:focus-visible",
    "select:focus-visible",
    "textarea:focus-visible",
    "a:focus-visible",
    "[role=\"button\"]:focus-visible",
  ]) {
    assert.ok(css.includes(selector), `missing keyboard focus style: ${selector}`);
  }
  assert.match(css, /outline:\s*2px solid var\(--accent-copper\)/);
});

test("index does not load executable JavaScript from third-party URLs", () => {
  const html = read("index.html");
  const scripts = [...html.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)];

  for (const [, src] of scripts) {
    assert.ok(
      !/^https?:\/\//i.test(src),
      `third-party script source is not allowed: ${src}`,
    );
  }
});

test("index does not open third-party connections that contradict the shipped CSP", () => {
  const html = read("index.html");

  // preconnect/dns-prefetch eagerly open sockets to third-party origins on
  // every load. The shipped CSP is self-only for scripts, styles and fonts,
  // and the project documents itself as a zero-dependency static panel, so a
  // third-party hint can only disclose visitor metadata and contradict both.
  assert.doesNotMatch(html, /\brel=["'](?:preconnect|dns-prefetch)["']/i);
  const forbiddenOrigins = [
    ["fonts.googleapis.com", /fonts\.googleapis\.com/],
    ["fonts.gstatic.com", /fonts\.gstatic\.com/],
  ];
  for (const [origin, pattern] of forbiddenOrigins) {
    assert.doesNotMatch(html, pattern, `index.html must not reference ${origin}`);
  }

  for (const [, href] of html.matchAll(/<link\b[^>]*\bhref=["']([^"']+)["'][^>]*>/gi)) {
    assert.ok(
      !/^https?:\/\//i.test(href),
      `index.html must not reference a third-party origin: ${href}`,
    );
  }
});

test("all relative JavaScript imports resolve to files in the repository", () => {
  const srcDir = join(root, "src");
  const files = readdirSync(srcDir).filter(name => name.endsWith(".js"));

  for (const file of files) {
    const source = read(join("src", file));
    const imports = [
      ...source.matchAll(/\bimport\s+(?:[^"'\n]+?\s+from\s+)?["'](.+?)["']/g),
    ];

    for (const [, specifier] of imports) {
      if (!specifier.startsWith(".")) continue;
      const imported = resolve(srcDir, specifier);
      assert.ok(
        existsSync(imported),
        `broken import in src/${file}: ${specifier}`,
      );
    }
  }
});

test("read-only network access stays centralized in api.js", () => {
  const srcDir = join(root, "src");
  for (const file of readdirSync(srcDir).filter(name => name.endsWith(".js"))) {
    if (file === "api.js") continue;
    const source = read(join("src", file));

    assert.doesNotMatch(
      source,
      /\bfetch\s*\(/,
      `direct fetch() call found in src/${file}`,
    );
  }
});

test("dangerous dynamic-code primitives are absent from application sources", () => {
  const srcDir = join(root, "src");
  const forbidden = [
    /\beval\s*\(/,
    /\bnew\s+Function\s*\(/,
    /\bdocument\.write\s*\(/,
  ];

  for (const file of readdirSync(srcDir).filter(name => name.endsWith(".js"))) {
    const source = read(join("src", file));

    for (const pattern of forbidden) {
      assert.doesNotMatch(
        source,
        pattern,
        `forbidden dynamic-code primitive in src/${file}`,
      );
    }
  }
});


test("all non-generated GitHub Actions workflow dependencies are pinned to commit SHAs", () => {
  const workflowsDir = join(root, ".github/workflows");
  const workflows = readdirSync(workflowsDir)
    .filter(file => file.endsWith(".yml") && !file.endsWith(".lock.yml"));
  const unpinned = [];
  const actionUseLines = ["  uses: owner/action@v1", "    - uses: owner/action@v1"];
  assert.equal(
    actionUseLines.filter(line => [...line.matchAll(/^\s*(?:-\s*)?uses:\s*([^\s#]+)/gm)].length).length,
    2,
    "the scanner must recognize both mapping and sequence-item uses syntax",
  );

  for (const file of workflows) {
    const source = readFileSync(join(workflowsDir, file), "utf8");
    for (const match of source.matchAll(/^\s*(?:-\s*)?uses:\s*([^\s#]+)/gm)) {
      const reference = match[1];
      if (reference.startsWith("./") || reference.startsWith("docker://")) continue;
      if (!/^.+@[0-9a-f]{40}$/.test(reference)) {
        unpinned.push(`${file}: ${reference}`);
      }
    }
  }

  assert.deepEqual(
    unpinned,
    [],
    `workflow actions must use immutable 40-character commit SHAs:\n${unpinned.join("\n")}`,
  );
});


test("PR Agent action is immutable-pinned and cannot write repository content", () => {
  const workflow = read(".github/workflows/pr_agent.yml");

  assert.match(workflow, /uses:\s*the-pr-agent\/pr-agent@[0-9a-f]{40}/);
  assert.match(workflow, /contents:\s*read/);
  assert.doesNotMatch(workflow, /contents:\s*write/);
  for (const command of ["/improve", "/improve_code", "/update_changelog", "/add_docs"]) {
    assert.doesNotMatch(
      workflow,
      new RegExp("github\\.event\\.comment\\.body == '" + command.replace("/", "\\/") + "'"),
    );
  }
});



test("system theme preference follows operating-system appearance changes", () => {
  const main = read("src/main.js");
  const storage = read("src/storage.js");
  assert.match(storage, /new Set\(\["dark", "light", "system"\]\)/);
  assert.match(main, /prefers-color-scheme:\s*light/);
  assert.match(main, /query\.addEventListener\("change", handler\)/);
  assert.match(main, /systemThemeMediaQuery !== query \|\| systemThemeChangeHandler !== handler/);
  assert.match(main, /catch \{[\s\S]*?stale listener/i);
  assert.match(main, /applyThemePreference\(themePreference, \{ persist: true \}\)/);
  assert.match(main, /<option value="system"/);
});

test("read-only ribbon label is rendered through the shared localization pipeline", () => {
  const main = read("src/main.js");
  const helperStart = main.indexOf("function syncViewModeBadgeText(");
  const helperEnd = main.indexOf("\n}", helperStart);
  assert.ok(helperStart >= 0, "syncViewModeBadgeText must exist in src/main.js");
  assert.ok(helperEnd > helperStart, "syncViewModeBadgeText must be a closed function");
  const helper = main.slice(helperStart, helperEnd);

  // This helper runs on every render and every theme change, so assigning the
  // raw Chinese source string would repaint the untranslated label for
  // English users between the render and the asynchronous observer repair.
  assert.match(
    helper,
    /setLocalizedText\(label, "只读视图"\)/,
    "the view-mode ribbon label must go through setLocalizedText",
  );
  assert.doesNotMatch(
    helper,
    /label\.textContent\s*=/,
    "assigning the raw label string bypasses the locale pipeline",
  );
});

test("every static-server allowlist entry exists in this checkout", () => {
  assert.ok(PUBLIC_ASSET_PATHS.length > 0, "public asset allowlist must not be empty");

  for (const assetPath of PUBLIC_ASSET_PATHS) {
    assert.ok(
      existsSync(join(root, assetPath)),
      `allowlisted asset does not exist: ${assetPath}`,
    );
  }
});

test("path allowlist comparison follows platform-specific casing rules", () => {
  assert.equal(matchesAllowlistedPath("src/main.js", "src/main.js", "win32"), true);
  assert.equal(matchesAllowlistedPath("Src/main.js", "src/main.js", "win32"), true);
  assert.equal(matchesAllowlistedPath("src/main.js", "src/main.js", "linux"), true);
  assert.equal(matchesAllowlistedPath("Src/main.js", "src/main.js", "linux"), false);
});

test("dashboard delegates visibility refresh to the tested helper", () => {
  const source = read("src/main.js");
  assert.ok(source.includes('import { registerVisibilityRefresh } from "./visibility-refresh.js";'));
  assert.ok(source.includes("cleanupVisibilityRefresh?.();"));
  assert.ok(source.includes("cleanupVisibilityRefresh = registerVisibilityRefresh({"));
  assert.ok(source.includes('shouldRefresh: () => activeDashboardMode === "readonly"'));
  assert.ok(source.includes("refresh: fetchAndRender"));
});

test("main delegates saved-connection startup to the behavior-tested bootstrap module", () => {
  const source = read("src/main.js");
  const bootstrap = read("src/dashboard-bootstrap.js");
  const initStart = source.indexOf("async function init() {");
  const initEnd = source.indexOf("\n}\n", initStart);
  assert.ok(initStart >= 0 && initEnd > initStart, "main init function must exist");
  const init = source.slice(initStart, initEnd);
  const callStart = init.indexOf("await initializeDashboard({");
  const callEnd = init.indexOf("\n  });", callStart);
  assert.ok(callStart >= 0 && callEnd > callStart, "main init must call the startup orchestrator");
  const bootstrapCall = init.slice(callStart, callEnd);

  assert.ok(source.includes('import { initializeDashboard } from "./dashboard-bootstrap.js";'));
  for (const dependency of ["loadConfig", "consumeConfigCleanupWarning", "loadActiveProfileId", "renderCachedSummary", "renderSkeleton", "fetchAndRender", "onFetchError", "getConfig", "startAutoRefresh", "renderConnectForm"]) {
    assert.ok(bootstrapCall.includes(dependency), `main init must wire ${dependency} into the bootstrap`);
  }
  assert.ok(bootstrapCall.includes("dashboard: els.dashboard"));
  assert.match(bootstrap, /try \{\s*await fetchAndRender\(\);[\s\S]*?catch \(error\) \{[\s\S]*?onFetchError\(error\);/);
  assert.match(bootstrap, /const connected = Boolean\(getConfig\(\)\);[\s\S]*?if \(connected\) startAutoRefresh\(\);/);

  const reconnectStart = source.indexOf("async function reconnectProfile(profile, overlay = null) {");
  const reconnectEnd = source.indexOf("\nfunction profileRowHtml(", reconnectStart);
  assert.ok(reconnectStart >= 0 && reconnectEnd > reconnectStart, "reconnectProfile must be a top-level function");
  const reconnectProfile = source.slice(reconnectStart, reconnectEnd);
  assert.match(
    reconnectProfile,
    /stopAutoRefresh\(\);[\s\S]*?const summaryPromise = request\("\/1\/summary"\)/,
    "profile-switch must stop old polling before making new request",
  );
  const failureStart = reconnectProfile.indexOf("} catch (err) {");
  assert.ok(failureStart >= 0, "reconnectProfile must handle connection failures");
  const failurePath = reconnectProfile.slice(failureStart);
  assert.match(
    failurePath,
    /^\} catch \(err\) \{\s*if \(generation !== reconnectGeneration\) return;\s*stopAutoRefresh\(\);/,
    "every current reconnect failure must stop polling before failure cleanup",
  );
  assert.match(
    failurePath,
    /const authenticationFailed = err\.status === 401 \|\| err\.status === 403;[\s\S]*?if \(authenticationFailed\) clearConfigWithWarning\(\);/,
    "authentication failures must clear the active connection after polling stops",
  );
  assert.match(
    failurePath,
    /markDisconnected\(\{ clearWriteAccess: authenticationFailed \}\);[\s\S]*?renderConnectForm\(\{ apiUrl: profile\.apiUrl/,
    "failures must expose disconnected state and restore an actionable connection form",
  );
});

test("dashboard theme transitions respect reduced-motion preferences", () => {
  const css = read("styles.css");
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.match(css, /animation-duration:\s*0\.01ms\s*!important/);
  assert.match(css, /transition-duration:\s*0\.01ms\s*!important/);
  assert.doesNotMatch(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]{0,400}?transition:\s*none/);
});


test("aborted refreshes are checked before caching or rendering stale data", () => {
  const source = read("src/main.js");
  const requestAt = source.indexOf('const data = await request("/1/summary", { signal: controller.signal });');
  const abortedAt = source.indexOf('if (controller.signal.aborted) return { status: "cancelled" };', requestAt);
  const cacheAt = source.indexOf('saveOfflineSnapshot(loadActiveProfileId() || "current", data);', requestAt);
  const renderAt = source.indexOf("renderDashboard(data);", requestAt);

  assert.ok(requestAt >= 0);
  assert.ok(abortedAt > requestAt && abortedAt < cacheAt);
  assert.ok(cacheAt < renderAt);
});

test("single hashrate point avoids dividing by zero when computing chart coordinates", () => {
  const source = read("src/main.js");
  assert.match(
    source,
    /hashrates\.length <= 1 \? chartVPWidth \/ 2 : padding \+ \(i \/ \(hashrates\.length - 1\)\)/,
  );
  assert.doesNotMatch(source, /export \{ escapeHtml \};/);
});


test("write-access storage failures are surfaced to the dashboard user", () => {
  const source = read("src/main.js");
  assert.match(source, /if \(!saveWriteAccess\(state === "unrestricted"\)\)[\s\S]*?无法保存 Proxy 权限状态/);
  assert.match(source, /shouldClear && !clearWriteAccess\(\)[\s\S]*?无法保存写入权限状态/);
});


test("hashrate chart preserves its aspect ratio on narrow and wide containers", () => {
  const css = read("styles.css");
  const main = read("src/main.js");
  assert.match(css, /\.hashrate-chart\s*\{[^}]*aspect-ratio:\s*5\s*\/\s*1/s);
  assert.match(main, /preserveAspectRatio="xMidYMid meet"/);
  assert.doesNotMatch(main, /preserveAspectRatio="none"/);
});


test("profile reconnect stops old polling before requesting the new profile", () => {
  const source = read("src/main.js");
  const start = source.indexOf("async function reconnectProfile(profile, overlay = null) {");
  const requestAt = source.indexOf('const summaryPromise = request("/1/summary")', start);
  const stopAt = source.indexOf("stopAutoRefresh();", start);
  assert.ok(start >= 0 && stopAt > start && stopAt < requestAt);
});


test("logout shows one clear status message without duplicate cleanup toasts", () => {
  const source = read("src/main.js");
  const start = source.indexOf('document.getElementById("logoutBtn")');
  const end = source.indexOf('document.getElementById("saveSettings")', start);
  const logout = source.slice(start, end);
  assert.match(source, /function clearConfigWithWarning\(\{ showWarning = true \} = \{\}\)/);
  assert.match(logout, /clearConfigWithWarning\(\{ showWarning: false \}\)/);
  assert.match(logout, /已登出当前连接；已保存的 Proxy 配置及其记住的凭据仍保留/);
  assert.match(source, /function storageFailureMessage\(defaultMessage, rollbackFailureMessage\)/);
  assert.match(source, /配置或凭据可能不一致/);
  assert.match(source, /该 Proxy 配置已不存在/);
  assert.doesNotMatch(logout, /clearConfigWithWarning\(\);/);
});


test("hashrate chart normalizes malformed samples and uses a nonzero scale floor", () => {
  const source = read("src/main.js");
  assert.match(source, /Array\.isArray\(rawHashrates\)[\s\S]*?Number\.isFinite\(value\) && value >= 0 \? value : 0/);
  assert.match(source, /const maxHr = Math\.max\(\.\.\.hashrates, 1\)/);
});

test("snapshot export uses a dedicated static action slot", () => {
  const html = read("index.html");
  const main = read("src/main.js");
  assert.match(html, /<span class="header-action-slot" id="snapshotExportSlot"><\/span>/);
  assert.match(html, /<span class="header-action-slot" id="manualRefreshSlot"><\/span>/);
  assert.match(
    main,
    /document\.addEventListener\("DOMContentLoaded", \(\) => \{[\s\S]*?registerSnapshotExport\([\s\S]*?container: document\.querySelector\("#snapshotExportSlot"\)/,
  );
});



test("manual refresh lifecycle only restarts polling for a connected read-only dashboard", () => {
  const source = read("src/main.js");
  assert.match(source, /onRefreshEnd:\s*\(\) => \{[\s\S]*?els\.viewModeBadge\?\.dataset\?\.connectState === "connected"[\s\S]*?startAutoRefresh\(\)/);
  assert.match(source, /cleanupManualRefresh\?\.\(\);[\s\S]*?cleanupManualRefresh = registerManualRefresh/);
});


test("fetchAndRender distinguishes cancellation from already-reported failures", () => {
  const source = read("src/main.js");
  assert.match(source, /if \(controller\.signal\.aborted\) return \{ status: "cancelled" \};/);
  assert.match(source, /if \(controller\.signal\.aborted \|\| err\.name === "AbortError" \|\| err\.name === "CancellationError"\) \{\s*return \{ status: "cancelled" \};/);
  assert.match(source, /return \{ status: "failed", notified: true \};/);
});

test("custom background setting is persisted locally and restored at startup", () => {
  const html = read("index.html");
  const main = read("src/main.js");
  const storage = read("src/storage.js");
  const css = read("styles.css");

  assert.match(html, /img-src 'self' data: https:/);
  assert.match(main, /id="sBackgroundImage"/);
  assert.match(main, /id="sBackgroundFile"/);
  assert.match(main, /createBackgroundUploadGuard/);
  assert.match(main, /const requestId = backgroundUploadGuard\.begin\(\)/);
  assert.match(main, /if \(!backgroundUploadGuard\.isCurrent\(requestId\)\) return;/);
  assert.match(main, /backgroundUploadGuard\.invalidate\(\)/);
  assert.match(main, /id="backgroundImageStatus"/);
  assert.match(main, /let uploadedBackgroundImage = backgroundImage\.startsWith\("data:image\/"\) \? backgroundImage : null;/);
  assert.match(main, /accept="image\/png,image\/jpeg,image\/webp"/);
  assert.match(main, /encodeBackgroundImageFile\(file\)/);
  assert.match(main, /MAX_BACKGROUND_FILE_BYTES = 10 \* 1024 \* 1024/);
  assert.match(main, /saveBackgroundImage\(backgroundImage\)/);
  assert.match(main, /applyBackgroundImage\(loadBackgroundImage\(\)\)/);
  assert.match(storage, /dashboard_background_image/);
  assert.match(css, /body\.has-custom-background/);
});


test("network status delegates its offline notice to the centralized i18n key", () => {
  const source = read("src/network-status.js");
  assert.match(source, /import\s+\{\s*translate\s*\}\s+from\s+["']\.\/i18n\.js["']/);
  assert.match(source, /banner\.textContent\s*=\s*translate\(["']network\.offline["']\)/);
});

test("PWA manifest is installable and the service worker only caches the app shell", () => {
  const manifest = JSON.parse(read("manifest.webmanifest"));
  const worker = read("service-worker.js");
  const main = read("src/main.js");

  assert.equal(manifest.display, "standalone");
  assert.equal(manifest.start_url, "./");
  assert.equal(manifest.scope, "./");
  assert.ok(manifest.icons.some(icon => icon.src === "./icons/pwa-icon.svg"));
  assert.ok(manifest.icons.some(icon => icon.src === "./icons/pwa-192.png" && icon.sizes === "192x192"));
  assert.ok(manifest.icons.some(icon => icon.src === "./icons/pwa-512.png" && icon.sizes === "512x512"));
  assert.equal(manifest.icons.filter(icon => icon.type === "image/png").length, 2);
  assert.match(read("index.html"), /<link rel="apple-touch-icon" href="\.\/icons\/apple-touch-icon-180\.png">/);
  for (const iconPath of [
    "icons/pwa-192.png",
    "icons/pwa-512.png",
    "icons/apple-touch-icon-180.png",
  ]) {
    assert.ok(PUBLIC_ASSET_PATHS.includes(iconPath), `${iconPath} must be allowlisted`);
    assert.ok(worker.includes(`./${iconPath}`), `${iconPath} must be precached`);
  }
  assert.match(worker, /cache\.addAll\(APP_SHELL\)/);
  assert.match(worker, /appShellUrls\.has\(requestUrl\.href\)/);
  assert.match(worker, /request\.mode === "navigate"/);
  assert.doesNotMatch(worker, /\/1\/summary|Authorization/i);
  assert.match(main, /\.register\("\.\/service-worker\.js"/);
  assert.match(main, /serviceWorkerRegistrationPromise \?\?=/);
  assert.match(main, /loadOfflineSnapshot/);
  assert.match(main, /saveOfflineSnapshot/);
});

test("profile transfer UI warns about tokens and processes files locally", () => {
  const source = read("src/main.js");
  assert.match(source, /id="exportProfiles"/);
  assert.match(source, /id="importProfiles"/);
  assert.match(source, /id="profileImportFile" type="file" accept="\.json,application\/json"/);
  assert.match(source, /完整备份（包含 Token）/);
  assert.match(source, /脱敏备份（不包含 Token）/);
  assert.match(source, /createProfilesExport\(\{ includeSensitiveData \}\)/);
  assert.match(source, /URL\.createObjectURL\(blob\)/);
  assert.match(source, /parseProfilesImportJson\(await file\.text\(\)\)/);
  assert.match(source, /importProfiles\(bundle\.profiles\)/);
  assert.doesNotMatch(source, /fetch\(.*(?:profile|bundle|json)/i);
});


test("profile import refresh replaces the modal synchronously and requires fallback consent", () => {
  const source = read("src/main.js");
  assert.ok(source.includes("function replaceSettingsModal(overlay, selectedProfileId = null)"));
  assert.ok(source.includes("replaceSettingsModal(overlay)"));
  assert.doesNotMatch(source, /function closeModalAndReopenSettings/);
  assert.ok(source.includes('error?.code !== "ACTIVE_PROFILE_FALLBACK_CONSENT_REQUIRED"'));
  assert.ok(source.includes("importProfiles(bundle.profiles, { allowActiveProfileFallback: true })"));
  assert.ok(source.includes("已按你的确认自动选择第一个可用配置"));
});

test("initial connection form rejects control characters in access tokens", () => {
  const source = read("src/main.js");
  const start = source.indexOf("async function handleConnect()");
  const end = source.indexOf("\n}", start);
  const handler = source.slice(start, end);
  const slash = String.fromCharCode(92);
  assert.ok(handler.includes(slash + "u0000-" + slash + "u001F" + slash + "u007F"));
  assert.equal(handler.includes(slash + slash + "u0000"), false);
  assert.match(handler, /Token 不能包含控制字符/);
});


test("uPlot chart assets are allowlisted and loaded only after an explicit opt-in", () => {
  const main = read("src/main.js");
  const chart = read("src/advanced-history-chart.js");
  const vendorScript = read("vendor/uplot/uPlot.iife.min.js");
  const vendorCss = read("vendor/uplot/uPlot.min.css");

  assert.ok(PUBLIC_ASSET_PATHS.includes("src/advanced-history-chart.js"));
  assert.ok(PUBLIC_ASSET_PATHS.includes("vendor/uplot/uPlot.iife.min.js"));
  assert.ok(PUBLIC_ASSET_PATHS.includes("vendor/uplot/uPlot.min.css"));
  assert.match(main, /advancedHistoryChartModulePromise \?\?= import\("\.\/advanced-history-chart\.js"\)/);
  assert.match(main, /toggleAdvancedHistoryChart/);
  assert.match(chart, /new URL\("\.\.\/vendor\/uplot\/uPlot\.iife\.min\.js", import\.meta\.url\)/);
  assert.match(chart, /new URL\("\.\.\/vendor\/uplot\/uPlot\.min\.css", import\.meta\.url\)/);
  assert.doesNotMatch(chart, /https?:\/\//);
  assert.match(vendorScript, /uPlot/);
  assert.match(vendorCss, /\.uplot/);
  assert.match(read("vendor/uplot/LICENSE"), /The MIT License/);
});



test("interactive history chart waits for a measurable container width and supports cancellation", () => {
  const main = read("src/main.js");
  const chart = read("src/advanced-history-chart.js");

  assert.match(main, /let advancedHistoryChartMountController = null/);
  assert.match(main, /advancedHistoryChartMountController\?\.abort\(\)/);
  assert.match(main, /mountController\.signal/);
  assert.doesNotMatch(main, /button\.disabled = true/);
  assert.doesNotMatch(main, /button\.disabled = false/);
  assert.match(chart, /function waitForContainerWidth\(container, signal\)/);
  assert.match(chart, /await waitForContainerWidth\(container, signal\)/);
  assert.match(chart, /new window\.ResizeObserver\(checkWidth\)/);
  assert.match(chart, /window\.requestAnimationFrame\(poll\)/);
  assert.match(chart, /signal\?\.addEventListener\("abort", onAbort/);
  assert.doesNotMatch(chart, /measuredWidth > 0 \? measuredWidth : 280/);
});

test("interactive history chart initializes after insertion and restores the cloned SVG fallback", () => {
  const main = read("src/main.js");
  const chart = read("src/advanced-history-chart.js");
  const renderStart = main.indexOf("function renderDashboard(data, { stale = false, cachedAt = null } = {}) {");
  const renderEnd = main.indexOf("\n}\n", renderStart);
  assert.ok(renderStart >= 0);
  assert.ok(renderEnd > renderStart);
  const render = main.slice(renderStart, renderEnd);

  assert.ok(render.indexOf("disposeAdvancedHistoryChart();") < render.indexOf("const html = `"));
  assert.ok(render.indexOf("els.dashboard.innerHTML = html;") < render.indexOf("initSessionHistoryChart(historySamples);"));
  assert.equal(render.includes("disposeAdvancedHistoryChart();\n    </div>"), false);
  assert.match(main, /function restoreSessionHistoryFallback\(container, fallbackNodes\)/);
  assert.match(main, /container\.replaceChildren\(\.\.\.fallbackNodes\.map\(node => node\.cloneNode\(true\)\)\)/);
  assert.doesNotMatch(main, /container\.innerHTML\s*=\s*fallbackMarkup/);

  assert.match(chart, /function waitForContainerWidth\(container, signal\)/);
  assert.match(chart, /const chartWidth = await waitForContainerWidth\(container, signal\)/);
  assert.match(chart, /if \(signal\?\.aborted\) throw createChartAbortError\(\)/);
  assert.equal((chart.match(/await waitForContainerWidth\(container, signal\)/g) || []).length, 1);
  assert.match(chart, /new window\.ResizeObserver\(checkWidth\)/);
  assert.match(chart, /window\.requestAnimationFrame\(poll\)/);
  assert.match(chart, /signal\?\.addEventListener\("abort", onAbort/);
  assert.match(chart, /Number\.isFinite\(width\) && width > 0/);
  assert.doesNotMatch(chart, /measuredWidth > 0 \? measuredWidth : 280/);
  assert.doesNotMatch(chart, /getBoundingClientRect\(\)\.width \|\| 720/);
});
test("renderDashboard escapes unvalidated API-derived metric interpolations", () => {
  const main = read("src/main.js");

  // Numeric-by-contract fields returned by /1/summary must never be
  // interpolated into the dashboard HTML template unescaped: a compromised
  // proxy (or MITM on an http:// proxy) may return arbitrary strings in
  // these fields. The class ternary around `data.upstreams?.error` only
  // emits static class names, so the exact unescaped value form below must
  // not exist anywhere in the source.
  const guardedFields = [
    "data.workers || 0",
    'data.resources?.hardware_concurrency || "未知"',
    "data.upstreams?.active || 0",
    "data.upstreams?.sleep || 0",
    "data.upstreams?.error || 0",
    "data.upstreams?.total || 0",
    "data.results?.latency || 0",
    "data.results?.avg_time || 0",
  ];

  for (const field of guardedFields) {
    assert.ok(
      main.includes("${escapeHtml(" + field + ")}"),
      `renderDashboard must escape API-derived value: ${field}`,
    );
    assert.equal(
      main.includes("${" + field + "}"),
      false,
      `renderDashboard must not interpolate API-derived value unescaped: ${field}`,
    );
  }
});

test("document CSP blocks object and frame content", () => {
  const html = read("index.html");
  assert.match(html, /object-src 'none'/);
  assert.match(html, /frame-src 'none'/);
});


test("CSP directives stay aligned across meta, Cloudflare Pages, and CLI responses", () => {
  const html = read("index.html");
  const headers = read("_headers");
  const server = read("bin/server.js");
  const metaMatch = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/);
  const serverMatch = server.match(/"Content-Security-Policy": "([^"]+)"/);
  const headersLine = headers.split(String.fromCharCode(10)).find(line =>
    line.trimStart().startsWith("Content-Security-Policy:"));

  assert.ok(metaMatch, "index.html must declare a meta CSP");
  assert.ok(serverMatch, "the CLI server must declare an HTTP CSP");
  assert.ok(headersLine, "Cloudflare Pages must declare an HTTP CSP");

  const [metaCsp, serverCsp] = [metaMatch[1], serverMatch[1]];
  const pagesCsp = headersLine.slice(headersLine.indexOf(":") + 1).trim();
  const sharedDirectives = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "img-src 'self' data: https:",
    "connect-src http: https:",
    "object-src 'none'",
    "frame-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ];

  for (const directive of sharedDirectives) {
    assert.ok(metaCsp.includes(directive), `meta CSP must include ${directive}`);
    assert.ok(serverCsp.includes(directive), `CLI CSP must include ${directive}`);
    assert.ok(pagesCsp.includes(directive), `Pages CSP must include ${directive}`);
  }

  assert.match(serverCsp, /frame-ancestors 'none'/);
  assert.match(pagesCsp, /frame-ancestors 'none'/);
  assert.doesNotMatch(metaCsp, /frame-ancestors/);
});

test("cleartext connect-src policy is documented in both READMEs with scoped mitigations", () => {
  const html = read("index.html");
  const metaMatch = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/);
  assert.ok(metaMatch, "index.html must declare a meta CSP");

  const connectSrc = metaMatch[1]
    .split(";")
    .map(directive => directive.trim())
    .find(directive => directive.startsWith("connect-src"));
  assert.ok(connectSrc, "index.html must declare a connect-src directive");

  const documents = [
    {
      path: "README.md",
      heading: /^## .*安全说明/m,
      cleartext: /明文/,
      mitigation: /HTTPS|VPN|隧道/,
      rationale: /XMRig Proxy.*内网.*HTTP/s,
      publicWarning: /切勿.*公网/s,
    },
    {
      path: "README.en.md",
      heading: /^## .*Security/m,
      cleartext: /cleartext|plaintext|unencrypted/i,
      mitigation: /HTTPS|VPN|tunnel/i,
      rationale: /XMRig Proxy.*HTTP.*LAN/s,
      publicWarning: /Never expose.*public internet/i,
    },
  ];

  for (const document of documents) {
    const source = read(document.path);
    const headingMatch = document.heading.exec(source);
    assert.ok(headingMatch, `${document.path} must keep its security section`);
    const sectionStart = headingMatch.index;
    const nextSection = /^##\s+/gm;
    nextSection.lastIndex = headingMatch.index + headingMatch[0].length;
    const nextHeadingMatch = nextSection.exec(source);
    const section = source.slice(sectionStart, nextHeadingMatch?.index ?? source.length);
    const cleartextRow = section.split(/\r?\n/).find(line => line.includes(connectSrc));

    assert.ok(cleartextRow, `${document.path} must document the shipped "${connectSrc}" directive`);
    assert.match(cleartextRow, document.cleartext, `${document.path} must state the cleartext consequence in the matching row`);
    assert.match(cleartextRow, /Authorization:\s*Bearer/, `${document.path} must identify the exposed Bearer header in the matching row`);
    assert.match(cleartextRow, document.mitigation, `${document.path} must offer a mitigation in the matching row`);
    assert.match(section, document.rationale, `${document.path} must explain why plain HTTP is allowed for LAN Proxies`);
    assert.match(section, document.publicWarning, `${document.path} must warn against public plain-HTTP exposure`);
  }
});
