# FacetDash

A fast, lightweight, **copy-and-move** faceted search and analytics workbench — **powered by Apache Solr** and a **zero-build web UI**.

In-process **multi-fact (mixed-grain) analytics**, **CSV, JSONL, SQL/JDBC (with high-watermark sync), and live Web API / SSE streaming via JSONL-over-stdio**, declarative **YAML** dashboards, multi-select filtering, partial-word full-text search, real-time aggregations (`SUM`, `AVG`, `P95`, `DISTINCT`, `count(<field>)`, `% of total`), interactive charts, 2D heatmaps, and an **in-browser YAML editor with contextual autocomplete** — **requiring only JDK 21**.

**Website:** [facetda.sh](https://facetda.sh) · **Manifesto:** [MANIFESTO.md](MANIFESTO.md) · **Releases:** [GitHub Releases](https://github.com/elioidema/facetdash/releases) · **License:** [Apache 2.0](LICENSE)

![FacetDash — Filtered view with Presets, KPI share badges, interactive charts, and cross-tab heatmap](docs/images/sales-explorer.png)

## Contents
- [Why It's Simple](#why-its-simple)
- [Quick Start (2 Minutes)](#quick-start-2-minutes)
- [Included Sample Projects](#included-sample-projects)
- [Portable Two-Folder Architecture](#portable-two-folder-architecture)
- [Interactive Exploration, Multi-Fact Analytics & Live YAML Editing](#interactive-exploration-multi-fact-analytics--live-yaml-editing)
- [Loading Data & the `flow` Utility](#loading-data--the-flow-utility)
- [Reference (Source Blocks, Multi-Fact, CLI, Expressions, Dashboard YAML, Security)](#reference)

---

## Why It's Simple

- **JDK 21 only** — zero Docker, zero Python, zero Node.js (even for UI development).
- **Download and run** — grab a release zip from [GitHub Releases](https://github.com/elioidema/facetdash/releases) with no build tools required, or build from source with Gradle.
- **Copy-paste portable** — two folders (`engine/` + `projects/`) with strictly relative paths (`${flow_dir}` for embedded DBs too); move between Windows, Linux, and macOS untouched.
- **One lightweight webserver** — Apache Solr 9.11, the offline Explorer UI, and read-only dashboard/mapping configs share one Eclipse Jetty process on port `8080`.
- **Multi-fact & real-time ready** — combine mixed-grain fact tables (e.g. daily actuals + monthly budgets) in one core with shared `hierarchies.yaml` rollups, stream live SSE feeds over stdio, or incrementally sync SQL databases with high-watermarks.
- **Edit live in the browser** — tweak any component, full dashboard, or `flow/*.yaml` in the built-in YAML editor with live option & field autocomplete, inline section `+` buttons, and direct save to disk.

---

## Quick Start (2 Minutes)

> **Prerequisite:** [JDK 21](https://adoptium.net/) only. *(Building from source is optional and only needed if you want to modify the engine or `flow` CLI.)*

### Option 1: Download a Release *(Recommended — No Build Needed)*

1. Download the latest `facetdash-*.zip` from [**GitHub Releases**](https://github.com/elioidema/facetdash/releases) and unzip it.
2. Open a terminal inside the unzipped `facetdash/` folder and start the engine:
   ```powershell
   # Windows
   .\engine\bin\start.cmd

   # Linux / macOS
   ./engine/bin/start.sh
   ```
3. Generate and ingest one of the built-in demo datasets:
   ```powershell
   # Retail orders (English, fast 100k demo — or --rows 5000000 for the 5M benchmark)
   .\engine\bin\flow.cmd generate demo_retail --rows 100000
   .\engine\bin\flow.cmd run demo_retail

   # Or try Dutch support tickets, website traffic, or multi-fact finance (actuals + monthly budget):
   .\engine\bin\flow.cmd generate demo_helpdesk --industry helpdesk --language nl --rows 50000
   .\engine\bin\flow.cmd run demo_helpdesk

   .\engine\bin\flow.cmd generate demo_finance --industry finance --language en --rows 36000
   .\engine\bin\flow.cmd run demo_finance

   # Real-time internet stream (Wikimedia live edits via JSONL-over-stdio):
   .\engine\bin\flow.cmd run demo_wikimedia_live --max-events 100

   # Incremental JDBC SQL sync with high-watermark (zero-install H2 music store):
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
<summary><strong>Option 2: Build from Source (Optional — requires Gradle 8.x)</strong></summary>

```powershell
# Assemble the portable bundle into build/dist/facetdash/
gradle distBundle

# Optional: package into a ready-to-share zip (~72 MB)
gradle distZip

# Run from build/dist/facetdash/
cd build/dist/facetdash
.\engine\bin\start.cmd    # or ./engine/bin/start.sh
```

</details>

---

## Included Sample Projects

Six self-contained projects ship under `projects/` (and `sample-projects/` in source) covering every ingestion and analytics pattern out of the box:

| Project | What It Demonstrates | Try It |
| :--- | :--- | :--- |
| **`demo_retail`** | 5M-row benchmark, SKU rollups, stacked time-series, 2D heatmaps, presets | `flow generate demo_retail --rows 100000` → `flow run demo_retail` |
| **`demo_helpdesk`** | Dutch (`nl`) UI + EUR currency, SLA & resolution analytics, partial-word search (`postgr` → `PostgreSQL`) | `flow generate demo_helpdesk --industry helpdesk --language nl --rows 50000` → `flow run demo_helpdesk` |
| **`demo_website`** | Web traffic sources, landing pages, sessions & conversion funnels | `flow generate demo_website --industry website --rows 50000` → `flow run demo_website` |
| **`demo_finance`** | **Multi-fact mixed-grain analytics**: daily/team/GL actuals + monthly/department/account budget, `hierarchies.yaml` rollups, scoped filters, `replace_fact` reloads (`en` / `nl`) | `flow generate demo_finance --industry finance --rows 36000` → `flow run demo_finance` |
| **`demo_wikimedia_live`** | **Real-time open internet stream**: live Wikipedia & Wikidata edits via JSONL-over-stdio (`StreamWikimedia.java` / `fetch_stream.sh`, 2s micro-batch `softCommit`, no API key) | `flow run demo_wikimedia_live --max-events 100` *(or omit `--max-events` for continuous streaming)* |
| **`demo_jdbc_store`** | **Incremental SQL/JDBC high-watermark**: zero-install 7-table H2 (`MODE=PostgreSQL`) music store with `--init` / `--append 250` delta sync & Postgres swap-in | `java projects/demo_jdbc_store/flow/sources/StoreDb.java --init` → `flow run demo_jdbc_store` |

---

## Portable Two-Folder Architecture

Everything splits into **two cleanly separated folders**: upgrade `engine/` without touching user projects, or zip any single `projects/<name>/` folder to share a complete dataset + dashboards.

![FacetDash Portable Two-Folder Architecture](docs/images/architecture.svg)

| Folder | What Lives Here |
| :--- | :--- |
| **`engine/`** | Apache Solr 9.11 slim (with Jetty), `facetdash-flow.jar`, offline UI (`ui/`), shared JDBC drivers (`app/drivers/`), `config.yaml`, and relative `start`/`stop`/`flow` scripts. |
| **`projects/<name>/data/`** | The ingested Solr core (`slot_a`/`slot_b` for zero-downtime swaps + optional `.watermark`). |
| **`projects/<name>/flow/`** | `flow.yaml` ingestion & field mapping config, optional source files (`sources/`), project-local JDBC drivers (`drivers/`), and optional compiled Java transforms. |
| **`projects/<name>/dashboards/`** | Hot-reloaded `.yaml` / `.json` front-end dashboard definitions (add as many views per project as you want). |

Adjust default port (`8080`), JVM heap (`3g`), default `currency` (`USD`, `EUR`, `GBP`, etc.), UI `language` (`en`, `nl`) / `locale`, or relative `projects/` location in `engine/config.yaml`.

---

## Interactive Exploration, Multi-Fact Analytics & Live YAML Editing

### Guided Navigation, Search, i18n & Visuals
- **Guided Navigation**: Multi-select OR/AND facets, drill-down hierarchies, custom `Min`/`Max` numeric and `From`/`To` date pickers, inline metric bars, sort-order icon toggle (metric vs. count), facet search, `"Show more"`, humanized active refinements, and one-click **Presets** (`+ Save to Preset`).
- **Smart Full-Text Search & Export**: Searches all indexed text fields (`txt_*` + `_text_`, excluding numeric/date/boolean fields) with **partial-word prefix matching** for words longer than 3 characters (e.g. `postgr` matches `PostgreSQL`), prefix/refinement **typeahead**, YAML synonym curation (`curation.synonyms`), `<mark>` highlighting, **Record Inspector** modal, URL-synced state, and **one-click CSV export** directly from Solr.
- **Real-Time Analytics & Localization**: KPI cards with automatic **`% of total`** share badges when filtered, dynamic entity **Rollups** (collapse orders → SKUs or tickets → accounts), click-to-filter charts (`line`, `bar`, `horizontal_bar`, `pie`, `donut`, `stacked_bar`, `stacked_area`, plus `- type: newline` row breaks), interactive **2D Pivot Cross-Tab heatmaps**, configurable **currency & locale**, and **English / Dutch (`en` / `nl`) UI localization**.

![SKU Rollup, Donut Chart, Horizontal Bar, and 2D Heatmap Matrix](docs/images/brand-deep-dive.png)

![Stacked Time-Series Chart, Cross-Tab Matrix, and Rolled-Up Records](docs/images/stacked-chart.png)

![Dutch Helpdesk Dashboard with Partial-Word Search Highlighting (postgr → PostgreSQL)](docs/images/helpdesk-nl.png)

### Multi-Fact (Mixed-Grain) Analytics & Shared Hierarchies
Combine multiple fact tables at **different grains** inside a single Solr core — for example, 36,000 daily/team/GL-level financial actuals alongside 768 monthly/department/account-level budgets (`demo_finance`):
- **Shared `flow/hierarchies.yaml` Rollups**: Declare reusable `calendar` (`day → month → quarter → year`) and CSV `lookup` hierarchies (e.g. `org_hierarchy.csv`, `account_hierarchy.csv`) once; `flow` enriches both fine-grain and coarse-grain facts to conformed ancestor dimensions (`dim_*`, `hier_*`, `dt_month`) at ingestion time.
- **Fact-Scoped Filtering & Ancestor Pinning**: Filtering a fine-grain-only field (such as `Vendor: AWS`) automatically scopes that filter to `actuals` while keeping `budget` intact — clearly labeled in the active refinement chip (`Vendor: AWS (actuals)`). Drilling into a leaf node (`Engineering › Platform`) automatically pins coarser facts to their nearest conformed parent (`Engineering`).
- **Field-Level Counts & Single-Fact Reloads**: Use `count(<field>)` (compiled to Solr `countvals(<field>)`) to count transactions and budget lines independently within one query, and run `flow run demo_finance --file budget.yaml` with `mode: replace_fact` to refresh budgets atomically without touching actuals.

![Multi-Fact Actuals vs. Monthly Budget with Scoped Vendor Filter and Conformed Hierarchies](docs/images/finance-multifact.png)

### Live Streaming & Incremental SQL Sync Out of the Box
- **Live Internet SSE Stream (`demo_wikimedia_live`)**: Streams real Wikipedia & Wikidata edits over JSONL-over-stdio with 2-second near-real-time `softCommit` flushes, nested JSON dot-path expressions (`meta.id`, `length.new - length.old`), and zero external dependencies beyond JDK 21.
- **Zero-Install Incremental JDBC (`demo_jdbc_store`)**: Ships a 7-table Chinook-style relational schema on embedded pure-Java H2 (`MODE=PostgreSQL`) with portable `${flow_dir}` paths, native ISO-8601 `TIMESTAMP` high-watermark binding (`WHERE i.updated_at > :watermark`), and a `--append 250` helper to prove strictly incremental delta ingestion.

![Real-Time Wikimedia Live Edits Dashboard](docs/images/wikimedia-live.png)

![Incremental H2 SQL Music Store Dashboard with Catalog Hierarchy and Invoice Rollup](docs/images/jdbc-store.png)

### Live In-Browser YAML Editor
Click the **pencil icon** on any component (KPIs, facet, chart, pivot, or table), or open **Dashboard YAML** / **Dataset YAML** from the top-right `⋮` menu (alongside **Solr Query JSON** and **Solr Admin Console**):

![Interactive YAML Editor with Contextual Autocomplete and Inline Section Add](docs/images/yaml-editor.png)

- **Contextual Autocomplete (Options & Indexed Fields)**: Automatically pops up a keyboard-navigable dropdown (`↑`/`↓`, `Enter`/`Tab`, `Esc`) whenever editing a fixed-option key (`currency`, `format`, `metric_format`, `type`, `multi_select`, `sort_by`, `language`, `locale`, booleans, `flow.yaml` modes) or any position that takes an indexed Solr field (`field:`, `fields:`, `sum(...)`/`avg(...)`/`distinct(...)`, `default_sort:`, preset filter maps), with color-coded `dim` / `hier` / `num` / `date` / `text` / `key` badges discovered live from Solr (`/admin/luke`).
- **Inline `+` Section Buttons**: A compact `+` icon appears directly inline at the end of list sections (`kpis`, `facets`, `charts`, `pivots`, `presets`, `records_table.columns`) to append ready-to-edit YAML templates pre-wired to your project's fields.
- **Auto-Apply on Close, Download, or Save to File**: Edits apply live automatically when closing the drawer (`Esc`, backdrop click, or `Ctrl+Enter`), or click **`Discard`** to cancel. In **Dashboard YAML** and **Dataset YAML**, use **`Reset`**, **`Download YAML`**, or **`Save to File`** directly back to disk (Chrome/Edge File System Access API).
- **Dataset Mapping (`flow.yaml`)**: Inspect, validate, and save `projects/<name>/flow/flow.yaml` from the same drawer while raw `sources/` and `data/` stay blocked (`403`) over HTTP.

---

## Loading Data & the `flow` Utility

FacetDash separates the **Workbench** (Apache Solr + zero-build Explorer UI + YAML dashboards) from **Ingestion**. The bundled `flow` CLI (`engine/bin/flow.cmd` on Windows, `engine/bin/flow.sh` on Linux/macOS) handles **CSV, JSONL, SQL/JDBC, Unix pipes (`--stdin`), live near-real-time streaming (`--stream`), and language-agnostic `command:` plugins** — or you can bypass `flow` completely and push JSON straight to Solr.

### 4-Step Project Workflow
```powershell
# 1. Scaffold projects/my_project/{data,flow,dashboards} (includes Git-friendly .gitignore)
.\engine\bin\flow.cmd init my_project

# 2. Configure projects/my_project/flow/flow.yaml (see Source Blocks in Reference below)
# 3. Validate config, headers/query, transforms, and dashboards
.\engine\bin\flow.cmd validate my_project

# 4. Stream-ingest into Solr (supports zero-downtime mode: swap)
.\engine\bin\flow.cmd run my_project
```

### Field Naming Convention (Zero Manual Schema Edits)
Prefix output fields in `mapping:` and Solr automatically indexes them with off-heap `docValues`:

| Prefix | Solr Type | Purpose |
| :--- | :--- | :--- |
| `id` | `string` | Unique document key *(required)* |
| `rollup_id` | `string` | Dynamic entity grouping key (e.g., collapse orders by SKU) |
| `dim_*` | `string` (multi) | Facet dimensions (`dim_brand`, `dim_region`, `dim_channel`) |
| `hier_*` | `string` (multi) | Drill-down taxonomies generated by `hierarchy(a, b, c)` |
| `num_*` / `int_*` | `pdouble` / `plong` | Numeric measures (`sum`, `avg`, `min`, `max`, `percentile`, ranges) |
| `dt_*` | `pdate` | ISO UTC timestamps for date pickers & time-series charts |
| `bool_*` | `boolean` | Boolean flags via `bool(col)` |
| `txt_*` | `text_general` | Full-text searchable fields with `<mark>` highlighting |

---

## Reference

<details>
<summary><strong>Choose a Source Block in <code>flow/flow.yaml</code> (CSV, JSONL, SQL/JDBC, Web APIs, Live Streams &amp; Multi-Fact)</strong></summary>

#### Option A: CSV Files (Single File or Glob)
```yaml
mode: swap                    # "swap" (zero-downtime), "replace", or "upsert"
filter: "long(qty) > 0"
csv:
  file: "sources/*.csv"
  delimiter: ","
mapping:
  id: "${order_id}"
  rollup_id: "${product_id}"
  dim_brand: "${brand}"
  hier_category: "hierarchy(category, subcategory)"
  txt_title: "${product_name}"
  num_revenue: "double(unit_price) * long(qty)"
  dt_order_date: "isoDate(order_date, 'yyyy-MM-dd')"
```

#### Option B: JSONL / NDJSON (Supports Nested Dot Paths & Array Indices)
```yaml
mode: swap
skip_bad_rows: true
jsonl:
  file: "sources/*.jsonl"       # or "-" to read directly from stdin
mapping:
  id: "${id}"
  dim_brand: "${item.brand}"
  dim_primary_tag: "${item.tags.0}"
  hier_category: "hierarchy(item.cat, item.sub)"
  txt_title: "${item.title}"
  num_revenue: "double(price) * long(qty)"
```

#### Option C: SQL Database via JDBC (with Incremental Watermark Sync)
Drop your database's JDBC driver `.jar` (PostgreSQL, MySQL, Oracle, SQL Server, H2, DuckDB, SQLite) into `engine/app/drivers/` (shared) or `projects/<name>/flow/drivers/` (per-project) — drivers are loaded dynamically with no rebuild. Use `${flow_dir}` for portable embedded database paths, and ISO-8601 UTC watermarks are bound natively as SQL `TIMESTAMP` parameters:

```yaml
mode: upsert                  # use "swap" for full rebuilds, "upsert" + watermark for incremental sync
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

#### Option D: Web APIs, Live Streams & Plugins (JSONL over stdio)
Instead of hardcoding dozens of fragile API connectors inside FacetDash, `flow` treats **newline-delimited JSON (JSONL) over stdout/stdin** as a universal, language-agnostic plugin interface. Use any tool (`curl`, `jq`, Python, Node, Go, `dlt`, `websocat`) while keeping FacetDash's mapping, filtering, transforms, watermarks, and Solr batching.

**1. Pipe any REST API or live SSE stream via `--stdin` (Bash):**
```bash
# Batch-ingest a REST API response with curl + jq (uses project's flow.yaml mapping & mode: swap)
curl -sfH "Authorization: Bearer $API_TOKEN" "https://api.example.com/v1/orders" \
  | jq -c '.items[]' \
  | ./engine/bin/flow.sh run my_project --stdin

# Live-stream an SSE feed into Solr with 2-second near-real-time softCommit (Ctrl+C flushes & commits)
curl -sN -H "User-Agent: FacetDash/0.1" "https://stream.wikimedia.org/v2/stream/recentchange" \
  | sed -n 's/^data: //p' \
  | ./engine/bin/flow.sh run wiki_live --stdin --stream --flush-ms 2000
```

**2. Declare a reusable plugin script with `command:` in `flow/flow.yaml`:**
```yaml
mode: upsert
skip_bad_rows: true
command:
  exec: ["bash", "sources/fetch_api.sh"]     # cwd = projects/<name>/flow/
  env:
    API_TOKEN: "${env:MY_API_TOKEN}"         # optional env vars (${env:...} supported)
  watermark_column: "updated_at"             # passed to script as FACETDASH_WATERMARK (and ${watermark} in exec)
  watermark_initial: "2026-01-01T00:00:00Z"
stream:                                      # omit for finite batch/swap runs; enable for continuous feeds
  enabled: false
  flush_interval_ms: 2000
  flush_batch_size: 200
mapping:
  id: "${id}"
  dim_brand: "${item.brand}"
  dim_tag: "${tags.0}"
  num_revenue: "double(amount)"
  dt_updated: "${updated_at}"
```

Example `projects/my_project/flow/sources/fetch_api.sh` emitting JSONL to stdout:
```bash
#!/usr/bin/env bash
set -euo pipefail
curl -sfH "Authorization: Bearer ${API_TOKEN}" \
  "https://api.example.com/v1/orders?since=${FACETDASH_WATERMARK:-2026-01-01T00:00:00Z}" \
  | jq -c '.items[]'
```

**3. Or bypass `flow` completely (Direct Solr JSON Push):**  
Because the Explorer UI only relies on the field-prefix convention above, external ETL tools (Airbyte, dlt, n8n, Python, etc.) can push documents straight into a project's Solr core over HTTP:
```bash
curl -sS -X POST "http://localhost:8080/solr/my_project/update/json/docs?softCommit=true" \
  -H "Content-Type: application/json" \
  -d '[{"id":"ORD-1","dim_brand":"Sony","num_revenue":349.99,"dt_order_date":"2026-05-01T00:00:00Z"}]'
```

#### Option E: Multi-Fact Mixed-Grain Flows (`flow/*.yaml` + `hierarchies.yaml`)
Drop multiple fact flow files in `projects/<name>/flow/` (e.g. `actuals.yaml` + `budget.yaml`) alongside a shared `flow/hierarchies.yaml`. Running `flow run <project>` auto-discovers and ingests all fact flows; `--file budget.yaml` with `mode: replace_fact` atomically refreshes just one fact:

```yaml
# flow/hierarchies.yaml
hierarchies:
  period:
    type: calendar
    levels: [year, quarter, month, day]
    field: hier_period
    emit_dims: { year: dim_year, quarter: dim_quarter, month: dim_month }
  org:
    type: lookup
    file: "sources/org_hierarchy.csv"
    levels: [division, department, team]
    field: hier_org
    emit_dims: { division: dim_division, department: dim_department, team: dim_team }
```

```yaml
# flow/budget.yaml (coarser monthly + department grain)
fact: budget
mode: replace_fact
csv:
  file: "sources/budget.csv"
hierarchies:
  period: { source: "month", grain: "month" }
  org:    { source: "department", grain: "department" }
mapping:
  id: "${budget_id}"                           # auto-prefixed as "budget:<id>"
  dt_month: "isoDate(month, 'yyyy-MM')"
  num_budget: "double(budget_amount)"
```

</details>

<details>
<summary><strong><code>flow</code> CLI Commands &amp; Flags (<code>engine/bin/flow.cmd</code> or <code>flow.sh</code>)</strong></summary>

| Command | Description |
| :--- | :--- |
| `flow init <project>` | Create a new swap-ready project (`data/slot_a`, `flow/`, `dashboards/`, Git-friendly `.gitignore`) |
| `flow validate <project>` | Validate `flow.yaml`, source files/JDBC/command config, expressions, transform script, and all dashboards |
| `flow run <project> [flags]` | Ingest CSV, JSONL, JDBC SQL, `command:` plugin, or stdin into Solr (`swap`, `replace`, `replace_fact`, or `upsert`) |
| `flow reload <project>` | Safely unload and reload an on-disk project core in a running Solr instance without restarting the engine |
| `flow stats <project>` | Show live Solr doc count, disk size, segment count, and dashboards |
| `flow optimize <project> [--segments 4]` | Merge Lucene segments to shrink index footprint after a bulk load |
| `flow generate <project> [flags]` | Generate synthetic demo data (+ `flow.yaml` & localized dashboard if new) |
| `flow bench <project> [--iterations 25]` | Run faceted analytics latency benchmark (cold, p50, p95, QTime) |

**`flow generate` synthetic dataset flags:**
- `--rows <N>`: Number of rows to generate *(default: `5000000`)*.
- `--industry <name>`: `retail` *(default)*, `helpdesk` *(support tickets, searchable subjects/descriptions, resolution & SLA hours)*, `website` *(sessions, traffic sources, landing pages & conversions)*, or `finance` *(multi-fact mixed-grain actuals at daily/team/GL grain + monthly/department/account budget with `hierarchies.yaml` rollups)*.
- `--language <code>`: Dataset and scaffolded dashboard language: `en` *(default)* or `nl` *(defaults to `EUR`)*.
- `--output <path>`: Write CSV to a custom path *(skips automatic project scaffolding)*.

**`flow run` multi-fact, streaming & pipe flags:**
- `--file <name>`: Run a single flow file inside `flow/` (e.g. `--file budget.yaml` to reload one fact table with `mode: replace_fact`).
- `--stdin`: Read JSONL records from standard input (reuses the project's `mapping:`, `filter:`, and `transform_script:`).
- `--stream`: Enable near-real-time micro-batching (`softCommit=true` on flush, graceful final hard commit on `Ctrl+C`; overrides `mode: swap` to `upsert`).
- `--flush-ms <N>`: Streaming flush interval in milliseconds *(default: `2000`)*.
- `--flush-batch <N>`: Streaming micro-batch size *(default: `200`)*.
- `--max-events <N>`: Stop cleanly after indexing `N` events *(default: unlimited)*.

**Global options (any command):** `--projects-dir <path>` *(default: `../projects`)*, `--solr <url>` *(default: `http://localhost:8080/solr`)*.

</details>

<details>
<summary><strong><code>flow.yaml</code> Expressions, Filters &amp; Compiled Java Transforms</strong></summary>

- **Mapping functions**: `${col}`, `${nested.path.0}` (JSON dot paths & array indices), `${0}` (headerless CSV), `double()`, `long()`, `bool()`, `isoDate(col, 'yyyy-MM-dd')`, `truncDate(col, 'month')`, `hierarchy(a, b, c)`, `split(col, ';')`, `lower()`, `upper()`, `trim()`, `coalesce(a, 'fallback')`, `concat(...)`, `replace(col, old, new)`, `round(expr, 2)`, `abs(expr)`, and precedence-aware arithmetic (`+ - * /` with parentheses).
- **Multi-fact & hierarchy rollups**: Place multiple `flow/*.yaml` files with `fact: <name>` and `mode: replace_fact` plus optional `flow/hierarchies.yaml` (`calendar` and `lookup` definitions) to align mixed-grain facts into one conformed Solr core.
- **Row filter**: `filter: "long(qty) > 0 && double(price) >= 10"` (supports `&&`, `||`, `==`, `!=`, `>`, `>=`, `<`, `<=`).
- **Environment & path variables**: `${env:VAR}` or `${env:VAR:-default}` in `jdbc.url`, `jdbc.user`, `jdbc.password`, `command.exec`, and `command.env`; `${flow_dir}` in `jdbc.url` expands to the project's normalized `flow/` directory for portable embedded databases (e.g. H2).
- **Custom JVM transform hook**: Set `transform_script: "MyTransform.java"` (under `csv:`, `jsonl:`, `jdbc:`, or `command:`) implementing `com.facetdash.flow.RowTransform`. Compiled in-memory by the host JDK 21 `javac` with zero extra dependencies and native JIT speed.

</details>

<details>
<summary><strong>Dashboard YAML Quick Reference (<code>dashboards/*.yaml</code>)</strong></summary>

- **Currency, language & locale**: Set top-level `currency: EUR` (any ISO 4217 code such as `EUR`, `USD`, `GBP`), UI `language: nl` (`en`, `nl`), and optional `locale: nl-NL` in a dashboard YAML, set global defaults in `engine/config.yaml`, or switch language directly in the top-right `⋮` menu. Add new languages by dropping a dictionary file into `ui/js/i18n/`.
- **`kpis`**: `expr` (`count()` / `count(1)`, `count(<field>)`, `sum()`, `avg()`, `min()`, `max()`, `percentile(f, 95)`, `distinct(f)` / `count_distinct(f)` / `hll(f)`, `exact_distinct(f)`) or `derived` (`sum(num_profit) / sum(num_revenue)` — supports `count()` and `count(<field>)`). Formats: `integer`, `number`, `currency`, `currency_full`, `percent`, `date`.
- **`presets`**: Quick-view filter buttons (`{ id, label, q?, filters?, hierFilter?, rangeFilters?, rollup?, sort? }`).
- **`curation`**: Declarative `synonyms` (`anc: "noise cancelling"`), `default_filters`, `boost_queries`, and `pin_ids`.
- **`facets`**: `type: terms | hierarchy | range | date_range` *(default: `terms`)*, `multi_select: OR | AND` *(default: `OR`, `AND` for hierarchy)*, `metric`, `metric_format`, `sort_by: metric_desc | count_desc`, `searchable: true`, `limit`.
- **`charts`**: `type: line | bar | horizontal_bar | pie | donut | stacked_bar | stacked_area`, optional `stack_by: { field, limit }`, optional `exclude_self: true`. Insert `- type: newline` between chart entries to force a new row.
- **`pivots`**: 2D cross-tab heatmap matrices (`rows`, `cols`, `metrics` switcher).
- **`records_table`**: `page_size`, `default_sort`, and `columns` (also drives **Export CSV** columns).

</details>

<details>
<summary><strong>Optional Read-Only Security (Shared Networks)</strong></summary>

By default the serverless SPA talks directly to `/solr` on localhost (ideal for desktop / trusted internal use). For shared networks, copy `engine/runtime/security.json.example` to `engine/runtime/security.json` and update the admin credential hash to allow anonymous read-only `/query` + core listing while requiring authentication for `/update` and admin mutations.

</details>

---

## Included Sample Projects

Six self-contained projects ship under `projects/` (and `sample-projects/` in source) covering every ingestion and analytics pattern out of the box:

| Project | What It Demonstrates | Try It |
| :--- | :--- | :--- |
| **`demo_retail`** | 5M-row benchmark, SKU rollups, stacked time-series, 2D heatmaps, presets | `flow generate demo_retail --rows 100000` → `flow run demo_retail` |
| **`demo_helpdesk`** | Dutch (`nl`) UI + EUR currency, SLA & resolution analytics, partial-word search (`postgr` → `PostgreSQL`) | `flow generate demo_helpdesk --industry helpdesk --language nl --rows 50000` → `flow run demo_helpdesk` |
| **`demo_website`** | Web traffic sources, landing pages, sessions & conversion funnels | `flow generate demo_website --industry website --rows 50000` → `flow run demo_website` |
| **`demo_finance`** | **Multi-fact mixed-grain analytics**: daily/team/GL actuals + monthly/department/account budget, `hierarchies.yaml` rollups, scoped filters, `replace_fact` reloads (`en` / `nl`) | `flow generate demo_finance --industry finance --rows 36000` → `flow run demo_finance` |
| **`demo_wikimedia_live`** | **Real-time open internet stream**: live Wikipedia & Wikidata edits via JSONL-over-stdio (`StreamWikimedia.java` / `fetch_stream.sh`, 2s micro-batch `softCommit`, no API key) | `flow run demo_wikimedia_live --max-events 100` *(or omit `--max-events` for continuous streaming)* |
| **`demo_jdbc_store`** | **Incremental SQL/JDBC high-watermark**: zero-install 7-table H2 (`MODE=PostgreSQL`) music store with `--init` / `--append 250` delta sync & Postgres swap-in | `java projects/demo_jdbc_store/flow/sources/StoreDb.java --init` → `flow run demo_jdbc_store` |

---

*FacetDash is an independent open-source project powered by Apache Solr. Apache, Apache Solr, and Apache ECharts are trademarks of the Apache Software Foundation.*
