# The FacetDash Manifesto

## Main Goal

**Make fast, interactive faceted search and visual analytics trivially easy to build and portable — one JDK process, declarative YAML, zero infrastructure ceremony.**

FacetDash bridges the gap between raw search engines and heavyweight BI stacks. It lets anyone turn structured or semi-structured datasets into an instant, explorable visual workbench in minutes, and share the entire project by copying a folder.

---

## Core Pillars (Subgoals)

1. **Search-First Interactive Analytics**
   Combine guided faceted exploration (multi-select, hierarchies, full-text prefix search, highlighting) with real-time aggregations, interactive charts, and 2D pivots — queried directly from Solr with zero middleware tier.

2. **Zero-Friction Portability**
   One runtime (**JDK 21**), one process (**Solr + Jetty**), two folders (`engine/` + `projects/`), strictly relative paths. No Docker, no Node.js, no Python, no external database, and no build step required to run or customize a dashboard.

3. **Effortless, Declarative Front-End**
   Building and iterating on visual dashboards should be super-fast and intuitive. Dashboards, mappings, and hierarchies live in plain, human-readable YAML backed by predictable field-prefix conventions (`dim_*`, `num_*`, `dt_*`, `hier_*`, `txt_*`), with a zero-build ESM UI and lightweight live editing in the browser.

4. **Lightweight Loader, Not an ETL Engine**
   `flow` exists to map, enrich, and load clean data fast (CSV, JSONL, stdin pipes, simple JDBC, stdio commands). Heavy extraction, retries, complex joins, CDC, and orchestration belong upstream — pipe clean JSONL in or POST directly to Solr.

5. **Lean & Maintainable by Design**
   Prefer small, cohesive, well-tested modules over clever monoliths. Every feature must justify its maintenance cost and code footprint. Simplicity and reliability beat breadth of features.

6. **Honest Operational Boundaries**
   Today, FacetDash focuses on local exploration, desktop sharing, and small trusted-network teams (behind a reverse proxy when exposed). Broader deployment capabilities can be revisited if user uptake demands them — always cleanly and optionally, never by bolting on half-built security or multi-tenancy at the expense of simplicity.

---

## What FacetDash Is Not (Non-Goals)

- **Not an ETL / ELT platform** — use DuckDB, Python, SQL, `dlt`, or Airbyte upstream.
- **Not an enterprise BI suite** — no RBAC governance matrix, scheduled PDF email bursts, semantic-layer SaaS, or multi-tenant workspace management.
- **Not a full browser IDE** — keep front-end dashboard building super-fast and effortless in the browser, without growing the YAML drawer into a heavyweight code editor.
- **Not a primary database or data warehouse** — Solr indexes are disposable, rebuildable read projections of upstream sources.
- **Not a general-purpose scripting runtime** — keep expressions minimal; push non-trivial logic into upstream producers.

---

## The Feature Litmus Test

Before adding a feature, ask:

1. **Does it make faceted exploration or visual dashboard building faster and easier?**
2. **Does it preserve zero-build, single-JDK, copy-and-move portability?**
3. **Can it live in a small, testable module without pulling FacetDash toward a Non-Goal?**

If the answer to any of these is *no*, it belongs outside FacetDash — connected via JSONL pipes, HTTP, or a reverse proxy.
