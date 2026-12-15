# Changelog

All notable changes to FacetDash are documented in this file.

## [0.1.0-beta.3] - 2026-12-15

### Fixed
- **Clean release zip & empty `projects/` by default**: Fixed duplicate `slot_a`/`slot_b` `core.properties` in the `v0.1.0-beta.2` release archive that prevented Solr from starting on fresh unpack. `projects/` now starts clean and empty (`projects/README.txt` only), and `release.yml` smoke-tests the freshly unzipped archive (0 initial cores, `flow generate`, `flow run`, HTTP 200 on `/`).
- **Friendly 0-cores empty workspace UI**: Shows an onboarding card with copyable `flow generate` / `flow run` quickstart commands (instead of an error banner), disables the dataset dropdown with `"No datasets yet"`, and keeps the top-right Refresh button and `⋮` tools menu always accessible.

### Changed
- **On-demand scaffolding for all 6 sample projects via `flow generate`**: Added `--industry jdbc` (`demo_jdbc_store`) and `--industry wikimedia` (`demo_wikimedia_live`) alongside `retail`, `helpdesk`, `website`, and `finance`, with automatic industry inference for `demo_*` project names.

## [0.1.0-beta.2] - 2026-12-15

### Added
- **Shared Draft-07 JSON Schemas (`ui/schemas/dashboard.schema.json`, `ui/schemas/flow.schema.json`)**: Single source of truth powering `flow validate` (`com.networknt:json-schema-validator`), live browser squiggles, IDE autocomplete (`# yaml-language-server` hints in `flow init`), and published at `https://facetda.sh/schemas/`.
- **Offline CodeMirror 6 YAML/JSON Drawer**: Lazy-loaded vendored ESM bundle (`ui/vendor/cm6-yaml.mjs`, 0 KiB startup cost for read-only viewers) with YAML/JSON syntax highlighting, line numbers, code folding, undo/redo, live red/amber schema lint squiggles, native autocomplete, and inline `+` section add widgets.
- **Offline `flow run <project> --dry-run [--limit N]`**: Preview mapped Solr JSON documents without starting or touching Solr.
- **CSV Ergonomics**: Configurable `csv.quote` and `csv.skip_empty_lines` options with clearer quote-parse diagnostics across both header and data lines.
- **Responsive Mobile/Tablet Layout & UI Polish**: Plain-CSS slide-over filter drawer below `960px` with active filter badge, `.topbar-actions` right-aligned action group, **Live · Ns** auto-refresh pause/resume pill (auto-pauses when hidden or editing YAML), non-blocking top progress bar, empty-table & 0-doc onboarding states, **Copy JSON** in Record Inspector, dismissible error banner with **Retry**, and `/` global search shortcut.
- **Live Solr `security.json.example` Integration Test**: Boots isolated Apache Solr 9.11 on an ephemeral port verifying anonymous read-only `/query` + `/admin/luke` + core status, HTTP 401 enforcement on `/update`, `/admin/info/system`, and admin mutations, and authenticated `flow` CLI ingestion/stats/optimize/reload.

### Changed & Fixed
- Automatically forward `FACETDASH_SOLR_USER`/`FACETDASH_SOLR_PASS` to `SOLR_AUTH_TYPE=basic` in `start.sh` and `start.ps1` so starting Solr with `security.json` works seamlessly while keeping `/admin/info/system` protected.
- Silenced SLF4J stderr warnings in `flow` CLI (`slf4j-nop`) and prevented duplicate Jackson parse errors when JSON Schema already reports type mismatches.
- Modularized `ui/js/solr-compiler.js` into `solr-utils.js`, `solr-parser.js`, and `solr-compiler.js`, and extracted `useSolrQuery` & `useTypeahead` hooks from `app.js`.
- Fixed YAML drawer Save/Download lifecycle (canceling OS Save Picker never mutates state; self-originated saves preserve CM6 undo/cursor/folds/status banner), Escape precedence with CM6 autocomplete, and `hierarchies.yaml` validation/CLI hint.
- Added `< 960px` mobile Playwright E2E test, CI E2E stderr/artifact surfacing, and Playwright E2E gating in `release.yml`.

## [0.1.0-beta.1] - 2026-12-14

### Security
- HTML-escaped ECharts pie/donut and dual-axis tooltips to prevent XSS on untrusted facet values.
- Fixed `security.json.example` `core-status` permission (`"collection": null`) and added HTTP BasicAuth support (`--solr-user`/`--solr-pass`, `FACETDASH_SOLR_USER`/`FACETDASH_SOLR_PASS`) in `flow`.
- Blocked unauthenticated HTTP access to `/projects/*/flow/**` by default (`expose_flow_yaml: false`) and redacted JDBC URL credentials in logs/errors.
- Added SHA-512 checksum verification + Apache Archive fallback for Solr downloads and SHA-256 verification for embedded H2 downloads.

### Added
- Multi-fact (mixed-grain) analytics with shared `flow/hierarchies.yaml`, fact-scoped filter rewriting, `count(<field>)`, and `mode: replace_fact` reloads (`demo_finance`).
- Real-time Wikimedia SSE streaming sample (`demo_wikimedia_live`) and embedded H2 incremental SQL/JDBC sample (`demo_jdbc_store`).
- Multi-select hierarchy facets, collapsed multi-select refinement chips, per-facet clear icon, and read-only Solr Query JSON inside the shared YAML drawer.
- Live 3-second CLI ingestion progress heartbeat (rows, Solr-acked batches, byte `%`, bad/filtered counts), UTF-8 BOM stripping, and exact CSV line numbers in errors.
- `format: datetime`, dynamic `date_range` defaults, manual Refresh button + `auto_refresh_sec`, unsaved YAML `isDirty` guard, and Gradle wrapper (`gradlew`/`gradlew.bat`).
- Apache-2.0 `LICENSE`, `NOTICE`, `MANIFESTO.md`, `CONTRIBUTING.md`, `SECURITY.md`, and `CHANGELOG.md`.

### Changed & Fixed
- Decomposed `CsvIngestor.kt` into `FlowRunner` + cohesive source/sink/mapper/swap/watermark modules (`ExpressionCompiler.kt`), fixing worker-error deadlocks, `skip_bad_rows` error swallowing, streaming watermark races, and `replace_fact` rollback.
- Decomposed `ui/js/app.js` into pure `nav-reducer.js` + 7 zero-build ESM components.
- Split `SyntheticDataGenerator.kt` into `com.facetdash.flow.demo` using external classpath YAML templates.
- Unified `ProjectValidator.kt` across all 4 flow source types and all dashboard sections.
- Fixed frontend bugs: disabled sorting on tokenized `txt_*` columns, restored server-side sidebar `searchable: true` via Solr classic `facet.contains`, dynamic date-gap & numeric range chart clicks, dual-axis tooltip formatting, negative pivot heatmap shading, typeahead `AbortController`, custom range validation, and clean `hier_*` table display.
- Hardened `start.sh`, `flow.sh`, `stop.sh`, `start.ps1`, and `flow.ps1` (env precedence, inline `#` comment stripping, absolute `projects_dir`, quoted Java path properties).
- Migrated `demo_retail` to swap-ready `data/slot_a` + `mode: swap` layout and deduplicated `docs/images/` into `site/assets/`.

## [0.1.0-alpha.2]
- Added Dutch (`nl`) UI localization, `flow generate --industry` (`retail`, `helpdesk`, `website`), partial-word search, contextual YAML autocomplete, inline `+` section add, and custom `facetda.sh` marketing site.

## [0.1.0-alpha.1]
- Initial alpha release: Apache Solr 9.11 + zero-build Preact/ECharts Explorer UI + Kotlin `flow` CLI.
