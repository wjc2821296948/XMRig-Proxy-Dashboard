import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { connect, createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function getUnusedPort() {
  const listener = createTcpServer();
  await new Promise((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolve);
  });
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  return port;
}

test("static server restricts public assets and serves a startup snapshot", { timeout: 15000 }, async t => {
  const workspace = await mkdtemp(join(tmpdir(), "xmrig-proxy-dashboard-test-"));
  const packageRoot = join(workspace, "package");
  const outsideFile = join(workspace, "outside-secret.js");
  await mkdir(join(packageRoot, "bin"), { recursive: true });
  await mkdir(join(packageRoot, "src"), { recursive: true });
  await copyFile(join(root, "bin/server.js"), join(packageRoot, "bin/server.js"));
  await copyFile(join(root, "src/public-assets.js"), join(packageRoot, "src/public-assets.js"));

  const fixtureFiles = {
    "index.html": "<!doctype html><title>XMRig Proxy Dashboard</title>",
    "manifest.webmanifest": "{ \"name\": \"XMRig Proxy Dashboard\", \"display\": \"standalone\" }",
    "service-worker.js": "self.addEventListener(\"install\", () => {});",
    "icons/pwa-icon.svg": "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>",
    "icons/pwa-192.png": "fake-png-192",
    "icons/pwa-512.png": "fake-png-512",
    "icons/apple-touch-icon-180.png": "fake-apple-touch-icon",
    "styles.css": "body { color: black; }",
    "panel.png": "fake-png",
    "src/api.js": "export const api = true;",
    "src/main.js": "trusted-startup-module",
    "src/dashboard-bootstrap.js": "export const initializeDashboard = true;",
    "src/status.js": "export const status = true;",
    "src/storage.js": "export const storage = true;",
    "src/theme-color.js": "trusted-theme-color-module",
    "src/keyboard-shortcuts.js": "export const keyboardShortcuts = true;",
    "src/i18n.js": "export const i18n = true;",
    "src/i18n-ui.js": "export const i18nUi = true;",
    "src/locale-bootstrap.js": "document.documentElement.dataset.locale = \"zh-CN\";",
    "src/network-status.js": "export const networkStatus = true;",
    "src/manual-refresh.js": "export const manualRefresh = true;",
    "src/visibility-refresh.js": "export const visibilityRefresh = true;",
    "src/visible-polling.js": "export const visiblePolling = true;",
    "src/escape-html.js": "export const escapeHtml = true;",
    "src/load-average.js": "export const loadAverage = true;",
    "src/background-upload-guard.js": "export const uploadGuard = true;",
    "src/snapshot-export.js": "export const snapshotExport = true;",
    "src/metrics-history.js": "export const metricsHistory = true;",
    "src/offline-snapshot.js": "export const offlineSnapshot = true;",
    "src/advanced-history-chart.js": "export const advancedHistoryChart = true;",
    "src/alert-notifications.js": "export const alertNotifications = true;",
    "src/alert-preferences.js": "export const alertPreferences = true;",
    "src/alert-rules.js": "export const alertRules = true;",
    "vendor/uplot/uPlot.iife.min.js": "var uPlot = function () {};",
    "vendor/uplot/uPlot.min.css": ".uplot { display: block; }",
    "vendor/uplot/LICENSE": "The MIT License",
    "src/ui.js": "export const ui = true;",
    "package.json": "{ \"private\": true, \"type\": \"module\" }",
    "README.md": "private readme",
    ".git/config": "[remote \"origin\"]",
  };

  for (const [relativePath, content] of Object.entries(fixtureFiles)) {
    const target = join(packageRoot, relativePath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  await writeFile(outsideFile, "outside-secret-content");

  t.after(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  const port = await getUnusedPort();
  const child = spawn(process.execPath, [join(packageRoot, "bin/server.js")], {
    cwd: packageRoot,
    env: { ...process.env, HOST: "127.0.0.1", PORT: String(port) },
    stdio: "ignore",
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise(resolve => {
        child.once("exit", resolve);
        child.kill("SIGTERM");
      });
    }
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  let homepage;
  let lastError;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Static server exited early with code ${child.exitCode}`);
    try {
      homepage = await fetch(baseUrl);
      break;
    } catch (error) {
      lastError = error;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  }
  assert.ok(homepage, `Static server did not start: ${lastError}`);
  assert.equal(homepage.status, 200);
  assert.match(homepage.headers.get("content-security-policy"), /default-src 'self'/);
  assert.match(homepage.headers.get("content-security-policy"), /frame-ancestors 'none'/);
  assert.match(homepage.headers.get("content-security-policy"), /object-src 'none'/);
  assert.match(homepage.headers.get("content-security-policy"), /frame-src 'none'/);
  assert.equal(homepage.headers.get("permissions-policy"), "camera=(), microphone=(), geolocation=()");
  assert.match(await homepage.text(), /XMRig Proxy Dashboard/);

  const headResponse = await fetch(baseUrl, { method: "HEAD" });
  assert.equal(headResponse.status, homepage.status);
  assert.equal(headResponse.headers.get("content-type"), homepage.headers.get("content-type"));
  assert.equal(headResponse.headers.get("content-length"), homepage.headers.get("content-length"));
  assert.equal(await headResponse.text(), "");

  const homepageEtag = homepage.headers.get("etag");
  assert.ok(homepageEtag, "successful asset responses must expose an ETag");
  const strongMatch = await fetch(baseUrl, { headers: { "If-None-Match": homepageEtag } });
  assert.equal(strongMatch.status, 304);
  assert.equal(
    strongMatch.headers.get("content-security-policy"),
    homepage.headers.get("content-security-policy"),
  );
  assert.equal(
    strongMatch.headers.get("permissions-policy"),
    homepage.headers.get("permissions-policy"),
  );
  assert.match(strongMatch.headers.get("content-security-policy"), /object-src 'none'/);
  assert.match(strongMatch.headers.get("content-security-policy"), /frame-src 'none'/);
  assert.equal(await strongMatch.text(), "");

  const weakMatch = await fetch(baseUrl, { headers: { "If-None-Match": `W/${homepageEtag}` } });
  assert.equal(weakMatch.status, 304);
  assert.equal(await weakMatch.text(), "");

  const listMatch = await fetch(baseUrl, {
    headers: { "If-None-Match": `"opaque,other-tag", W/${homepageEtag}` },
  });
  assert.equal(listMatch.status, 304);
  assert.equal(await listMatch.text(), "");

  const wildcardMatch = await fetch(baseUrl, { headers: { "If-None-Match": "*" } });
  assert.equal(wildcardMatch.status, 304);
  assert.equal(await wildcardMatch.text(), "");

  const weakHeadMatch = await fetch(baseUrl, {
    method: "HEAD",
    headers: { "If-None-Match": `W/${homepageEtag}` },
  });
  assert.equal(weakHeadMatch.status, 304);
  assert.equal(await weakHeadMatch.text(), "");

  // Send a raw HTTP request because fetch rejects malformed request targets
  // before they reach the server. The server must answer safely with 400.
  const malformedResponse = await new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.write("GET http://[::1/ HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
    });
    let response = "";
    socket.setEncoding("utf8");
    socket.on("data", chunk => { response += chunk; });
    socket.on("error", reject);
    socket.on("end", () => resolve(response));
  });
  assert.match(malformedResponse, /^HTTP\/1\.1 400 Bad Request/);
  assert.match(malformedResponse, /content-type: text\/plain; charset=utf-8/i);

  const moduleResponse = await fetch(`${baseUrl}/src/main.js`);
  assert.equal(moduleResponse.status, 200);
  assert.match(moduleResponse.headers.get("content-type"), /javascript/);
  assert.equal(await moduleResponse.text(), "trusted-startup-module");

  const manifestResponse = await fetch(`${baseUrl}/manifest.webmanifest`);
  assert.equal(manifestResponse.status, 200);
  assert.match(manifestResponse.headers.get("content-type"), /application\/manifest\+json/);
  const manifestBody = await manifestResponse.json();
  assert.equal(manifestBody.display, "standalone");

  const workerResponse = await fetch(`${baseUrl}/service-worker.js`);
  assert.equal(workerResponse.status, 200);
  assert.match(workerResponse.headers.get("content-type"), /javascript/);

  const iconResponse = await fetch(`${baseUrl}/icons/pwa-icon.svg`);
  assert.equal(iconResponse.status, 200);
  assert.match(iconResponse.headers.get("content-type"), /image\/svg\+xml/);

  for (const iconPath of [
    "/icons/pwa-192.png",
    "/icons/pwa-512.png",
    "/icons/apple-touch-icon-180.png",
  ]) {
    const pngResponse = await fetch(`${baseUrl}${iconPath}`);
    assert.equal(pngResponse.status, 200, `${iconPath} must be publicly served`);
    assert.match(pngResponse.headers.get("content-type"), /image\/png/);
  }

  const offlineModuleResponse = await fetch(`${baseUrl}/src/offline-snapshot.js`);
  assert.equal(offlineModuleResponse.status, 200);
  assert.match(offlineModuleResponse.headers.get("content-type"), /javascript/);

  const advancedChartResponse = await fetch(`${baseUrl}/src/advanced-history-chart.js`);
  assert.equal(advancedChartResponse.status, 200);
  assert.match(advancedChartResponse.headers.get("content-type"), /javascript/);
  assert.equal(await advancedChartResponse.text(), "export const advancedHistoryChart = true;");

  const uPlotScriptResponse = await fetch(`${baseUrl}/vendor/uplot/uPlot.iife.min.js`);
  assert.equal(uPlotScriptResponse.status, 200);
  assert.match(uPlotScriptResponse.headers.get("content-type"), /javascript/);

  const uPlotStylesResponse = await fetch(`${baseUrl}/vendor/uplot/uPlot.min.css`);
  assert.equal(uPlotStylesResponse.status, 200);
  assert.match(uPlotStylesResponse.headers.get("content-type"), /text\/css/);

  const themeColorResponse = await fetch(`${baseUrl}/src/theme-color.js`);
  assert.equal(themeColorResponse.status, 200);
  assert.match(themeColorResponse.headers.get("content-type"), /javascript/);
  assert.equal(await themeColorResponse.text(), "trusted-theme-color-module");

  // Replacing an allowed path with an external symlink after startup must not
  // change what the server serves: requests only read the validated memory map.
  const mainPath = join(packageRoot, "src/main.js");
  await rename(mainPath, `${mainPath}.original`);
  await symlink(outsideFile, mainPath);
  const cachedModule = await fetch(`${baseUrl}/src/main.js`);
  assert.equal(cachedModule.status, 200);
  assert.equal(await cachedModule.text(), "trusted-startup-module");

  for (const path of [
    "/package.json",
    "/README.md",
    "/.git/config",
    "/src/../package.json",
    "/%2e%2e%2fpackage.json",
  ]) {
    const response = await fetch(`${baseUrl}${path}`);
    assert.equal(response.status, 404, `${path} must not be served`);
    assert.match(response.headers.get("content-type"), /^text\/plain; charset=utf-8$/);
    const body = await response.text();
    assert.equal(body, "Not Found");
    assert.doesNotMatch(body, /package\\.json|README\\.md|\\.git|outside-secret|private readme/i);
  }

  const postResponse = await fetch(baseUrl, { method: "POST" });
  assert.equal(postResponse.status, 405);
  assert.equal(postResponse.headers.get("allow"), "GET, HEAD");
  assert.match(postResponse.headers.get("content-type"), /^text\/plain; charset=utf-8$/);
  assert.equal(await postResponse.text(), "Method Not Allowed");

  const unsupportedMethodResponse = await fetch(baseUrl, { method: "PUT" });
  assert.equal(unsupportedMethodResponse.status, 405);
  assert.equal(unsupportedMethodResponse.headers.get("allow"), "GET, HEAD");
  assert.match(unsupportedMethodResponse.headers.get("content-type"), /^text\/plain; charset=utf-8$/);
  assert.equal(await unsupportedMethodResponse.text(), "Method Not Allowed");
});

test("npm start and npm run serve start the server from a clean source checkout", { timeout: 30000 }, async t => {
  for (const script of ["start", "serve"]) {
    await t.test(`npm run ${script}`, { timeout: 15000 }, async t => {
      const port = await getUnusedPort();
      const child = spawn("npm", ["run", script], {
        cwd: root,
        env: { ...process.env, HOST: "127.0.0.1", PORT: String(port) },
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
      let output = "";
      child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
      child.stderr.setEncoding("utf8").on("data", chunk => { output += chunk; });

      t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) {
          if (process.platform === "win32") child.kill("SIGTERM");
          else process.kill(-child.pid, "SIGTERM");
          await new Promise(resolve => {
            if (child.exitCode !== null || child.signalCode !== null) return resolve();
            child.once("exit", resolve);
          });
        }
      });

      let response;
      for (let attempt = 0; attempt < 40; attempt += 1) {
        if (child.exitCode !== null) break;
        try {
          response = await fetch(`http://127.0.0.1:${port}/`);
          if (response.ok) break;
        } catch {
          // The npm script or server may still be starting.
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      }

      assert.ok(response?.ok, `npm run ${script} did not start the server. Output:\n${output}`);
      assert.match(await response.text(), /XMRig Proxy Dashboard/);
    });
  }
});
