import { parseYamlText } from "./discovery.js";
import { Validator } from "../vendor/cm6-yaml.mjs";

const schemaCache = {
  dashboard: null,
  flow: null,
  loading: null,
};

const validatorCache = new WeakMap();

function getValidator(schema) {
  let v = validatorCache.get(schema);
  if (!v) {
    v = new Validator(schema, "7", false);
    validatorCache.set(schema, v);
  }
  return v;
}

/**
 * Fetches and caches the canonical Draft-07 JSON Schemas served from /schemas/.
 */
export async function loadYamlSchemas() {
  if (schemaCache.dashboard && schemaCache.flow) {
    return { dashboard: schemaCache.dashboard, flow: schemaCache.flow };
  }
  if (!schemaCache.loading) {
    schemaCache.loading = Promise.all([
      fetch("/schemas/dashboard.schema.json", { cache: "no-cache" }).then((r) => (r.ok ? r.json() : null)),
      fetch("/schemas/flow.schema.json", { cache: "no-cache" }).then((r) => (r.ok ? r.json() : null)),
    ])
      .then(([dashboard, flow]) => {
        schemaCache.dashboard = dashboard;
        schemaCache.flow = flow;
        return { dashboard, flow };
      })
      .catch(() => ({ dashboard: schemaCache.dashboard, flow: schemaCache.flow }));
  }
  return schemaCache.loading;
}

/**
 * Converts a JSON Pointer (e.g. "#/charts/0/metrics/1/format" or "/currency") into decoded path segments.
 */
export function parseJsonPointer(pointer) {
  if (!pointer) return [];
  const cleaned = String(pointer).replace(/^#/, "");
  if (!cleaned || cleaned === "/") return [];
  return cleaned
    .replace(/^\//, "")
    .split("/")
    .map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
}

function lineOffsets(text) {
  const lines = text.split("\n");
  const starts = [];
  let pos = 0;
  for (const line of lines) {
    starts.push(pos);
    pos += line.length + 1;
  }
  return { lines, starts };
}

function lineRange(lines, starts, lineIdx) {
  const idx = Math.max(0, Math.min(lines.length - 1, lineIdx));
  const line = lines[idx] || "";
  const leading = line.search(/\S/);
  const from = starts[idx] + (leading >= 0 ? leading : 0);
  const to = Math.max(from, starts[idx] + line.trimEnd().length);
  return { line: idx, from, to };
}

/**
 * Locates the character range (from..to) and 0-based line index in a YAML document
 * for a sequence of JSON Pointer segments (e.g. ["charts", "0", "facet", "type"]).
 */
export function locateYamlPointer(text, segments) {
  const { lines, starts } = lineOffsets(text);
  if (!segments || segments.length === 0) {
    return lineRange(lines, starts, 0);
  }

  let curLine = 0;
  let searchEnd = lines.length;
  let containerIndent = -1;

  for (let sIdx = 0; sIdx < segments.length; sIdx++) {
    const seg = segments[sIdx];
    const isArrayIndex = /^\d+$/.test(seg);
    const targetIdx = isArrayIndex ? parseInt(seg, 10) : -1;

    if (isArrayIndex) {
      let itemIndent = -1;
      let count = -1;
      let foundStart = -1;
      let foundEnd = searchEnd;
      const startIdx = (sIdx > 0 && !lines[curLine].trim().startsWith("-")) ? curLine + 1 : curLine;

      for (let i = startIdx; i < searchEnd; i++) {
        const raw = lines[i];
        const trimmed = raw.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const indent = raw.search(/\S/);
        if (containerIndent >= 0 && indent < containerIndent && !(trimmed.startsWith("- ") && indent === containerIndent - 1)) {
          break;
        }

        if (trimmed.startsWith("- ") || trimmed === "-") {
          if (itemIndent < 0) itemIndent = indent;
          if (indent === itemIndent) {
            count++;
            if (count === targetIdx) {
              foundStart = i;
            } else if (foundStart >= 0) {
              foundEnd = i;
              break;
            }
          }
        }
      }

      if (foundStart < 0) break;
      curLine = foundStart;
      searchEnd = foundEnd;
      containerIndent = itemIndent + 1;

      // If this item is an inline flow object like `- { id: k1, format: nope }` and there is a next key segment,
      // check for the key directly on this same line!
      const itemText = lines[curLine];
      if (itemText.includes("{") && sIdx + 1 < segments.length) {
        const nextKey = segments[sIdx + 1];
        const keyRe = new RegExp(`(?:^|[{,\\s])(["']?${escapeRegExp(nextKey)}["']?)\\s*:`);
        const m = keyRe.exec(itemText);
        if (m) {
          const keyStart = m.index + m[0].indexOf(m[1]);
          // Highlight from key to next comma or closing brace
          const rest = itemText.slice(keyStart);
          const stopIdx = rest.search(/[,}]/);
          const spanLen = stopIdx > 0 ? stopIdx : rest.trimEnd().length;
          return {
            line: curLine,
            from: starts[curLine] + keyStart,
            to: starts[curLine] + keyStart + Math.max(1, spanLen),
          };
        }
      }
      continue;
    }

    // Object property lookup
    const keyRe = new RegExp(`^(\\s*)(?:-\\s+)?(["']?${escapeRegExp(seg)}["']?)\\s*:`);
    let foundLine = -1;
    let foundIndent = -1;

    for (let i = curLine; i < searchEnd; i++) {
      const raw = lines[i];
      const trimmed = raw.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const indent = raw.search(/\S/);
      if (i > curLine && containerIndent >= 0 && indent < containerIndent) break;

      const m = keyRe.exec(raw);
      if (m) {
        const keyIndent = m[0].includes("-") ? m[1].length + 2 : m[1].length;
        // Prefer matches at or inside the current scope
        if (foundLine < 0 || keyIndent < foundIndent) {
          foundLine = i;
          foundIndent = keyIndent;
          if (containerIndent < 0 || keyIndent <= containerIndent + 2) break;
        }
      } else if (raw.includes("{") && i === curLine) {
        const inlineRe = new RegExp(`(?:^|[{,\\s])(["']?${escapeRegExp(seg)}["']?)\\s*:`);
        const im = inlineRe.exec(raw);
        if (im) {
          const keyStart = im.index + im[0].indexOf(im[1]);
          const rest = raw.slice(keyStart);
          const stopIdx = rest.search(/[,}]/);
          const spanLen = stopIdx > 0 ? stopIdx : rest.trimEnd().length;
          return {
            line: i,
            from: starts[i] + keyStart,
            to: starts[i] + keyStart + Math.max(1, spanLen),
          };
        }
      }
    }

    if (foundLine < 0) break;

    // Narrow searchEnd to the extent of this key's indented block
    let blockEnd = searchEnd;
    for (let j = foundLine + 1; j < searchEnd; j++) {
      const raw = lines[j];
      const trimmed = raw.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const indent = raw.search(/\S/);
      if (indent <= foundIndent && !(trimmed.startsWith("- ") && indent === foundIndent)) {
        blockEnd = j;
        break;
      }
    }

    curLine = foundLine;
    searchEnd = blockEnd;
    containerIndent = foundIndent + 1;
  }

  return lineRange(lines, starts, curLine);
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const CONTAINER_KEYWORDS = new Set([
  "properties",
  "items",
  "additionalItems",
  "if",
  "then",
  "else",
  "$ref",
  "allOf",
]);

function simplifySchemaErrors(rawErrors, stripPrefix = []) {
  if (!Array.isArray(rawErrors) || rawErrors.length === 0) return [];

  // Keep leaf errors; drop wrapper keywords like "properties"/"items"/"$ref"/"else"
  // and drop generic "anyOf"/"oneOf" when a more specific child error exists at the same or deeper path.
  const mapped = rawErrors.map((e) => {
    const segs = parseJsonPointer(e.instanceLocation);
    let stripped = segs;
    if (stripPrefix.length > 0 && stripPrefix.every((p, idx) => segs[idx] === p)) {
      stripped = segs.slice(stripPrefix.length);
    }
    return {
      keyword: e.keyword,
      segments: stripped,
      path: stripped.length > 0 ? `/${stripped.join("/")}` : "/",
      message: e.error || `Schema violation (${e.keyword})`,
    };
  });

  const nonContainer = mapped.filter((e) => !CONTAINER_KEYWORDS.has(e.keyword));
  const specific = nonContainer.filter((e) => {
    if (e.keyword !== "anyOf" && e.keyword !== "oneOf") return true;
    const hasChild = nonContainer.some(
      (other) => other !== e && other.keyword !== "anyOf" && other.keyword !== "oneOf" &&
        (other.path === e.path || other.path.startsWith(e.path === "/" ? "/" : `${e.path}/`))
    );
    return !hasChild;
  });

  // Deduplicate identical (path, message) pairs
  const seen = new Set();
  const out = [];
  for (const item of specific) {
    const sig = `${item.path}::${item.message}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    out.push(item);
  }
  return out;
}

function collectDuplicateIdDiagnostics(text, items, sectionName, prefixSegments = []) {
  if (!Array.isArray(items)) return [];
  const seen = new Set();
  const diags = [];
  items.forEach((item, idx) => {
    if (!item || typeof item !== "object" || item.type === "newline") return;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id) return;
    if (seen.has(id)) {
      const segs = [...prefixSegments, String(idx), "id"];
      const loc = locateYamlPointer(text, segs);
      diags.push({
        from: loc.from,
        to: loc.to,
        line: loc.line,
        severity: "error",
        path: `/${segs.join("/")}`,
        message: `Duplicate ${sectionName} id '${id}'.`,
      });
    } else {
      seen.add(id);
    }
  });
  return diags;
}

/**
 * Validates YAML text for the given editor target against the shared Draft-07 JSON Schemas
 * and returns CodeMirror-compatible diagnostics:
 *   [{ from, to, line, severity: "error" | "warning", message, path }]
 */
export function validateYamlDocument(text, target, schemas) {
  if (!target || target.mode === "solr_query") return [];
  const raw = String(text ?? "");
  if (!raw.trim()) {
    return [{ from: 0, to: 0, line: 0, severity: "error", message: "YAML document is empty.", path: "/" }];
  }

  let parsed;
  try {
    parsed = parseYamlText(raw);
  } catch (e) {
    const { lines, starts } = lineOffsets(raw);
    const markLine = typeof e?.mark?.line === "number" ? e.mark.line : 0;
    const loc = lineRange(lines, starts, markLine);
    return [{
      from: loc.from,
      to: loc.to,
      line: loc.line,
      severity: "error",
      path: "/",
      message: e?.reason || e?.message || "Invalid YAML syntax",
    }];
  }

  if (parsed === null || parsed === undefined) {
    return [{ from: 0, to: 0, line: 0, severity: "error", message: "YAML document is empty.", path: "/" }];
  }

  const diagnostics = [];

  if (target.mode === "flow") {
    if (typeof parsed !== "object" || Array.isArray(parsed)) {
      return [{ from: 0, to: raw.length, line: 0, severity: "error", path: "/", message: "Flow configuration must be a YAML object." }];
    }
    if (schemas?.flow) {
      const res = getValidator(schemas.flow).validate(parsed);
      if (!res.valid) {
        const simplified = simplifySchemaErrors(res.errors);
        for (const err of simplified) {
          const loc = locateYamlPointer(raw, err.segments);
          diagnostics.push({
            from: loc.from,
            to: loc.to,
            line: loc.line,
            severity: "error",
            path: err.path,
            message: err.message,
          });
        }
      }
    }
    // Semantic check: stream.enabled + swap/replace_fact
    if (parsed.stream?.enabled === true && (parsed.mode === "swap" || parsed.mode === "replace_fact")) {
      const loc = locateYamlPointer(raw, ["mode"]);
      diagnostics.push({
        from: loc.from,
        to: loc.to,
        line: loc.line,
        severity: "error",
        path: "/mode",
        message: `Cannot combine 'stream.enabled: true' with 'mode: ${parsed.mode}'. Use 'mode: upsert' for streaming.`,
      });
    }
    return diagnostics;
  }

  // Dashboard or component mode
  if (!schemas?.dashboard) return [];

  let wrapped = parsed;
  let stripPrefix = [];

  if (target.mode === "dashboard") {
    if (typeof parsed !== "object" || Array.isArray(parsed)) {
      return [{ from: 0, to: raw.length, line: 0, severity: "error", path: "/", message: "Dashboard must be a YAML object." }];
    }
  } else if (target.mode === "component") {
    const sec = target.section;
    if (sec === "kpis" || sec === "presets") {
      if (!Array.isArray(parsed)) {
        return [{ from: 0, to: raw.length, line: 0, severity: "error", path: "/", message: `Section '${sec}' must be a YAML list.` }];
      }
      wrapped = { id: "_preview", title: "_preview", [sec]: parsed };
      stripPrefix = [sec];
    } else if (sec === "records_table") {
      if (typeof parsed !== "object" || Array.isArray(parsed)) {
        return [{ from: 0, to: raw.length, line: 0, severity: "error", path: "/", message: "records_table must be a YAML object." }];
      }
      wrapped = { id: "_preview", title: "_preview", records_table: parsed };
      stripPrefix = ["records_table"];
    } else if (sec === "facets" || sec === "charts" || sec === "pivots") {
      if (typeof parsed !== "object" || Array.isArray(parsed)) {
        return [{ from: 0, to: raw.length, line: 0, severity: "error", path: "/", message: `Component '${sec}' entry must be a YAML object.` }];
      }
      wrapped = { id: "_preview", title: "_preview", [sec]: [parsed] };
      stripPrefix = [sec, "0"];
    }
  }

  const res = getValidator(schemas.dashboard).validate(wrapped);
  if (!res.valid) {
    const simplified = simplifySchemaErrors(res.errors, stripPrefix);
    for (const err of simplified) {
      const loc = locateYamlPointer(raw, err.segments);
      diagnostics.push({
        from: loc.from,
        to: loc.to,
        line: loc.line,
        severity: "error",
        path: err.path,
        message: err.message,
      });
    }
  }

  // Semantic checks matching ProjectValidator.kt
  if (target.mode === "dashboard") {
    diagnostics.push(...collectDuplicateIdDiagnostics(raw, parsed.kpis, "KPI", ["kpis"]));
    diagnostics.push(...collectDuplicateIdDiagnostics(raw, parsed.charts, "chart", ["charts"]));
    diagnostics.push(...collectDuplicateIdDiagnostics(raw, parsed.pivots, "pivot", ["pivots"]));
    const sortField = String(parsed.records_table?.default_sort || "").trim().split(/\s+/)[0];
    if (sortField === "_text_" || sortField.startsWith("txt_")) {
      const loc = locateYamlPointer(raw, ["records_table", "default_sort"]);
      diagnostics.push({
        from: loc.from,
        to: loc.to,
        line: loc.line,
        severity: "warning",
        path: "/records_table/default_sort",
        message: `Solr cannot sort on tokenized text field '${sortField}'.`,
      });
    }
  } else if (target.mode === "component" && target.section === "kpis") {
    diagnostics.push(...collectDuplicateIdDiagnostics(raw, parsed, "KPI", []));
  } else if (target.mode === "component" && target.section === "records_table") {
    const sortField = String(parsed.default_sort || "").trim().split(/\s+/)[0];
    if (sortField === "_text_" || sortField.startsWith("txt_")) {
      const loc = locateYamlPointer(raw, ["default_sort"]);
      diagnostics.push({
        from: loc.from,
        to: loc.to,
        line: loc.line,
        severity: "warning",
        path: "/default_sort",
        message: `Solr cannot sort on tokenized text field '${sortField}'.`,
      });
    }
  }

  return diagnostics;
}
