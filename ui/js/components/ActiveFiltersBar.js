import { html } from "../../vendor/htm-preact.mjs";
import { describeFilterScope, normalizeHierPaths } from "../solr-compiler.js";
import { getFieldLabel, formatRangeChipLabel } from "../nav-reducer.js";

export function ActiveFiltersBar({
  dashboard,
  navState,
  factMap,
  formatOpts,
  t,
  onClearSearch,
  onClearFacet,
  onToggleTerm,
  onToggleRange,
  onClearAll,
}) {
  if (!navState) return null;

  return html`
    <div class="breadcrumbs">
      <strong style="font-size:12px; color:#475569;">${t("filters.active")}</strong>
      ${navState.q && html`
        <span class="chip">
          ${t("filters.searchChip", { q: navState.q })}
          <button onClick=${onClearSearch}>×</button>
        </span>
      `}
      ${Object.entries(navState.hierFilter || {}).map(([field, rawVal]) => {
        const paths = normalizeHierPaths(rawVal);
        if (paths.length === 0) return null;
        const fieldLabel = getFieldLabel(dashboard, field);
        const prettyPaths = paths.map((p) => p.slice(p.indexOf("/") + 1).replace(/\//g, " › "));
        const clip = (s) => (s.length > 26 ? `${s.slice(0, 24)}…` : s);
        const displayVal = prettyPaths.length === 1
          ? prettyPaths[0]
          : prettyPaths.length === 2
            ? `${clip(prettyPaths[0])}, ${clip(prettyPaths[1])}`
            : `${clip(prettyPaths[0])}, ${clip(prettyPaths[1])}, ... (${t("filters.multiSelected", { n: prettyPaths.length })})`;
        const scope = describeFilterScope(field, factMap, paths);
        const scopeTip = scope?.kind === "hier_pinned"
          ? t("filters.scopeHierPinned", { facts: scope.facts.join(", "), parent: scope.parentLabel })
          : scope?.kind === "fact_subset"
            ? t("filters.scopeFactSubset", { facts: scope.facts.join(", ") })
            : "";
        const valuesTip = prettyPaths.length > 1 ? `${fieldLabel}: ${prettyPaths.join(", ")}` : "";
        const fullTip = [valuesTip, scopeTip].filter(Boolean).join(" · ");
        return html`
          <span key=${field} class="chip" title=${fullTip || undefined}>
            ${fieldLabel}: ${displayVal}
            ${scope && html`<span style="opacity:0.75;font-size:10.5px;">(${scope.kind === "hier_pinned" ? `${scope.facts.join(",")}: ${scope.parentLabel}` : scope.facts.join(",")})</span>`}
            <button
              onClick=${() => onClearFacet(field)}
              title=${t("facet.clearTooltip")}
              aria-label=${t("facet.clearTooltip")}
            >×</button>
          </span>
        `;
      })}
      ${Object.entries(navState.filters || {}).map(([field, vals]) => {
        if (!vals || vals.length === 0) return null;
        const scope = describeFilterScope(field, factMap);
        const scopeTip = scope?.kind === "fact_subset"
          ? t("filters.scopeFactSubset", { facts: scope.facts.join(", ") })
          : "";
        const fieldLabel = getFieldLabel(dashboard, field);
        const isMulti = vals.length > 1;
        const clip = (s) => (s.length > 22 ? `${s.slice(0, 20)}…` : s);
        const displayVal = vals.length === 1
          ? vals[0]
          : vals.length === 2
            ? `${clip(vals[0])}, ${clip(vals[1])}`
            : `${clip(vals[0])}, ${clip(vals[1])}, ... (${t("filters.multiSelected", { n: vals.length })})`;
        const valuesTip = isMulti ? `${fieldLabel}: ${vals.join(", ")}` : "";
        const fullTip = [valuesTip, scopeTip].filter(Boolean).join(" · ");
        return html`
          <span key=${field} class="chip" title=${fullTip || undefined}>
            ${fieldLabel}: ${displayVal}
            ${scope && html`<span style="opacity:0.75;font-size:10.5px;">(${scope.facts.join(",")})</span>`}
            <button
              onClick=${() => (isMulti ? onClearFacet(field) : onToggleTerm(field, vals[0]))}
              title=${t("facet.clearTooltip")}
              aria-label=${t("facet.clearTooltip")}
            >×</button>
          </span>
        `;
      })}
      ${Object.entries(navState.rangeFilters || {}).map(([field, r]) => {
        const chipLabel = formatRangeChipLabel(dashboard, field, r, formatOpts, t);
        const scope = describeFilterScope(field, factMap);
        const scopeTip = scope?.kind === "fact_subset"
          ? t("filters.scopeFactSubset", { facts: scope.facts.join(", ") })
          : "";
        return html`
          <span key=${field} class="chip" title=${scopeTip || undefined}>
            ${getFieldLabel(dashboard, field)}: ${chipLabel}
            ${scope && html`<span style="opacity:0.75;font-size:10.5px;">(${scope.facts.join(",")})</span>`}
            <button onClick=${() => onToggleRange(field, r.start, r.end, r.label)}>×</button>
          </span>
        `;
      })}
      <button class="btn" style="margin-left:auto;" onClick=${onClearAll}>${t("filters.clearAll")}</button>
    </div>
  `;
}
