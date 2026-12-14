import { html } from "../../vendor/htm-preact.mjs";
import { formatValue } from "../metrics.js";
import { PencilIcon } from "./Icons.js";

export function KpiStrip({ kpis, formatOpts, t, onEditYaml }) {
  if (!kpis?.length) return null;
  return html`
    <section class="kpi-section">
      <button
        class="yaml-edit-btn kpi-edit-btn"
        onClick=${onEditYaml}
        title=${t("kpi.editTooltip")}
        aria-label=${t("kpi.editTooltip")}
      >
        <${PencilIcon} />
      </button>
      <div class="kpi-grid">
        ${kpis.map((k) => html`
          <div class="kpi-card" key=${k.id}>
            <div class="kpi-label">${k.label}</div>
            <div class="kpi-value">${formatValue(k.value, k.format, formatOpts)}</div>
            ${k.shareOfTotal !== null && k.shareOfTotal !== undefined && html`
              <div class="kpi-share">${t("kpi.shareOfTotal", { pct: (k.shareOfTotal * 100).toFixed(1) })}</div>
            `}
          </div>
        `)}
      </div>
    </section>
  `;
}
