import { html, useEffect } from "../../vendor/htm-preact.mjs";
import { getFieldLabel, formatInspectorValue } from "../nav-reducer.js";

export function RecordInspectorModal({ doc, dashboard, formatOpts, t, onClose }) {
  useEffect(() => {
    if (!doc) return;
    const onKey = (e) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [doc, onClose]);

  if (!doc) return null;

  return html`
    <div class="modal-backdrop" onClick=${onClose}>
      <div class="modal-card" onClick=${(e) => e.stopPropagation()}>
        <div class="card-header">
          <span>${t("inspector.title", { id: doc.id })}</span>
          <button class="btn" onClick=${onClose}>${t("common.close")}</button>
        </div>
        <div class="modal-body">
          <table class="inspector-table">
            <tbody>
              ${Object.entries(doc)
                .filter(([k]) => k !== "_version_")
                .sort(([a], [b]) => getFieldLabel(dashboard, a).localeCompare(getFieldLabel(dashboard, b)))
                .map(([k, v]) => html`
                  <tr key=${k}>
                    <td class="inspector-key" title=${k}>${getFieldLabel(dashboard, k)}</td>
                    <td class="inspector-val">
                      ${formatInspectorValue(dashboard, k, v, formatOpts)}
                    </td>
                  </tr>
                `)}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  `;
}
