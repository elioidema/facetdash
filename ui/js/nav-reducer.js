import {
  createInitialState,
  normalizeHierPaths,
  toggleHierPath,
} from "./solr-compiler.js";
import { formatValue } from "./metrics.js";

/**
 * Pure reducer managing all FacetDash navigation state transitions (search, filters,
 * hierarchies, ranges, presets, facet limits/sorts, rollup, table sort, pagination).
 */
export function navReducer(state, action) {
  if (!action || !action.type) return state;

  switch (action.type) {
    case "INIT":
      return action.dashboard ? createInitialState(action.dashboard, action.restored) : null;

    case "CLEAR_ALL":
      return action.dashboard ? createInitialState(action.dashboard) : state;

    case "SET_QUERY":
      if (!state) return state;
      return { ...state, q: action.q ?? "", page: 0 };

    case "TOGGLE_TERM": {
      if (!state) return state;
      const { field, value } = action;
      const val = String(value);
      const current = state.filters[field] || [];
      const nextVals = current.includes(val)
        ? current.filter((v) => v !== val)
        : [...current, val];
      const nextFilters = { ...state.filters };
      if (nextVals.length === 0) delete nextFilters[field];
      else nextFilters[field] = nextVals;
      return { ...state, filters: nextFilters, page: 0 };
    }

    case "REFINE_PAIR": {
      if (!state) return state;
      const { rowField, rowVal, colField, colVal } = action;
      const nextFilters = { ...state.filters };
      const addVal = (field, val) => {
        const s = String(val);
        const cur = nextFilters[field] || [];
        if (!cur.includes(s)) nextFilters[field] = [...cur, s];
      };
      addVal(rowField, rowVal);
      addVal(colField, colVal);
      return { ...state, filters: nextFilters, page: 0 };
    }

    case "TOGGLE_HIERARCHY": {
      if (!state) return state;
      const { field, path } = action;
      const nextPaths = toggleHierPath(state.hierFilter[field], path);
      const nextHier = { ...state.hierFilter };
      if (nextPaths.length === 0) delete nextHier[field];
      else nextHier[field] = nextPaths;
      return { ...state, hierFilter: nextHier, page: 0 };
    }

    case "BROWSE_HIERARCHY": {
      if (!state) return state;
      const { field, path } = action;
      const nextBrowse = { ...(state.hierBrowse || {}) };
      if (!path) delete nextBrowse[field];
      else nextBrowse[field] = path;
      return { ...state, hierBrowse: nextBrowse };
    }

    case "TOGGLE_RANGE": {
      if (!state) return state;
      const { field, start, end, label, inclusive = false } = action;
      const nextRanges = { ...state.rangeFilters };
      if (nextRanges[field]?.start === start && nextRanges[field]?.end === end) {
        delete nextRanges[field];
      } else {
        nextRanges[field] = { start, end, label, inclusive };
      }
      return { ...state, rangeFilters: nextRanges, page: 0 };
    }

    case "SET_RANGE": {
      if (!state) return state;
      const { field, start, end, label, inclusive = true } = action;
      return {
        ...state,
        rangeFilters: {
          ...state.rangeFilters,
          [field]: { start, end, label, inclusive },
        },
        page: 0,
      };
    }

    case "CLEAR_FACET": {
      if (!state) return state;
      const { field } = action;
      const nextFilters = { ...state.filters };
      const nextHier = { ...state.hierFilter };
      const nextRanges = { ...state.rangeFilters };
      delete nextFilters[field];
      delete nextHier[field];
      delete nextRanges[field];
      return {
        ...state,
        filters: nextFilters,
        hierFilter: nextHier,
        rangeFilters: nextRanges,
        page: 0,
      };
    }

    case "APPLY_PRESET": {
      const { dashboard, preset } = action;
      if (!dashboard || !preset) return state;
      const presetBrowse = {};
      if (preset.hierFilter && typeof preset.hierFilter === "object") {
        for (const [field, rawVal] of Object.entries(preset.hierFilter)) {
          const paths = normalizeHierPaths(rawVal);
          if (paths.length === 1) {
            const p = paths[0];
            const slashIdx = p.indexOf("/");
            const depth = slashIdx > 0 ? parseInt(p.slice(0, slashIdx), 10) : 0;
            const segs = slashIdx > 0 ? p.slice(slashIdx + 1).split("/") : [];
            if (depth > 0 && segs.length > 1) {
              presetBrowse[field] = `${depth - 1}/${segs.slice(0, -1).join("/")}`;
            }
          }
        }
      }
      return createInitialState(dashboard, {
        q: preset.q || "",
        filters: preset.filters || {},
        hierFilter: preset.hierFilter || {},
        hierBrowse: presetBrowse,
        rangeFilters: preset.rangeFilters || {},
        rollup: typeof preset.rollup === "boolean" ? preset.rollup : Boolean(dashboard.default_rollup?.enabled),
        sort: preset.sort || dashboard.records_table?.default_sort || "score desc",
      });
    }

    case "SET_FACET_SEARCH": {
      if (!state) return state;
      return {
        ...state,
        facetSearch: { ...state.facetSearch, [action.field]: action.value ?? "" },
      };
    }

    case "EXPAND_FACET_LIMIT": {
      if (!state) return state;
      const step = action.step ?? 15;
      return {
        ...state,
        facetLimits: { ...state.facetLimits, [action.field]: (action.currentLimit || 15) + step },
      };
    }

    case "RESET_FACET_LIMIT": {
      if (!state) return state;
      const next = { ...state.facetLimits };
      delete next[action.field];
      return { ...state, facetLimits: next };
    }

    case "TOGGLE_FACET_SORT": {
      if (!state) return state;
      const nextSort = action.currentSort === "metric_desc" ? "count_desc" : "metric_desc";
      return {
        ...state,
        facetSorts: { ...state.facetSorts, [action.field]: nextSort },
      };
    }

    case "TOGGLE_SORT": {
      if (!state) return state;
      const cur = state.sort || "";
      const nextSort = cur === `${action.field} desc` ? `${action.field} asc` : `${action.field} desc`;
      return { ...state, sort: nextSort, page: 0 };
    }

    case "SET_ROLLUP": {
      if (!state) return state;
      return { ...state, rollup: Boolean(action.enabled), page: 0 };
    }

    case "SET_PAGE": {
      if (!state) return state;
      return { ...state, page: Math.max(0, Number(action.page) || 0) };
    }

    default:
      return state;
  }
}

export function hasNavFilters(navState) {
  return Boolean(
    navState && (
      Boolean(navState.q) ||
      Object.keys(navState.filters || {}).length > 0 ||
      Object.keys(navState.hierFilter || {}).length > 0 ||
      Object.keys(navState.rangeFilters || {}).length > 0
    )
  );
}

export function hasNavViewChanges(dashboard, navState) {
  if (!navState) return false;
  const defaultRollupEnabled = Boolean(dashboard?.default_rollup?.enabled);
  const defaultSort = dashboard?.records_table?.default_sort || "score desc";
  return Boolean(
    hasNavFilters(navState) ||
    Boolean(navState.rollup) !== defaultRollupEnabled ||
    (navState.sort && navState.sort !== defaultSort)
  );
}

export function upsertPresetInDashboard(dashboard, navState, rawLabel) {
  const label = String(rawLabel || "").trim();
  if (!dashboard || !navState || !label) return null;

  const existing = [...(dashboard.presets || [])];
  const matchIdx = existing.findIndex((p) => (p.label || "").toLowerCase() === label.toLowerCase());

  const baseSlug = label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || "preset";
  let id = matchIdx >= 0 ? (existing[matchIdx].id || baseSlug) : baseSlug;
  if (matchIdx < 0) {
    const usedIds = new Set(existing.map((p) => p.id));
    let n = 2;
    while (usedIds.has(id)) {
      id = `${baseSlug}_${n++}`;
    }
  }

  const entry = { id, label };
  if (navState.q && navState.q.trim()) entry.q = navState.q.trim();
  if (navState.filters && Object.keys(navState.filters).length > 0) {
    entry.filters = JSON.parse(JSON.stringify(navState.filters));
  }
  if (navState.hierFilter && Object.keys(navState.hierFilter).length > 0) {
    entry.hierFilter = JSON.parse(JSON.stringify(navState.hierFilter));
  }
  if (navState.rangeFilters && Object.keys(navState.rangeFilters).length > 0) {
    entry.rangeFilters = JSON.parse(JSON.stringify(navState.rangeFilters));
  }
  const defaultRollup = Boolean(dashboard.default_rollup?.enabled);
  if (Boolean(navState.rollup) !== defaultRollup) {
    entry.rollup = Boolean(navState.rollup);
  }
  const defaultSort = dashboard.records_table?.default_sort || "score desc";
  if (navState.sort && navState.sort !== defaultSort) {
    entry.sort = navState.sort;
  }

  if (matchIdx >= 0) existing[matchIdx] = entry;
  else existing.push(entry);

  let nextDashboard;
  if (Object.prototype.hasOwnProperty.call(dashboard, "presets")) {
    nextDashboard = JSON.parse(JSON.stringify(dashboard));
    nextDashboard.presets = existing;
  } else {
    nextDashboard = {};
    let inserted = false;
    for (const [k, v] of Object.entries(JSON.parse(JSON.stringify(dashboard)))) {
      if (!inserted && (k === "default_rollup" || k === "kpis" || k === "facets")) {
        nextDashboard.presets = existing;
        inserted = true;
      }
      nextDashboard[k] = v;
    }
    if (!inserted) nextDashboard.presets = existing;
  }

  return { nextDashboard, id, label, updated: matchIdx >= 0 };
}

export function removePresetFromDashboard(dashboard, presetKey) {
  if (!dashboard) return null;
  const nextDashboard = JSON.parse(JSON.stringify(dashboard));
  nextDashboard.presets = (nextDashboard.presets || []).filter((p) => (p.id || p.label) !== presetKey);
  return nextDashboard;
}

export function getFieldLabel(dashboard, field) {
  if (!field) return "";
  const facet = (dashboard?.facets || []).find((f) => f.field === field);
  if (facet?.label) return facet.label;
  const col = (dashboard?.records_table?.columns || []).find((c) => c.field === field);
  if (col?.label) return col.label;
  for (const pv of dashboard?.pivots || []) {
    if (pv.rows?.field === field && pv.rows?.label) return pv.rows.label;
    if (pv.cols?.field === field && pv.cols?.label) return pv.cols.label;
  }
  return String(field)
    .replace(/^(dim|hier|num|int|dt|txt|bool)_/i, "")
    .replace(/_/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export function formatDashboardName(fileName) {
  if (!fileName) return "";
  return String(fileName)
    .replace(/\.(ya?ml|json)$/i, "")
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export function formatRangeChipLabel(dashboard, field, range, formatOpts, t) {
  if (range?.label) return range.label;
  const fDef = (dashboard?.facets || []).find((f) => f.field === field);
  const start = range?.start;
  const end = range?.end;
  if (fDef?.type === "date_range" || field.startsWith("dt_")) {
    const s = start && start !== "*" ? String(start).slice(0, 10) : "…";
    const e = end && end !== "*" ? String(end).slice(0, 10) : "…";
    return t ? t("facet.rangeTo", { start: s, end: e }) : `${s} to ${e}`;
  }
  const isPlainNum = fDef?.format === "number" || fDef?.format === "integer";
  const sym = isPlainNum ? "" : (formatOpts?.currencySymbol || "$");
  const s = start !== undefined && start !== null && start !== "" && start !== "*" ? `${sym}${start}` : `${sym}0`;
  const e = end !== undefined && end !== null && end !== "" && end !== "*" ? `${sym}${end}` : "∞";
  return `${s} – ${e}`;
}

export function formatInspectorValue(dashboard, field, value, formatOpts) {
  if (value === null || value === undefined) return "—";
  if (field.startsWith("hier_")) {
    const arr = Array.isArray(value) ? value : [value];
    const parsed = arr
      .map((s) => String(s))
      .map((s) => {
        const idx = s.indexOf("/");
        const depth = idx > 0 ? parseInt(s.slice(0, idx), 10) : -1;
        return { depth: Number.isNaN(depth) ? -1 : depth, path: idx > 0 ? s.slice(idx + 1) : s };
      })
      .sort((a, b) => b.depth - a.depth);
    if (parsed.length > 0 && parsed[0].depth >= 0) {
      return parsed[0].path.replace(/\//g, " › ");
    }
  }
  const col = (dashboard?.records_table?.columns || []).find((c) => c.field === field);
  if (col?.format) {
    return formatValue(value, col.format === "currency" ? "currency_full" : col.format, formatOpts);
  }
  if (field.startsWith("dt_") && !Array.isArray(value)) {
    return formatValue(value, "date", formatOpts);
  }
  return Array.isArray(value) ? value.join(", ") : String(value);
}

export function formatSortLabel(dashboard, sortStr, t) {
  if (!sortStr) return "";
  const parts = String(sortStr).trim().split(/\s+/);
  const field = parts[0];
  const dir = (parts[1] || "").toLowerCase();
  if (field === "score") {
    const rel = t ? t("table.relevance") : "Relevance";
    return dir ? `${rel} ${dir}` : rel;
  }
  const label = getFieldLabel(dashboard, field);
  return dir ? `${label} ${dir}` : label;
}

export function groupChartRows(charts) {
  const rows = [];
  if (!charts?.length) return rows;
  let currentRow = [];
  for (const item of charts) {
    if (item.isNewline) {
      if (currentRow.length > 0) {
        rows.push(currentRow);
        currentRow = [];
      }
      continue;
    }
    currentRow.push(item);
  }
  if (currentRow.length > 0) rows.push(currentRow);
  return rows;
}
