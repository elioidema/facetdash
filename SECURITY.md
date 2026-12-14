# Security Policy

## Scope & Operational Model

FacetDash is designed primarily for local desktop exploration and small trusted-network teams. By default, Apache Solr runs without authentication on `localhost:8080`, and `/projects/<name>/flow/` is blocked (`403`) over HTTP (`expose_flow_yaml: false` in `engine/config.yaml`).

When exposing FacetDash on a shared network:

1. Place FacetDash behind a reverse proxy with TLS and authentication.
2. Enable Solr read-only authentication using `engine/runtime/security.json.example` (replacing the sample admin password hash) and pass credentials to `flow` via `--solr-user` / `--solr-pass` or `FACETDASH_SOLR_USER` / `FACETDASH_SOLR_PASS`.
3. Keep `expose_flow_yaml: false` and Rule 2 disabled in `projects-jetty-context.xml` so JDBC URLs, queries, and command arguments are never served over HTTP.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities. Instead, report them privately via GitHub Security Advisories (`Security` -> `Report a vulnerability` on the repository) or contact the maintainers directly. Include reproduction steps and affected versions; we aim to acknowledge reports within 72 hours.
