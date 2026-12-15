import { parseDerivedExpr } from "./metrics.js";
import {
  isFacetMetricSortable,
  isColumnSortable,
  parseCustomRange,
  parseSolrDateGap,
  addSolrDateGap,
  defaultDateRangeBounds,
  formatDateBucketLabel,
  normalizeSolrExpr,
  isGlobalCountExpr,
  compileMetricExpr,
  escapeSolrValue,
  expandSynonyms,
  resolveSearchFields,
  buildSearchQuery,
  normalizeHierPaths,
  toggleHierPath,
  isHierDescendantSelected,
  createInitialState,
  describeFilterScope,
  hasActiveNavigationFilters,
} from "./solr-utils.js";
import { parseSolrResponse } from "./solr-parser.js";

export {
  isFacetMetricSortable,
  isColumnSortable,
  parseCustomRange,
  parseSolrDateGap,
  addSolrDateGap,
  defaultDateRangeBounds,
  formatDateBucketLabel,
  normalizeSolrExpr,
  isGlobalCountExpr,
  compileMetricExpr,
  resolveSearchFields,
  buildSearchQuery,
  normalizeHierPaths,
  toggleHierPath,
  isHierDescendantSelected,
  createInitialState,
  describeFilterScope,
  hasActiveNavigationFilters,
  parseSolrResponse,
};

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
