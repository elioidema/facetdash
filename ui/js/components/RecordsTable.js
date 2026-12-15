import { html } from "../../vendor/htm-preact.mjs";
import { formatValue } from "../metrics.js";
import { isColumnSortable } from "../solr-compiler.js";
import { formatInspectorValue, formatSortLabel } from "../nav-reducer.js";
import { PencilIcon } from "./Icons.js";

function renderHighlighted(text) {
  const str = String(text ?? "—");
  if (!str.includes("[[HL]]")) return str;
  const parts = str.split(/(\[\[HL\]\].*?\[\[\/HL\]\])/g);
  return parts.map((part) => {
    if (part.startsWith("[[HL]]") && part.endsWith("[[/HL]]")) {
      return html`<mark class="hl-mark">${part.slice(6, -7)}</mark>`;
    }
    return part;
  });
}

export function RecordsTable({
  dashboard,
  navState,
  result,
  schemaFields,
  formatOpts,
  exporting,
  totalPages,
  hasFilters,
  t,
  onToggleSort,
  onSelectDoc,
  onExportCsv,
  onEditYaml,
  onPageChange,
  onClearAll,
}) {
  if (!result || !dashboard?.records_table) return null;
  const columns = dashboard.records_table.columns || [];
  const sortField = String(navState.sort || "").trim().split(/\s+/)[0];
  const isColumnSorted = columns.some((c) => c.field === sortField);
  const pageSize = dashboard.records_table.page_size || 25;
  const page = navState.page || 0;
  const fromRow = result.numFound > 0 ? page * pageSize + 1 : 0;
  const toRow = Math.min(result.numFound, page * pageSize + result.docs.length);

  return html`
    <section class="card" key="sec-records-table">
      <div class="card-header">
        <span aria-live="polite">
          ${navState?.rollup
            ? t("table.rolledUpEntities", { n: formatValue(result.numFound, "integer", formatOpts) })
            : t("table.matchingRecords", { n: formatValue(result.numFound, "integer", formatOpts) })}
        </span>
        <div style="display:flex; align-items:center; gap:8px;">
          ${navState.sort && !isColumnSorted && html`
            <span style="font-size:12px; color:#64748b; font-weight:400;">
              ${t("table.sort", { sort: formatSortLabel(dashboard, navState.sort, t) })}
            </span>
          `}
          <button class="btn" disabled=${exporting || result.numFound === 0} onClick=${onExportCsv} title=${t("table.exportTooltip")}>
            ${exporting ? t("table.exporting") : t("table.exportCsv")}
          </button>
          <button
            class="yaml-edit-btn"
            onClick=${onEditYaml}
            title=${t("table.editTooltip")}
            aria-label=${t("table.editTooltip")}
          >
            <${PencilIcon} />
          </button>
        </div>
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              ${columns.map((col) => {
                const sortable = isColumnSortable(col, schemaFields);
                return html`
                  <th
                    class=${sortable ? "th-sortable" : "th-unsortable"}
                    onClick=${sortable ? () => onToggleSort(col.field) : undefined}
                  >
                    ${col.label}
                    ${sortable && (navState.sort === `${col.field} desc` ? " ▼" : navState.sort === `${col.field} asc` ? " ▲" : "")}
                  </th>
                `;
              })}
            </tr>
          </thead>
          <tbody>
            ${result.docs.length === 0 ? html`
              <tr>
                <td colspan=${Math.max(1, columns.length)} class="table-empty-cell">
                  <div class="table-empty-state">
                    <strong>${t("table.emptyTitle")}</strong>
                    ${hasFilters && html`
                      <span>${t("table.emptyFiltered")}</span>
                      <button type="button" class="btn" onClick=${onClearAll}>${t("filters.clearAll")}</button>
                    `}
                  </div>
                </td>
              </tr>
            ` : result.docs.map((doc) => html`
              <tr key=${doc.id} class="row-clickable" onClick=${() => onSelectDoc(doc)}>
                ${columns.map((col) => {
                  const isHier = col.field.startsWith("hier_");
                  const rawVal = isHier
                    ? formatInspectorValue(dashboard, col.field, doc[col.field], formatOpts)
                    : Array.isArray(doc[col.field])
                      ? doc[col.field].join(", ")
                      : doc[col.field];
                  const hlVal = result.highlighting?.[doc.id]?.[col.field]?.[0];
                  const isNumeric = col.format === "currency" || col.format === "integer" || col.format === "number";
                  return html`
                    <td class=${isNumeric ? "td-num" : "td-text"} title=${rawVal ?? ""}>
                      ${hlVal
                        ? renderHighlighted(hlVal)
                        : col.format && !isHier
                          ? formatValue(rawVal, col.format === "currency" ? "currency_full" : col.format, formatOpts)
                          : (rawVal ?? "—")}
                    </td>
                  `;
                })}
              </tr>
            `)}
          </tbody>
        </table>
      </div>
      <div class="pagination">
        <span>
          ${result.numFound > 0
            ? `${t("table.showingRange", {
                from: formatValue(fromRow, "integer", formatOpts),
                to: formatValue(toRow, "integer", formatOpts),
                total: formatValue(result.numFound, "integer", formatOpts),
              })} · ${t("table.pageOf", {
                page: formatValue(page + 1, "integer", formatOpts),
                total: formatValue(totalPages, "integer", formatOpts),
              })}`
            : t("table.pageOf", { page: "1", total: "1" })}
        </span>
        <div style="display:flex; gap:6px;">
          <button
            class="btn"
            disabled=${page <= 0}
            onClick=${() => onPageChange(Math.max(0, page - 1))}
          >${t("table.previous")}</button>
          <button
            class="btn"
            disabled=${page + 1 >= totalPages}
            onClick=${() => onPageChange(page + 1)}
          >${t("table.next")}</button>
        </div>
      </div>
    </section>
  `;
}
