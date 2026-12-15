#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENGINE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
CONFIG_FILE="$ENGINE_DIR/config.yaml"

parse_yaml_val() {
  local key="$1"
  local file="$2"
  grep -E "^[[:space:]]*${key}[[:space:]]*:" "$file" 2>/dev/null | head -n1 \
    | sed -E 's/^[^:]*:[[:space:]]*//' \
    | sed -E 's/[[:space:]]+#.*$//' \
    | tr -d '\r' \
    | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//; s/^"(.*)"$/\1/; s/^'\''(.*)'\''$/\1/' || true
}

ENV_PORT="${PORT:-}"
ENV_HEAP="${HEAP:-}"
CFG_PORT=""
CFG_HEAP=""
CFG_PROJ=""

if [[ -f "$CONFIG_FILE" ]]; then
  CFG_PORT="$(parse_yaml_val port "$CONFIG_FILE")"
  CFG_HEAP="$(parse_yaml_val heap "$CONFIG_FILE")"
  CFG_PROJ="$(parse_yaml_val projects_dir "$CONFIG_FILE")"
fi

PORT="${ENV_PORT:-${CFG_PORT:-8080}}"
HEAP="${ENV_HEAP:-${CFG_HEAP:-3g}}"
REL_PROJECTS="${CFG_PROJ:-../projects}"

if [[ -n "${FACETDASH_PROJECTS_DIR:-}" ]]; then
  PROJECTS_DIR="$FACETDASH_PROJECTS_DIR"
elif [[ "$REL_PROJECTS" = /* ]]; then
  PROJECTS_DIR="$REL_PROJECTS"
else
  PROJECTS_DIR="$ENGINE_DIR/$REL_PROJECTS"
fi

mkdir -p "$PROJECTS_DIR"
PROJECTS_DIR="$(cd "$PROJECTS_DIR" && pwd)"
UI_DIR="$ENGINE_DIR/ui"
RUNTIME_DIR="$ENGINE_DIR/runtime"

export SOLR_LOGS_DIR="$RUNTIME_DIR/pids"
export SOLR_SECURITY_MANAGER_ENABLED="${SOLR_SECURITY_MANAGER_ENABLED:-false}"
if [[ -n "${FACETDASH_SOLR_USER:-}" && -n "${FACETDASH_SOLR_PASS:-}" && -z "${SOLR_AUTH_TYPE:-}" ]]; then
  export SOLR_AUTH_TYPE="basic"
  export SOLR_AUTHENTICATION_OPTS="-Dbasicauth=${FACETDASH_SOLR_USER}:${FACETDASH_SOLR_PASS}"
fi

echo "== Starting FacetDash (Apache Solr + Zero-Build Explorer UI) =="
echo "   Engine:   $ENGINE_DIR"
echo "   Projects: $PROJECTS_DIR"
echo "   URL:      http://localhost:$PORT/"
echo "   Solr UI:  http://localhost:$PORT/solr/"
echo "   Heap:     $HEAP"

# Pass -D properties directly to bin/solr (not via -a) so Solr appends each to its quoted SOLR_OPTS array
"$ENGINE_DIR/solr/bin/solr" start -p "$PORT" -m "$HEAP" -s "$RUNTIME_DIR" \
  "-Dfacetdash.engine.dir=$ENGINE_DIR" \
  "-Dfacetdash.projects.dir=$PROJECTS_DIR" \
  "-Dfacetdash.ui.dir=$UI_DIR"
echo "== Ready! Open http://localhost:$PORT/ in your browser =="
