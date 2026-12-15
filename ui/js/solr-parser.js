import { evalDerived, getCurrencySymbol } from "./metrics.js";
import { formatDateBucketLabel, isGlobalCountExpr, readMetricVal } from "./solr-utils.js";

/**
 * Parses a Solr JSON Facet API response into normalized UI models for KPIs,
 * sidebar facets, charts (including stacked series & newline breaks), and 2D pivots.
 */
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
