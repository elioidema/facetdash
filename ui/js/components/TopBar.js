import { html } from "../../vendor/htm-preact.mjs";
import { formatValue } from "../metrics.js";
import { SUPPORTED_LANGUAGES, localizeText } from "../i18n/index.js";
import { formatDashboardName } from "../nav-reducer.js";

export function TopBar({
  project,
  projects,
  dashFile,
  dashboards,
  dashboard,
  navState,
  engineConfig,
  flowFiles,
  result,
  roundTripMs,
  lang,
  formatOpts,
  t,
  searchDraft,
  searchInputRef,
  suggestions,
  isDirty,
  showToolsMenu,
  editorTarget,
  toolsMenuRef,
  autoRefreshSec,
  autoRefreshPaused,
  activeFilterCount,
  onToggleSidebar,
  onSelectProject,
  onSelectDashboard,
  onSearchInput,
  onSearchSubmit,
  onCancelTypeahead,
  onDismissSuggestions,
  onSelectTypeaheadDim,
  onSelectTypeaheadTitle,
  onToggleRollup,
  onRefresh,
  onToggleAutoRefreshPause,
  loading,
  onToggleToolsMenu,
  onOpenDashboardYaml,
  onOpenFlowYaml,
  onSelectLanguage,
  onToggleSolrQuery,
  onCloseToolsMenu,
}) {
  return html`
    <header class="topbar">
      <div class="brand">
        <button
          type="button"
          class="mobile-filters-btn"
          onClick=${onToggleSidebar}
          aria-label=${t("topbar.filtersBtn")}
          title=${t("topbar.filtersBtn")}
        >
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">
            <path d="M2 4h12M4 8h8M6 12h4" />
          </svg>
          ${activeFilterCount > 0 && html`<span class="mobile-filter-badge">${activeFilterCount}</span>`}
        </button>
        <img class="brand-logo" src="favicon.svg" alt="FacetDash" />
        <span>FacetDash</span>
      </div>

      <select
        value=${project}
        disabled=${projects.length === 0}
        onChange=${(e) => {
          const accepted = onSelectProject(e.target.value);
          if (accepted === false) e.target.value = project;
        }}
        title=${t("topbar.projectTitle")}
      >
        ${projects.length === 0
          ? html`<option value="">${t("topbar.noProjects")}</option>`
          : projects.map((p) => html`
              <option value=${p.name}>${p.name} (${t("topbar.docsCount", { n: formatValue(p.numDocs, "integer", formatOpts) })})</option>
            `)}
      </select>

      ${dashboards.length > 0 && html`
        <select
          value=${dashFile}
          onChange=${(e) => {
            const accepted = onSelectDashboard(e.target.value);
            if (accepted === false) e.target.value = dashFile;
          }}
          title=${t("topbar.dashboardTitle")}
        >
          ${dashboards.map((f) => html`<option value=${f}>${formatDashboardName(f)}</option>`)}
        </select>
      `}

      <form class="search-form" onSubmit=${onSearchSubmit}>
        <div class="search-wrap">
          <input
            ref=${searchInputRef}
            class="search-input"
            type="text"
            disabled=${!project}
            value=${searchDraft}
            onInput=${(e) => onSearchInput(e.target.value)}
            onKeyDown=${(e) => { if (e.key === "Escape") onCancelTypeahead(); }}
            onBlur=${() => setTimeout(onDismissSuggestions, 180)}
            placeholder=${localizeText(dashboard?.default_search?.placeholder, lang, t("topbar.searchPlaceholder"))}
          />
          ${suggestions && html`
            <div class="typeahead-menu" onMouseDown=${(e) => e.preventDefault()}>
              ${suggestions.dims.length > 0 && html`
                <div class="ta-section">${t("typeahead.refinements")}</div>
                ${suggestions.dims.map((d) => html`
                  <div class="ta-item" onClick=${() => onSelectTypeaheadDim(d.field, d.val)}>
                    <span><span class="ta-badge">${d.label}</span> ${d.val}</span>
                    <span class="ta-count">${formatValue(d.count, "integer", formatOpts)}</span>
                  </div>
                `)}
              `}
              ${suggestions.titles.length > 0 && html`
                <div class="ta-section">${t("typeahead.records")}</div>
                ${suggestions.titles.map((titleText) => html`
                  <div class="ta-item" onClick=${() => onSelectTypeaheadTitle(titleText)}>
                    <span>${titleText}</span>
                  </div>
                `)}
              `}
            </div>
          `}
        </div>
        <button type="submit" class="btn btn-primary" disabled=${!project}>${t("topbar.searchBtn")}</button>
      </form>

      ${dashboard?.default_rollup && html`
        <label class="rollup-toggle" title=${localizeText(dashboard.default_rollup.label, lang, t("topbar.rollupDefault"))}>
          <input
            type="checkbox"
            role="switch"
            checked=${Boolean(navState?.rollup)}
            onChange=${(e) => onToggleRollup(e.target.checked)}
          />
          <span class="toggle-track" aria-hidden="true">
            <span class="toggle-thumb"></span>
          </span>
          <span class="toggle-label">${localizeText(dashboard.default_rollup.label, lang, t("topbar.rollupDefault"))}</span>
        </label>
      `}

      <div class="topbar-actions">
        ${autoRefreshSec >= 2 && html`
          <button
            type="button"
            class="live-pill ${autoRefreshPaused ? "paused" : ""}"
            onClick=${onToggleAutoRefreshPause}
            title=${t("topbar.liveToggleTooltip")}
          >
            <span class="live-dot" aria-hidden="true"></span>
            <span>${autoRefreshPaused ? t("topbar.livePaused") : t("topbar.liveActive", { sec: autoRefreshSec })}</span>
          </button>
        `}

        <button
          type="button"
          class="topbar-refresh-btn"
          onClick=${onRefresh}
          disabled=${loading}
          title=${t("topbar.refreshTooltip")}
          aria-label=${t("topbar.refresh")}
        >
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7" />
            <path d="M13.5 2.5v3h-3" />
          </svg>
        </button>

        <div class="topbar-menu-wrap" ref=${toolsMenuRef}>
          <button
            type="button"
            class="icon-menu-btn ${showToolsMenu ? "open" : ""}"
            onClick=${onToggleToolsMenu}
            title=${t("topbar.toolsTitle")}
            aria-haspopup="menu"
            aria-expanded=${showToolsMenu}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
              <circle cx="8" cy="3" r="1.4" />
              <circle cx="8" cy="8" r="1.4" />
              <circle cx="8" cy="13" r="1.4" />
            </svg>
            ${isDirty && html`<span class="menu-dirty-dot" title=${t("topbar.unsavedTooltip")}></span>`}
          </button>

          ${showToolsMenu && html`
            <div class="topbar-menu" role="menu">
              ${dashboard && html`
                <button
                  type="button"
                  class="topbar-menu-item"
                  role="menuitem"
                  onClick=${onOpenDashboardYaml}
                >
                  <span>${t("topbar.dashboardYaml")}</span>
                  ${isDirty && html`<span class="menu-badge-dirty">${t("topbar.unsaved")}</span>`}
                </button>
              `}
              ${project && engineConfig?.expose_flow_yaml === true && flowFiles.map((fName) => html`
                <button
                  key=${fName}
                  type="button"
                  class="topbar-menu-item"
                  role="menuitem"
                  onClick=${() => onOpenFlowYaml(fName)}
                >
                  <span>${t("topbar.datasetYaml")}</span>
                  <span class="menu-meta">${fName}</span>
                </button>
              `)}
              ${(dashboard || (project && engineConfig?.expose_flow_yaml === true && flowFiles.length > 0)) && html`
                <div class="topbar-menu-sep"></div>
              `}
              <div class="topbar-menu-row">
                <span>${t("topbar.language")}</span>
                <div class="lang-pills">
                  ${SUPPORTED_LANGUAGES.map((opt) => html`
                    <button
                      key=${opt.code}
                      type="button"
                      class="lang-pill ${lang === opt.code ? "active" : ""}"
                      onClick=${() => onSelectLanguage(opt.code)}
                      title=${opt.label}
                    >
                      ${opt.short}
                    </button>
                  `)}
                </div>
              </div>
              <div class="topbar-menu-sep"></div>
              ${result && html`
                <button
                  type="button"
                  class="topbar-menu-item"
                  role="menuitem"
                  onClick=${onToggleSolrQuery}
                >
                  <div>
                    <div>${t("topbar.solrQuery")}</div>
                    <div class="menu-sub">${t("topbar.solrQueryTiming", { solr: result.qTime, total: roundTripMs })}</div>
                  </div>
                  ${editorTarget?.mode === "solr_query" && html`<span class="menu-check">✓</span>`}
                </button>
              `}
              <a
                class="topbar-menu-item topbar-menu-link"
                role="menuitem"
                href="/solr/"
                target="_blank"
                rel="noopener noreferrer"
                onClick=${onCloseToolsMenu}
              >
                <span>${t("topbar.solrConsole")}</span>
                <span class="menu-meta" aria-hidden="true">↗</span>
              </a>
            </div>
          `}
        </div>
      </div>
    </header>
  `;
}
