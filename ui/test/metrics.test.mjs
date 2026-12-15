import test from "node:test";
import assert from "node:assert/strict";
import {
  getCurrencySymbol,
  getFormatOptions,
  formatValue,
  parseDerivedExpr,
  evalDerived,
  escapeHtml,
} from "../js/metrics.js";
import { formatPieTooltip, formatAxisTooltip } from "../js/components/ChartCard.js";
import { computeHeatmapCellStyle } from "../js/components/PivotCard.js";
import { buildFlowRunCommand } from "../js/components/YamlEditorDrawer.js";

test("getFormatOptions resolves dashboard > engineConfig > USD precedence", () => {
  assert.deepEqual(getFormatOptions({}, {}), { currency: "USD", locale: "en-US", currencySymbol: "$" });
  assert.deepEqual(getFormatOptions({}, { currency: "EUR" }), { currency: "EUR", locale: "en-US", currencySymbol: "€" });
  assert.deepEqual(
    getFormatOptions({ currency: "gbp" }, { currency: "EUR", locale: "nl-NL" }),
    { currency: "GBP", locale: "nl-NL", currencySymbol: "£" }
  );
  // Invalid currency code falls back safely without throwing
  const bad = getFormatOptions({ currency: "NOT_A_CODE", locale: "en-US" });
  assert.equal(bad.currency, "NOT_A_CODE");
  assert.equal(bad.currencySymbol, "NOT_A_CODE");
});

test("formatValue formats currencies, compact scales, negatives, integers, dates, and percentages", () => {
  const eur = getFormatOptions({ currency: "EUR", locale: "en-US" });
  assert.equal(formatValue(null, "currency", eur), "—");
  assert.equal(formatValue(undefined, "number", eur), "—");
  assert.equal(formatValue(Number.NaN, "integer", eur), "—");

  assert.equal(formatValue(1_500_000, "currency", eur), "€1.50M");
  assert.equal(formatValue(-1_500_000, "currency", eur), "-€1.50M");
  assert.equal(formatValue(25_000, "currency", eur), "€25.0K");
  assert.equal(formatValue(2_500_000_000, "currency", eur), "€2.50B");
  assert.ok(formatValue(42.5, "currency_full", eur).includes("€"));
  assert.equal(formatValue(0.3456, "percent", eur), "34.6%");
  assert.equal(formatValue("2026-05-12T10:00:00Z", "date", eur), "2026-05-12");
  assert.equal(formatValue("2026-05-12T10:45:30Z", "datetime", eur), "2026-05-12 10:45");
  assert.equal(formatValue(-2_500_000, "number", eur), "-2.50M");
  assert.equal(formatValue(1234.6, "integer", eur), "1,235");
  assert.equal(getCurrencySymbol("USD", "en-US"), "$");
});

test("parseDerivedExpr and evalDerived evaluate binary ratio expressions safely", () => {
  const parsed = parseDerivedExpr("sum(num_profit) / sum(num_revenue)");
  assert.deepEqual(parsed, { left: "sum(num_profit)", op: "/", right: "sum(num_revenue)" });
  assert.equal(evalDerived(parsed, 30, 100), 0.3);
  assert.equal(evalDerived(parsed, 30, 0), 0);

  assert.equal(evalDerived(parseDerivedExpr("a + b"), 10, 5), 15);
  assert.equal(evalDerived(parseDerivedExpr("a - b"), 10, 5), 5);
  assert.equal(evalDerived(parseDerivedExpr("a * b"), 10, 5), 50);
  assert.equal(parseDerivedExpr("invalid_single_term"), null);
});

test("escapeHtml and formatPieTooltip neutralize XSS payloads in untrusted facet values", () => {
  assert.equal(
    escapeHtml(`<img src=x onerror="alert('xss')">&`),
    `&lt;img src=x onerror=&quot;alert(&#39;xss&#39;)&quot;&gt;&amp;`
  );
  const eur = getFormatOptions({ currency: "EUR", locale: "en-US" });
  const tip = formatPieTooltip(
    { name: `<script>alert(1)</script>`, value: 1250, percent: 42.5 },
    "currency",
    eur
  );
  assert.ok(!tip.includes("<script>"), "Tooltip must never contain raw <script> tags");
  assert.ok(tip.startsWith("&lt;script&gt;alert(1)&lt;/script&gt;: <b>"));
  assert.ok(tip.includes("(42.5%)"));
});

test("formatAxisTooltip formats dual-axis series with their own metric formats and escapes HTML", () => {
  const eur = getFormatOptions({ currency: "EUR", locale: "en-US" });
  const metrics = [
    { label: "Sales", format: "currency" },
    { label: "Line Items", format: "integer" },
  ];
  const tip = formatAxisTooltip(
    [
      { axisValueLabel: "2026-03", seriesIndex: 0, seriesName: "Sales", value: 12500, marker: "<span></span>" },
      { axisValueLabel: "2026-03", seriesIndex: 1, seriesName: "<b>Items</b>", value: 420, marker: "<span></span>" },
    ],
    metrics,
    eur
  );
  assert.ok(tip.includes("€12.5K"), "Primary axis uses currency format");
  assert.ok(tip.includes("420"), "Secondary axis uses integer format");
  assert.ok(!tip.includes("€420"), "Secondary axis must not inherit primary currency symbol");
  assert.ok(tip.includes("&lt;b&gt;Items&lt;/b&gt;"), "Series names must be HTML-escaped");
});

test("computeHeatmapCellStyle shades both positive (blue) and negative (red) pivot values", () => {
  const pos = computeHeatmapCellStyle(80, 100);
  const neg = computeHeatmapCellStyle(-80, 100);
  const zero = computeHeatmapCellStyle(0, 100);
  assert.ok(pos.includes("rgba(37, 99, 235,"), "Positive values use blue shading");
  assert.ok(neg.includes("rgba(220, 38, 38,"), "Negative values use red shading");
  assert.equal(zero, "");
  assert.equal(computeHeatmapCellStyle(null, 100), "");
});

test("buildFlowRunCommand adapts to OS and includes --file for non-default flow filenames", () => {
  assert.equal(buildFlowRunCommand("demo_retail", "flow.yaml", false), "./engine/bin/flow.sh run demo_retail");
  assert.equal(buildFlowRunCommand("demo_retail", "flow.yaml", true), ".\\engine\\bin\\flow.cmd run demo_retail");
  assert.equal(
    buildFlowRunCommand("demo_finance", "budget.yaml", false),
    "./engine/bin/flow.sh run demo_finance --file budget.yaml"
  );
  assert.equal(
    buildFlowRunCommand("demo_finance", "budget.yaml", true),
    ".\\engine\\bin\\flow.cmd run demo_finance --file budget.yaml"
  );
  assert.equal(
    buildFlowRunCommand("demo_finance", "hierarchies.yaml", false),
    "./engine/bin/flow.sh run demo_finance"
  );
});
