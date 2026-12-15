import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Validator } from "../vendor/cm6-yaml.mjs";
import {
  validateYamlDocument,
  locateYamlPointer,
  parseJsonPointer,
  setValidatorConstructor,
} from "../js/yaml-validator.js";

setValidatorConstructor(Validator);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");

const schemas = {
  dashboard: JSON.parse(fs.readFileSync(path.join(repoRoot, "ui/schemas/dashboard.schema.json"), "utf8")),
  flow: JSON.parse(fs.readFileSync(path.join(repoRoot, "ui/schemas/flow.schema.json"), "utf8")),
};

test("all shipped sample dashboards, flow configs, and hierarchies.yaml pass browser JSON Schema validation with zero diagnostics", () => {
  const projects = [
    "demo_retail",
    "demo_helpdesk",
    "demo_website",
    "demo_finance",
    "demo_wikimedia_live",
    "demo_jdbc_store",
  ];

  for (const proj of projects) {
    const dashDir = path.join(repoRoot, "sample-projects", proj, "dashboards");
    for (const f of fs.readdirSync(dashDir).filter((x) => /\.ya?ml$/i.test(x))) {
      const yaml = fs.readFileSync(path.join(dashDir, f), "utf8");
      const diags = validateYamlDocument(yaml, { mode: "dashboard" }, schemas);
      assert.deepEqual(diags, [], `Expected 0 schema diagnostics for ${proj}/dashboards/${f}, got: ${JSON.stringify(diags)}`);
    }

    const flowDir = path.join(repoRoot, "sample-projects", proj, "flow");
    for (const f of fs.readdirSync(flowDir).filter((x) => /\.ya?ml$/i.test(x))) {
      const yaml = fs.readFileSync(path.join(flowDir, f), "utf8");
      const diags = validateYamlDocument(yaml, { mode: "flow", fileName: f }, schemas);
      assert.deepEqual(diags, [], `Expected 0 schema diagnostics for ${proj}/flow/${f}, got: ${JSON.stringify(diags)}`);
    }
  }
});

test("single enum typo emits exactly 1 diagnostic with zero cascade noise in both dashboard and component modes", () => {
  const dashWithOneTypo = [
    "id: clean",
    "title: Clean",
    "kpis:",
    "  - id: rev",
    "    label: Revenue",
    "    format: currency_bogus",
    "    expr: sum(num_revenue)",
  ].join("\n");

  const dashDiags = validateYamlDocument(dashWithOneTypo, { mode: "dashboard" }, schemas);
  assert.equal(dashDiags.length, 1, `Expected exactly 1 diagnostic (no cascade), got: ${JSON.stringify(dashDiags)}`);
  assert.equal(dashDiags[0].path, "/kpis/0/format");
  assert.equal(dashDiags[0].line, 5);

  const compWithOneTypo = "field: dim_a\nformat: currency_bogus\n";
  const compDiags = validateYamlDocument(compWithOneTypo, { mode: "component", section: "facets", index: 0 }, schemas);
  assert.equal(compDiags.length, 1, `Expected exactly 1 component diagnostic (no wrapper leak), got: ${JSON.stringify(compDiags)}`);
  assert.equal(compDiags[0].path, "/format");
  assert.equal(compDiags[0].line, 1);
});

test("unknown properties relocate to exact child line numbers with crisp message", () => {
  const yaml = [
    "id: test_dash",
    "title: Test",
    "unknown_top: true",
    "kpis:",
    "  - id: k1",
    "    expr: count()",
    "    unknown_kpi_key: 1",
  ].join("\n");

  const diags = validateYamlDocument(yaml, { mode: "dashboard" }, schemas);
  assert.equal(diags.length, 2, `Expected 2 unknown-property diagnostics, got: ${JSON.stringify(diags)}`);
  assert.equal(diags[0].path, "/kpis/0/unknown_kpi_key");
  assert.equal(diags[0].line, 6);
  assert.match(diags[0].message, /Unknown property "unknown_kpi_key"/);
  assert.equal(diags[1].path, "/unknown_top");
  assert.equal(diags[1].line, 2);
  assert.match(diags[1].message, /Unknown property "unknown_top"/);
});

test("dashboard schema supports curation options, chart facet.format, null preset range bounds, and rejects invalid auto_refresh_sec or chart derived", () => {
  const validDash = [
    "id: curated",
    "title: Curated",
    "auto_refresh_sec: 15",
    "curation:",
    "  default_filters: ['dim_status:ACTIVE']",
    "  boost_queries: ['dim_brand:Sony^2']",
    "  pin_ids: ['SKU-1']",
    "  synonyms: { anc: 'noise cancelling' }",
    "presets:",
    "  - id: open_range",
    "    label: Under $100",
    "    rangeFilters:",
    "      num_price: { start: null, end: 100 }",
    "charts:",
    "  - id: price_hist",
    "    type: bar",
    "    facet: { field: num_price, type: range, format: integer, start: 0, end: 500, gap: 100 }",
    "    metrics: [{ id: cnt, expr: count() }]",
  ].join("\n");
  assert.deepEqual(validateYamlDocument(validDash, { mode: "dashboard" }, schemas), []);

  const invalidDash = [
    "id: bad_opts",
    "title: Bad",
    "auto_refresh_sec: 1",
    "charts:",
    "  - id: c1",
    "    type: bar",
    "    facet: { field: dim_a }",
    "    metrics: [{ id: m1, derived: 'sum(a) / count()' }]",
  ].join("\n");
  const diags = validateYamlDocument(invalidDash, { mode: "dashboard" }, schemas);
  assert.ok(diags.some((d) => d.path === "/auto_refresh_sec" && d.line === 2), `Expected auto_refresh_sec=1 error: ${JSON.stringify(diags)}`);
  assert.ok(diags.some((d) => d.path.startsWith("/charts/0/metrics/0") && d.line === 7), `Expected chart derived rejection: ${JSON.stringify(diags)}`);
});

test("flow validation reports crisp dual-source, schema, stream+swap, and hierarchies.yaml errors", () => {
  const dualSource = [
    "mode: upsert",
    "csv:",
    "  file: a.csv",
    "jsonl:",
    "  file: b.jsonl",
    "mapping:",
    "  id: '${id}'",
  ].join("\n");
  const dualDiags = validateYamlDocument(dualSource, { mode: "flow", fileName: "flow.yaml" }, schemas);
  assert.equal(dualDiags.length, 1, `Expected 1 crisp source error (no inverted jdbc/command noise), got: ${JSON.stringify(dualDiags)}`);
  assert.match(dualDiags[0].message, /exactly one source block/i);

  const badFlow = [
    "mode: swap",
    "batch_size: -5",
    "stream:",
    "  enabled: true",
    "command:",
    "  exec: [java, Foo.java]",
    "mapping:",
    "  id: '${id}'",
  ].join("\n");
  const flowDiags = validateYamlDocument(badFlow, { mode: "flow", fileName: "flow.yaml" }, schemas);
  assert.ok(flowDiags.some((d) => d.path === "/batch_size" && d.line === 1), `Expected batch_size error: ${JSON.stringify(flowDiags)}`);
  assert.ok(flowDiags.some((d) => d.message.includes("stream.enabled") && d.line === 0), `Expected stream+swap error: ${JSON.stringify(flowDiags)}`);

  const badHier = [
    "hierarchies:",
    "  org:",
    "    type: bogus_type",
  ].join("\n");
  const hierDiags = validateYamlDocument(badHier, { mode: "flow", fileName: "hierarchies.yaml" }, schemas);
  assert.equal(hierDiags.length, 1, `Expected 1 hierarchies.yaml schema error, got: ${JSON.stringify(hierDiags)}`);
  assert.equal(hierDiags[0].path, "/hierarchies/org/type");
  assert.equal(hierDiags[0].line, 2);
});

test("validateYamlDocument reports duplicate IDs, txt_* sort warnings, and syntax errors with exact lines", () => {
  const dupAndSort = [
    "id: test_dash",
    "title: Test",
    "kpis:",
    "  - id: k1",
    "    expr: count()",
    "  - id: k1",
    "    expr: count()",
    "records_table:",
    "  default_sort: txt_title desc",
    "  columns:",
    "    - field: id",
  ].join("\n");
  const diags = validateYamlDocument(dupAndSort, { mode: "dashboard" }, schemas);
  assert.ok(diags.some((d) => d.message.includes("Duplicate KPI id 'k1'") && d.line === 5));
  assert.ok(diags.some((d) => d.severity === "warning" && d.path === "/records_table/default_sort" && d.line === 8));

  const syntaxErr = validateYamlDocument("id: ok\ntitle: [unterminated\n", { mode: "dashboard" }, schemas);
  assert.equal(syntaxErr.length, 1);
  assert.equal(syntaxErr[0].severity, "error");
});

test("parseJsonPointer and locateYamlPointer decode escaped pointers and inline objects accurately", () => {
  assert.deepEqual(parseJsonPointer("#/charts/0/metrics/1/format"), ["charts", "0", "metrics", "1", "format"]);
  assert.deepEqual(parseJsonPointer("#/a~1b/c~0d"), ["a/b", "c~d"]);

  const doc = "kpis:\n  - { id: rev, format: bogus, expr: count() }\n";
  const loc = locateYamlPointer(doc, ["kpis", "0", "format"]);
  assert.equal(loc.line, 1);
  assert.equal(doc.slice(loc.from, loc.to), "format: bogus");
});
