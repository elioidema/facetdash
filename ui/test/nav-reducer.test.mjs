import test from "node:test";
import assert from "node:assert/strict";
import {
  navReducer,
  hasNavFilters,
  hasNavViewChanges,
  upsertPresetInDashboard,
  removePresetFromDashboard,
  getFieldLabel,
  formatDashboardName,
  formatRangeChipLabel,
  formatInspectorValue,
  formatSortLabel,
  groupChartRows,
} from "../js/nav-reducer.js";
import { getFormatOptions } from "../js/metrics.js";

const dash = {
  id: "sales",
  title: "Sales",
  currency: "EUR",
  default_rollup: { field: "rollup_id", enabled: false },
  facets: [
    { field: "dim_brand", label: "Brand", type: "terms" },
    { field: "dim_region", label: "Region", type: "terms" },
    { field: "hier_category", label: "Category", type: "hierarchy" },
    { field: "num_price", label: "Price", type: "range" },
    { field: "dt_order", label: "Order Date", type: "date_range" },
  ],
  records_table: {
    default_sort: "dt_order desc",
    columns: [
      { field: "txt_title", label: "Product" },
      { field: "num_sales", label: "Sales", format: "currency" },
      { field: "hier_category", label: "Category" },
    ],
  },
};

test("navReducer handles INIT, term toggles, pair refinement, clear facet, and reset to null", () => {
  assert.equal(navReducer(null, { type: "INIT", dashboard: null }), null);

  let state = navReducer(null, { type: "INIT", dashboard: dash });
  assert.equal(state.sort, "dt_order desc");
  assert.equal(hasNavFilters(state), false);

  state = navReducer(state, { type: "SET_PAGE", page: 3 });
  assert.equal(state.page, 3);

  // Toggle term on/off resets page to 0
  state = navReducer(state, { type: "TOGGLE_TERM", field: "dim_brand", value: "Sony" });
  assert.deepEqual(state.filters.dim_brand, ["Sony"]);
  assert.equal(state.page, 0);
  assert.equal(hasNavFilters(state), true);

  state = navReducer(state, { type: "TOGGLE_TERM", field: "dim_brand", value: "Bose" });
  assert.deepEqual(state.filters.dim_brand, ["Sony", "Bose"]);

  state = navReducer(state, { type: "TOGGLE_TERM", field: "dim_brand", value: "Sony" });
  assert.deepEqual(state.filters.dim_brand, ["Bose"]);

  // Refine pair adds both row and col without duplicates
  state = navReducer(state, { type: "REFINE_PAIR", rowField: "dim_brand", rowVal: "Bose", colField: "dim_region", colVal: "EMEA" });
  assert.deepEqual(state.filters.dim_brand, ["Bose"]);
  assert.deepEqual(state.filters.dim_region, ["EMEA"]);

  // Clear facet removes field cleanly
  state = navReducer(state, { type: "CLEAR_FACET", field: "dim_brand" });
  assert.equal(state.filters.dim_brand, undefined);
  assert.deepEqual(state.filters.dim_region, ["EMEA"]);

  state = navReducer(state, { type: "CLEAR_ALL", dashboard: dash });
  assert.equal(hasNavFilters(state), false);
});

test("navReducer handles hierarchy multi-select, browse path, ranges, facet limits/sorts, rollup, and table sort", () => {
  let state = navReducer(null, { type: "INIT", dashboard: dash });

  // Hierarchy browse + multi-select
  state = navReducer(state, { type: "BROWSE_HIERARCHY", field: "hier_category", path: "0/Electronics" });
  assert.equal(state.hierBrowse.hier_category, "0/Electronics");
  state = navReducer(state, { type: "TOGGLE_HIERARCHY", field: "hier_category", path: "1/Electronics/Audio" });
  state = navReducer(state, { type: "TOGGLE_HIERARCHY", field: "hier_category", path: "1/Electronics/Video" });
  assert.deepEqual(state.hierFilter.hier_category, ["1/Electronics/Audio", "1/Electronics/Video"]);
  state = navReducer(state, { type: "BROWSE_HIERARCHY", field: "hier_category", path: null });
  assert.equal(state.hierBrowse.hier_category, undefined);

  // Ranges: TOGGLE_RANGE toggles on/off; SET_RANGE always applies
  state = navReducer(state, { type: "TOGGLE_RANGE", field: "num_price", start: 0, end: 500, label: "€0 – €500" });
  assert.equal(state.rangeFilters.num_price.end, 500);
  state = navReducer(state, { type: "TOGGLE_RANGE", field: "num_price", start: 0, end: 500, label: "€0 – €500" });
  assert.equal(state.rangeFilters.num_price, undefined);
  state = navReducer(state, { type: "SET_RANGE", field: "num_price", start: 100, end: 300, label: "€100 – €300", inclusive: true });
  assert.equal(state.rangeFilters.num_price.inclusive, true);

  // Facet search, limit expansion/reset, facet sort
  state = navReducer(state, { type: "SET_FACET_SEARCH", field: "dim_brand", value: "son" });
  assert.equal(state.facetSearch.dim_brand, "son");
  state = navReducer(state, { type: "EXPAND_FACET_LIMIT", field: "dim_brand", currentLimit: 15, step: 15 });
  assert.equal(state.facetLimits.dim_brand, 30);
  state = navReducer(state, { type: "RESET_FACET_LIMIT", field: "dim_brand" });
  assert.equal(state.facetLimits.dim_brand, undefined);
  state = navReducer(state, { type: "TOGGLE_FACET_SORT", field: "dim_brand", currentSort: "metric_desc" });
  assert.equal(state.facetSorts.dim_brand, "count_desc");

  // Table sort & rollup
  state = navReducer(state, { type: "TOGGLE_SORT", field: "num_sales" });
  assert.equal(state.sort, "num_sales desc");
  state = navReducer(state, { type: "TOGGLE_SORT", field: "num_sales" });
  assert.equal(state.sort, "num_sales asc");
  state = navReducer(state, { type: "SET_ROLLUP", enabled: true });
  assert.equal(state.rollup, true);
  assert.equal(hasNavViewChanges(dash, state), true);
});

test("navReducer APPLY_PRESET and preset CRUD helpers round-trip cleanly", () => {
  let state = navReducer(null, { type: "INIT", dashboard: dash });
  state = navReducer(state, { type: "SET_QUERY", q: "headphones" });
  state = navReducer(state, { type: "TOGGLE_HIERARCHY", field: "hier_category", path: "1/Electronics/Audio" });
  state = navReducer(state, { type: "SET_ROLLUP", enabled: true });

  const created = upsertPresetInDashboard(dash, state, "Audio Rollup");
  assert.equal(created.updated, false);
  assert.equal(created.id, "audio_rollup");
  assert.equal(created.nextDashboard.presets.length, 1);

  // Applying preset restores filters and sets hierBrowse to parent level ("0/Electronics")
  const applied = navReducer(null, { type: "APPLY_PRESET", dashboard: created.nextDashboard, preset: created.nextDashboard.presets[0] });
  assert.equal(applied.q, "headphones");
  assert.deepEqual(applied.hierFilter.hier_category, ["1/Electronics/Audio"]);
  assert.equal(applied.hierBrowse.hier_category, "0/Electronics");
  assert.equal(applied.rollup, true);

  // Updating same preset label updates in place without duplicating
  const updated = upsertPresetInDashboard(created.nextDashboard, applied, "audio rollup");
  assert.equal(updated.updated, true);
  assert.equal(updated.nextDashboard.presets.length, 1);

  const removed = removePresetFromDashboard(updated.nextDashboard, "audio_rollup");
  assert.equal(removed.presets.length, 0);
});

test("formatting and chart row grouping helpers work consistently across components", () => {
  const eur = getFormatOptions(dash, {});
  assert.equal(getFieldLabel(dash, "dim_brand"), "Brand");
  assert.equal(getFieldLabel(dash, "num_sales"), "Sales");
  assert.equal(getFieldLabel(dash, "dim_unknown_field"), "Unknown Field");
  assert.equal(formatDashboardName("actuals_vs_budget.yaml"), "Actuals Vs Budget");

  assert.equal(
    formatInspectorValue(dash, "hier_category", ["0/Electronics", "1/Electronics/Audio", "2/Electronics/Audio/ANC"], eur),
    "Electronics › Audio › ANC"
  );
  assert.equal(
    formatRangeChipLabel(dash, "dt_order", { start: "2026-01-01T00:00:00Z", end: "2026-02-01T00:00:00Z" }, eur),
    "2026-01-01 to 2026-02-01"
  );
  assert.equal(formatSortLabel(dash, "num_sales desc"), "Sales desc");
  assert.equal(formatSortLabel(dash, "score desc"), "Relevance desc");

  const rows = groupChartRows([
    { def: { id: "c1" } },
    { def: { id: "c2" } },
    { isNewline: true },
    { def: { id: "c3" } },
  ]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].length, 2);
  assert.equal(rows[1].length, 1);
});
