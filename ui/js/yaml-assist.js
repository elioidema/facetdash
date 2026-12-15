import { dumpYaml } from "./discovery.js";

/**
 * Fixed-option value lists for YAML keys in dashboard and flow.yaml definitions.
 */
export const DASHBOARD_ENUMS = {
  currency: ["EUR", "USD", "GBP", "CHF", "CAD", "AUD", "JPY", "SEK", "NOK", "DKK"],
  language: ["en", "nl"],
  locale: ["en-US", "nl-NL", "en-GB", "de-DE", "fr-FR"],
  format: ["currency", "currency_full", "integer", "number", "percent", "date", "datetime"],
  metric_format: ["currency", "currency_full", "integer", "number", "percent", "date", "datetime"],
  multi_select: ["OR", "AND"],
  facet_sort_by: ["metric_desc", "count_desc"],
  facet_type: ["terms", "hierarchy", "range", "date_range"],
  chart_facet_type: ["terms", "date_range", "range"],
  chart_type: ["line", "bar", "horizontal_bar", "pie", "donut", "stacked_bar", "stacked_area", "newline"],
  yAxisIndex: ["0", "1"],
  boolean: ["true", "false"],
  date_gap: ["+1DAY", "+7DAYS", "+1MONTH", "+3MONTHS", "+6MONTHS", "+1YEAR"],
};

export const FLOW_ENUMS = {
  mode: ["replace", "replace_fact", "swap", "upsert"],
  boolean: ["true", "false"],
  charset: ["UTF-8", "ISO-8859-1", "Windows-1252"],
  delimiter: [",", ";", "\\t", "|"],
  quote: ['"', "'"],
};

const DASHBOARD_BOOLEAN_KEYS = new Set(["enabled", "searchable", "exclude_self", "inclusive", "sortable", "show_share"]);
const FLOW_BOOLEAN_KEYS = new Set(["has_header", "skip_bad_rows", "skip_empty_lines", "enabled"]);
const ADDABLE_TOP_SECTIONS = new Set(["kpis", "facets", "charts", "pivots", "presets"]);
const EXPR_FIELD_KEYS = new Set(["expr", "metric", "derived"]);
const SORT_FIELD_KEYS = new Set(["default_sort", "sort"]);
const FILTER_MAP_KEYS = new Set(["filters", "hierFilter", "rangeFilters"]);
const NUM_AGG_FUNCS = new Set(["sum", "avg", "min", "max", "percentile"]);
const DISTINCT_AGG_FUNCS = new Set(["distinct", "count_distinct", "exact_distinct", "hll", "unique"]);
const AGG_CALL_BEFORE_CURSOR_RE =
  /(?:^|[^A-Za-z0-9_])(count|sum|avg|min|max|percentile|distinct|count_distinct|exact_distinct|hll|unique)\(\s*([A-Za-z0-9_]*)$/i;

/**
 * Strip inline `# comment` outside quotes, returning the index where the comment starts (or line.length).
 */
function findCommentStart(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\" && quote === '"') {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
      return i;
    }
  }
  return line.length;
}

function getIndent(line) {
  let i = 0;
  while (i < line.length && line[i] === " ") i++;
  return i;
}

/**
 * Resolve the YAML ancestor key path for a given line index by walking upwards
 * through block keys with strictly smaller indentation.
 */
function resolveAncestorPath(lines, lineIdx, currentIndent, isCurrentDash, target) {
  const ancestors = [];
  let minIndent = isCurrentDash ? currentIndent + 1 : currentIndent;

  for (let i = lineIdx - 1; i >= 0; i--) {
    const raw = lines[i];
    const code = raw.slice(0, findCommentStart(raw));
    if (!code.trim()) continue;

    const indent = getIndent(code);
    const isDash = /^\s*-\s+/.test(code);
    const effectiveIndent = isDash ? indent + 2 : indent;

    if (effectiveIndent >= minIndent) continue;

    const m = code.match(/^(\s*(?:-\s+)?)([A-Za-z_][A-Za-z0-9_]*)\s*:(.*)$/);
    if (!m) {
      if (/^\s*-\s*$/.test(code) && indent < minIndent) {
        minIndent = indent;
      }
      continue;
    }

    const key = m[2];
    const rest = m[3].trim();
    if (rest === "") {
      ancestors.unshift(key);
      minIndent = indent;
      if (indent === 0) break;
    }
  }

  if (target && (target.mode === "component" || target.mode === "add") && target.section) {
    if (ancestors[0] !== target.section) {
      ancestors.unshift(target.section);
    }
  }
  return ancestors;
}

/**
 * Inspect surrounding lines within the same mapping block (or flow object) to find
 * a sibling `type: <val>` declaration (used for `gap` and context-aware `field` ordering).
 */
function getSiblingType(lines, lineIdx, currentIndent, isCurrentDash, flowObjectBody) {
  if (flowObjectBody) {
    const fm = flowObjectBody.match(/\btype\s*:\s*["']?([A-Za-z_][A-Za-z0-9_]*)["']?/);
    if (fm) return fm[1];
  }
  const targetKeyIndent = isCurrentDash ? currentIndent + 2 : currentIndent;

  // Backward scan: skipped when already on the opening `-` line of a list item
  if (!isCurrentDash) {
    for (let i = lineIdx - 1; i >= Math.max(0, lineIdx - 12); i--) {
      const code = lines[i].slice(0, findCommentStart(lines[i]));
      if (!code.trim()) continue;
      const ind = getIndent(code);
      const isDash = /^\s*-\s+/.test(code);
      const keyInd = isDash ? code.indexOf("-") + 2 : ind;

      if (keyInd < targetKeyIndent) break;
      if (keyInd === targetKeyIndent) {
        const tm = code.match(/(?:^|\s)type\s*:\s*["']?([A-Za-z_][A-Za-z0-9_]*)["']?\s*$/);
        if (tm) return tm[1];
      }
      // Never cross past the opening `-` of the current list item into a previous item
      if (isDash && ind < targetKeyIndent) break;
    }
  }

  // Forward scan: stop as soon as we leave this mapping/list item
  for (let i = lineIdx + 1; i < Math.min(lines.length, lineIdx + 12); i++) {
    const code = lines[i].slice(0, findCommentStart(lines[i]));
    if (!code.trim()) continue;
    const ind = getIndent(code);
    const isDash = /^\s*-\s+/.test(code);

    if (isDash && ind < targetKeyIndent) break;
    if (!isDash && ind < targetKeyIndent) break;
    if (!isDash && ind === targetKeyIndent) {
      const tm = code.match(/(?:^|\s)type\s*:\s*["']?([A-Za-z_][A-Za-z0-9_]*)["']?\s*$/);
      if (tm) return tm[1];
    }
  }
  return null;
}

/**
 * Build a prioritized list of indexed field names + metadata map for autocomplete.
 */
function buildFieldCandidates(schemaFields, preferredGroups = [], extraEntries = []) {
  const byName = new Map();
  for (const sf of schemaFields || []) {
    if (!sf?.name) continue;
    byName.set(sf.name, { name: sf.name, group: sf.group || "other", type: sf.type || "string" });
  }
  for (const extra of extraEntries) {
    if (extra?.name && !byName.has(extra.name)) {
      byName.set(extra.name, { name: extra.name, group: extra.group || "other", type: extra.type || "special" });
    }
  }
  if (byName.size === 0) return null;

  const rankOf = (group) => {
    const idx = preferredGroups.indexOf(group);
    return idx === -1 ? preferredGroups.length : idx;
  };

  const sorted = Array.from(byName.values()).sort((a, b) => {
    const rDiff = rankOf(a.group) - rankOf(b.group);
    if (rDiff !== 0) return rDiff;
    return a.name.localeCompare(b.name);
  });

  const options = sorted.map((f) => f.name);
  const meta = {};
  for (const f of sorted) {
    meta[f.name] = { group: f.group, type: f.type };
  }
  return { options, meta };
}

function preferredGroupsForFieldKey(ancestors, siblingType) {
  if (siblingType === "hierarchy") return ["hier", "dim"];
  if (siblingType === "date_range") return ["date"];
  if (siblingType === "range") return ["num"];
  const parent = ancestors[ancestors.length - 1] || null;
  if (parent === "default_rollup") return ["key", "dim"];
  if (["facets", "stack_by", "rows", "cols", "facet"].includes(parent)) return ["dim", "hier"];
  if (ancestors.includes("facets") && parent !== "columns") return ["dim", "hier"];
  return [];
}

function filterAndRankOptions(allOptions, currentValue) {
  const needle = currentValue.trim().toLowerCase();
  const exactMatch = allOptions.find((o) => o.toLowerCase() === needle) || null;
  if (!needle || exactMatch) {
    return { options: [...allOptions], exactMatch };
  }
  const prefixMatches = allOptions.filter((o) => o.toLowerCase().startsWith(needle));
  const substrMatches = allOptions.filter(
    (o) => !o.toLowerCase().startsWith(needle) && o.toLowerCase().includes(needle)
  );
  return { options: [...prefixMatches, ...substrMatches], exactMatch: null };
}

/**
 * Parse an inline array item on a `fields: ["txt_title^3", "_text_"]` line at `col`.
 */
function parseFieldsInlineArrayAtCursor(codeLine, col, lineStart) {
  const m = codeLine.match(/^(\s*(?:-\s+)?)fields\s*:\s*\[/);
  if (!m) return null;
  const openBracket = codeLine.indexOf("[", m[1].length);
  if (openBracket === -1 || col <= openBracket) return null;

  let closeBracket = codeLine.length;
  let quote = null;
  for (let i = openBracket + 1; i < codeLine.length; i++) {
    const ch = codeLine[i];
    if (quote) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "]") {
      closeBracket = i;
      break;
    }
  }
  if (col > closeBracket) return null;

  // Find element boundaries around col
  let elemStart = openBracket + 1;
  quote = null;
  for (let i = openBracket + 1; i < col; i++) {
    const ch = codeLine[i];
    if (quote) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === ",") elemStart = i + 1;
  }

  let elemEnd = closeBracket;
  quote = null;
  for (let i = elemStart; i < closeBracket; i++) {
    const ch = codeLine[i];
    if (quote) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "," && i >= col) {
      elemEnd = i;
      break;
    }
  }

  const seg = codeLine.slice(elemStart, elemEnd);
  const leadingWs = seg.match(/^\s*/)[0].length;
  const trimmed = seg.trim();

  // If element is quoted, replace strictly inside the quotes and before any `^boost`
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const q = trimmed[0];
    const hasClosing = trimmed.length >= 2 && trimmed.endsWith(q);
    const innerStartCol = elemStart + leadingWs + 1;
    const innerText = hasClosing ? trimmed.slice(1, -1) : trimmed.slice(1);
    const boostIdx = innerText.indexOf("^");
    const fieldPart = boostIdx === -1 ? innerText : innerText.slice(0, boostIdx);
    const fieldEndCol = innerStartCol + fieldPart.length;
    if (col < innerStartCol || col > fieldEndCol) return null;
    return {
      currentValue: fieldPart,
      replaceStart: lineStart + innerStartCol,
      replaceEnd: lineStart + fieldEndCol,
      quoteChar: null,
      needsLeadingSpace: false,
    };
  }

  const startCol = trimmed ? elemStart + leadingWs : col;
  const boostIdx = trimmed.indexOf("^");
  const fieldPart = boostIdx === -1 ? trimmed : trimmed.slice(0, boostIdx);
  const endCol = startCol + fieldPart.length;
  if (col > endCol && trimmed) return null;
  return {
    currentValue: fieldPart,
    replaceStart: lineStart + startCol,
    replaceEnd: lineStart + endCol,
    quoteChar: null,
    needsLeadingSpace: false,
  };
}

/**
 * Check if cursor is editing a preset filter key inside `filters: { <field>: ... }` etc.
 */
function parseFlowFilterKeyAtCursor(codeLine, col, lineStart) {
  const braceStack = [];
  let quote = null;
  for (let i = 0; i < col && i < codeLine.length; i++) {
    const ch = codeLine[i];
    if (quote) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "{") braceStack.push(i);
    else if (ch === "}") braceStack.pop();
  }
  if (braceStack.length === 0) return null;
  const openBrace = braceStack[braceStack.length - 1];
  const beforeBrace = codeLine.slice(0, openBrace);
  const parentMatch = beforeBrace.match(/(?:^|\s|,)([A-Za-z_][A-Za-z0-9_]*)\s*:\s*$/);
  const flowParentKey = parentMatch ? parentMatch[1] : null;
  if (!flowParentKey || !FILTER_MAP_KEYS.has(flowParentKey)) return null;

  let segStart = openBrace + 1;
  let curDepth = 0;
  quote = null;
  for (let i = openBrace + 1; i < col; i++) {
    const ch = codeLine[i];
    if (quote) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "{" || ch === "[") curDepth++;
    else if (ch === "}" || ch === "]") curDepth = Math.max(0, curDepth - 1);
    else if (ch === "," && curDepth === 0) segStart = i + 1;
  }

  let segEnd = codeLine.length;
  curDepth = 0;
  quote = null;
  for (let i = segStart; i < codeLine.length; i++) {
    const ch = codeLine[i];
    if (quote) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "{" || ch === "[") curDepth++;
    else if (ch === "}" || ch === "]") {
      if (curDepth === 0 && ch === "}") {
        segEnd = i;
        break;
      }
      curDepth = Math.max(0, curDepth - 1);
    } else if (ch === "," && curDepth === 0 && i >= col) {
      segEnd = i;
      break;
    }
  }

  const segment = codeLine.slice(segStart, segEnd);
  const colonIdx = segment.indexOf(":");
  if (colonIdx !== -1 && col > segStart + colonIdx) return null;

  const keyZone = colonIdx === -1 ? segment : segment.slice(0, colonIdx);
  const leadingWs = keyZone.match(/^\s*/)[0].length;
  const trimmedKey = keyZone.trim();
  const startCol = trimmedKey ? segStart + leadingWs : col;
  const endCol = startCol + trimmedKey.length;
  return {
    parentKey: flowParentKey,
    currentValue: trimmedKey,
    replaceStart: lineStart + startCol,
    replaceEnd: lineStart + endCol,
  };
}

/**
 * Look up the fixed option list for a given YAML key and context path.
 */
export function getOptionsForKey(key, ancestorPath, mode = "dashboard", opts = {}) {
  if (!key) return null;

  if (mode === "flow") {
    if (key === "mode") return FLOW_ENUMS.mode;
    if (key === "charset") return FLOW_ENUMS.charset;
    if (key === "delimiter") return FLOW_ENUMS.delimiter;
    if (key === "quote") return FLOW_ENUMS.quote;
    if (FLOW_BOOLEAN_KEYS.has(key)) return FLOW_ENUMS.boolean;
    return null;
  }

  if (key === "currency") return DASHBOARD_ENUMS.currency;
  if (key === "language") return DASHBOARD_ENUMS.language;
  if (key === "locale") return DASHBOARD_ENUMS.locale;
  if (key === "format") return DASHBOARD_ENUMS.format;
  if (key === "metric_format") return DASHBOARD_ENUMS.metric_format;
  if (key === "multi_select") return DASHBOARD_ENUMS.multi_select;
  if (key === "yAxisIndex") return DASHBOARD_ENUMS.yAxisIndex;
  if (DASHBOARD_BOOLEAN_KEYS.has(key)) return DASHBOARD_ENUMS.boolean;

  const parent = ancestorPath[ancestorPath.length - 1] || null;
  const top = ancestorPath[0] || null;

  if (key === "sort_by") {
    if (top === "facets" || parent === "facets") {
      return DASHBOARD_ENUMS.facet_sort_by;
    }
    return null;
  }

  if (key === "type") {
    if (parent === "facet") return DASHBOARD_ENUMS.chart_facet_type;
    if (top === "facets" || parent === "facets") return DASHBOARD_ENUMS.facet_type;
    if (top === "charts" || parent === "charts") return DASHBOARD_ENUMS.chart_type;
    return null;
  }

  if (key === "gap" && opts.isDateRange) {
    return DASHBOARD_ENUMS.date_gap;
  }

  return null;
}

/**
 * Try to parse an inline YAML flow mapping segment around `col` (e.g. `facet: { field: dt_date, type: date_range }`).
 */
function parseFlowEntryAtCursor(codeLine, col, lineStart) {
  // Check if col is inside `{ ... }` using a brace stack so closed sibling objects don't mislead
  const braceStack = [];
  let quote = null;

  for (let i = 0; i < col && i < codeLine.length; i++) {
    const ch = codeLine[i];
    if (quote) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "{") {
      braceStack.push(i);
    } else if (ch === "}") {
      braceStack.pop();
    }
  }
  if (braceStack.length === 0) return null;
  const openBrace = braceStack[braceStack.length - 1];

  // Find enclosing flow segment boundaries (nearest `,` or `{` at same depth before col, and `,` or `}` after col)
  let segStart = openBrace + 1;
  let curDepth = 0;
  quote = null;
  for (let i = openBrace + 1; i < col; i++) {
    const ch = codeLine[i];
    if (quote) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "{" || ch === "[") curDepth++;
    else if (ch === "}" || ch === "]") curDepth = Math.max(0, curDepth - 1);
    else if (ch === "," && curDepth === 0) segStart = i + 1;
  }

  let segEnd = codeLine.length;
  curDepth = 0;
  quote = null;
  for (let i = segStart; i < codeLine.length; i++) {
    const ch = codeLine[i];
    if (quote) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "{" || ch === "[") curDepth++;
    else if (ch === "}" || ch === "]") {
      if (curDepth === 0 && ch === "}") {
        segEnd = i;
        break;
      }
      curDepth = Math.max(0, curDepth - 1);
    } else if (ch === "," && curDepth === 0 && i >= col) {
      segEnd = i;
      break;
    }
  }

  const segment = codeLine.slice(segStart, segEnd);
  const colonIdxInSeg = segment.indexOf(":");
  if (colonIdxInSeg === -1) return null;

  const key = segment.slice(0, colonIdxInSeg).trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return null;

  const colonCol = segStart + colonIdxInSeg;
  if (col <= colonCol) return null;

  // Detect optional parent key before the `{` (e.g., `facet: { ... }`)
  const beforeBrace = codeLine.slice(0, openBrace);
  const parentMatch = beforeBrace.match(/(?:^|\s|,)([A-Za-z_][A-Za-z0-9_]*)\s*:\s*$/);
  const flowParentKey = parentMatch ? parentMatch[1] : null;

  const afterColon = codeLine.slice(colonCol + 1, segEnd);
  const leadingWs = afterColon.match(/^\s*/)[0].length;
  const trimmedVal = afterColon.trim();

  let replaceStart;
  let replaceEnd;
  let needsLeadingSpace = false;

  if (!trimmedVal) {
    if (leadingWs === 0) {
      replaceStart = lineStart + colonCol + 1;
      replaceEnd = replaceStart;
      needsLeadingSpace = true;
    } else {
      replaceStart = lineStart + colonCol + 1 + leadingWs;
      replaceEnd = replaceStart;
    }
  } else {
    replaceStart = lineStart + colonCol + 1 + leadingWs;
    replaceEnd = replaceStart + trimmedVal.length;
  }

  let closeBrace = codeLine.length;
  curDepth = 0;
  quote = null;
  for (let i = openBrace + 1; i < codeLine.length; i++) {
    const ch = codeLine[i];
    if (quote) {
      if (ch === "\\" && quote === '"') i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "{") curDepth++;
    else if (ch === "}") {
      if (curDepth === 0) {
        closeBrace = i;
        break;
      }
      curDepth--;
    }
  }
  const flowObjectBody = codeLine.slice(openBrace + 1, closeBrace);

  return {
    key,
    rawVal: trimmedVal,
    replaceStart,
    replaceEnd,
    needsLeadingSpace,
    flowParentKey,
    flowObjectBody,
  };
}

/**
 * Inspect the YAML text at `cursorPos` and return autocomplete context if the cursor
 * is editing the value of a fixed-option field or a position where an indexed Solr field
 * can be inserted. Returns `null` otherwise.
 */
export function getYamlAutocompleteContext(text, cursorPos, target = null, schemaFields = []) {
  if (typeof text !== "string" || typeof cursorPos !== "number") return null;
  const pos = Math.max(0, Math.min(cursorPos, text.length));

  const lineStart = text.lastIndexOf("\n", pos - 1) + 1;
  const nextNl = text.indexOf("\n", pos);
  const lineEnd = nextNl === -1 ? text.length : nextNl;
  const fullLine = text.slice(lineStart, lineEnd);
  const col = pos - lineStart;

  const commentStart = findCommentStart(fullLine);
  if (col > commentStart) return null;
  const codeLine = fullLine.slice(0, commentStart);

  const lines = text.split("\n");
  const lineIdx = text.slice(0, lineStart).split("\n").length - 1;
  const mode = target?.mode === "flow" ? "flow" : "dashboard";
  const lineIndent = getIndent(codeLine);
  const isCurrentDash = /^\s*-\s+/.test(codeLine);

  const buildFieldResult = (labelKey, currentVal, replaceStart, replaceEnd, preferredGroups, extraEntries = [], extraProps = {}) => {
    const cand = buildFieldCandidates(schemaFields, preferredGroups, extraEntries);
    if (!cand) return null;
    const { options, exactMatch } = filterAndRankOptions(cand.options, currentVal);
    if (options.length === 0) return null;
    return {
      kind: "field",
      key: labelKey,
      lineIdx,
      currentValue: currentVal,
      exactMatch,
      options,
      optionMeta: cand.meta,
      quoteChar: extraProps.quoteChar ?? null,
      replaceStart,
      replaceEnd,
      needsLeadingSpace: Boolean(extraProps.needsLeadingSpace),
      anchorPos: replaceStart,
    };
  };

  // Dashboard-only field-position shortcuts before standard key:val parsing
  if (mode !== "flow" && schemaFields && schemaFields.length > 0) {
    // A. Inline `fields: ["txt_title^3", "_text_"]` array item
    const inlineFields = parseFieldsInlineArrayAtCursor(codeLine, col, lineStart);
    if (inlineFields) {
      return buildFieldResult(
        "fields",
        inlineFields.currentValue,
        inlineFields.replaceStart,
        inlineFields.replaceEnd,
        ["text", "dim"],
        [{ name: "_text_", group: "text", type: "text_general" }]
      );
    }

    // B. Preset inline filter map key: `filters: { dim_brand: [...] }` / `hierFilter:` / `rangeFilters:`
    const flowFilterKey = parseFlowFilterKeyAtCursor(codeLine, col, lineStart);
    if (flowFilterKey) {
      const pref =
        flowFilterKey.parentKey === "hierFilter"
          ? ["hier"]
          : flowFilterKey.parentKey === "rangeFilters"
            ? ["num", "date"]
            : ["dim"];
      return buildFieldResult(
        flowFilterKey.parentKey,
        flowFilterKey.currentValue,
        flowFilterKey.replaceStart,
        flowFilterKey.replaceEnd,
        pref
      );
    }

    // C. Block list item under `fields:` (e.g. `  - txt_title^3`)
    if (isCurrentDash && !/^(\s*-\s+)[A-Za-z_][A-Za-z0-9_]*\s*:/.test(codeLine)) {
      const ancestorsForDash = resolveAncestorPath(lines, lineIdx, lineIndent, true, target);
      if (ancestorsForDash[ancestorsForDash.length - 1] === "fields") {
        const dashMatch = codeLine.match(/^(\s*-\s*)(.*)$/);
        const prefixLen = dashMatch[1].length;
        if (col >= prefixLen) {
          const rawItem = dashMatch[2];
          const leadingWs = rawItem.match(/^\s*/)[0].length;
          const trimmed = rawItem.trim();
          let startCol = trimmed ? prefixLen + leadingWs : col;
          let fieldPart = trimmed;
          let quoteChar = null;
          if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
            quoteChar = trimmed[0];
            startCol += 1;
            const hasClose = trimmed.length >= 2 && trimmed.endsWith(quoteChar);
            fieldPart = hasClose ? trimmed.slice(1, -1) : trimmed.slice(1);
          }
          const boostIdx = fieldPart.indexOf("^");
          if (boostIdx !== -1) fieldPart = fieldPart.slice(0, boostIdx);
          const endCol = startCol + fieldPart.length;
          if (col <= endCol) {
            return buildFieldResult(
              "fields",
              fieldPart,
              lineStart + startCol,
              lineStart + endCol,
              ["text", "dim"],
              [{ name: "_text_", group: "text", type: "text_general" }],
              { quoteChar: null, needsLeadingSpace: !/\s$/.test(dashMatch[1]) && !trimmed }
            );
          }
        }
      }
    }
  }

  // 1. Check inline flow mapping `{ key: val, ... }` first
  let parsed = parseFlowEntryAtCursor(codeLine, col, lineStart);

  // 2. Otherwise check standard block line `key: val` or `- key: val`
  if (!parsed) {
    const m = codeLine.match(/^(\s*(?:-\s+)?)([A-Za-z_][A-Za-z0-9_]*)\s*:(.*)$/);
    if (!m) return null;

    const key = m[2];
    const colonCol = codeLine.indexOf(":", m[1].length + key.length);
    if (colonCol === -1 || col <= colonCol) return null;

    const afterColon = codeLine.slice(colonCol + 1);
    const leadingWs = afterColon.match(/^\s*/)[0].length;
    const trimmedVal = afterColon.trim();

    // Ignore lines whose value starts a flow collection (`{...}` or `[...]`)
    if (trimmedVal.startsWith("{") || trimmedVal.startsWith("[")) return null;

    let replaceStart;
    let replaceEnd;
    let needsLeadingSpace = false;

    if (!trimmedVal) {
      if (leadingWs === 0) {
        replaceStart = lineStart + colonCol + 1;
        replaceEnd = replaceStart;
        needsLeadingSpace = true;
      } else {
        replaceStart = lineStart + colonCol + 1 + leadingWs;
        replaceEnd = replaceStart;
      }
    } else {
      replaceStart = lineStart + colonCol + 1 + leadingWs;
      replaceEnd = replaceStart + trimmedVal.length;
    }

    parsed = {
      key,
      rawVal: trimmedVal,
      replaceStart,
      replaceEnd,
      needsLeadingSpace,
      flowParentKey: null,
      flowObjectBody: null,
    };
  }

  const ancestors = resolveAncestorPath(lines, lineIdx, lineIndent, isCurrentDash, target);
  if (parsed.flowParentKey) {
    ancestors.push(parsed.flowParentKey);
  }

  const siblingType =
    parsed.key === "gap" || parsed.key === "field"
      ? getSiblingType(lines, lineIdx, lineIndent, isCurrentDash, parsed.flowObjectBody)
      : null;

  // 3. Indexed Solr field autocomplete for dashboard field / expression / sort positions
  if (mode !== "flow") {
    // 3a. Direct `field:` value
    if (parsed.key === "field" && schemaFields && schemaFields.length > 0) {
      let quoteChar = null;
      let currentValue = parsed.rawVal;
      if (
        (currentValue.startsWith('"') && currentValue.endsWith('"') && currentValue.length >= 2) ||
        (currentValue.startsWith("'") && currentValue.endsWith("'") && currentValue.length >= 2)
      ) {
        quoteChar = currentValue[0];
        currentValue = currentValue.slice(1, -1);
      } else if (currentValue.startsWith('"') || currentValue.startsWith("'")) {
        quoteChar = currentValue[0];
        currentValue = currentValue.slice(1);
      }
      return buildFieldResult(
        "field",
        currentValue,
        parsed.replaceStart,
        parsed.replaceEnd,
        preferredGroupsForFieldKey(ancestors, siblingType),
        [],
        { quoteChar, needsLeadingSpace: parsed.needsLeadingSpace }
      );
    }

    // 3b. Inside aggregation call in `expr:`, `metric:`, or `derived:` (e.g. `sum(num_revenue)`)
    if (EXPR_FIELD_KEYS.has(parsed.key) && schemaFields && schemaFields.length > 0) {
      const valStartCol = Math.max(0, parsed.replaceStart - lineStart);
      if (col >= valStartCol) {
        const beforeCursorInVal = codeLine.slice(valStartCol, col);
        const callMatch = beforeCursorInVal.match(AGG_CALL_BEFORE_CURSOR_RE);
        if (callMatch) {
          const fnName = callMatch[1].toLowerCase();
          const typedBefore = callMatch[2];
          const afterCursor = codeLine.slice(col);
          const restMatch = afterCursor.match(/^[A-Za-z0-9_]*/);
          const typedAfter = restMatch ? restMatch[0] : "";
          const tokenStart = pos - typedBefore.length;
          const tokenEnd = pos + typedAfter.length;
          const fullToken = typedBefore + typedAfter;
          const pref = NUM_AGG_FUNCS.has(fnName)
            ? ["num"]
            : DISTINCT_AGG_FUNCS.has(fnName)
              ? ["dim", "key", "hier"]
              : fnName === "count"
                ? ["key", "num", "dim"]
                : [];
          const extras = fnName === "count" ? [{ name: "1", group: "key", type: "global count" }] : [];
          return buildFieldResult(`${parsed.key} (${fnName})`, fullToken, tokenStart, tokenEnd, pref, extras);
        }
      }
    }

    // 3c. `default_sort:` / `sort:` (field name in first token, `desc`/`asc` in second token)
    if (SORT_FIELD_KEYS.has(parsed.key)) {
      let innerStart = parsed.replaceStart;
      let innerEnd = parsed.replaceEnd;
      let innerText = parsed.rawVal;
      if (
        (innerText.startsWith('"') && innerText.endsWith('"') && innerText.length >= 2) ||
        (innerText.startsWith("'") && innerText.endsWith("'") && innerText.length >= 2)
      ) {
        innerStart += 1;
        innerEnd -= 1;
        innerText = innerText.slice(1, -1);
      } else if (innerText.startsWith('"') || innerText.startsWith("'")) {
        innerStart += 1;
        innerText = innerText.slice(1);
      }

      if (pos >= innerStart && pos <= innerEnd + 1) {
        const relPos = Math.max(0, Math.min(pos - innerStart, innerText.length));
        const firstSpace = innerText.search(/\s/);
        if (firstSpace === -1 || relPos <= firstSpace) {
          if (schemaFields && schemaFields.length > 0) {
            const fieldToken = firstSpace === -1 ? innerText : innerText.slice(0, firstSpace);
            const extras =
              parsed.key === "default_sort" ? [{ name: "score", group: "key", type: "relevance" }] : [];
            return buildFieldResult(
              parsed.key,
              fieldToken,
              innerStart,
              innerStart + fieldToken.length,
              ["num", "date", "dim"],
              extras,
              { needsLeadingSpace: parsed.needsLeadingSpace }
            );
          }
        } else {
          // Cursor is in the sort direction token (`desc` / `asc`)
          const dirSlice = innerText.slice(firstSpace);
          const wsLen = dirSlice.match(/^\s*/)[0].length;
          const dirToken = dirSlice.slice(wsLen).split(/\s/)[0];
          const dirStart = innerStart + firstSpace + wsLen;
          const dirEnd = dirStart + dirToken.length;
          const { options, exactMatch } = filterAndRankOptions(["desc", "asc"], dirToken);
          if (options.length > 0) {
            return {
              kind: "enum",
              key: `${parsed.key} (dir)`,
              lineIdx,
              currentValue: dirToken,
              exactMatch,
              options,
              optionMeta: null,
              quoteChar: null,
              replaceStart: dirStart,
              replaceEnd: dirEnd,
              needsLeadingSpace: false,
              anchorPos: dirStart,
            };
          }
        }
      }
    }
  }

  // 4. Fixed-option enum autocomplete
  const allOptions = getOptionsForKey(parsed.key, ancestors, mode, {
    isDateRange: siblingType === "date_range",
  });
  if (!allOptions || allOptions.length === 0) return null;

  let quoteChar = null;
  let currentValue = parsed.rawVal;
  if (
    (currentValue.startsWith('"') && currentValue.endsWith('"') && currentValue.length >= 2) ||
    (currentValue.startsWith("'") && currentValue.endsWith("'") && currentValue.length >= 2)
  ) {
    quoteChar = currentValue[0];
    currentValue = currentValue.slice(1, -1);
  } else if (currentValue.startsWith('"') || currentValue.startsWith("'")) {
    quoteChar = currentValue[0];
    currentValue = currentValue.slice(1);
  }

  const { options, exactMatch } = filterAndRankOptions(allOptions, currentValue);
  if (options.length === 0) return null;

  return {
    kind: "enum",
    key: parsed.key,
    lineIdx,
    currentValue,
    exactMatch,
    options,
    optionMeta: null,
    quoteChar,
    replaceStart: parsed.replaceStart,
    replaceEnd: parsed.replaceEnd,
    needsLeadingSpace: parsed.needsLeadingSpace,
    anchorPos: parsed.replaceStart,
  };
}

/**
 * Format and apply a chosen autocomplete option to the YAML text.
 */
export function applyYamlAutocomplete(text, ctx, option) {
  const needsQuotes =
    ctx.quoteChar !== null ||
    /^[+,;|\\]/.test(option) ||
    /[:#{}[\],&*!|>'\"%@`\s]/.test(option);

  const q = ctx.quoteChar || '"';
  const formatted = needsQuotes ? `${q}${option}${q}` : option;
  const inserted = (ctx.needsLeadingSpace ? " " : "") + formatted;

  const nextText = text.slice(0, ctx.replaceStart) + inserted + text.slice(ctx.replaceEnd);
  const nextCursorPos = ctx.replaceStart + inserted.length;
  return { nextText, nextCursorPos };
}

/**
 * Build a starter YAML object for inserting a new item into a dashboard section.
 */
export function buildSectionTemplate(section, schemaFields = []) {
  const fields = schemaFields || [];
  const firstDim = fields.find((f) => f.group === "dim")?.name || "dim_brand";
  const secondDim = fields.find((f) => f.group === "dim" && f.name !== firstDim)?.name || "dim_region";
  const firstNum = fields.find((f) => f.group === "num")?.name || "num_revenue";
  const firstDate = fields.find((f) => f.group === "date")?.name || "dt_order_date";
  const idSuffix = Math.floor(Math.random() * 900 + 100);

  if (section === "facets") {
    return {
      field: firstDim,
      label: firstDim.replace(/^dim_/, "").replace(/_/g, " "),
      limit: 12,
      searchable: true,
      metric: `sum(${firstNum})`,
      sort_by: "metric_desc",
    };
  }
  if (section === "charts") {
    const year = new Date().getUTCFullYear();
    return {
      id: `chart_${idSuffix}`,
      title: "New Chart",
      type: "stacked_bar",
      facet: {
        field: firstDate,
        type: "date_range",
        start: `${year - 2}-01-01T00:00:00Z`,
        end: `${year + 1}-01-01T00:00:00Z`,
        gap: "+1MONTH",
      },
      stack_by: { field: secondDim, limit: 5 },
      metrics: [{ id: "total", expr: `sum(${firstNum})`, label: "Total", format: "currency" }],
    };
  }
  if (section === "pivots") {
    return {
      id: `pivot_${idSuffix}`,
      title: "New Cross-Tab Matrix",
      rows: { field: firstDim, label: "Rows", limit: 8 },
      cols: { field: secondDim, label: "Columns", limit: 6 },
      metrics: [
        { id: "total", expr: `sum(${firstNum})`, label: "Total", format: "currency" },
        { id: "count", expr: "count()", label: "Count", format: "integer" },
      ],
    };
  }
  if (section === "presets") {
    return {
      id: `preset_${idSuffix}`,
      label: "New Preset",
      filters: { [firstDim]: [] },
    };
  }
  if (section === "columns") {
    return {
      field: firstDim,
      label: firstDim.replace(/^(dim|txt|num|int|dt)_/, "").replace(/_/g, " "),
    };
  }
  return {
    id: `kpi_${idSuffix}`,
    label: "New KPI",
    expr: `sum(${firstNum})`,
    format: "currency",
  };
}

/**
 * Scan YAML text and locate the end line of every list section where an inline `+` button
 * should appear.
 *
 * Returns an array of:
 *   { section, headerLine, endLine, itemIndent, isEmptyArray, lineText }
 */
export function findAddableSections(text, target = null) {
  if (!text || typeof text !== "string" || !target || target.mode === "flow") return [];
  const lines = text.split("\n");
  const results = [];

  // Component mode where the entire editor is a root-level YAML list (e.g. KPIs or Presets)
  if (target.mode === "component" && (target.section === "kpis" || target.section === "presets")) {
    let lastContentLine = -1;
    let itemIndent = 0;
    for (let i = 0; i < lines.length; i++) {
      const code = lines[i].slice(0, findCommentStart(lines[i]));
      if (!code.trim()) continue;
      if (lastContentLine === -1 && /^\s*-\s+/.test(code)) {
        itemIndent = getIndent(code);
      }
      lastContentLine = i;
    }
    if (lastContentLine >= 0) {
      results.push({
        section: target.section,
        headerLine: 0,
        endLine: lastContentLine,
        itemIndent,
        isEmptyArray: lines[lastContentLine].trim() === "[]",
        lineText: lines[lastContentLine],
      });
    }
    return results;
  }

  // Helper to scan a keyed list section starting at `headerIdx` with indent `headerIndent`
  const collectKeyedSection = (sectionName, headerIdx, headerIndent) => {
    const headerCode = lines[headerIdx].slice(0, findCommentStart(lines[headerIdx]));
    const afterColon = headerCode.slice(headerCode.indexOf(":") + 1).trim();
    if (afterColon === "[]") {
      results.push({
        section: sectionName,
        headerLine: headerIdx,
        endLine: headerIdx,
        itemIndent: headerIndent + 2,
        isEmptyArray: true,
        lineText: lines[headerIdx],
      });
      return;
    }

    let lastContentLine = headerIdx;
    let detectedItemIndent = null;

    for (let j = headerIdx + 1; j < lines.length; j++) {
      const code = lines[j].slice(0, findCommentStart(lines[j]));
      if (!code.trim()) continue;
      const ind = getIndent(code);
      const isListDash = /^\s*-\s*/.test(code);

      if (ind < headerIndent) break;
      if (ind === headerIndent && !isListDash) break;

      if (detectedItemIndent === null && isListDash) {
        detectedItemIndent = ind;
      }
      lastContentLine = j;
    }

    results.push({
      section: sectionName,
      headerLine: headerIdx,
      endLine: lastContentLine,
      itemIndent: detectedItemIndent !== null ? detectedItemIndent : headerIndent + 2,
      isEmptyArray: false,
      lineText: lines[lastContentLine],
    });
  };

  if (target.mode === "component" && target.section === "records_table") {
    for (let i = 0; i < lines.length; i++) {
      const code = lines[i].slice(0, findCommentStart(lines[i]));
      if (/^columns\s*:/.test(code)) {
        collectKeyedSection("columns", i, 0);
        break;
      }
    }
    return results;
  }

  if (target.mode !== "dashboard") return [];

  let inRecordsTable = false;
  for (let i = 0; i < lines.length; i++) {
    const code = lines[i].slice(0, findCommentStart(lines[i]));
    if (!code.trim()) continue;
    const ind = getIndent(code);

    if (ind === 0) {
      const m = code.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:/);
      if (m) {
        const key = m[1];
        inRecordsTable = key === "records_table";
        if (ADDABLE_TOP_SECTIONS.has(key)) {
          collectKeyedSection(key, i, 0);
        }
      }
    } else if (inRecordsTable) {
      const m = code.match(/^(\s+)columns\s*:/);
      if (m) {
        collectKeyedSection("columns", i, m[1].length);
      }
    }
  }

  return results;
}

/**
 * Insert a new templated item inline at the end of `sectionEntry` in the YAML text.
 */
export function insertSectionItem(text, sectionEntry, schemaFields = [], customTemplate = null) {
  const lines = text.split("\n");
  const template = customTemplate || buildSectionTemplate(sectionEntry.section, schemaFields);
  const rawYaml = dumpYaml([template]).trimEnd();
  const pad = " ".repeat(Math.max(0, sectionEntry.itemIndent));
  const indentedLines = rawYaml.split("\n").map((l) => pad + l);

  let insertedStartLine;
  if (sectionEntry.isEmptyArray) {
    const line = lines[sectionEntry.endLine];
    if (line.trim() === "[]") {
      lines.splice(sectionEntry.endLine, 1, ...indentedLines);
      insertedStartLine = sectionEntry.endLine;
    } else {
      lines[sectionEntry.endLine] = line.replace(/\[\s*\]/, "").trimEnd();
      lines.splice(sectionEntry.endLine + 1, 0, ...indentedLines);
      insertedStartLine = sectionEntry.endLine + 1;
    }
  } else {
    lines.splice(sectionEntry.endLine + 1, 0, ...indentedLines);
    insertedStartLine = sectionEntry.endLine + 1;
  }

  const nextText = lines.join("\n");
  let selectionStart = 0;
  for (let i = 0; i < insertedStartLine; i++) {
    selectionStart += lines[i].length + 1;
  }
  const insertedText = indentedLines.join("\n");
  const selectionEnd = selectionStart + insertedText.length;

  return {
    nextText,
    selectionStart,
    selectionEnd,
    insertedStartLine,
  };
}
