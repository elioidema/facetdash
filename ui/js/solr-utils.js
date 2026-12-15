/**
 * Pure Solr utility helpers: metric expression normalization, custom range parsing,
 * Solr date-math gap arithmetic, edismax search query building, hierarchy path logic,
 * multi-fact filter scoping, and initial navigation state factory.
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

export function readMetricVal(rawVal) {
  if (rawVal === undefined || rawVal === null) return 0;
  if (typeof rawVal === "object" && rawVal.count !== undefined) return rawVal.count;
  return rawVal;
}

export function escapeSolrValue(v) {
  return String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function expandSynonyms(rawQuery, synonyms) {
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
 * hierarchy selection while keeping selections deduplicated across ancestor/descendant edges.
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
    if (targetRaw.startsWith(`${pRaw}/`)) return false;
    if (pRaw.startsWith(`${targetRaw}/`)) return false;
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
    filters: {},
    hierFilter: {},
    hierBrowse: {},
    rangeFilters: {},
    facetSearch: {},
    facetLimits: {},
    facetSorts: {},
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

export function hasActiveNavigationFilters(state) {
  if (!state) return false;
  return (
    Boolean(state.q && state.q.trim()) ||
    Object.keys(state.filters || {}).length > 0 ||
    Object.keys(state.hierFilter || {}).length > 0 ||
    Object.keys(state.rangeFilters || {}).length > 0
  );
}
