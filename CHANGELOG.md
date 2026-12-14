# Changelog

All notable changes to FacetDash are documented in this file.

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
