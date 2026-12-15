import { html, useState, useEffect } from "../../vendor/htm-preact.mjs";
import { getFieldLabel, formatInspectorValue } from "../nav-reducer.js";

export function RecordInspectorModal({ doc, dashboard, formatOpts, t, onClose }) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setCopied(false);
    if (!doc) return;
    const onKey = (e) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [doc, onClose]);

  if (!doc) return null;

  const copyJson = async () => {
    const clean = Object.fromEntries(Object.entries(doc).filter(([k]) => k !== "_version_"));
    try {
      await navigator.clipboard.writeText(JSON.stringify(clean, null, 2));
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard API unavailable
    }
  };

  return html`
    <div class="modal-backdrop" onClick=${onClose}>
      <div
        class="modal-card"
        role="dialog"
        aria-modal="true"
        aria-label=${t("inspector.title", { id: doc.id })}
        onClick=${(e) => e.stopPropagation()}
      >
        <div class="card-header">
          <span>${t("inspector.title", { id: doc.id })}</span>
          <div style="display:flex; align-items:center; gap:6px;">
            <button type="button" class="btn" onClick=${copyJson}>
              ${copied ? t("inspector.copied") : t("inspector.copyJson")}
            </button>
            <button type="button" class="btn" onClick=${onClose}>${t("common.close")}</button>
          </div>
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
