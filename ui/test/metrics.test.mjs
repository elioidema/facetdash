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
import { formatPieTooltip } from "../js/components/ChartCard.js";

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
