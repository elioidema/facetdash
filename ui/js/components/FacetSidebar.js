import { html } from "../../vendor/htm-preact.mjs";
import { formatValue } from "../metrics.js";
import {
  normalizeHierPaths,
  isHierDescendantSelected,
  isFacetMetricSortable,
  addSolrDateGap,
} from "../solr-compiler.js";
import { PencilIcon, SortDescIcon, ClearIcon } from "./Icons.js";

export function FacetSidebar({
  facets,
  navState,
  facetSearchDraft,
  customRanges,
  invalidRanges,
  sidebarOpen,
  formatOpts,
  t,
  onCloseSidebar,
  onClearFacet,
  onToggleFacetSort,
  onEditFacet,
  onBrowseHierarchy,
  onToggleHierarchy,
  onFacetSearchInput,
  onCustomRangeInput,
  onApplyCustomRange,
  onToggleRange,
  onToggleTerm,
  onExpandFacetLimit,
  onResetFacetLimit,
}) {
  return html`
    <aside class="sidebar ${sidebarOpen ? "sidebar-open" : ""}">
      ${sidebarOpen && html`
        <div class="sidebar-mobile-header">
          <strong>${t("topbar.filtersBtn")}</strong>
          <button type="button" class="btn" onClick=${onCloseSidebar}>${t("common.close")}</button>
        </div>
      `}
      ${(facets || []).map(({ def, buckets, maxMetric, numBuckets }, facetIdx) => {
        const selectedHierPaths = def.type === "hierarchy"
          ? normalizeHierPaths(navState?.hierFilter?.[def.field])
          : [];
        const activeBrowse = def.type === "hierarchy" ? (navState?.hierBrowse?.[def.field] || "") : "";
        const hierCrumbs = activeBrowse ? activeBrowse.slice(activeBrowse.indexOf("/") + 1).split("/") : [];
        const defaultLimit = def.limit || 15;
        const currentLimit = navState?.facetLimits?.[def.field] || defaultLimit;
        const activeSort = navState?.facetSorts?.[def.field] || def.sort_by || (def.metric ? "metric_desc" : "count_desc");
        const canShowMore = def.type !== "range" && buckets.length < numBuckets;
        const isExpanded = currentLimit > defaultLimit;
        const selectedCount = def.type === "hierarchy"
          ? selectedHierPaths.length
          : (def.type === "range" || def.type === "date_range")
            ? (navState?.rangeFilters?.[def.field] ? 1 : 0)
            : (navState?.filters?.[def.field] || []).length;

        return html`
          <div class="facet-card" key=${def.field}>
            <div class="facet-header">
              <span>${def.label}</span>
              <div style="display:flex; align-items:center; gap:5px;">
                ${selectedCount > 0 && html`
                  <button
                    type="button"
                    class="facet-clear-btn"
                    onClick=${() => onClearFacet(def.field)}
                    title=${selectedCount > 1 ? `${t("facet.clearTooltip")} (${selectedCount})` : t("facet.clearTooltip")}
                    aria-label=${selectedCount > 1 ? `${t("facet.clearTooltip")} (${selectedCount})` : t("facet.clearTooltip")}
                  >
                    <${ClearIcon} size=${12} />
                  </button>
                `}
                ${isFacetMetricSortable(def) && html`
                  <button
                    class="facet-sort-btn"
                    onClick=${() => onToggleFacetSort(def.field, activeSort)}
                    title=${t("facet.sortTooltip")}
                    aria-label=${t("facet.sortTooltip")}
                  >
                    <${SortDescIcon} size=${11} />
                    <span>
                      ${activeSort === "metric_desc"
                        ? (def.metric_format && def.metric_format !== "currency" ? "Σ" : formatOpts.currencySymbol)
                        : "#"}
                    </span>
                  </button>
                `}
                <button
                  class="yaml-edit-btn"
                  onClick=${() => onEditFacet(facetIdx, def)}
                  title=${t("facet.editTooltip")}
                  aria-label=${t("facet.editTooltip")}
                >
                  <${PencilIcon} />
                </button>
              </div>
            </div>

            ${def.type === "hierarchy" && hierCrumbs.length > 0 && html`
              <div class="hier-trail">
                <span class="hier-crumb" onClick=${() => onBrowseHierarchy(def.field, null)}>${t("facet.all")}</span>
                ${hierCrumbs.map((seg, idx) => {
                  const targetPath = `${idx}/${hierCrumbs.slice(0, idx + 1).join("/")}`;
                  return html`
                    <span>›</span>
                    <span class="hier-crumb" onClick=${() => onBrowseHierarchy(def.field, targetPath)}>${seg}</span>
                  `;
                })}
              </div>
            `}

            ${def.searchable && html`
              <input
                class="facet-search"
                type="text"
                placeholder=${t("facet.filterPlaceholder", { label: def.label.toLowerCase() })}
                value=${facetSearchDraft[def.field] ?? ""}
                onInput=${(e) => onFacetSearchInput(def.field, e.target.value)}
              />
            `}

            ${(def.type === "range" || def.type === "date_range") && html`
              <form
                class="custom-range-form"
                onSubmit=${(e) => { e.preventDefault(); onApplyCustomRange(def); }}
              >
                <input
                  class="range-input ${invalidRanges?.[def.field] ? "range-input-invalid" : ""}"
                  type=${def.type === "date_range" ? "date" : "number"}
                  placeholder=${def.type === "date_range" ? t("facet.from") : t("facet.min")}
                  value=${customRanges[def.field]?.min ?? ""}
                  onInput=${(e) => onCustomRangeInput(def.field, "min", e.target.value)}
                />
                <span style="color:#94a3b8; font-size:11px;">–</span>
                <input
                  class="range-input ${invalidRanges?.[def.field] ? "range-input-invalid" : ""}"
                  type=${def.type === "date_range" ? "date" : "number"}
                  placeholder=${def.type === "date_range" ? t("facet.to") : t("facet.max")}
                  value=${customRanges[def.field]?.max ?? ""}
                  onInput=${(e) => onCustomRangeInput(def.field, "max", e.target.value)}
                />
                <button type="submit" class="range-go-btn">${t("facet.go")}</button>
              </form>
            `}

            <ul class="facet-list">
              ${buckets.length === 0 && html`
                <li style="padding:6px 8px; color:#94a3b8; font-size:12px;">${t("facet.noRefinements")}</li>
              `}
              ${buckets.map((b) => {
                const isHierarchy = def.type === "hierarchy";
                const isSelected = isHierarchy
                  ? selectedHierPaths.includes(String(b.val))
                  : def.type === "range" || def.type === "date_range"
                    ? navState?.rangeFilters?.[def.field]?.start === b.val
                    : (navState?.filters?.[def.field] || []).includes(String(b.val));
                const hasSelectedDescendant = isHierarchy && !isSelected && isHierDescendantSelected(selectedHierPaths, String(b.val));
                const barPct = maxMetric > 0
                  ? Math.round((Number(b.metricVal ?? b.count) / maxMetric) * 100)
                  : 0;

                const onRowClick = () => {
                  if (isHierarchy) {
                    onBrowseHierarchy(def.field, String(b.val));
                  } else if (def.type === "range") {
                    onToggleRange(def.field, b.val, Number(b.val) + Number(def.gap ?? 500), b.label);
                  } else if (def.type === "date_range") {
                    const startIso = String(b.val);
                    const gap = def.gap || "+6MONTHS";
                    onToggleRange(def.field, startIso, addSolrDateGap(startIso, gap), b.label);
                  } else {
                    onToggleTerm(def.field, String(b.val));
                  }
                };

                return html`
                  <li class="facet-item ${isSelected ? "selected" : ""}" onClick=${onRowClick}>
                    <div class="facet-bar" style="width:${barPct}%"></div>
                    <div class="facet-item-left">
                      ${isHierarchy ? html`
                        <span
                          class="hier-check-wrap"
                          onClick=${(e) => {
                            e.stopPropagation();
                            onToggleHierarchy(def.field, String(b.val));
                          }}
                        >
                          <input type="checkbox" checked=${isSelected} readOnly style="pointer-events:none" />
                        </span>
                      ` : html`
                        <input type="checkbox" checked=${isSelected} readOnly style="pointer-events:none" />
                      `}
                      <span class="facet-label" title=${isHierarchy ? `${b.label} — ${t("facet.drillTooltip")}` : b.label}>
                        ${b.label}
                        ${hasSelectedDescendant && html`<span class="hier-child-dot" aria-hidden="true"></span>`}
                      </span>
                    </div>
                    <div class="facet-item-right">
                      ${b.metricVal !== null && html`
                        <span class="facet-metric">${formatValue(b.metricVal, def.metric_format || "currency", formatOpts)}</span>
                      `}
                      <span>${formatValue(b.count, "integer", formatOpts)}</span>
                      ${isHierarchy && html`<span class="hier-drill-chevron" aria-hidden="true">›</span>`}
                    </div>
                  </li>
                `;
              })}
            </ul>

            ${(canShowMore || isExpanded) && html`
              <div class="facet-footer">
                ${canShowMore && html`
                  <button class="facet-more-btn" onClick=${() => onExpandFacetLimit(def.field, currentLimit, 15)}>
                    ${t("facet.showMore", { n: formatValue(numBuckets - buckets.length, "integer", formatOpts) })}
                  </button>
                `}
                ${isExpanded && html`
                  <button class="facet-more-btn" onClick=${() => onResetFacetLimit(def.field)}>
                    ${t("facet.showLess")}
                  </button>
                `}
              </div>
            `}
          </div>
        `;
      })}
    </aside>
  `;
}
