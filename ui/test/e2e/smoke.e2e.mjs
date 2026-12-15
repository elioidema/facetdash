import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
let playwright;
try {
  playwright = require("playwright");
} catch {
  playwright = require("playwright-core");
}
const { chromium } = playwright;

const BASE_URL = (process.env.FACETDASH_URL || "http://localhost:8080").replace(/\/+$/, "");
const PW_CHANNEL = process.env.PW_CHANNEL || undefined;

let browser;
let context;
let page;
let pageErrors = [];
let httpFailures = [];

test.before(async () => {
  browser = await chromium.launch({
    headless: true,
    ...(PW_CHANNEL ? { channel: PW_CHANNEL } : {}),
  });
  context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  page = await context.newPage();

  page.on("pageerror", (err) => pageErrors.push(err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") pageErrors.push(`console.error: ${msg.text()}`);
  });
  page.on("response", (res) => {
    if (res.status() >= 400 && !res.url().includes("favicon")) {
      httpFailures.push(`${res.status()} ${res.url()}`);
    }
  });
});

test.after(async () => {
  if (browser) await browser.close();
});

function assertNoRuntimeErrors(stage) {
  assert.deepEqual(pageErrors, [], `Unexpected page/console errors during ${stage}`);
  assert.deepEqual(httpFailures, [], `Unexpected HTTP >=400 responses during ${stage}`);
}

async function waitForDashboardReady() {
  await page.waitForSelector(".kpi-card .kpi-value", { timeout: 15000 });
  await page.waitForFunction(
    () => {
      const vals = [...document.querySelectorAll(".kpi-card .kpi-value")].map((el) => el.textContent.trim());
      return vals.length > 0 && vals.some((v) => v && v !== "—" && v !== "0");
    },
    { timeout: 15000 }
  );
}

test("demo_retail loads KPIs, ECharts canvases, facet filtering, pivot clicks, and record inspector with zero errors", async () => {
  pageErrors = [];
  httpFailures = [];

  await page.goto(`${BASE_URL}/?p=demo_retail`, { waitUntil: "domcontentloaded" });
  await waitForDashboardReady();

  // Verify ECharts rendered non-zero canvases
  const canvasCount = await page.locator(".chart-canvas canvas").count();
  assert.ok(canvasCount >= 1, "Expected at least one rendered ECharts canvas");
  const firstCanvasBox = await page.locator(".chart-canvas canvas").first().boundingBox();
  assert.ok(firstCanvasBox && firstCanvasBox.width > 100 && firstCanvasBox.height > 80, "Expected visible chart canvas");

  // Click 3 items in the same multi-select terms facet -> collapses into 1 chip ("A, B, ... (3 selected)") + shows icon clear button
  const termsFacet = page.locator(".facet-card:has(input[type='checkbox']):not(:has(.hier-check-wrap))").first();
  await termsFacet.locator(".facet-item").nth(0).click();
  await page.waitForSelector(".breadcrumbs .chip", { timeout: 10000 });
  await page.waitForSelector(".kpi-share", { timeout: 10000 });

  await termsFacet.locator(".facet-item").nth(1).click();
  await page.waitForFunction(
    () => {
      const chips = [...document.querySelectorAll(".breadcrumbs .chip")];
      return chips.length === 1 && (chips[0].textContent || "").includes(", ");
    },
    null,
    { timeout: 10000 }
  );

  await termsFacet.locator(".facet-item").nth(2).click();
  await page.waitForFunction(
    () => {
      const chips = [...document.querySelectorAll(".breadcrumbs .chip")];
      return chips.length === 1 && /,\s*\.\.\.\s*\(3 selected\)/i.test(chips[0].textContent || "");
    },
    null,
    { timeout: 10000 }
  );

  // Per-facet icon clear button clears the facet selection cleanly
  const facetClearBtn = termsFacet.locator(".facet-clear-btn");
  assert.match((await facetClearBtn.getAttribute("aria-label")) || "", /Clear selection \(3\)/i);
  await facetClearBtn.click();
  await page.waitForFunction(() => document.querySelectorAll(".breadcrumbs .chip").length === 0, null, { timeout: 10000 });

  // Sidebar searchable: true facet filter uses Solr classic facet.contains and narrows visible buckets
  const searchableInput = page.locator(".facet-search").first();
  if ((await searchableInput.count()) > 0) {
    const parentCard = page.locator(".facet-card:has(.facet-search)").first();
    const initialLabels = (await parentCard.locator(".facet-label").allTextContents()).map((s) => s.trim()).filter(Boolean);
    const needle = initialLabels[0]?.slice(0, 4) || "";
    if (needle.length >= 2) {
      await searchableInput.fill(needle);
      await page.waitForFunction(
        ({ q }) => {
          const card = document.querySelector(".facet-card:has(.facet-search)");
          if (!card) return false;
          const labels = [...card.querySelectorAll(".facet-label")].map((el) => (el.textContent || "").trim().toLowerCase());
          return labels.length > 0 && labels.every((l) => l.includes(q.toLowerCase()));
        },
        { q: needle },
        { timeout: 10000 }
      );
      await searchableInput.fill("");
      await page.waitForTimeout(300);
    }
  }

  // Click a 2D pivot heatmap cell -> filters both row & column dimensions
  const pivotCells = page.locator(".pivot-cell");
  if ((await pivotCells.count()) > 0) {
    await pivotCells.first().click();
    await page.waitForFunction(() => document.querySelectorAll(".breadcrumbs .chip").length >= 2, { timeout: 10000 });
    await page.locator(".breadcrumbs button").last().click();
    await page.waitForFunction(() => document.querySelectorAll(".breadcrumbs .chip").length === 0, { timeout: 10000 });
  }

  // Click a record row -> Record Inspector modal opens (with Copy JSON & Close) and closes cleanly
  await page.locator(".row-clickable").first().click();
  await page.waitForSelector(".modal-card .inspector-table", { timeout: 10000 });
  const inspRows = await page.locator(".modal-card .inspector-table tr").count();
  assert.ok(inspRows >= 3, "Expected Record Inspector table to list document fields");
  assert.ok((await page.locator(".modal-card button", { hasText: /Copy JSON/i }).count()) === 1);
  await page.locator(".modal-card button", { hasText: /Close/i }).click();
  await page.waitForFunction(() => !document.querySelector(".modal-card"), null, { timeout: 5000 });

  assertNoRuntimeErrors("demo_retail explorer flow");
});

test("switching to demo_finance loads multi-fact dashboard with zero 404s and scoped actuals-only filter chips", async () => {
  pageErrors = [];
  httpFailures = [];

  // Switch via the project dropdown (tests the cross-project switch race condition in a real browser!)
  await page.waitForSelector(".topbar select option[value='demo_finance']", { state: "attached", timeout: 15000 });
  const projectSelect = page.locator(".topbar select").first();
  await projectSelect.selectOption("demo_finance");
  await page.waitForFunction(
    () => [...document.querySelectorAll(".kpi-card .kpi-label")].some((el) => /budget/i.test(el.textContent || "")),
    null,
    { timeout: 15000 }
  );
  await waitForDashboardReady();

  const kpiLabels = (await page.locator(".kpi-card .kpi-label").allTextContents()).map((t) => t.trim().toUpperCase());
  assert.ok(kpiLabels.some((l) => l.includes("ACTUAL")), `Expected Actuals KPI, got: ${kpiLabels}`);
  assert.ok(kpiLabels.some((l) => l.includes("BUDGET")), `Expected Budget KPI, got: ${kpiLabels}`);

  // Apply the "Vendor: AWS" preset (non-conformed actuals-only dimension)
  const vendorPreset = page.locator(".preset-apply-btn", { hasText: "Vendor: AWS" });
  assert.ok((await vendorPreset.count()) > 0, "Expected 'Vendor: AWS' preset on demo_finance");
  await vendorPreset.first().click();
  await page.waitForSelector(".breadcrumbs .chip", { timeout: 10000 });

  const chipText = await page.locator(".breadcrumbs .chip").first().textContent();
  assert.match(chipText || "", /actuals/i, `Expected scoped '(actuals)' hint in chip, got: ${chipText}`);

  // Wait for filtered Solr query to finish and render KPI share badges
  await page.waitForSelector(".kpi-share", { timeout: 10000 });
  const shares = await page.locator(".kpi-share").allTextContents();
  assert.ok(shares.some((s) => s.includes("100.0%")), `Expected Budget KPI to stay at 100.0%, shares: ${shares}`);

  assertNoRuntimeErrors("demo_finance multi-fact flow");
});

test("switching to demo_helpdesk renders Dutch i18n UI and partial-word search highlights PostgreSQL", async () => {
  pageErrors = [];
  httpFailures = [];

  await page.waitForSelector(".topbar select option[value='demo_helpdesk']", { state: "attached", timeout: 15000 });
  const projectSelect = page.locator(".topbar select").first();
  await projectSelect.selectOption("demo_helpdesk");
  await page.waitForFunction(
    () => (document.querySelector(".search-form button[type='submit']")?.textContent || "").trim() === "Zoeken",
    null,
    { timeout: 15000 }
  );
  await waitForDashboardReady();

  // Dutch search button label
  const submitText = (await page.locator(".search-form button[type='submit']").textContent())?.trim();
  assert.equal(submitText, "Zoeken", "Expected Dutch UI button text 'Zoeken' on demo_helpdesk");

  // Partial-word search 'postgr' matches and highlights PostgreSQL
  await page.locator(".search-input").fill("postgr");
  await page.locator(".search-form button[type='submit']").click();
  await page.waitForSelector("mark.hl-mark", { timeout: 10000 });
  const markTexts = await page.locator("mark.hl-mark").allTextContents();
  assert.ok(
    markTexts.some((t) => /postgr/i.test(t)),
    `Expected partial-word highlight for PostgreSQL, got: ${markTexts.slice(0, 5)}`
  );

  assertNoRuntimeErrors("demo_helpdesk i18n and partial-word search");
});

test("YAML Editor drawer uses CodeMirror 6 with autocomplete, live schema linting, inline + widgets, and read-only Solr JSON", async () => {
  pageErrors = [];
  httpFailures = [];

  await page.goto(`${BASE_URL}/?p=demo_retail`, { waitUntil: "domcontentloaded" });
  await waitForDashboardReady();

  // Open KPIs component editor via pencil button
  await page.locator(".kpi-edit-btn").first().click();
  await page.waitForSelector(".drawer-panel .cm-editor .cm-content", { timeout: 10000 });

  // Click the line containing `format:` in CodeMirror 6 -> triggers contextual autocomplete dropdown
  const formatLine = page.locator(".drawer-panel .cm-line", { hasText: "format:" }).first();
  await formatLine.click();
  await page.keyboard.press("End");
  await page.keyboard.press("Control+Space");

  await page.waitForSelector(".cm-tooltip-autocomplete ul li", { timeout: 5000 });
  const acOptions = await page.locator(".cm-tooltip-autocomplete .cm-completionLabel").allTextContents();
  assert.ok(acOptions.includes("currency") && acOptions.includes("integer"), `Expected format options, got: ${acOptions}`);

  // Close autocomplete via Escape, type an invalid suffix to trigger live JSON Schema lint squiggle + summary
  await page.keyboard.press("Escape");
  await page.keyboard.type("_bogus");
  await page.waitForSelector(".drawer-panel .yaml-schema-summary", { timeout: 5000 });
  const lintCount = await page.locator(".drawer-panel .cm-lintRange-error").count();
  assert.ok(lintCount >= 1, "Expected live CodeMirror 6 red lint squiggle on invalid schema enum");

  // Discard invalid edit cleanly
  await page.locator(".drawer-footer button", { hasText: /Discard/i }).click();
  await page.waitForFunction(() => !document.querySelector(".drawer-panel"), null, { timeout: 5000 });

  // Open full Dashboard YAML from top-right ⋮ menu and verify inline `+` section widgets in CodeMirror 6
  await page.locator(".icon-menu-btn").click();
  await page.locator(".topbar-menu-item", { hasText: /Dashboard YAML/i }).click();
  await page.waitForSelector(".drawer-panel .cm-editor .cm-content", { timeout: 10000 });
  const scroller = page.locator(".drawer-panel .cm-scroller");
  let addBtns = await page.locator(".drawer-panel .yaml-inline-add-btn").count();
  for (let scroll = 200; addBtns === 0 && scroll <= 1400; scroll += 200) {
    await scroller.evaluate((el, y) => { el.scrollTop = y; }, scroll);
    await page.waitForTimeout(80);
    addBtns = await page.locator(".drawer-panel .yaml-inline-add-btn").count();
  }
  assert.ok(addBtns >= 1, `Expected inline '+' add widgets for dashboard sections, found ${addBtns}`);

  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.querySelector(".drawer-panel"), null, { timeout: 5000 });

  // Open Solr Query JSON from top-right ⋮ menu -> opens inside the shared drawer in read-only CodeMirror 6 mode
  await page.locator(".icon-menu-btn").click();
  await page.locator(".topbar-menu-item", { hasText: /Solr Query JSON/i }).click();
  await page.waitForSelector(".drawer-panel .yaml-editor-readonly .cm-content", { timeout: 10000 });
  const solrJsonText = await page.locator(".drawer-panel .cm-content").textContent();
  assert.ok((solrJsonText || "").includes('"query"'), "Expected formatted Solr JSON inside read-only drawer");
  assert.equal(await page.locator(".diag-pre").count(), 0, "Inline diag-pre card should no longer be rendered");
  assert.ok((await page.locator(".drawer-footer button", { hasText: /Copy JSON/i }).count()) === 1);
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.querySelector(".drawer-panel"), null, { timeout: 5000 });

  // Multi-select hierarchy facet: check 2 root categories without drilling down, then drill into first category and check a child
  const hierFacet = page.locator(".facet-card:has(.hier-check-wrap)").first();
  await hierFacet.locator(".hier-check-wrap").nth(0).click();
  await page.waitForSelector(".breadcrumbs .chip", { timeout: 10000 });
  await hierFacet.locator(".hier-check-wrap").nth(1).click();
  await page.waitForFunction(
    () => {
      const chips = [...document.querySelectorAll(".breadcrumbs .chip")];
      return chips.length === 1 && (chips[0].textContent || "").includes(", ");
    },
    null,
    { timeout: 10000 }
  );

  // Drill into first category via label click -> breadcrumb trail appears without losing selection
  await hierFacet.locator(".facet-item .facet-label").first().click();
  await page.waitForSelector(".hier-trail .hier-crumb", { timeout: 10000 });

  // Clear entire hierarchy selection via per-facet icon button
  await hierFacet.locator(".facet-clear-btn").click();
  await page.waitForFunction(() => document.querySelectorAll(".breadcrumbs .chip").length === 0, null, { timeout: 10000 });

  assertNoRuntimeErrors("YAML Editor, Solr Query JSON drawer, and multi-select hierarchy flow");
});

test("demo_jdbc_store rollup toggle works cleanly when core is loaded", async () => {
  pageErrors = [];
  httpFailures = [];

  const options = await page.locator(".topbar select").first().locator("option").allTextContents();
  if (!options.some((o) => o.includes("demo_jdbc_store"))) {
    return; // Optional project when not seeded in minimal CI fixture
  }

  await page.locator(".topbar select").first().selectOption("demo_jdbc_store");
  await waitForDashboardReady();

  const rollup = page.locator(".rollup-toggle");
  assert.ok((await rollup.count()) > 0, "Expected Roll up by Invoice toggle on demo_jdbc_store");
  await rollup.click();
  await page.waitForTimeout(400);
  await waitForDashboardReady();

  assertNoRuntimeErrors("demo_jdbc_store rollup toggle");
});

test("responsive mobile/tablet viewport (< 960px) renders collapsible filter drawer and keeps topbar menu inside viewport", async () => {
  pageErrors = [];
  httpFailures = [];

  await page.setViewportSize({ width: 800, height: 900 });
  try {
    await page.goto(`${BASE_URL}/?p=demo_retail`, { waitUntil: "domcontentloaded" });
    await waitForDashboardReady();

    // Mobile filters button is visible and opens slide-over sidebar drawer (wait for 200ms slide transition)
    const filtersBtn = page.locator(".mobile-filters-btn");
    await filtersBtn.waitFor({ state: "visible", timeout: 5000 });
    await filtersBtn.click();
    await page.waitForSelector(".sidebar.sidebar-open", { timeout: 5000 });
    await page.waitForFunction(
      () => {
        const el = document.querySelector(".sidebar.sidebar-open");
        return el && el.getBoundingClientRect().x >= -2;
      },
      null,
      { timeout: 3000 }
    );

    const sidebarBox = await page.locator(".sidebar.sidebar-open").boundingBox();
    assert.ok(sidebarBox && sidebarBox.x >= -2 && sidebarBox.width > 200, `Expected open sidebar on screen, got: ${JSON.stringify(sidebarBox)}`);

    // Close sidebar via mobile header Close button
    await page.locator(".sidebar-mobile-header button").click();
    await page.waitForFunction(() => !document.querySelector(".sidebar.sidebar-open"), null, { timeout: 5000 });

    // Topbar tools menu stays fully inside the 800px viewport
    await page.locator(".icon-menu-btn").click();
    await page.waitForSelector(".topbar-menu", { timeout: 5000 });
    const menuBox = await page.locator(".topbar-menu").boundingBox();
    assert.ok(
      menuBox && menuBox.x >= 0 && menuBox.x + menuBox.width <= 802,
      `Expected .topbar-menu within 800px viewport, got: ${JSON.stringify(menuBox)}`
    );
    await page.keyboard.press("Escape");

    assertNoRuntimeErrors("responsive <960px mobile/tablet layout");
  } finally {
    await page.setViewportSize({ width: 1440, height: 900 });
  }
});

test("0-cores empty workspace shows friendly onboarding card, disabled dataset dropdown, and persistent topbar menu", async () => {
  pageErrors = [];
  httpFailures = [];

  await page.route("**/solr/admin/cores*", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ responseHeader: { status: 0 }, status: {} }),
    })
  );
  try {
    await page.goto(`${BASE_URL}/`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector(".empty-workspace-card", { timeout: 10000 });

    // No error banner in 0-cores state
    assert.equal(await page.locator(".error-banner").count(), 0, "0-cores state must not show an error banner");

    // Project dropdown is disabled with placeholder option
    const projectSelect = page.locator(".topbar select").first();
    assert.equal(await projectSelect.isDisabled(), true, "Project dropdown must be disabled when 0 cores exist");
    const optText = (await projectSelect.locator("option").first().textContent())?.trim();
    assert.match(optText || "", /No datasets yet/i);

    // Topbar tools menu is visible and opens with Language + Solr Console
    await page.locator(".icon-menu-btn").click();
    await page.waitForSelector(".topbar-menu", { timeout: 5000 });
    assert.ok((await page.locator(".topbar-menu .topbar-menu-link", { hasText: /Solr Admin Console/i }).count()) === 1);
    await page.keyboard.press("Escape");

    // Onboarding card shows copyable quickstart commands
    const cmdText = (await page.locator(".empty-workspace-card .empty-project-cmd").textContent()) || "";
    assert.ok(cmdText.includes("generate demo_retail") && cmdText.includes("run demo_retail"), `Expected quickstart commands, got: ${cmdText}`);

    assertNoRuntimeErrors("0-cores empty workspace state");
  } finally {
    await page.unroute("**/solr/admin/cores*");
  }
});
