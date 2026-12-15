import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateYamlDocument, locateYamlPointer, parseJsonPointer } from "../js/yaml-validator.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");

const schemas = {
  dashboard: JSON.parse(fs.readFileSync(path.join(repoRoot, "ui/schemas/dashboard.schema.json"), "utf8")),
  flow: JSON.parse(fs.readFileSync(path.join(repoRoot, "ui/schemas/flow.schema.json"), "utf8")),
};

test("all shipped sample dashboards and flow configs pass browser JSON Schema validation with zero diagnostics", () => {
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
    for (const f of fs.readdirSync(flowDir).filter((x) => /\.ya?ml$/i.test(x) && !/^hierarchies\.ya?ml$/i.test(x))) {
      const yaml = fs.readFileSync(path.join(flowDir, f), "utf8");
      const diags = validateYamlDocument(yaml, { mode: "flow", fileName: f }, schemas);
      assert.deepEqual(diags, [], `Expected 0 schema diagnostics for ${proj}/flow/${f}, got: ${JSON.stringify(diags)}`);
    }
  }
});

test("validateYamlDocument reports exact YAML line numbers for schema errors, unknown keys, duplicate IDs, and txt_* sort warnings", () => {
  const brokenDash = [
    "id: test_dash",
    "title: Test",
    "currency: EURO",
    "unknown_top_key: true",
    "kpis:",
    "  - id: k1",
    "    label: First",
    "    format: bogus_fmt",
    "    expr: count()",
    "  - id: k1",
    "    label: Dup",
    "    expr: count()",
    "charts:",
    "  - id: c1",
    "    type: stacked_bar",
    "    facet:",
    "      field: dim_a",
    "records_table:",
    "  default_sort: txt_title desc",
    "  columns:",
    "    - field: id",
  ].join("\n");

  const diags = validateYamlDocument(brokenDash, { mode: "dashboard" }, schemas);
  const currencyErr = diags.find((d) => d.path === "/currency");
  assert.ok(currencyErr, `Expected /currency diagnostic, got: ${JSON.stringify(diags)}`);
  assert.equal(currencyErr.line, 2);

  const fmtErr = diags.find((d) => d.path === "/kpis/0/format");
  assert.ok(fmtErr, `Expected /kpis/0/format diagnostic, got: ${JSON.stringify(diags)}`);
  assert.equal(fmtErr.line, 7);

  const dupErr = diags.find((d) => d.message.includes("Duplicate KPI id 'k1'"));
  assert.ok(dupErr, `Expected duplicate KPI id diagnostic, got: ${JSON.stringify(diags)}`);
  assert.equal(dupErr.line, 9);

  const stackErr = diags.find((d) => d.path === "/charts/0" && d.message.includes("stack_by"));
  assert.ok(stackErr, `Expected missing stack_by diagnostic on /charts/0, got: ${JSON.stringify(diags)}`);
  assert.equal(stackErr.line, 13);

  const sortWarn = diags.find((d) => d.severity === "warning" && d.path === "/records_table/default_sort");
  assert.ok(sortWarn, `Expected txt_title sort warning, got: ${JSON.stringify(diags)}`);
  assert.equal(sortWarn.line, 18);
});

test("validateYamlDocument validates isolated component edits (facets, charts, kpis, records_table) and flow configs", () => {
  const badFacet = "field: dt_order\ntype: date_range\ngap: NOT_A_GAP\n";
  const facetDiags = validateYamlDocument(badFacet, { mode: "component", section: "facets", index: 0 }, schemas);
  assert.ok(facetDiags.some((d) => d.path === "/gap" && d.line === 2), `Expected /gap error on line 2: ${JSON.stringify(facetDiags)}`);

  const badKpis = "- { id: k1, label: Rev, format: bad_fmt, expr: sum(num_rev) }\n";
  const kpiDiags = validateYamlDocument(badKpis, { mode: "component", section: "kpis" }, schemas);
  assert.ok(kpiDiags.some((d) => d.path === "/0/format" && d.line === 0), `Expected inline flow error on line 0: ${JSON.stringify(kpiDiags)}`);

  const badFlow = "mode: swap\nstream:\n  enabled: true\ncommand:\n  exec: [java, Foo.java]\nmapping:\n  id: \"${id}\"\n";
  const flowDiags = validateYamlDocument(badFlow, { mode: "flow" }, schemas);
  assert.ok(flowDiags.some((d) => d.message.includes("stream.enabled") && d.line === 0), `Expected stream+swap error: ${JSON.stringify(flowDiags)}`);

  // YAML syntax error returns line from js-yaml mark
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
