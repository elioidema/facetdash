import { html } from "../../vendor/htm-preact.mjs";

export function PresetsBar({
  presets,
  activePresetId,
  hasViewChanges,
  presetFormOpen,
  presetNameDraft,
  presetNotice,
  presetInputRef,
  t,
  onApplyPreset,
  onRemovePreset,
  onOpenSavePresetForm,
  onSavePreset,
  onPresetNameInput,
  onClosePresetForm,
  onViewDashboardYaml,
}) {
  return html`
    <div class="presets-bar">
      <span class="presets-label">${t("presets.label")}</span>
      ${(presets || []).map((pr) => {
        const key = pr.id || pr.label;
        const isActive = activePresetId === key;
        return html`
          <span key=${key} class="preset-pill ${isActive ? "preset-active" : ""}">
            <button type="button" class="preset-apply-btn" onClick=${() => onApplyPreset(pr)}>
              ${pr.label}
            </button>
            <button
              type="button"
              class="preset-del"
              onClick=${() => onRemovePreset(key)}
              title=${t("presets.removeTooltip")}
            >×</button>
          </span>
        `;
      })}
      ${hasViewChanges && !presetFormOpen && html`
        <button type="button" class="preset-pill preset-pin" onClick=${onOpenSavePresetForm}>
          ${t("presets.saveBtn")}
        </button>
      `}
      ${presetFormOpen && html`
        <form class="preset-save-form" onSubmit=${onSavePreset}>
          <input
            ref=${presetInputRef}
            class="preset-save-input"
            type="text"
            placeholder=${t("presets.namePlaceholder")}
            value=${presetNameDraft}
            onInput=${(e) => onPresetNameInput(e.target.value)}
            onKeyDown=${(e) => { if (e.key === "Escape") onClosePresetForm(); }}
          />
          <button type="submit" class="btn btn-primary preset-save-btn" disabled=${!presetNameDraft.trim()}>
            ${t("common.save")}
          </button>
          <button type="button" class="btn preset-save-btn" onClick=${onClosePresetForm}>
            ${t("common.cancel")}
          </button>
        </form>
      `}
      ${presetNotice && html`
        <span class="preset-notice">
          ${presetNotice}
          <button
            type="button"
            class="preset-notice-link"
            onClick=${onViewDashboardYaml}
          >${t("presets.viewYaml")}</button>
        </span>
      `}
    </div>
  `;
}
