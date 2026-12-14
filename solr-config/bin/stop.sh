#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENGINE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
CONFIG_FILE="$ENGINE_DIR/config.yaml"

PORT="${1:-${PORT:-}}"
if [[ -z "$PORT" && -f "$CONFIG_FILE" ]]; then
  PORT=$(grep -E '^[[:space:]]*port[[:space:]]*:' "$CONFIG_FILE" 2>/dev/null | head -n1 \
    | sed -E 's/^[^:]*:[[:space:]]*//; s/[[:space:]]+#.*$//' \
    | tr -d "\"' \r" || true)
fi
PORT="${PORT:-8080}"

"$ENGINE_DIR/solr/bin/solr" stop -p "$PORT"
