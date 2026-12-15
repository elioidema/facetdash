import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseYamlText } from "../js/discovery.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");

const uiFiles = [
  "ui/js/discovery.js",
  "ui/js/metrics.js",
  "ui/js/nav-reducer.js",
  "ui/js/solr-utils.js",
  "ui/js/solr-parser.js",
  "ui/js/solr-compiler.js",
  "ui/js/state.js",
  "ui/js/yaml-assist.js",
  "ui/js/yaml-validator.js",
  "ui/js/hooks/useSolrQuery.js",
  "ui/js/hooks/useTypeahead.js",
  "ui/js/i18n/en.js",
  "ui/js/i18n/nl.js",
  "ui/js/i18n/index.js",
  "ui/js/components/Icons.js",
  "ui/js/components/TopBar.js",
  "ui/js/components/FacetSidebar.js",
  "ui/js/components/ActiveFiltersBar.js",
  "ui/js/components/PresetsBar.js",
  "ui/js/components/KpiStrip.js",
  "ui/js/components/ChartCard.js",
  "ui/js/components/PivotCard.js",
  "ui/js/components/RecordsTable.js",
  "ui/js/components/RecordInspectorModal.js",
  "ui/js/components/YamlEditorDrawer.js",
  "ui/js/app.js",
];

test("all UI ES module relative imports resolve to real files and matching named exports", () => {
  for (const rel of uiFiles) {
    const abs = path.join(repoRoot, rel);
    const src = fs.readFileSync(abs, "utf8");
    const importRe = /import\s*\{([^}]+)\}\s*from\s*"([^"]+)"/g;
    let m;
    while ((m = importRe.exec(src)) !== null) {
      const names = m[1]
        .split(",")
        .map((s) => s.trim().split(/\s+as\s+/)[0].trim())
        .filter(Boolean);
      const target = path.resolve(path.dirname(abs), m[2]);
      assert.ok(fs.existsSync(target), `Missing import target ${m[2]} referenced from ${rel}`);
      const targetSrc = fs.readFileSync(target, "utf8");
      for (const name of names) {
        const hasExport =
          new RegExp(`export\\s+(?:async\\s+)?(?:function|const|let|var|class)\\s+${name}\\b`).test(targetSrc) ||
          new RegExp(`export\\s*\\{[^}]*\\b(?:as\\s+)?${name}\\b`).test(targetSrc);
        assert.ok(hasExport, `Missing export '${name}' in ${m[2]} (imported by ${rel})`);
      }
    }
  }
});

test("shipped config.yaml and all sample project dashboards parse cleanly as valid YAML", () => {
  const cfg = parseYamlText(fs.readFileSync(path.join(repoRoot, "solr-config/config.yaml"), "utf8"));
  assert.equal(typeof cfg.port, "number");
  assert.ok(cfg.currency, "config.yaml should declare a default currency");

  for (const projName of ["demo_retail", "demo_helpdesk", "demo_website", "demo_finance", "demo_wikimedia_live", "demo_jdbc_store"]) {
    const dashDir = path.join(repoRoot, "sample-projects", projName, "dashboards");
    const files = fs.readdirSync(dashDir).filter((f) => /\.ya?ml$/i.test(f));
    assert.ok(files.length >= 1, `Expected at least 1 dashboard in ${projName}`);

    for (const f of files) {
      const parsed = parseYamlText(fs.readFileSync(path.join(dashDir, f), "utf8"));
      assert.ok(parsed.id, `${projName}/${f} missing id`);
      assert.ok(parsed.title, `${projName}/${f} missing title`);
      assert.ok(Array.isArray(parsed.kpis) && parsed.kpis.length > 0, `${projName}/${f} missing kpis`);
      assert.ok(Array.isArray(parsed.facets) && parsed.facets.length > 0, `${projName}/${f} missing facets`);
    }
  }
});
