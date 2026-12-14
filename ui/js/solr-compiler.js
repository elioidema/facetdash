import { parseDerivedExpr, evalDerived, getCurrencySymbol } from "./metrics.js";

/**
 * Translates user-friendly aggregation aliases into native Solr JSON Facet functions
 * while preserving full backwards compatibility with native Solr syntax (e.g. hll(), unique()).
 */
export function isFacetMetricSortable(def) {
  if (!def || !def.metric || def.type === "range" || def.type === "date_range") return false;
  return compileMetricExpr(def.metric).kind === "scalar";
}

export function isColumnSortable(col, schemaFields = []) {
  if (!col || !col.field || col.sortable === false) return false;
  const field = String(col.field);
  if (field === "_text_" || field.startsWith("txt_")) return false;
  if (Array.isArray(schemaFields) && schemaFields.length > 0) {
    const meta = schemaFields.find((f) => f && f.name === field);
    if (meta?.type && /^text/i.test(String(meta.type))) return false;
  }
  return true;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidIsoDate(s) {
  if (!ISO_DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export function parseCustomRange(def, rawMinInput, rawMaxInput, formatOpts = {}, t = null) {
  const rawMin = String(rawMinInput ?? "").trim();
  const rawMax = String(rawMaxInput ?? "").trim();
  if (!rawMin && !rawMax) return null;

  if (def?.type === "date_range") {
    if (rawMin && !isValidIsoDate(rawMin)) return null;
    if (rawMax && !isValidIsoDate(rawMax)) return null;
    let lo = rawMin;
    let hi = rawMax;
    if (lo && hi && lo > hi) [lo, hi] = [hi, lo];
    const start = lo ? `${lo}T00:00:00Z` : "*";
    const end = hi ? `${hi}T23:59:59Z` : "*";
    const label = t
      ? t("facet.rangeTo", { start: lo || "…", end: hi || "…" })
      : `${lo || "…"} to ${hi || "…"}`;
    return { start, end, label, inclusive: true, min: lo, max: hi };
  }

  let nMin = null;
  let nMax = null;
  if (rawMin !== "") {
    nMin = Number(rawMin);
    if (!Number.isFinite(nMin)) return null;
  }
  if (rawMax !== "") {
    nMax = Number(rawMax);
    if (!Number.isFinite(nMax)) return null;
  }
  let loStr = rawMin;
  let hiStr = rawMax;
  if (nMin !== null && nMax !== null && nMin > nMax) {
    [nMin, nMax] = [nMax, nMin];
    [loStr, hiStr] = [rawMax, rawMin];
  }
  const start = nMin !== null ? nMin : "*";
  const end = nMax !== null ? nMax : "*";
  const isPlainNum = def?.format === "number" || def?.format === "integer";
  const sym = isPlainNum ? "" : (formatOpts?.currencySymbol || "$");
  const label = `${sym}${loStr !== "" ? loStr : "0"} – ${hiStr !== "" ? `${sym}${hiStr}` : "∞"}`;
  return { start, end, label, inclusive: true, min: loStr, max: hiStr };
}

const SOLR_DATE_GAP_RE = /^\+?(\d+)\s*(YEAR|YEARS|MONTH|MONTHS|WEEK|WEEKS|DAY|DAYS|HOUR|HOURS|MINUTE|MINUTES)$/i;

export function parseSolrDateGap(gap = "+1MONTH") {
  const m = String(gap || "+1MONTH").trim().match(SOLR_DATE_GAP_RE);
  if (!m) return { amount: 1, unit: "MONTH" };
  const amount = Math.max(1, parseInt(m[1], 10) || 1);
  const rawUnit = m[2].toUpperCase();
  const unit = rawUnit.endsWith("S") ? rawUnit.slice(0, -1) : rawUnit;
  return { amount, unit };
}

export function addSolrDateGap(isoStart, gap = "+1MONTH") {
  const d = new Date(String(isoStart));
  if (Number.isNaN(d.getTime())) return String(isoStart);
  const { amount, unit } = parseSolrDateGap(gap);
  if (unit === "YEAR") d.setUTCFullYear(d.getUTCFullYear() + amount);
  else if (unit === "MONTH") d.setUTCMonth(d.getUTCMonth() + amount);
  else if (unit === "WEEK") d.setUTCDate(d.getUTCDate() + amount * 7);
  else if (unit === "DAY") d.setUTCDate(d.getUTCDate() + amount);
  else if (unit === "HOUR") d.setUTCHours(d.getUTCHours() + amount);
  else if (unit === "MINUTE") d.setUTCMinutes(d.getUTCMinutes() + amount);
  return d.toISOString();
}

export function defaultDateRangeBounds(now = new Date()) {
  const year = now.getUTCFullYear();
  return {
    start: `${year - 2}-01-01T00:00:00Z`,
    end: `${year + 1}-01-01T00:00:00Z`,
  };
}

export function formatDateBucketLabel(isoStr, gap = "+1MONTH") {
  const s = String(isoStr || "");
  const { unit } = parseSolrDateGap(gap);
  if (unit === "YEAR") return s.slice(0, 4);
  if (unit === "MONTH") return s.slice(0, 7);
  if (unit === "HOUR" || unit === "MINUTE") return s.slice(0, 16).replace("T", " ");
  return s.slice(0, 10);
}

export function normalizeSolrExpr(expr) {
  if (!expr || typeof expr !== "string") return expr;
  return expr
    .replace(/\b(?:count_distinct|distinct)\s*\(/gi, "hll(")
    .replace(/\bexact_distinct\s*\(/gi, "unique(");
}

const GLOBAL_COUNT_RE = /^count\(\s*1?\s*\)$/i;
const FIELD_COUNT_RE = /^count\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)$/i;

export function isGlobalCountExpr(expr) {
  return typeof expr === "string" && GLOBAL_COUNT_RE.test(expr.trim());
}

/**
 * Compiles a dashboard metric expression into a Solr JSON Facet specification:
 *   - `count()` or `count(1)` -> `{ kind: "global_count" }` (uses Solr numFound / bucket count)
 *   - `count(<field>)` on single-valued DocValues field -> `{ kind: "scalar", solrFacet: "countvals(<field>)", isAdditive: true }`
 *   - `count(<field>)` on `txt_*` or multi-valued `dim_*`/`hier_*` -> `{ kind: "query_count", solrFacet: { type: "query", q: "<field>:[* TO *]" }, isAdditive: true }`
 *   - Other expressions -> `{ kind: "scalar", solrFacet: normalizeSolrExpr(expr), isAdditive: /^sum\(/i.test(...) }`
 */
export function compileMetricExpr(expr) {
  const trimmed = String(expr || "").trim();
  if (!trimmed || GLOBAL_COUNT_RE.test(trimmed)) {
    return { kind: "global_count", solrFacet: null, isAdditive: true };
  }
  const fm = trimmed.match(FIELD_COUNT_RE);
  if (fm) {
    const field = fm[1];
    if (field.startsWith("txt_") || field.startsWith("dim_") || field.startsWith("hier_")) {
      return {
        kind: "query_count",
        solrFacet: { type: "query", q: `${field}:[* TO *]` },
        isAdditive: true,
      };
    }
    return { kind: "scalar", solrFacet: `countvals(${field})`, isAdditive: true };
  }
  const solrExpr = normalizeSolrExpr(trimmed);
  return {
    kind: "scalar",
    solrFacet: solrExpr,
    isAdditive: /^sum\(/i.test(solrExpr) || /^countvals\(/i.test(solrExpr),
  };
}

function readMetricVal(rawVal) {
  if (rawVal === undefined || rawVal === null) return 0;
  if (typeof rawVal === "object" && rawVal.count !== undefined) return rawVal.count;
  return rawVal;
}

function escapeSolrValue(v) {
  return String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function expandSynonyms(rawQuery, synonyms) {
  if (!rawQuery || !synonyms || typeof synonyms !== "object") return rawQuery;
  const entries = Object.entries(synonyms);
  if (entries.length === 0) return rawQuery;
  let expanded = rawQuery;
  for (const [term, alias] of entries) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`\\b${escaped}\\b`, "gi");
    if (re.test(expanded)) {
      const replacement = Array.isArray(alias)
        ? `("${escapeSolrValue(term)}" OR ${alias.map((a) => `"${escapeSolrValue(a)}"`).join(" OR ")})`
        : `("${escapeSolrValue(term)}" OR "${escapeSolrValue(alias)}")`;
      expanded = expanded.replace(re, replacement);
    }
  }
  return expanded;
}

const NON_TEXT_FIELD_RE = /^(num|int|dt|bool)_/i;
const PLAIN_WORD_RE = /^([+-]?)([A-Za-z0-9\u00C0-\u024F_]+)$/;
const HAS_LETTER_RE = /[A-Za-z\u00C0-\u024F]/;
const BOOLEAN_OPS = new Set(["AND", "OR", "NOT"]);

function isSearchableTextField(fieldEntry) {
  if (!fieldEntry) return false;
  const baseName = String(fieldEntry).trim().split("^")[0];
  if (!baseName || NON_TEXT_FIELD_RE.test(baseName)) return false;
  return baseName === "_text_" || baseName.startsWith("txt_") || baseName.startsWith("dim_");
}

/**
 * Resolves all searchable text fields for Solr edismax qf:
 *   - Keeps configured text/dimension fields (with boosts) from dashboard.default_search.fields
 *   - Strictly excludes numeric, date, and boolean fields (num_*, int_*, dt_*, bool_*)
 *   - Auto-includes all indexed txt_* fields discovered from Solr schema + records_table
 *   - Always includes _text_ (populated only from txt_* and dim_* in managed-schema.xml)
 */
export function resolveSearchFields(dashboard, schemaFields = []) {
  const fields = [];
  const seen = new Set();

  const add = (entry) => {
    if (!isSearchableTextField(entry)) return;
    const trimmed = String(entry).trim();
    const baseName = trimmed.split("^")[0];
    if (seen.has(baseName)) return;
    seen.add(baseName);
    fields.push(trimmed);
  };

  for (const f of dashboard?.default_search?.fields || []) add(f);
  for (const sf of schemaFields || []) {
    if (sf?.name && sf.name.startsWith("txt_")) add(sf.name);
  }
  for (const col of dashboard?.records_table?.columns || []) {
    if (col?.field && col.field.startsWith("txt_")) add(col.field);
  }
  add("_text_");
  return fields;
}

/**
 * Builds the Solr edismax query string:
 *   - Expands configured curation synonyms
 *   - Adds prefix partial-word matching for plain alphabetic words with length > 3
 *     (e.g. "postgr" -> "(postgr^2 OR postgr*)" to match "PostgreSQL" while boosting exact hits)
 *   - Leaves quoted phrases, boolean operators, explicit wildcards, field queries, and numbers/dates intact
 */
export function buildSearchQuery(rawQuery, synonyms = null, minPartialLen = 4) {
  const trimmed = String(rawQuery || "").trim();
  if (!trimmed || trimmed === "*:*") return "*:*";

  const expanded = expandSynonyms(trimmed, synonyms);
  const tokenRe = /"[^"]*"|\(|\)|\s+|[^\s()"]+/g;
  const tokens = expanded.match(tokenRe) || [expanded];

  return tokens
    .map((tok) => {
      if (!tok || /^\s+$/.test(tok) || tok === "(" || tok === ")" || tok.startsWith('"')) {
        return tok;
      }
      if (BOOLEAN_OPS.has(tok)) return tok;
      if (/[:*?~^[\]{}-]/.test(tok.replace(/^[+-]/, ""))) return tok;

      const m = tok.match(PLAIN_WORD_RE);
      if (!m) return tok;
      const sign = m[1];
      const word = m[2];
      if (word.length < minPartialLen || !HAS_LETTER_RE.test(word)) return tok;

      return `${sign}(${word}^2 OR ${word}*)`;
    })
    .join("");
}

function stripHierDepth(pathVal) {
  const s = String(pathVal || "");
  const slashIdx = s.indexOf("/");
  return slashIdx > 0 ? s.slice(slashIdx + 1) : s;
}

export function normalizeHierPaths(val) {
  if (!val) return [];
  const raw = Array.isArray(val) ? val : [val];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item) continue;
    const str = String(item);
    if (!seen.has(str)) {
      seen.add(str);
      out.push(str);
    }
  }
  return out;
}

/**
 * Toggles a depth-prefixed hierarchy path (e.g. "1/Electronics/Audio") in a multi-select
 * hierarchy selection while keeping selections deduplicated across ancestor/descendant edges:
 *   - Clicking an already-selected path removes it.
 *   - Selecting a parent removes any already-selected descendants under it.
 *   - Selecting a child under an already-selected parent replaces the broader parent.
 */
export function toggleHierPath(currentVal, targetPath) {
  const paths = normalizeHierPaths(currentVal);
  if (!targetPath) return paths;
  const target = String(targetPath);
  if (paths.includes(target)) {
    return paths.filter((p) => p !== target);
  }
  const targetRaw = stripHierDepth(target);
  const filtered = paths.filter((p) => {
    const pRaw = stripHierDepth(p);
    if (targetRaw.startsWith(`${pRaw}/`)) return false; // drop broader ancestor
    if (pRaw.startsWith(`${targetRaw}/`)) return false; // drop narrower descendant
    return true;
  });
  return [...filtered, target];
}

export function isHierDescendantSelected(selectedVal, nodePath) {
  const paths = normalizeHierPaths(selectedVal);
  if (paths.length === 0 || !nodePath) return false;
  const nodeRaw = stripHierDepth(nodePath);
  return paths.some((p) => stripHierDepth(p).startsWith(`${nodeRaw}/`));
}

export function createInitialState(dashboard, overrides = null) {
  const base = {
    q: "",
    filters: {},          // { fieldName: string[] }
    hierFilter: {},       // { fieldName: string[] }
    hierBrowse: {},       // { fieldName: "0/Electronics" } (sidebar drill-down path only)
    rangeFilters: {},     // { fieldName: { start, end, label, inclusive? } }
    facetSearch: {},      // { fieldName: "son" }
    facetLimits: {},      // { fieldName: 30 }
    facetSorts: {},       // { fieldName: "metric_desc" | "count_desc" }
    rollup: Boolean(dashboard?.default_rollup?.enabled),
    sort: dashboard?.records_table?.default_sort || "score desc",
    page: 0,
  };
  if (!overrides) return base;
  const normalizedHierFilter = {};
  if (overrides.hierFilter && typeof overrides.hierFilter === "object") {
    for (const [k, v] of Object.entries(overrides.hierFilter)) {
      const list = normalizeHierPaths(v);
      if (list.length > 0) normalizedHierFilter[k] = list;
    }
  }
  return {
    ...base,
    q: typeof overrides.q === "string" ? overrides.q : base.q,
    filters: overrides.filters && typeof overrides.filters === "object" ? overrides.filters : base.filters,
    hierFilter: normalizedHierFilter,
    hierBrowse: overrides.hierBrowse && typeof overrides.hierBrowse === "object" ? overrides.hierBrowse : base.hierBrowse,
    rangeFilters: overrides.rangeFilters && typeof overrides.rangeFilters === "object" ? overrides.rangeFilters : base.rangeFilters,
    rollup: typeof overrides.rollup === "boolean" ? overrides.rollup : base.rollup,
    sort: typeof overrides.sort === "string" ? overrides.sort : base.sort,
    page: typeof overrides.page === "number" ? overrides.page : base.page,
  };
}

function wrapScopedFq(field, rawClause, factMap) {
  if (!factMap || !Array.isArray(factMap.allFacts) || factMap.allFacts.length <= 1 || field === "dim_fact_type") {
    return `{!tag=${field}}${rawClause}`;
  }
  const owners = factMap.fieldOwners?.[field];
  if (owners && owners.length > 0 && owners.length < factMap.allFacts.length) {
    const ownerExpr = owners.map((o) => `"${escapeSolrValue(o)}"`).join(" OR ");
    return `{!tag=${field}}(${rawClause} OR (*:* -dim_fact_type:(${ownerExpr})))`;
  }
  return `{!tag=${field}}${rawClause}`;
}

function buildHierarchyFq(field, rawPathVal, factMap, multiSelect = "OR") {
  const paths = normalizeHierPaths(rawPathVal);
  if (paths.length === 0) return null;
  const joinOp = multiSelect === "AND" ? " AND " : " OR ";
  const exactClause = paths.length === 1
    ? `${field}:"${escapeSolrValue(paths[0])}"`
    : `${field}:(${paths.map((p) => `"${escapeSolrValue(p)}"`).join(joinOp)})`;

  if (!factMap || !Array.isArray(factMap.allFacts) || factMap.allFacts.length <= 1) {
    return `{!tag=${field}}${exactClause}`;
  }
  const depthMap = factMap.hierMaxDepth?.[field];
  if (!depthMap) {
    return wrapScopedFq(field, exactClause, factMap);
  }

  const parsedPaths = paths
    .map((p) => {
      const slashIdx = p.indexOf("/");
      if (slashIdx <= 0) return null;
      const depth = parseInt(p.slice(0, slashIdx), 10);
      const segments = p.slice(slashIdx + 1).split("/");
      if (Number.isNaN(depth) || segments.length === 0) return null;
      return { depth, segments };
    })
    .filter(Boolean);

  if (parsedPaths.length === 0) {
    return wrapScopedFq(field, exactClause, factMap);
  }

  const byAncestorKey = new Map();
  const missingFacts = [];
  for (const fact of factMap.allFacts) {
    const maxD = depthMap[fact];
    if (maxD === undefined) {
      missingFacts.push(fact);
      continue;
    }
    const pinnedAncestors = new Set();
    for (const pp of parsedPaths) {
      if (maxD < pp.depth) {
        pinnedAncestors.add(`${maxD}/${pp.segments.slice(0, maxD + 1).join("/")}`);
      }
    }
    if (pinnedAncestors.size > 0) {
      const ancList = Array.from(pinnedAncestors);
      const key = ancList.join("|");
      if (!byAncestorKey.has(key)) byAncestorKey.set(key, { ancestors: ancList, facts: [] });
      byAncestorKey.get(key).facts.push(fact);
    }
  }

  if (byAncestorKey.size === 0 && missingFacts.length === 0) {
    return `{!tag=${field}}${exactClause}`;
  }

  const branches = [exactClause];
  for (const { ancestors, facts } of byAncestorKey.values()) {
    const factExpr = facts.map((f) => `"${escapeSolrValue(f)}"`).join(" OR ");
    const ancExpr = ancestors.length === 1
      ? `${field}:"${escapeSolrValue(ancestors[0])}"`
      : `${field}:(${ancestors.map((a) => `"${escapeSolrValue(a)}"`).join(" OR ")})`;
    branches.push(`(dim_fact_type:(${factExpr}) AND ${ancExpr})`);
  }
  if (missingFacts.length > 0) {
    const missingExpr = missingFacts.map((f) => `"${escapeSolrValue(f)}"`).join(" OR ");
    branches.push(`dim_fact_type:(${missingExpr})`);
  }
  return `{!tag=${field}}(${branches.join(" OR ")})`;
}

/**
 * Returns scope metadata for an active refinement chip when a filter is scoped to a subset
 * of facts (or pins a coarser fact to a parent hierarchy level). Returns `null` if fully conformed.
 */
export function describeFilterScope(field, factMap, hierVal = null) {
  if (!factMap || !Array.isArray(factMap.allFacts) || factMap.allFacts.length <= 1 || field === "dim_fact_type") {
    return null;
  }
  const hierPaths = normalizeHierPaths(hierVal);
  if (hierPaths.length > 0 && factMap.hierMaxDepth?.[field]) {
    const depthMap = factMap.hierMaxDepth[field];
    const pinnedFacts = [];
    const parentLabels = new Set();
    for (const fact of factMap.allFacts) {
      const maxD = depthMap[fact];
      if (maxD === undefined) continue;
      let factPinned = false;
      for (const hv of hierPaths) {
        const slashIdx = hv.indexOf("/");
        const selectedDepth = slashIdx > 0 ? parseInt(hv.slice(0, slashIdx), 10) : -1;
        const segments = slashIdx > 0 ? hv.slice(slashIdx + 1).split("/") : [];
        if (maxD < selectedDepth && segments.length > 0) {
          factPinned = true;
          parentLabels.add(segments.slice(0, maxD + 1).join(" › "));
        }
      }
      if (factPinned) pinnedFacts.push(fact);
    }
    if (pinnedFacts.length > 0) {
      return { kind: "hier_pinned", facts: pinnedFacts, parentLabel: Array.from(parentLabels).join(", ") };
    }
  }
  const owners = factMap.fieldOwners?.[field];
  if (owners && owners.length > 0 && owners.length < factMap.allFacts.length) {
    return { kind: "fact_subset", facts: owners };
  }
  return null;
}

function buildFilterQueries(dashboard, state, factMap = null) {
  const fq = [];

  for (const df of dashboard.curation?.default_filters || []) {
    if (df) fq.push(df);
  }

  for (const [field, values] of Object.entries(state.filters || {})) {
    if (!values || values.length === 0) continue;
    const fDef = (dashboard.facets || []).find((f) => f.field === field);
    const joinOp = fDef?.multi_select === "AND" ? " AND " : " OR ";
    const expr = values.map((v) => `"${escapeSolrValue(v)}"`).join(joinOp);
    fq.push(wrapScopedFq(field, `${field}:(${expr})`, factMap));
  }

  for (const [field, pathVal] of Object.entries(state.hierFilter || {})) {
    const fDef = (dashboard.facets || []).find((f) => f.field === field);
    const hierFq = buildHierarchyFq(field, pathVal, factMap, fDef?.multi_select || "OR");
    if (hierFq) fq.push(hierFq);
  }

  for (const [field, range] of Object.entries(state.rangeFilters || {})) {
    if (!range) continue;
    const startBound = range.start !== "" && range.start !== null && range.start !== undefined ? range.start : "*";
    const endBound = range.end !== "" && range.end !== null && range.end !== undefined ? range.end : "*";
    const closeBracket = range.inclusive || endBound === "*" ? "]" : "}";
    fq.push(wrapScopedFq(field, `${field}:[${startBound} TO ${endBound}${closeBracket}`, factMap));
  }

  if (state.rollup && dashboard.default_rollup?.field) {
    const rField = dashboard.default_rollup.field;
    const rSort = dashboard.default_rollup.sort ? ` sort='${dashboard.default_rollup.sort}'` : "";
    fq.push(`{!collapse field=${rField}${rSort}}`);
  }

  return fq;
}

export function hasActiveNavigationFilters(state) {
  if (!state) return false;
  return (
    Boolean(state.q && state.q.trim()) ||
    Object.keys(state.filters || {}).length > 0 ||
    Object.keys(state.hierFilter || {}).length > 0 ||
    Object.keys(state.rangeFilters || {}).length > 0
  );
}

export function compileSolrQuery(dashboard, state, schemaFields = [], factMap = null) {
  const fq = buildFilterQueries(dashboard, state, factMap);
  const facet = {};
  const derivedMap = {};
  const isFiltered = hasActiveNavigationFilters(state);

  // 2. Global KPIs + optional unfiltered baseline for "% of total" share badges
  const baselineFacets = {};
  let needsBaseline = false;
  for (const kpi of dashboard.kpis || []) {
    if (kpi.expr) {
      const compiled = compileMetricExpr(kpi.expr);
      if (compiled.kind === "global_count") {
        if (isFiltered) needsBaseline = true;
      } else {
        facet[`kpi_${kpi.id}`] = compiled.solrFacet;
        if (isFiltered && compiled.isAdditive) {
          baselineFacets[`kpi_${kpi.id}`] = compiled.solrFacet;
          needsBaseline = true;
        }
      }
    } else if (kpi.derived) {
      const parsed = parseDerivedExpr(kpi.derived);
      if (parsed) {
        derivedMap[kpi.id] = parsed;
        const leftC = compileMetricExpr(parsed.left);
        const rightC = compileMetricExpr(parsed.right);
        if (leftC.kind !== "global_count") facet[`kpi_${kpi.id}__l`] = leftC.solrFacet;
        if (rightC.kind !== "global_count") facet[`kpi_${kpi.id}__r`] = rightC.solrFacet;
      }
    }
  }

  if (isFiltered && needsBaseline) {
    const baseFq = (dashboard.curation?.default_filters || []).filter(Boolean);
    if (state.rollup && dashboard.default_rollup?.field) {
      const rSort = dashboard.default_rollup.sort ? ` sort='${dashboard.default_rollup.sort}'` : "";
      baseFq.push(`{!collapse field=${dashboard.default_rollup.field}${rSort}}`);
    }
    facet.__baseline = {
      type: "query",
      q: "*:*",
      domain: baseFq.length > 0 ? { query: "*:*", filter: baseFq } : { query: "*:*" },
      facet: baselineFacets,
    };
  }

  // 3. Guided Navigation Sidebar Facets (defaults: type=terms, multi_select=OR)
  const classicFacetFields = [];
  const classicFacetParams = {};
  const defaultDates = defaultDateRangeBounds();
  for (const f of dashboard.facets || []) {
    const key = `f_${f.field}`;
    const fType = f.type || "terms";
    const multiSelect = f.multi_select || "OR";
    const metricCompiled = f.metric ? compileMetricExpr(f.metric) : null;
    const subFacet = metricCompiled && metricCompiled.kind !== "global_count" ? { m: metricCompiled.solrFacet } : undefined;
    const excludeTag = multiSelect === "OR" || fType === "range" || fType === "date_range" ? f.field : null;
    const activeSort = state.facetSorts?.[f.field] || f.sort_by || (f.metric ? "metric_desc" : "count_desc");
    const canSortByMetric = metricCompiled && metricCompiled.kind === "scalar";
    const sortClause = canSortByMetric && activeSort === "metric_desc" ? "m desc" : "count desc";
    const limit = state.facetLimits?.[f.field] || f.limit || 15;

    if (fType === "hierarchy") {
      const browsePath = state.hierBrowse !== undefined
        ? state.hierBrowse?.[f.field]
        : (typeof state.hierFilter?.[f.field] === "string" ? state.hierFilter[f.field] : null);
      let prefix = "0/";
      if (browsePath) {
        const slashIdx = browsePath.indexOf("/");
        const depth = parseInt(browsePath.slice(0, slashIdx), 10);
        const rawPath = browsePath.slice(slashIdx + 1);
        prefix = `${depth + 1}/${rawPath}/`;
      }
      const obj = {
        type: "terms",
        field: f.field,
        prefix,
        limit,
        numBuckets: true,
        mincount: 1,
        sort: sortClause,
      };
      if (excludeTag) obj.domain = { excludeTags: excludeTag };
      if (subFacet) obj.facet = subFacet;
      facet[key] = obj;
    } else if (f.type === "range" || f.type === "date_range") {
      const obj = {
        type: "range",
        field: f.field,
        start: f.start ?? (f.type === "date_range" ? defaultDates.start : 0),
        end: f.end ?? (f.type === "date_range" ? defaultDates.end : 2500),
        gap: f.gap ?? (f.type === "date_range" ? "+6MONTHS" : 500),
        mincount: 1,
      };
      if (excludeTag) obj.domain = { excludeTags: excludeTag };
      if (subFacet) obj.facet = subFacet;
      facet[key] = obj;
    } else {
      const searchStr = state.facetSearch?.[f.field]?.trim();
      const obj = {
        type: "terms",
        field: f.field,
        limit,
        numBuckets: true,
        mincount: 1,
        sort: sortClause,
      };
      if (excludeTag) obj.domain = { excludeTags: excludeTag };
      if (subFacet) obj.facet = subFacet;
      facet[key] = obj;

      // Solr 9.11 JSON Facet terms does not support `contains`; use classic facet.contains
      // on the same /query request for full-cardinality case-insensitive substring matching.
      if (searchStr) {
        classicFacetFields.push(excludeTag ? `{!ex=${excludeTag}}${f.field}` : f.field);
        classicFacetParams[`f.${f.field}.facet.contains`] = searchStr;
        classicFacetParams[`f.${f.field}.facet.contains.ignoreCase`] = "true";
        classicFacetParams[`f.${f.field}.facet.limit`] = limit;
        classicFacetParams[`f.${f.field}.facet.mincount`] = 1;
      }
    }
  }
  if (classicFacetFields.length > 0) {
    classicFacetParams.facet = "true";
    classicFacetParams["facet.field"] = classicFacetFields;
  }

  // 4. Dashboard Charts (supports line, bar, horizontal_bar, pie, donut, stacked_bar, stacked_area, and type: newline breaks)
  for (const ch of dashboard.charts || []) {
    if (!ch || ch.type === "newline") continue;
    const key = `c_${ch.id}`;
    const subFacet = {};
    for (const m of ch.metrics || []) {
      const compiled = compileMetricExpr(m.expr);
      if (compiled.kind !== "global_count") subFacet[m.id] = compiled.solrFacet;
    }
    const isStacked = (ch.type === "stacked_bar" || ch.type === "stacked_area") && ch.stack_by?.field;
    if (isStacked) {
      const primaryM = ch.metrics?.[0];
      const primaryC = primaryM ? compileMetricExpr(primaryM.expr) : null;
      const stackSub = primaryC && primaryC.kind !== "global_count" ? { v: primaryC.solrFacet } : undefined;
      subFacet.__stack = {
        type: "terms",
        field: ch.stack_by.field,
        limit: ch.stack_by.limit || 6,
        mincount: 1,
        sort: primaryC?.kind === "scalar" ? "v desc" : "count desc",
        ...(stackSub ? { facet: stackSub } : {}),
      };
    }

    const cf = ch.facet || {};
    if (cf.type === "date_range" || cf.type === "range") {
      const obj = {
        type: "range",
        field: cf.field,
        start: cf.start ?? (cf.type === "date_range" ? defaultDates.start : 0),
        end: cf.end ?? (cf.type === "date_range" ? defaultDates.end : 2500),
        gap: cf.gap ?? (cf.type === "date_range" ? "+1MONTH" : 500),
        mincount: 1,
        facet: subFacet,
      };
      if (ch.exclude_self && cf.field) obj.domain = { excludeTags: cf.field };
      facet[key] = obj;
    } else {
      const obj = {
        type: "terms",
        field: cf.field,
        limit: cf.limit || 10,
        mincount: 1,
        sort: cf.sort_by || "count desc",
        facet: subFacet,
      };
      if (ch.exclude_self && state.filters?.[cf.field]?.length) {
        obj.domain = { excludeTags: cf.field };
      }
      facet[key] = obj;
    }
  }

  // 5. 2D Pivot / Cross-Tab Widgets (Nested Solr JSON Facets)
  for (const pv of dashboard.pivots || []) {
    const key = `p_${pv.id}`;
    const cellMetrics = {};
    let primarySortableId = null;
    for (const m of pv.metrics || []) {
      const compiled = compileMetricExpr(m.expr);
      if (compiled.kind !== "global_count") {
        cellMetrics[m.id] = compiled.solrFacet;
        if (!primarySortableId && compiled.kind === "scalar") primarySortableId = m.id;
      }
    }
    facet[key] = {
      type: "terms",
      field: pv.rows.field,
      limit: pv.rows.limit || 10,
      mincount: 1,
      sort: primarySortableId ? `${primarySortableId} desc` : "count desc",
      facet: {
        ...cellMetrics,
        cols: {
          type: "terms",
          field: pv.cols.field,
          limit: pv.cols.limit || 8,
          mincount: 1,
          sort: primarySortableId ? `${primarySortableId} desc` : "count desc",
          facet: cellMetrics,
        },
      },
    };
  }

  const pageSize = dashboard.records_table?.page_size || 25;
  const searchQuery = buildSearchQuery(state.q, dashboard.curation?.synonyms);

  const params = { fq, ...classicFacetParams };
  const bq = [...(dashboard.curation?.boost_queries || [])];
  for (const pinId of dashboard.curation?.pin_ids || []) {
    bq.push(`id:"${escapeSolrValue(pinId)}"^10000`);
  }

  if (searchQuery !== "*:*") {
    params.defType = "edismax";
    params.qf = resolveSearchFields(dashboard, schemaFields).join(" ");
    if (bq.length > 0) params.bq = bq;
    const textCols = (dashboard.records_table?.columns || [])
      .map((c) => c.field)
      .filter((f) => f.startsWith("txt_"));
    if (textCols.length > 0) {
      params.hl = true;
      params["hl.fl"] = textCols.join(",");
      params["hl.simple.pre"] = "[[HL]]";
      params["hl.simple.post"] = "[[/HL]]";
      params["hl.fragsize"] = 0;
    }
  } else if (bq.length > 0) {
    params.defType = "edismax";
    params.bq = bq;
  }

  const solrPayload = {
    query: searchQuery,
    offset: (state.page || 0) * pageSize,
    limit: pageSize,
    sort: state.sort || dashboard.records_table?.default_sort || "score desc",
    params,
    facet,
  };

  return { solrPayload, derivedMap };
}

export function compileTypeaheadQuery(dashboard, term, schemaFields = []) {
  const clean = term.trim();
  const expanded = expandSynonyms(clean, dashboard.curation?.synonyms);
  const query =
    expanded === clean && clean.length >= 2 && !clean.endsWith("*") && /[a-zA-Z0-9\u00C0-\u024F]$/.test(clean)
      ? buildSearchQuery(clean, dashboard.curation?.synonyms, 2)
      : expanded;

  const searchableFields = (dashboard.facets || [])
    .filter((f) => !f.type || f.type === "terms")
    .slice(0, 3)
    .map((f) => f.field);

  const titleField = (dashboard.records_table?.columns || []).find((c) => c.field.startsWith("txt_"))?.field || "txt_title";
  return {
    query,
    limit: 5,
    fields: ["id", titleField],
    params: {
      defType: "edismax",
      qf: resolveSearchFields(dashboard, schemaFields).join(" "),
      fq: dashboard.default_rollup?.field ? [`{!collapse field=${dashboard.default_rollup.field}}`] : [],
      facet: "true",
      "facet.field": searchableFields,
      "facet.contains": clean,
      "facet.contains.ignoreCase": "true",
      "facet.limit": 4,
      "facet.mincount": 1,
    },
  };
}

export function buildCsvExportParams(dashboard, state, maxRows = 50000, schemaFields = [], factMap = null) {
  const fq = buildFilterQueries(dashboard, state, factMap);
  const searchQuery = buildSearchQuery(state.q, dashboard.curation?.synonyms);
  const cols = (dashboard.records_table?.columns || []).map((c) => c.field);

  const form = new URLSearchParams();
  form.set("wt", "csv");
  form.set("q", searchQuery);
  form.set("rows", String(maxRows));
  form.set("sort", state.sort || dashboard.records_table?.default_sort || "score desc");
  if (cols.length > 0) form.set("fl", cols.join(","));
  if (searchQuery !== "*:*") {
    form.set("defType", "edismax");
    form.set("qf", resolveSearchFields(dashboard, schemaFields).join(" "));
  }
  for (const f of fq) form.append("fq", f);
  return form;
}

export function parseSolrResponse(dashboard, raw, derivedMap, state = null, formatOpts = null) {
  const numFound = raw?.response?.numFound ?? 0;
  const docs = raw?.response?.docs ?? [];
  const highlighting = raw?.highlighting || {};
  const qTime = raw?.responseHeader?.QTime ?? 0;
  const facetsRaw = raw?.facets || {};
  const baselineRaw = facetsRaw.__baseline || null;
  const sym = formatOpts?.currencySymbol || getCurrencySymbol(formatOpts?.currency, formatOpts?.locale);

  // Parse KPIs + "% of total" share when filtered
  const kpis = (dashboard.kpis || []).map((kpi) => {
    let value;
    let baselineValue = null;
    if (kpi.expr) {
      if (isGlobalCountExpr(kpi.expr)) {
        value = numFound;
        if (baselineRaw) baselineValue = baselineRaw.count ?? null;
      } else {
        value = readMetricVal(facetsRaw[`kpi_${kpi.id}`]);
        if (baselineRaw && baselineRaw[`kpi_${kpi.id}`] !== undefined) {
          baselineValue = readMetricVal(baselineRaw[`kpi_${kpi.id}`]);
        }
      }
    } else if (kpi.derived && derivedMap[kpi.id]) {
      const d = derivedMap[kpi.id];
      const leftVal = isGlobalCountExpr(d.left) ? numFound : readMetricVal(facetsRaw[`kpi_${kpi.id}__l`]);
      const rightVal = isGlobalCountExpr(d.right) ? numFound : readMetricVal(facetsRaw[`kpi_${kpi.id}__r`]);
      value = evalDerived(d, leftVal, rightVal);
    }
    const shareOfTotal =
      baselineValue !== null && Number(baselineValue) > 0
        ? Number(value) / Number(baselineValue)
        : null;
    return { ...kpi, value, baselineValue, shareOfTotal };
  });

  // Parse Sidebar Facets
  const classicFacetCounts = raw.facet_counts?.facet_fields || {};
  const facets = (dashboard.facets || []).map((f) => {
    const rawF = facetsRaw[`f_${f.field}`] || {};
    const searchNeedle = state?.facetSearch?.[f.field]?.trim()?.toLowerCase() || "";
    const classicPairs = searchNeedle && (!f.type || f.type === "terms") ? classicFacetCounts[f.field] : null;

    let buckets = (rawF.buckets || []).map((b) => {
      let label = String(b.val);
      if (f.type === "hierarchy") {
        const parts = label.split("/");
        label = parts[parts.length - 1];
      } else if (f.type === "range") {
        const start = Number(b.val);
        const end = start + Number(f.gap ?? 500);
        const isPlainNum = f.format === "number" || f.format === "integer";
        label = isPlainNum ? `${start} – ${end}` : `${sym}${start} – ${sym}${end}`;
      } else if (f.type === "date_range") {
        label = formatDateBucketLabel(b.val, f.gap || "+6MONTHS");
      }
      return {
        val: b.val,
        label,
        count: b.count,
        metricVal: b.m !== undefined ? readMetricVal(b.m) : null,
      };
    });

    if (Array.isArray(classicPairs)) {
      const metricByVal = new Map(buckets.map((b) => [String(b.val), b.metricVal]));
      const matched = [];
      for (let i = 0; i < classicPairs.length; i += 2) {
        const val = String(classicPairs[i]);
        const count = Number(classicPairs[i + 1]);
        matched.push({
          val,
          label: val,
          count,
          metricVal: metricByVal.has(val) ? metricByVal.get(val) : null,
        });
      }
      buckets = matched;
    } else if (searchNeedle) {
      buckets = buckets.filter((b) => b.label.toLowerCase().includes(searchNeedle));
    }

    const maxMetric = buckets.reduce((acc, b) => Math.max(acc, Number(b.metricVal ?? b.count ?? 0)), 0);
    const numBuckets = searchNeedle ? buckets.length : (rawF.numBuckets ?? buckets.length);
    return { def: f, buckets, maxMetric, numBuckets };
  });

  // Parse Charts (including stacked_bar / stacked_area nested series and type: newline breaks)
  const charts = (dashboard.charts || []).map((ch, chartIndex) => {
    if (!ch || ch.type === "newline") {
      return { isNewline: true, chartIndex };
    }
    const rawC = facetsRaw[`c_${ch.id}`] || {};
    const seriesOrder = [];
    const seriesSeen = new Set();

    const buckets = (rawC.buckets || []).map((b) => {
      let label = String(b.val);
      if (ch.facet?.type === "date_range") {
        label = formatDateBucketLabel(b.val, ch.facet?.gap || "+1MONTH");
      } else if (ch.facet?.type === "range") {
        const start = Number(b.val);
        const end = start + Number(ch.facet?.gap ?? 500);
        const isPlainNum = ch.facet?.format === "number" || ch.facet?.format === "integer";
        label = isPlainNum ? `${start} – ${end}` : `${sym}${start} – ${sym}${end}`;
      }
      const metrics = {};
      for (const m of ch.metrics || []) {
        metrics[m.id] = isGlobalCountExpr(m.expr) ? b.count : readMetricVal(b[m.id]);
      }
      const stackValues = {};
      for (const sb of b.__stack?.buckets || []) {
        const sName = String(sb.val);
        if (!seriesSeen.has(sName)) {
          seriesSeen.add(sName);
          seriesOrder.push(sName);
        }
        stackValues[sName] = sb.v !== undefined ? readMetricVal(sb.v) : sb.count;
      }
      return { val: b.val, label, count: b.count, metrics, stackValues };
    });
    return { def: ch, chartIndex, buckets, stackSeries: seriesOrder };
  });

  // Parse 2D Pivots
  const pivots = (dashboard.pivots || []).map((pv) => {
    const rawP = facetsRaw[`p_${pv.id}`] || {};
    const rowBuckets = rawP.buckets || [];
    const colOrder = [];
    const colSeen = new Set();

    const rows = rowBuckets.map((rb) => {
      const rowMetrics = {};
      for (const m of pv.metrics || []) {
        rowMetrics[m.id] = isGlobalCountExpr(m.expr) ? rb.count : readMetricVal(rb[m.id]);
      }
      const cells = {};
      for (const cb of rb.cols?.buckets || []) {
        const colVal = String(cb.val);
        if (!colSeen.has(colVal)) {
          colSeen.add(colVal);
          colOrder.push(colVal);
        }
        const cm = {};
        for (const m of pv.metrics || []) {
          cm[m.id] = isGlobalCountExpr(m.expr) ? cb.count : readMetricVal(cb[m.id]);
        }
        cells[colVal] = { count: cb.count, metrics: cm };
      }
      return { val: String(rb.val), count: rb.count, metrics: rowMetrics, cells };
    });

    return { def: pv, cols: colOrder, rows };
  });

  return { numFound, qTime, docs, highlighting, kpis, facets, charts, pivots };
}
