import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  readUrlState,
  writeUrlState,
  shouldLoadDashboard,
  resolveDashboardSelection,
} from "../js/state.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appJsPath = path.resolve(__dirname, "..", "js", "app.js");

test("readUrlState and writeUrlState round-trip project, dashboard, and compact navState", () => {
  const calls = [];
  globalThis.window = {
    location: { pathname: "/", search: "" },
    history: {
      pushState(_s, _t, url) {
        calls.push({ kind: "push", url });
        globalThis.window.location.search = url.includes("?") ? url.slice(url.indexOf("?")) : "";
      },
      replaceState(_s, _t, url) {
        calls.push({ kind: "replace", url });
        globalThis.window.location.search = url.includes("?") ? url.slice(url.indexOf("?")) : "";
      },
    },
  };

  writeUrlState(
    "demo_retail",
    "sales_explorer.yaml",
    {
      q: "anc",
      filters: { dim_brand: ["Sony"] },
      hierFilter: { hier_category: "1/Electronics/Audio" },
      rangeFilters: {},
      rollup: true,
      sort: "num_revenue desc",
      page: 2,
    },
    false
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, "push");

  const parsed = readUrlState();
  assert.equal(parsed.project, "demo_retail");
  assert.equal(parsed.dashFile, "sales_explorer.yaml");
  assert.deepEqual(parsed.nav, {
    q: "anc",
    filters: { dim_brand: ["Sony"] },
    hierFilter: { hier_category: "1/Electronics/Audio" },
    rollup: true,
    sort: "num_revenue desc",
    page: 2,
  });

  // Malformed ?s= parameter degrades gracefully to null nav
  globalThis.window.location.search = "?p=demo_retail&s=%7Bbroken";
  assert.equal(readUrlState().nav, null);
});

test("switching projects never loads a stale dashboard filename from the previous project (no 404 race)", async () => {
  const projectDashboards = {
    demo_website: ["acquisition_funnel.yaml", "traffic_overview.yaml"],
    demo_helpdesk: ["sla_en_teams.yaml", "support_overzicht.yaml"],
  };

  // Before new project's dashboards arrive, old dashFile must be rejected
  assert.equal(shouldLoadDashboard("demo_helpdesk", "traffic_overview.yaml", []), false);
  // Even after demo_helpdesk dashboards load, old demo_website filename must be rejected
  assert.equal(
    shouldLoadDashboard("demo_helpdesk", "traffic_overview.yaml", projectDashboards.demo_helpdesk),
    false
  );
  // Valid pair is allowed
  assert.equal(
    shouldLoadDashboard("demo_helpdesk", "support_overzicht.yaml", projectDashboards.demo_helpdesk),
    true
  );

  // resolveDashboardSelection prefers requested file only when it belongs to the new project
  assert.deepEqual(
    resolveDashboardSelection(projectDashboards.demo_helpdesk, "traffic_overview.yaml"),
    { dashFile: "sla_en_teams.yaml", consumedRequested: false }
  );
  assert.deepEqual(
    resolveDashboardSelection(projectDashboards.demo_helpdesk, "support_overzicht.yaml"),
    { dashFile: "support_overzicht.yaml", consumedRequested: true }
  );

  // Simulate full project switch sequence (demo_website -> demo_helpdesk) and assert zero invalid fetches
  const requestedUrls = [];
  let state = { project: "demo_website", dashboards: projectDashboards.demo_website, dashFile: "traffic_overview.yaml" };

  // Step 1: selectProject resets dashboards & dashFile atomically
  state = { project: "demo_helpdesk", dashboards: [], dashFile: "" };
  if (shouldLoadDashboard(state.project, state.dashFile, state.dashboards)) {
    requestedUrls.push(`/projects/${state.project}/dashboards/${state.dashFile}`);
  }
  assert.deepEqual(requestedUrls, [], "Must not fetch any dashboard before new project list loads");

  // Step 2: listDashboards resolves for demo_helpdesk
  const files = await Promise.resolve(projectDashboards[state.project]);
  const { dashFile: nextFile } = resolveDashboardSelection(files, "");
  state = { ...state, dashboards: files, dashFile: nextFile };
  if (shouldLoadDashboard(state.project, state.dashFile, state.dashboards)) {
    requestedUrls.push(`/projects/${state.project}/dashboards/${state.dashFile}`);
  }
  assert.deepEqual(requestedUrls, ["/projects/demo_helpdesk/dashboards/sla_en_teams.yaml"]);

  // Regression guard: confirm app.js wires selectProject into TopBar and guards dashboard loading
  const appSrc = fs.readFileSync(appJsPath, "utf8");
  const topBarSrc = fs.readFileSync(path.join(path.dirname(appJsPath), "components", "TopBar.js"), "utf8");
  assert.ok(appSrc.includes("onSelectProject=${selectProject}"), "App must wire selectProject into TopBar");
  assert.ok(topBarSrc.includes("onChange=${(e) => onSelectProject(e.target.value)}"), "TopBar project dropdown must call onSelectProject");
  assert.ok(appSrc.includes("if (!shouldLoadDashboard(project, dashFile, dashboards)) return;"), "Dashboard effect must guard with shouldLoadDashboard");
});
