# FacetDash

**Fast, portable faceted search and visual analytics — one JDK 21 process, declarative YAML, zero infrastructure ceremony.**

FacetDash bridges the gap between raw search engines and heavyweight BI stacks. Powered by **Apache Solr 9.11** and a **zero-build Preact + ECharts web UI** running in a single Jetty process, it lets you turn structured or semi-structured datasets into an instant, explorable visual workbench in minutes — and share the entire project by copying a folder.

**Website:** [facetda.sh](https://facetda.sh) · **Manifesto:** [MANIFESTO.md](MANIFESTO.md) · **Releases:** [GitHub Releases](https://github.com/elioidema/facetdash/releases) · **Changelog:** [CHANGELOG.md](CHANGELOG.md) · **Security:** [SECURITY.md](SECURITY.md) · **Contributing:** [CONTRIBUTING.md](CONTRIBUTING.md) · **License:** [Apache 2.0](LICENSE)

![FacetDash — Filtered view with Presets, KPI share badges, interactive charts, and cross-tab heatmap](site/assets/sales-explorer.png)

## Contents
- [Design Philosophy & Scope](#design-philosophy--scope)
- [Quick Start (2 Minutes)](#quick-start-2-minutes)
- [Built-In Sample Projects (`flow generate`)](#built-in-sample-projects-flow-generate)
- [Portable Two-Folder Architecture & Configuration](#portable-two-folder-architecture--configuration)
- [Interactive Exploration, Multi-Fact Analytics & Lightweight YAML Editing](#interactive-exploration-multi-fact-analytics--lightweight-yaml-editing)
- [Loading Data & the `flow` Utility](#loading-data--the-flow-utility)
- [Benchmarks](#benchmarks)
- [Reference (Sources, CLI, Expressions, Dashboard YAML, Security, Development)](#reference)

---

## Design Philosophy & Scope

FacetDash is built around six core principles (see [MANIFESTO.md](MANIFESTO.md) for the full manifesto and Feature Litmus Test):

- **Search-First Interactive Analytics** — Pair guided faceted navigation (multi-select OR/AND facets, multi-select hierarchies, partial-word full-text search, highlighting) with real-time KPIs, SKU/invoice rollups, interactive charts, and clickable 2D pivot heatmaps — queried directly from Solr with zero middleware tier.
- **Zero-Friction Portability** — One runtime (**JDK 21**), one process (**Solr + Jetty** on port `8080`), two folders (`engine/` + `projects/`), strictly relative paths (`${flow_dir}` for embedded DBs too). No Docker, no Node.js, no Python, no external database, and no build step required to run or customize dashboards. Move folders untouched across Windows, Linux, and macOS.
- **Effortless, Declarative Front-End** — Dashboards, field mappings, and hierarchies live in plain, Git-friendly YAML backed by predictable field prefixes (`dim_*`, `num_*`, `dt_*`, `hier_*`, `txt_*`), with a zero-build ESM UI and a lightweight in-browser YAML drawer for fast dashboard iteration.
- **Lightweight Loader, Not an ETL Engine** — The bundled `flow` CLI loads clean data fast (CSV, JSONL, stdin pipes, simple SQL/JDBC queries with high-watermarks, stdio commands) with atomic `swap` and single-fact `replace_fact` reloads. Heavy extraction, retries, complex joins, CDC, and orchestration belong upstream — pipe clean JSONL in or POST directly to Solr.
- **Multi-Fact & Real-Time Capable** — Combine mixed-grain fact tables (e.g., daily actuals + monthly budgets) in one core with shared `hierarchies.yaml` rollups and fact-scoped filters, or flush live SSE streams every 2 seconds via `softCommit`.
- **Honest Operational Boundaries** — Designed for local exploration, desktop sharing, and small trusted-network teams (behind a reverse proxy with TLS/auth when exposed).

### What FacetDash Is Not
- **Not an ETL / ELT platform** — use DuckDB, Python, SQL, `dlt`, or Airbyte upstream.
- **Not an enterprise BI suite** — no RBAC governance matrix, scheduled PDF email bursts, semantic-layer SaaS, or multi-tenant workspace management.
- **Not a full browser IDE** — the YAML drawer stays lean and focused on fast dashboard iteration.
- **Not a primary database or data warehouse** — Solr cores are disposable, rebuildable read projections of upstream sources.
- **Not a general-purpose scripting runtime** — keep mapping expressions minimal; push non-trivial logic into upstream producers.

---

## Quick Start (2 Minutes)

> **Prerequisite:** [JDK 21](https://adoptium.net/) only. *(Even building from source uses the bundled Gradle wrapper — no separate Gradle, Docker, Node.js, or Python installation needed.)*

### Option 1: Download a Release *(Recommended — No Build Needed)*

1. Download the latest `facetdash-*.zip` from [**GitHub Releases**](https://github.com/elioidema/facetdash/releases) and unzip it.
2. Open a terminal inside the unzipped `facetdash/` folder and start the engine:
   ```powershell
   # Windows
   .\engine\bin\start.cmd

   # Linux / macOS
   ./engine/bin/start.sh
   ```
3. Generate and load one of the built-in sample projects:
   ```powershell
   # Retail orders (English, fast 100k demo — or --rows 5000000 for the 5M benchmark)
   .\engine\bin\flow.cmd generate demo_retail --rows 100000
   .\engine\bin\flow.cmd run demo_retail

   # Dutch support tickets, website traffic, or multi-fact finance (actuals + monthly budget):
   .\engine\bin\flow.cmd generate demo_helpdesk --industry helpdesk --language nl --rows 50000
   .\engine\bin\flow.cmd run demo_helpdesk

   .\engine\bin\flow.cmd generate demo_finance --industry finance --language en --rows 36000
   .\engine\bin\flow.cmd run demo_finance

   # Real-time public stream (Wikimedia live edits via JSONL-over-stdio):
   .\engine\bin\flow.cmd generate demo_wikimedia_live --industry wikimedia
   .\engine\bin\flow.cmd run demo_wikimedia_live --max-events 100

   # Incremental SQL/JDBC sync with high-watermark (embedded pure-Java H2 music store):
   .\engine\bin\flow.cmd generate demo_jdbc_store --industry jdbc
   java projects/demo_jdbc_store/flow/sources/StoreDb.java --init
   .\engine\bin\flow.cmd run demo_jdbc_store
   java projects/demo_jdbc_store/flow/sources/StoreDb.java --append 250
   .\engine\bin\flow.cmd run demo_jdbc_store   # ingests strictly the 250 new rows
   ```
   *(On Linux/macOS, use `./engine/bin/flow.sh`.)*
4. Open **http://localhost:8080/** *(Solr Admin Console is also linked from the top-right `⋮` menu at **http://localhost:8080/solr/**)*.

Stop anytime with:
```powershell
.\engine\bin\stop.cmd   # or ./engine/bin/stop.sh
```

<details>
<summary><strong>Option 2: Build from Source (Optional — JDK 21 Only via Gradle Wrapper)</strong></summary>

```bash
# Assemble the portable bundle into build/dist/facetdash/
./gradlew distBundle          # Windows: .\gradlew.bat distBundle

# Optional: package into a ready-to-share zip under build/distributions/
./gradlew distZip             # Windows: .\gradlew.bat distZip

# Run from build/dist/facetdash/
cd build/dist/facetdash
./engine/bin/start.sh         # Windows: .\engine\bin\start.cmd
```

</details>

---

## Built-In Sample Projects (`flow generate`)

The portable `projects/` folder starts clean and empty — run `flow generate` to scaffold any of the six sample projects (stored in `sample-projects/` in source and bundled inside `flow`) into `projects/` with zero external database servers or API keys required:

| Project | What It Demonstrates | Try It (`flow.sh` / `flow.cmd`) |
| :--- | :--- | :--- |
| **`demo_retail`** | 5M-row benchmark, atomic `swap` layout, SKU rollups, stacked time-series, 2D heatmaps, presets | `flow generate demo_retail --rows 100000` → `flow run demo_retail` |
| **`demo_helpdesk`** | Dutch (`nl`) UI + EUR currency, SLA & resolution analytics, partial-word search (`postgr` → `PostgreSQL`) | `flow generate demo_helpdesk --industry helpdesk --language nl --rows 50000` → `flow run demo_helpdesk` |
| **`demo_website`** | Web traffic sources, campaigns, landing pages, sessions & conversion funnels | `flow generate demo_website --industry website --language en --rows 50000` → `flow run demo_website` |
| **`demo_finance`** | **Multi-fact mixed-grain analytics**: daily/team/GL actuals + monthly/department/account budget, `hierarchies.yaml` rollups, scoped filters, `replace_fact` reloads (`en` / `nl`) | `flow generate demo_finance --industry finance --rows 36000` → `flow run demo_finance` |
| **`demo_wikimedia_live`** | **Near-real-time public SSE stream**: live Wikipedia & Wikidata edits via JSONL-over-stdio (`StreamWikimedia.java` / `fetch_stream.sh`, 2s `softCommit`, no API key) | `flow generate demo_wikimedia_live --industry wikimedia` → `flow run demo_wikimedia_live --max-events 100` |
| **`demo_jdbc_store`** | **Incremental SQL/JDBC high-watermark**: 7-table H2 (`MODE=PostgreSQL`) music store (`--init` auto-downloads the SHA-256-verified H2 driver; `--append 250` proves delta sync) | `flow generate demo_jdbc_store --industry jdbc` → `java projects/demo_jdbc_store/flow/sources/StoreDb.java --init` → `flow run demo_jdbc_store` |

---

## Portable Two-Folder Architecture & Configuration

Everything splits cleanly into **two folders**: upgrade `engine/` without touching user projects, or zip any single `projects/<name>/` folder to share a complete dataset and dashboards.

![FacetDash Portable Two-Folder Architecture](site/assets/architecture.svg)

| Folder | What Lives Here |
| :--- | :--- |
| **`engine/`** | Apache Solr 9.11 slim (with Jetty), `app/facetdash-flow.jar`, shared JDBC drivers (`app/drivers/`), zero-build UI (`ui/`), `config.yaml`, `runtime/` (`solr.xml`, `configsets/facetdash_default`, `security.json.example`), and relative `start`/`stop`/`flow` scripts (`bin/`). |
| **`projects/<name>/data/`** | The Solr core index (`slot_a`/`slot_b` for zero-downtime swaps + optional `.watermark` files). |
| **`projects/<name>/flow/`** | `flow.yaml` (or multi-fact `*.yaml` + `hierarchies.yaml`), optional `sources/`, project-local JDBC `drivers/`, and optional compiled Java `RowTransform` hooks. Blocked (`403`) over HTTP by default. |
| **`projects/<name>/dashboards/`** | Hot-reloaded `.yaml` / `.json` front-end dashboard definitions served read-only at `/projects/<name>/dashboards/`. Add as many views per project as you like. |

### `engine/config.yaml` & Launcher Overrides

Configure engine defaults in `engine/config.yaml`:

```yaml
port: 8080
heap: 3g
projects_dir: ../projects   # relative to engine/ or an absolute path
currency: USD               # default ISO 4217 currency (overridable per dashboard)
# language: en              # default UI language: en, nl
# locale: en-US             # default number/currency locale
expose_flow_yaml: false     # opt-in ONLY on trusted localhost (also requires Jetty Rule 2)
```

Override per launch without editing `config.yaml`:
- **Environment variables (Linux/macOS & Windows):** `PORT`, `HEAP`, `FACETDASH_PROJECTS_DIR` (e.g. `PORT=8081 HEAP=1g ./engine/bin/start.sh`), plus `FACETDASH_SOLR_USER` / `FACETDASH_SOLR_PASS` (automatically forwarded to `SOLR_AUTH_TYPE=basic` when starting Solr with `security.json`). `stop.sh`, `stop.cmd`/`stop.ps1`, and `flow.sh`/`flow.cmd` also honor `PORT` (and `stop.sh <port>` / `stop.cmd -Port <port>` accept an explicit port).
- **PowerShell parameters (`start.ps1` / `start.cmd`):** `-Port`, `-Heap`, `-ProjectsDir`, `-Foreground`.

---

## Interactive Exploration, Multi-Fact Analytics & Lightweight YAML Editing

### Guided Search, Facets, Rollups & Visuals
- **Guided Navigation**: Multi-select OR/AND `terms` facets, multi-select drill-down `hierarchy` facets, numeric `range` and `date_range` facets (with automatic dynamic date bounds when `start`/`end` are omitted), custom `Min`/`Max` and `From`/`To` pickers with invalid-range feedback, server-side full-cardinality facet search (`searchable: true` via Solr `facet.contains`), inline metric bars, sort-order toggle (metric vs. count), per-facet clear icon, `"Show more"`, collapsed multi-select active refinement chips, responsive slide-over sidebar on screens below `960px`, and one-click **Presets** (`+ Save to Preset`).
- **Smart Full-Text Search & Export**: `txt_*` and `dim_*` fields copy automatically into `_text_`; `edismax` searches configured text fields (`default_search.fields`) with **partial-word prefix matching** for plain alphabetic words of 4+ characters (e.g. `postgr` → `(postgr^2 OR postgr*)`, matching `PostgreSQL`), `/` global search shortcut, abortable prefix/refinement **typeahead**, YAML synonym curation (`curation.synonyms`), `<mark>` highlighting, **Record Inspector** modal with one-click **Copy JSON**, friendly 0-cores onboarding when `projects/` starts empty, URL-synced state, manual Refresh + optional `auto_refresh_sec` **Live · Ns** pause/resume pill (auto-pauses when hidden or editing YAML), and **one-click CSV export** directly from Solr (up to 50,000 rows).
- **Real-Time Analytics & Localization**: KPI cards with automatic **`% of total`** share badges when filtered, dynamic entity **Rollups** (collapse orders → SKUs or line items → invoices via `rollup_id`), click-to-filter ECharts (`line`, `bar`, `horizontal_bar`, `pie`, `donut`, `stacked_bar`, `stacked_area`, dual-axis `yAxisIndex`, plus `- type: newline` row breaks), interactive **2D Pivot Cross-Tab heatmaps** (supporting negative shading), configurable **currency & locale**, and **English / Dutch (`en` / `nl`) UI localization**.

![SKU Rollup, Donut Chart, Horizontal Bar, and 2D Heatmap Matrix](site/assets/brand-deep-dive.png)

![Stacked Time-Series Chart, Cross-Tab Matrix, and Rolled-Up Records](site/assets/stacked-chart.png)

![Dutch Helpdesk Dashboard with Partial-Word Search Highlighting (postgr → PostgreSQL)](site/assets/helpdesk-nl.png)

### Multi-Fact (Mixed-Grain) Analytics & Shared Hierarchies
Combine multiple fact tables at **different grains** inside a single Solr core — for example, 36,000 daily/team/GL-level financial actuals alongside 768 monthly/department/account-level budgets (`demo_finance`):
- **Shared `flow/hierarchies.yaml` Rollups**: Declare reusable `calendar` (`year`, `quarter`, `month`, `week`, `day`) and CSV or inline `lookup` hierarchies (e.g. `org_hierarchy.csv`, `account_hierarchy.csv`) once; `flow` stamps `dim_fact_type`, namespaces `id` as `<fact>::<id>`, and enriches both fine-grain and coarse-grain facts to conformed ancestor dimensions (`dim_*`, `hier_*`, `dt_month`) at load time.
- **Fact-Scoped Filtering & Ancestor Pinning**: Filtering a fine-grain-only field (such as `Vendor: AWS`) automatically scopes that filter to `actuals` while keeping `budget` intact — clearly labeled in the active refinement chip (`Vendor: AWS (actuals)`). Drilling into a leaf node (`Engineering › Platform`) automatically pins coarser facts to their nearest conformed parent (`Engineering`).
- **Field-Level Counts & Single-Fact Reloads**: Use `count(<field>)` (compiled to Solr `countvals(<field>)` on single-valued DocValues fields, or existence query facets on text/multi-valued fields) to count transactions and budget lines independently within one query, and run `flow run demo_finance --file budget.yaml` with `mode: replace_fact` to refresh budgets cleanly without touching actuals.

![Multi-Fact Actuals vs. Monthly Budget with Scoped Vendor Filter and Conformed Hierarchies](site/assets/finance-multifact.png)

### Near-Real-Time Streaming & Incremental SQL Sync
- **Live Public SSE Stream (`demo_wikimedia_live`)**: Streams Wikipedia & Wikidata edits over JSONL-over-stdio with 2-second near-real-time `softCommit` flushes, nested JSON dot-path expressions (`meta.id`, `length.new - length.old`), and zero external dependencies beyond JDK 21.
- **Embedded Incremental JDBC (`demo_jdbc_store`)**: Ships a 7-table Chinook-style relational schema on embedded pure-Java H2 (`MODE=PostgreSQL`) with portable `${flow_dir}` paths, native ISO-8601 `TIMESTAMP` high-watermark binding (`WHERE i.updated_at > :watermark`), and a `--append 250` helper to demonstrate strictly incremental delta loading.

![Real-Time Wikimedia Live Edits Dashboard](site/assets/wikimedia-live.png)

![Incremental H2 SQL Music Store Dashboard with Catalog Hierarchy and Invoice Rollup](site/assets/jdbc-store.png)

### Lightweight In-Browser YAML Drawer
Click the **pencil icon** on any dashboard component (KPIs, facet, chart, pivot, or table), or open **Dashboard YAML** from the top-right `⋮` menu (alongside **Language**, read-only **Solr Query JSON** with timing breakdown, and **Solr Admin Console**):

![Lightweight YAML Drawer with Contextual Autocomplete and Inline Section Add](site/assets/yaml-editor.png)

- **Live Schema Linting, Highlighting & Autocomplete**: Powered by a lazy-loaded offline CodeMirror 6 bundle (0 KiB startup cost for read-only viewers) with YAML/JSON syntax highlighting, code folding, undo/redo, live red/amber Draft-07 JSON Schema lint squiggles (shared with `flow validate`), and a keyboard-navigable dropdown (`↑`/`↓`, `Enter`/`Tab`, `Esc`) suggesting fixed options (`currency`, `format`, `metric_format`, `type`, `multi_select`, `sort_by`, `language`, `locale`, `gap`, booleans) and live indexed Solr fields discovered from `/admin/luke` (`dim` / `hier` / `num` / `date` / `text` / `key` badges).
- **Inline `+` Section Buttons**: A compact `+` icon appears at the end of list sections (`kpis`, `facets`, `charts`, `pivots`, `presets`, `records_table.columns`) to append ready-to-edit templates wired to your project's fields.
- **Fast Live Iteration & Save to Disk**: Valid edits apply live on close (`Esc`, backdrop click, or `Ctrl+Enter`), or click **`Discard`** to cancel. In **Dashboard YAML**, use **`Reset`**, **`Download YAML`**, or **`Save to File`** directly back to disk (Chrome/Edge File System Access API), protected by an unsaved-changes (`isDirty`) confirmation guard before switching projects/dashboards or leaving the tab.
- **Ingestion YAML (`flow/*.yaml`) Blocked Over HTTP by Default**: For safety on shared networks, `/projects/<name>/flow/` returns `403` and is hidden from the UI (`expose_flow_yaml: false`). On trusted single-user localhost setups only, you may opt in by setting `expose_flow_yaml: true` in `engine/config.yaml` and uncommenting Rule 2 in `engine/solr/server/contexts/projects-jetty-context.xml`.

---

## Loading Data & the `flow` Utility

FacetDash separates the **Workbench** (Apache Solr + zero-build Explorer UI + YAML dashboards) from **Data Loading**. In line with the manifesto, `flow` (`engine/bin/flow.cmd` on Windows, `engine/bin/flow.sh` on Linux/macOS) is a **lightweight loader for clean data** — not an ETL platform. It handles CSV, JSONL, stdin pipes (`--stdin`), simple SQL/JDBC queries, near-real-time micro-batching (`--stream`), and stdio `command:` plugins — or you can bypass `flow` entirely and POST JSON documents straight to Solr from DuckDB, Python, `dlt`, or Airbyte.

During batch loads, `flow` strips UTF-8 BOMs automatically, reports exact CSV line numbers on errors, and prints a live 3-second progress heartbeat (rows read, Solr-acked batches, byte `%`, bad/filtered counts).

### 4-Step Project Workflow
```powershell
# 1. Scaffold projects/my_project/{data/slot_a,flow,dashboards} (includes Git-friendly .gitignore)
.\engine\bin\flow.cmd init my_project

# 2. Configure projects/my_project/flow/flow.yaml (see Source Blocks in Reference below)
# 3. Validate config, schemas, sources & dashboards, and preview mapped docs offline
.\engine\bin\flow.cmd validate my_project
.\engine\bin\flow.cmd run my_project --dry-run --limit 5

# 4. Stream-load into Solr (supports zero-downtime mode: swap)
.\engine\bin\flow.cmd run my_project
```

### Field Naming Convention (Zero Manual Schema Edits)
Prefix output fields in `mapping:` and Solr's `facetdash_default` schema indexes them automatically with off-heap `docValues`:

| Prefix / Field | Solr Type | Purpose |
| :--- | :--- | :--- |
| `id` | `string` | Unique document key *(required; auto-namespaced `<fact>::<id>` in multi-fact flows)* |
| `rollup_id` | `string` | Dynamic entity grouping key (e.g., collapse orders by SKU or line items by invoice) |
| `dim_*` | `string` (multi) | Facet dimensions (`dim_brand`, `dim_region`, `dim_channel`); also copied into `_text_` |
| `dim_fact_type` | `string` (multi) | Automatically stamped by `flow` in multi-fact cores to scope filters and reloads |
| `hier_*` | `string` (multi) | Slash-encoded drill-down taxonomies (`0/A`, `1/A/B`) via `hierarchy(...)` or `hierarchies.yaml` |
| `num_*` / `int_*` | `pdouble` / `plong` | Numeric measures (`sum`, `avg`, `min`, `max`, `percentile`, numeric ranges) |
| `dt_*` | `pdate` | ISO-8601 UTC timestamps for date pickers & time-series charts |
| `bool_*` | `boolean` | Boolean flags via `bool(col)` |
| `txt_*` | `text_general` | Tokenized full-text fields with `<mark>` highlighting *(copied into `_text_`; non-sortable in tables)* |
| `_text_` | `text_general` | Catch-all full-text field auto-populated from `txt_*` and `dim_*` |

---

## Benchmarks

Measured on a single laptop JVM (`-Xmx3g`) with **5,000,000 indexed retail rows** (`0.98 GB` index on disk using off-heap DocValues). Run `flow bench <project>` to benchmark any project (schema-aware queries adapt automatically to non-retail schemas):

| Query | Matches | Warm p50 | Warm p95 |
| :--- | ---: | ---: | ---: |
| Full-text search + multi-select OR (`excludeTags`) + metric-sorted facets | 39,540 | **36.9 ms** | 50.3 ms |
| Search + `percentile(95)` + SKU rollup collapse + facets | 3,065 SKUs | **43.1 ms** | 63.5 ms |
| Hierarchy drill-down + price range + 24-month date histogram | 335,445 | **115.6 ms** | 127.1 ms |

---

## Reference

<details>
<summary><strong>1. Source Blocks in <code>flow/flow.yaml</code> (CSV, JSONL, SQL/JDBC, Pipes/Streams &amp; Multi-Fact)</strong></summary>

#### Option A: CSV Files (Single File or Glob)
```yaml
mode: swap                    # "swap" (zero-downtime), "replace", "replace_fact", or "upsert"
batch_size: 5000
threads: 6
# optimize_segments: 4        # optional post-load segment merge for swap/replace
skip_bad_rows: false
filter: "long(qty) > 0"
csv:
  file: "sources/*.csv"       # single path or glob relative to flow/
  delimiter: ","
  quote: "\""                 # optional quote character (default: '"')
  has_header: true
  skip_empty_lines: true      # optional (default: true)
  charset: "UTF-8"
mapping:
  id: "${order_id}"
  rollup_id: "${product_id}"
  dim_brand: "${brand}"
  hier_category: "hierarchy(category, subcategory)"
  txt_title: "${product_name}"
  num_revenue: "double(unit_price) * long(qty)"
  dt_order_date: "isoDate(order_date, 'yyyy-MM-dd')"
```

#### Option B: JSONL / NDJSON (Nested Dot Paths & Array Indices)
```yaml
mode: swap
skip_bad_rows: true
jsonl:
  file: "sources/*.jsonl"     # or "-" to read from stdin
  charset: "UTF-8"
mapping:
  id: "${id}"
  dim_brand: "${item.brand}"
  dim_primary_tag: "${item.tags.0}"
  hier_category: "hierarchy(item.cat, item.sub)"
  txt_title: "${item.title}"
  num_revenue: "double(price) * long(qty)"
```

#### Option C: SQL Database via JDBC (Simple Queries & Incremental Watermark Sync)
Drop your database's JDBC driver `.jar` (PostgreSQL, MySQL, Oracle, SQL Server, H2, DuckDB, SQLite) into `engine/app/drivers/` (shared) or `projects/<name>/flow/drivers/` (per-project) — drivers load dynamically with no rebuild (or specify explicit `driver:` / `driver_jar:`). Use `${flow_dir}` for portable embedded DB paths; ISO-8601 UTC watermarks bind natively as SQL `TIMESTAMP` parameters:

```yaml
mode: upsert                  # "swap" for full rebuilds, "upsert" + watermark for incremental sync
batch_size: 5000
threads: 6
jdbc:
  url: "jdbc:postgresql://localhost:5432/retail"
  user: "${env:DB_USER}"
  password: "${env:DB_PASS}"
  fetch_size: 5000
  watermark_column: "updated_at"        # persisted in data/.watermark after commit
  watermark_initial: "2025-01-01"
  query: |
    SELECT o.order_id, o.sku, p.brand, p.category, p.subcategory, p.title,
           o.unit_price, o.quantity, o.order_date, o.updated_at
    FROM orders o
    JOIN products p ON o.sku = p.sku
    WHERE o.updated_at > :watermark
mapping:
  id: "${order_id}"
  rollup_id: "${sku}"
  dim_brand: "${brand}"
  hier_category: "hierarchy(category, subcategory)"
  txt_title: "${title}"
  num_revenue: "double(unit_price) * long(quantity)"
  dt_order_date: "isoDate(order_date, 'yyyy-MM-dd')"
```

#### Option D: Upstream Pipes, Live Streams & Direct Solr Push
Instead of embedding dozens of SaaS connectors inside FacetDash, `flow` treats **newline-delimited JSON (JSONL) over stdio** as a universal boundary. Run complex extraction upstream (`curl`, `jq`, DuckDB, Python, `dlt`, Airbyte) and pipe clean JSONL into `flow` — or POST straight to Solr.

**1. Pipe any upstream command or live SSE stream via `--stdin`:**
```bash
# Batch-load a REST API response with curl + jq (uses project's flow.yaml mapping & mode: swap)
curl -sfH "Authorization: Bearer $API_TOKEN" "https://api.example.com/v1/orders" \
  | jq -c '.items[]' \
  | ./engine/bin/flow.sh run my_project --stdin

# Stream an SSE feed with 2-second near-real-time softCommit (scaffold demo_wikimedia_live first via `flow generate`)
curl -sN -H "User-Agent: FacetDash/0.1" "https://stream.wikimedia.org/v2/stream/recentchange" \
  | sed -n 's/^data: //p' \
  | ./engine/bin/flow.sh run demo_wikimedia_live --stdin --stream --flush-ms 2000
```

**2. Declare a reusable stdio plugin with `command:` in `flow/flow.yaml`:**
```yaml
mode: upsert
skip_bad_rows: true
command:
  exec: ["bash", "sources/fetch_api.sh"]     # cwd = projects/<name>/flow/
  env:
    API_TOKEN: "${env:MY_API_TOKEN}"         # supports ${env:VAR:-default}
  watermark_column: "updated_at"             # passed as FACETDASH_WATERMARK (and ${watermark} in exec)
  watermark_initial: "2026-01-01T00:00:00Z"
stream:                                      # omit for finite batch/swap runs; enable for continuous feeds
  enabled: false
  flush_interval_ms: 2000
  flush_batch_size: 200
  max_events: 0                              # 0 = unlimited until EOF / Ctrl+C
mapping:
  id: "${id}"
  dim_brand: "${item.brand}"
  dim_tag: "${tags.0}"
  num_revenue: "double(amount)"
  dt_updated: "${updated_at}"
```

**3. Bypass `flow` completely (Direct Solr JSON Push):**
Because the UI only relies on the field-prefix convention, any upstream producer can push documents straight into Solr over HTTP:
```bash
curl -sS -X POST "http://localhost:8080/solr/my_project/update/json/docs?softCommit=true" \
  -H "Content-Type: application/json" \
  -d '[{"id":"ORD-1","dim_brand":"Sony","num_revenue":349.99,"dt_order_date":"2026-05-01T00:00:00Z"}]'
```

#### Option E: Multi-Fact Mixed-Grain Flows (`flow/*.yaml` + `hierarchies.yaml`)
Place multiple fact flow files in `projects/<name>/flow/` (e.g. `actuals.yaml`, `budget.yaml` — without a `flow.yaml`) alongside a shared `flow/hierarchies.yaml`. Running `flow run <project>` discovers and loads all fact files in sorted order; `--file budget.yaml` with `mode: replace_fact` reloads just that fact (and rolls back cleanly if an error occurs before commit).

```yaml
# flow/hierarchies.yaml
hierarchies:
  period:
    type: calendar                           # grains: year, quarter, month, week, day
    levels:
      - { field: dim_year,    grain: year }
      - { field: dim_quarter, grain: quarter }
      - { field: dt_month,    grain: month }
      - { field: dt_day,      grain: day }
    path_field: hier_period
  org:
    type: lookup                             # CSV file or inline `rows:` list
    file: "sources/org_hierarchy.csv"
    on_unmapped: warn                        # warn (default) | error | ignore
    levels:
      - { field: dim_division,   column: division }
      - { field: dim_department, column: department }
      - { field: dim_team,       column: team }
    path_field: hier_org
```

```yaml
# flow/budget.yaml (coarser monthly + department grain)
fact: budget                                 # defaults to filename stem if omitted
mode: replace_fact
csv:
  file: "sources/budget.csv"
mapping:
  id: "${budget_id}"                         # auto-prefixed as "budget::<id>"
  dt_month: "isoDate(month, 'yyyy-MM')"
  dim_department: "${department}"            # auto-enriched to dim_division + hier_org
  num_budget: "double(budget_amount)"
```

</details>

<details>
<summary><strong>2. <code>flow</code> CLI Commands, Flags &amp; Environment Variables</strong></summary>

Invoke via `./engine/bin/flow.sh` (Linux/macOS) or `.\engine\bin\flow.cmd` (Windows):

| Command | Description |
| :--- | :--- |
| `flow init <project>` | Create a new swap-ready project (`data/slot_a`, `flow/`, `dashboards/`, Git-friendly `.gitignore`) |
| `flow validate <project> [--file <yaml>]` | Validate `flow/*.yaml`, `hierarchies.yaml`, source files/JDBC/command config, expressions, transforms, and all dashboards |
| `flow run <project> [flags]` | Load CSV, JSONL, JDBC SQL, `command:` plugin, or stdin into Solr (`swap`, `replace`, `replace_fact`, or `upsert`) |
| `flow reload <project>` | Safely unload and reload an on-disk project core in a running Solr instance without restarting the engine |
| `flow stats <project>` | Show live Solr doc count, disk size, segment count, and dashboards |
| `flow optimize <project> [--segments 4]` | Merge Lucene segments to shrink index footprint after a bulk load |
| `flow generate <project> [flags]` | Scaffold a built-in sample project (+ synthetic CSV or runnable JDBC/Wikimedia source scripts & dashboard) |
| `flow bench <project> [--iterations 25]` | Run schema-aware faceted analytics latency benchmark (cold, p50, p95, QTime50) |

**`flow generate` flags:**
- `--rows <N>`: Number of rows to generate for CSV industries *(default: `5000000`; `finance` actuals default: `36000`)*.
- `--industry <name>`: `retail` *(default)*, `helpdesk`, `website`, `finance`, `wikimedia`, or `jdbc` *(inferred automatically for `demo_*` project names)*.
- `--language <code>`: Dataset and scaffolded dashboard language: `en` *(default)* or `nl` *(defaults to `EUR`; applies to CSV industries)*.
- `--output <path>`: Write CSV to a custom path *(skips automatic project scaffolding)*.

**`flow run` flags:**
- `--file <name.yaml>`: Run a single flow file inside `flow/` (e.g. `--file budget.yaml` with `mode: replace_fact`).
- `--dry-run`: Preview mapped Solr JSON documents offline without starting or touching Solr (evaluates `mapping`, `filter`, `hierarchies`, and `transform_script`).
- `--limit <N>`: Maximum number of documents to print with `--dry-run` *(default: `5`)*.
- `--stdin`: Read JSONL records from standard input (reuses the project's `mapping:`, `filter:`, and `transform_script:`).
- `--stream`: Near-real-time micro-batching (`softCommit=true` per flush, final hard commit on EOF/`Ctrl+C`; overrides `mode: swap` to `upsert`).
- `--flush-ms <N>`: Streaming flush interval in milliseconds *(default: `2000`)*.
- `--flush-batch <N>`: Streaming micro-batch size *(default: `200`)*.
- `--max-events <N>`: Stop cleanly after indexing `N` events *(default: unlimited)*.

**Global flags & environment variables (any command):**
- `--projects-dir <path>` or `FACETDASH_PROJECTS_DIR` *(default: `../projects`)*
- `--solr <url>` or `FACETDASH_SOLR_URL` *(default: `http://localhost:8080/solr`)*
- `--solr-user <user>` or `FACETDASH_SOLR_USER` *(optional Solr BasicAuth)*
- `--solr-pass <pass>` or `FACETDASH_SOLR_PASS` *(optional Solr BasicAuth)*
- `--help`, `-h`

</details>

<details>
<summary><strong>3. Mapping Expressions, Filters, Variables &amp; Java Transforms</strong></summary>

*Keep expressions minimal — per [MANIFESTO.md](MANIFESTO.md), push non-trivial business logic into upstream producers.*

- **Column references & string templates**: `${col}`, `${nested.path.0}` (JSON dot paths & array indices), `${0}` (headerless CSV), and string templates such as `"LINE-${line_id}"`.
- **Built-in mapping functions**:
  - Type conversion: `double(col)`, `long(col)` / `int(col)`, `bool(col)` *(recognizes `true`, `1`, `yes`, `y`)*
  - Dates: `isoDate(col[, 'yyyy-MM-dd'])` *(supports year, year-month, date, and datetime patterns)*, `truncDate(col, grain[, pattern])` / `dateTrunc(...)` *(grains: `year`, `quarter`, `month`, `week`, `day`)*
  - Taxonomies & arrays: `hierarchy(col1, col2, ...)`, `split(col[, ';'])`
  - Strings: `lower(expr)`, `upper(expr)`, `trim(expr)`, `coalesce(a, b, 'fallback')`, `concat(...)`, `replace(expr, target, replacement)`
  - Math: `round(expr[, decimals])` *(default: `2`)*, `abs(expr)`, and precedence-aware arithmetic (`+`, `-`, `*`, `/` with parentheses; divide-by-zero yields `0.0`).
- **Row filter (`filter:`)**: Boolean predicates with `&&`, `||`, parentheses, and comparisons `==`, `!=`, `>`, `>=`, `<`, `<=` (e.g. `filter: "long(qty) > 0 && ${status} != 'CANCELLED'"`).
- **Environment & path variables**: `${env:VAR}` or `${env:VAR:-default}` in `jdbc.url`, `jdbc.user`, `jdbc.password`, `command.exec`, and `command.env`; `${flow_dir}` in `jdbc.url` expands to the project's normalized `flow/` directory for portable embedded databases (e.g. H2). JDBC credentials in URLs are redacted in logs and error output.
- **Optional JVM transform hook**: Set `transform_script: "MyTransform.java"` (under `csv:`, `jsonl:`, `jdbc:`, or `command:`) implementing `com.facetdash.flow.RowTransform`. Compiled in-memory by the host JDK 21 `javac` with zero extra dependencies.
- **Canonical Draft-07 JSON Schemas (CLI, Browser & IDE)**: `ui/schemas/dashboard.schema.json` and `ui/schemas/flow.schema.json` power both `flow validate` and live red/amber squiggles in the browser's CodeMirror 6 YAML drawer. For VS Code / IntelliJ autocomplete and validation, add a top-line hint (`flow init` adds these automatically):
  ```yaml
  # yaml-language-server: $schema=https://facetda.sh/schemas/dashboard.schema.json
  # yaml-language-server: $schema=https://facetda.sh/schemas/flow.schema.json
  ```

</details>

<details>
<summary><strong>4. Dashboard YAML Reference (<code>dashboards/*.yaml</code>)</strong></summary>

Dashboards are plain YAML (or JSON) files under `projects/<name>/dashboards/`, hot-reloaded on refresh with zero build step.

```yaml
id: sales_explorer
title: Retail Sales Explorer
description: Guided navigation & real-time faceted analytics
currency: USD                # Any ISO 4217 code (USD, EUR, GBP, ...)
language: en                 # UI language: en | nl (drop custom dicts in engine/ui/js/i18n/)
# locale: en-US              # Optional Intl formatting locale override
# auto_refresh_sec: 10       # Optional automatic polling interval in seconds (minimum 2)

default_search:
  fields: ["txt_title^3", "_text_"]
  placeholder:               # Plain string or localized map { en: "...", nl: "..." }
    en: "Search products or aliases..."
    nl: "Zoek producten of synoniemen..."

default_rollup:              # Optional top-bar collapse switch
  enabled: false
  field: rollup_id
  sort: "num_revenue desc"
  label: "Roll up by SKU"

curation:
  synonyms:                  # Query-time term expansion
    anc: "noise cancelling"
  default_filters: []        # Always-applied Solr fq clauses
  boost_queries: []          # Solr bq clauses
  pin_ids: []                # Document IDs boosted to the top

presets:
  - id: premium_eu
    label: "Premium Europe"
    q: "wireless"            # optional
    filters: { dim_region: ["Western Europe"] }
    hierFilter: { hier_category: "1/Electronics/Audio" }
    rangeFilters: { num_price: { start: 500, end: 2500, inclusive: true } }
    rollup: false
    sort: "num_revenue desc"

kpis:
  - { id: orders,  label: "Orders",        expr: "count()",                   format: integer }
  - { id: lines,   label: "Budget Lines",  expr: "count(num_budget)",         format: integer }
  - { id: revenue, label: "Total Revenue", expr: "sum(num_revenue)",          format: currency }
  - { id: p95,     label: "P95 Price",     expr: "percentile(num_price, 95)", format: currency }
  - { id: buyers,  label: "Unique Buyers", expr: "distinct(dim_customer_id)", format: integer }
  - { id: margin,  label: "Gross Margin",  derived: "sum(num_profit) / sum(num_revenue)", format: percent }

facets:
  - { field: hier_category, label: "Category",   type: hierarchy, multi_select: OR, limit: 20, metric: "sum(num_revenue)", sort_by: metric_desc }
  - { field: dim_brand,     label: "Brand",      type: terms,     multi_select: OR, limit: 12, searchable: true, metric: "sum(num_revenue)", metric_format: currency }
  - { field: num_price,     label: "Price Band", type: range,     start: 0, end: 2500, gap: 500, metric: "sum(num_revenue)" }
  - { field: dt_order_date, label: "Order Date", type: date_range, gap: "+6MONTHS", metric: "sum(num_revenue)" }  # start/end default dynamically if omitted

charts:
  - id: monthly_rev
    title: Monthly Revenue & Avg Price
    type: line               # line | bar | horizontal_bar | pie | donut | stacked_bar | stacked_area | newline
    exclude_self: false      # optional: keep all buckets visible while filtering this field
    facet: { field: dt_order_date, type: date_range, gap: "+1MONTH" }   # terms (supports sort_by: "<metric_id> desc") | date_range | range
    # stack_by: { field: dim_channel, limit: 5 }                        # for stacked_bar / stacked_area
    metrics:
      - { id: rev, expr: "sum(num_revenue)", label: "Revenue",   format: currency }
      - { id: avg, expr: "avg(num_price)",   label: "Avg Price", format: currency, yAxisIndex: 1 }
  - type: newline            # forces a new row in the chart grid

pivots:
  - id: region_x_channel
    title: Region × Channel
    rows: { field: dim_region, label: "Region", limit: 8 }
    cols: { field: dim_channel, label: "Channel", limit: 4 }
    metrics:
      - { id: rev,    expr: "sum(num_revenue)", label: "Revenue", format: currency }
      - { id: orders, expr: "count()",          label: "Orders",  format: integer }

records_table:
  page_size: 25
  default_sort: "num_revenue desc"
  columns:                   # Also controls CSV export columns; txt_* columns are non-sortable
    - { field: txt_title,     label: "Product" }
    - { field: num_revenue,   label: "Revenue", format: currency }
    - { field: dt_order_date, label: "Date",    format: date }
```

- **KPI & metric functions**: `count()` / `count(1)`, `count(<field>)`, `sum(f)`, `avg(f)`, `min(f)`, `max(f)`, `percentile(f, 95)`, `distinct(f)` / `count_distinct(f)` / `hll(f)`, `exact_distinct(f)` / `unique(f)`, and binary `derived` expressions (`+`, `-`, `*`, `/`, e.g. `sum(a) / sum(b)` or `sum(num_actual) - sum(num_budget)`).
- **Value formats** (`format` / `metric_format`): `integer`, `number`, `currency` *(abbreviated `K`/`M`/`B`)*, `currency_full`, `percent`, `date` *(YYYY-MM-DD)*, `datetime` *(YYYY-MM-DD HH:MM)*.

</details>

<details>
<summary><strong>5. Security &amp; Operational Boundaries (Shared Networks)</strong></summary>

By default, FacetDash runs on `localhost:8080` without authentication (ideal for local desktop exploration), and `/projects/<name>/flow/` is blocked (`403`) over HTTP (`expose_flow_yaml: false`).

When exposing FacetDash to a trusted team network (see [SECURITY.md](SECURITY.md)):
1. Place FacetDash behind a **reverse proxy** with TLS and authentication.
2. Enable Solr read-only authentication by copying `engine/runtime/security.json.example` to `engine/runtime/security.json` and replacing the sample admin password hash. This permits read-only `/query`, `/admin/luke`, and `/admin/cores?action=STATUS` while requiring HTTP BasicAuth for `/update`, `/admin/info/system`, and admin mutations. Set `FACETDASH_SOLR_USER` and `FACETDASH_SOLR_PASS` (automatically forwarded by `start.sh`/`start.ps1` and used by `flow`, or pass `--solr-user` / `--solr-pass`).
3. Keep `expose_flow_yaml: false` and Rule 2 disabled in `projects-jetty-context.xml` so JDBC URLs, queries, and command arguments are never exposed over HTTP.

</details>

<details>
<summary><strong>6. Development &amp; Testing</strong></summary>

See [CONTRIBUTING.md](CONTRIBUTING.md) for full contributor guidelines and PR standards.

```bash
# Run Kotlin unit tests (offline — JDK 21 only)
./gradlew :flow:test

# Build the portable bundle under build/dist/facetdash/
./gradlew distBundle

# Run zero-build ESM UI unit tests (optional — requires Node.js 22+)
node --experimental-detect-module --test ui/test/*.test.mjs
node --input-type=module --check < ui/js/app.js
```

</details>

---

*FacetDash is an independent open-source project powered by Apache Solr. Apache, Apache Solr, and Apache ECharts are trademarks of the Apache Software Foundation.*
