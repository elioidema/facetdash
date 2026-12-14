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
CFG_PORT=""
CFG_PROJ=""
if [[ -f "$CONFIG_FILE" ]]; then
  CFG_PORT="$(parse_yaml_val port "$CONFIG_FILE")"
  CFG_PROJ="$(parse_yaml_val projects_dir "$CONFIG_FILE")"
fi

PORT="${ENV_PORT:-${CFG_PORT:-8080}}"
REL_PROJECTS="${CFG_PROJ:-../projects}"

if [[ -n "${FACETDASH_PROJECTS_DIR:-}" ]]; then
  PROJECTS_DIR="$FACETDASH_PROJECTS_DIR"
elif [[ "$REL_PROJECTS" = /* ]]; then
  PROJECTS_DIR="$REL_PROJECTS"
else
  PROJECTS_DIR="$ENGINE_DIR/$REL_PROJECTS"
fi

mkdir -p "$PROJECTS_DIR"
export FACETDASH_PROJECTS_DIR="$(cd "$PROJECTS_DIR" && pwd)"
export FACETDASH_SOLR_URL="${FACETDASH_SOLR_URL:-http://localhost:$PORT/solr}"
export FACETDASH_DRIVERS_DIR="$ENGINE_DIR/app/drivers"

exec java -Xmx1g -jar "$ENGINE_DIR/app/facetdash-flow.jar" "$@"
