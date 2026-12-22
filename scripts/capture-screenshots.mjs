#!/usr/bin/env node
/**
 * Captures uniform Retina (2160x1380 @ 2x DPR) screenshots for site/assets/ and README.md
 * against a running FacetDash instance (default: http://localhost:8080).
 *
 * Usage:
 *   NODE_PATH=<path-to-playwright-node_modules> node scripts/capture-screenshots.mjs
 *
 * Environment variables:
 *   FACETDASH_URL   Base URL of running FacetDash (default: http://localhost:8080)
 *   CHROME_PATH     Optional path to Chrome/Chromium executable (when using playwright-core)
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const BASE_URL = (process.env.FACETDASH_URL || "http://localhost:8080").replace(/\/$/, "");
const OUT_DIR = path.resolve("site/assets");
const VIEWPORT = { width: 1440, height: 920 };
const DPR = 1.5; // 1440x920 @ 1.5x = 2160x1380 crisp desktop Retina PNGs

function loadPlaywright() {
  const nodePathDirs = process.env.NODE_PATH
    ? process.env.NODE_PATH.split(path.delimiter).filter(Boolean)
    : [];
  for (const pkg of ["playwright", "playwright-core"]) {
    for (const dir of nodePathDirs) {
      const candidate = path.join(dir, pkg);
      if (fs.existsSync(candidate)) {
        return require(candidate);
      }
    }
    try {
      return require(pkg);
    } catch {
      // try next
    }
  }
  throw new Error("Could not load 'playwright' or 'playwright-core'. Set NODE_PATH to its node_modules directory.");
}

function findBrowserExecutable() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) {
    return process.env.CHROME_PATH;
  }
  const candidates = [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ];
  return candidates.find((p) => fs.existsSync(p)) || undefined;
}

async function waitForDashboardReady(page) {
  await page.waitForSelector(".kpi-card", { timeout: 20000 });
  await page.waitForFunction(
    () => !document.querySelector(".top-progress-bar.active") && document.querySelectorAll("canvas").length > 0,
    null,
    { timeout: 15000 }
  );
  // Let ECharts animations settle cleanly
  await page.waitForTimeout(700);
}

async function capture(page, filename) {
  const dest = path.join(OUT_DIR, filename);
  await page.screenshot({ path: dest, type: "png" });
  const buf = fs.readFileSync(dest);
  const w = buf.readUInt32BE(16);
  const h = buf.readUInt32BE(20);
  console.log(`  [OK] ${filename} (${w}x${h}, ${(buf.length / 1024).toFixed(1)} KB)`);
}

async function main() {
  const { chromium } = loadPlaywright();
  const executablePath = findBrowserExecutable();
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });

  const context = await browser.newContext({
    viewport: VIEWPORT,
    deviceScaleFactor: DPR,
  });
  const page = await context.newPage();

  try {
    console.log(`Capturing Retina screenshots (${VIEWPORT.width * DPR}x${VIEWPORT.height * DPR}) from ${BASE_URL}...`);

    // 1. sales-explorer.png — Retail Sales with ANC: Sony & Bose preset active
    await page.goto(`${BASE_URL}/?p=demo_retail&d=sales_explorer.yaml`, { waitUntil: "domcontentloaded" });
    await waitForDashboardReady(page);
    const ancPreset = page.locator(".preset-apply-btn", { hasText: /ANC.*Sony/i }).first();
    if ((await ancPreset.count()) > 0) {
      await ancPreset.click();
      await waitForDashboardReady(page);
    }
    await capture(page, "sales-explorer.png");

    // 2. yaml-editor.png — CodeMirror 6 YAML Drawer open on Sales Explorer with autocomplete visible
    await page.goto(`${BASE_URL}/?p=demo_retail&d=sales_explorer.yaml`, { waitUntil: "domcontentloaded" });
    await waitForDashboardReady(page);
    await page.locator(".icon-menu-btn").click();
    await page.waitForSelector(".topbar-menu", { timeout: 5000 });
    await page.locator(".topbar-menu button", { hasText: /Dashboard YAML/i }).first().click();
    await page.waitForSelector(".drawer-panel .cm-editor .cm-content", { timeout: 10000 });
    await page.waitForTimeout(500);
    // Scroll to facets section inside CM6 and trigger autocomplete on `field: hier_category`
    const scroller = page.locator(".drawer-panel .cm-scroller").first();
    await scroller.evaluate((el) => { el.scrollTop = 360; });
    await page.waitForTimeout(250);
    const fieldLine = page.locator(".drawer-panel .cm-line", { hasText: /field:\s*hier_category/ }).first();
    if ((await fieldLine.count()) > 0) {
      await fieldLine.click();
      await page.keyboard.press("End");
      await page.keyboard.press("Backspace");
      await page.keyboard.press("y");
      await page.waitForTimeout(200);
      await page.keyboard.press("Control+Space");
      await page.waitForSelector(".cm-tooltip-autocomplete", { timeout: 3000 }).catch(() => {});
      await page.waitForTimeout(300);
    }
    await capture(page, "yaml-editor.png");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(150);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(250);

    // 3. brand-deep-dive.png — Brand Deep Dive with SKU rollup enabled
    await page.goto(`${BASE_URL}/?p=demo_retail&d=brand_deep_dive.yaml`, { waitUntil: "domcontentloaded" });
    await waitForDashboardReady(page);
    const rollupToggle = page.locator(".rollup-toggle input[type='checkbox']").first();
    if ((await rollupToggle.count()) > 0 && !(await rollupToggle.isChecked())) {
      await page.locator(".rollup-toggle").first().click();
      await waitForDashboardReady(page);
    }
    await capture(page, "brand-deep-dive.png");

    // 4. stacked-chart.png — Scrolled view of Brand Deep Dive showing stacked chart, matrix & rolled-up records
    await page.evaluate(() => {
      const main = document.querySelector(".main-content") || document.scrollingElement;
      if (main) main.scrollTop = 380;
      window.scrollTo(0, 380);
    });
    await page.waitForTimeout(600);
    await capture(page, "stacked-chart.png");
    await page.evaluate(() => window.scrollTo(0, 0));

    // 5. finance-multifact.png — Multi-Fact Actuals vs. Monthly Budget with scoped Vendor: AWS filter
    await page.goto(`${BASE_URL}/?p=demo_finance&d=actuals_vs_budget.yaml`, { waitUntil: "domcontentloaded" });
    await waitForDashboardReady(page);
    const vendorPreset = page.locator(".preset-apply-btn", { hasText: "Vendor: AWS" }).first();
    if ((await vendorPreset.count()) > 0) {
      await vendorPreset.click();
      await waitForDashboardReady(page);
    }
    await capture(page, "finance-multifact.png");

    // 6. wikimedia-live.png — Wikimedia Live Edits
    await page.goto(`${BASE_URL}/?p=demo_wikimedia_live&d=live_edits.yaml`, { waitUntil: "domcontentloaded" });
    await waitForDashboardReady(page);
    await capture(page, "wikimedia-live.png");

    // 7. jdbc-store.png — Music Store SQL / JDBC
    await page.goto(`${BASE_URL}/?p=demo_jdbc_store&d=music_store.yaml`, { waitUntil: "domcontentloaded" });
    await waitForDashboardReady(page);
    await capture(page, "jdbc-store.png");

    // 8. helpdesk-nl.png — Dutch Support Desk with partial-word search "postgr" highlighting PostgreSQL
    await page.goto(`${BASE_URL}/?p=demo_helpdesk&d=support_overzicht.yaml`, { waitUntil: "domcontentloaded" });
    await waitForDashboardReady(page);
    const searchInput = page.locator(".search-form input").first();
    await searchInput.fill("postgr");
    await page.locator(".search-form button[type='submit']").first().click();
    await waitForDashboardReady(page);
    await capture(page, "helpdesk-nl.png");

    console.log("All 8 Retina screenshots captured cleanly!");
  } finally {
    await browser.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
