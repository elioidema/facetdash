import { parseYamlText } from "./discovery.js";

const schemaCache = {
  dashboard: null,
  flow: null,
  loading: null,
};

let cachedValidatorCtor = null;
const validatorCache = new WeakMap();
const hierarchiesSchemaCache = new WeakMap();

async function resolveValidatorCtor() {
  if (!cachedValidatorCtor) {
    const mod = await import("../vendor/cm6-yaml.mjs");
    cachedValidatorCtor = mod.Validator;
  }
  return cachedValidatorCtor;
}

export function setValidatorConstructor(ValidatorCtor) {
  cachedValidatorCtor = ValidatorCtor;
}

function getValidator(schema, ValidatorCtor = cachedValidatorCtor) {
  if (!ValidatorCtor) return null;
  let v = validatorCache.get(schema);
  if (!v) {
    v = new ValidatorCtor(schema, "7", false);
    validatorCache.set(schema, v);
  }
  return v;
}

function getHierarchiesSchema(flowSchema) {
  if (!flowSchema) return null;
  let hs = hierarchiesSchemaCache.get(flowSchema);
  if (!hs) {
    hs = {
      $schema: "http://json-schema.org/draft-07/schema#",
      $id: "https://facetda.sh/schemas/hierarchies.schema.json",
      type: "object",
      required: ["hierarchies"],
      additionalProperties: false,
      definitions: JSON.parse(JSON.stringify(flowSchema.definitions || {})),
      properties: {
        hierarchies: {
          type: "object",
          additionalProperties: { $ref: "#/definitions/hierarchyDef" },
        },
      },
    };
    hierarchiesSchemaCache.set(flowSchema, hs);
  }
  return hs;
}

/**
 * Fetches and caches the canonical Draft-07 JSON Schemas served from /schemas/,
 * and ensures the vendored JSON Schema Validator class is loaded.
 * Resets the in-flight promise on network/HTTP failure so later drawer opens can retry.
 */
export async function loadYamlSchemas() {
  await resolveValidatorCtor();
  if (schemaCache.dashboard && schemaCache.flow) {
    return { dashboard: schemaCache.dashboard, flow: schemaCache.flow };
  }
  if (!schemaCache.loading) {
    schemaCache.loading = Promise.all([
      fetch("/schemas/dashboard.schema.json", { cache: "no-cache" }).then((r) => (r.ok ? r.json() : null)),
      fetch("/schemas/flow.schema.json", { cache: "no-cache" }).then((r) => (r.ok ? r.json() : null)),
    ])
      .then(([dashboard, flow]) => {
        if (dashboard) schemaCache.dashboard = dashboard;
        if (flow) schemaCache.flow = flow;
        if (!dashboard || !flow) schemaCache.loading = null;
        return { dashboard: schemaCache.dashboard, flow: schemaCache.flow };
      })
      .catch(() => {
        schemaCache.loading = null;
        return { dashboard: schemaCache.dashboard, flow: schemaCache.flow };
      });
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

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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

      const itemText = lines[curLine];
      if (itemText.includes("{") && sIdx + 1 < segments.length) {
        const nextKey = segments[sIdx + 1];
        const keyRe = new RegExp(`(?:^|[{,\\s])(["']?${escapeRegExp(nextKey)}["']?)\\s*:`);
        const m = keyRe.exec(itemText);
        if (m) {
          const keyStart = m.index + m[0].indexOf(m[1]);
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

const CONTAINER_KEYWORDS = new Set([
  "properties",
  "items",
  "additionalItems",
  "if",
  "then",
  "else",
  "$ref",
  "allOf",
  "false",
]);

const PROP_NAME_RE = /^Property "([^"]+)" does not match/;

/**
 * Simplifies raw @cfworker/json-schema errors BEFORE stripping component prefixes:
 *   1. Deduplicates @cfworker/json-schema's cascading `additionalProperties` + `false`
 *      duplicates whenever a known property already failed `properties`.
 *   2. Relocates genuine unknown properties from parent path to `[...parent, prop]`
 *      with a crisp `Unknown property "<prop>".` message.
 *   3. Suppresses root `oneOf` source-branch noise when requested (flow mode handles it cleanly).
 *   4. Strips `stripPrefix` only after all cascade filtering is complete.
 */
function simplifySchemaErrors(rawErrors, { stripPrefix = [], suppressRootOneOf = false } = {}) {
  if (!Array.isArray(rawErrors) || rawErrors.length === 0) return [];

  // Track every (parentPath, propName) that failed as a KNOWN property under `properties`.
  const failedKnownProps = new Set();
  for (const e of rawErrors) {
    if (e.keyword === "properties") {
      const m = PROP_NAME_RE.exec(e.error || "");
      if (m) failedKnownProps.add(`${e.instanceLocation}::${m[1]}`);
    }
  }

  const normalized = [];
  for (const e of rawErrors) {
    const kwLoc = String(e.keywordLocation || "");
    if (suppressRootOneOf && (kwLoc === "#/oneOf" || kwLoc.startsWith("#/oneOf/"))) {
      continue;
    }
    if (CONTAINER_KEYWORDS.has(e.keyword)) continue;

    let rawSegs = parseJsonPointer(e.instanceLocation);
    let message = e.error || `Schema violation (${e.keyword})`;

    if (e.keyword === "additionalProperties") {
      const m = PROP_NAME_RE.exec(e.error || "");
      if (m) {
        const propName = m[1];
        if (failedKnownProps.has(`${e.instanceLocation}::${propName}`)) {
          // Pure @cfworker/json-schema cascade for a known property that already has its own leaf error
          continue;
        }
        rawSegs = [...rawSegs, propName];
        message = `Unknown property "${propName}".`;
      }
    }

    normalized.push({
      keyword: e.keyword,
      rawSegments: rawSegs,
      rawPath: rawSegs.length > 0 ? `/${rawSegs.join("/")}` : "/",
      message,
    });
  }

  // Drop generic container errors (anyOf/oneOf, or additionalProperties on dynamic maps)
  // when a more specific child error exists at or beneath the same raw path.
  const specific = normalized.filter((e) => {
    if (e.keyword === "additionalProperties") {
      const hasDeeper = normalized.some(
        (other) => other !== e && other.rawPath.startsWith(`${e.rawPath}/`)
      );
      return !hasDeeper;
    }
    if (e.keyword !== "anyOf" && e.keyword !== "oneOf") return true;
    const hasChild = normalized.some(
      (other) =>
        other !== e &&
        other.keyword !== "anyOf" &&
        other.keyword !== "oneOf" &&
        (other.rawPath === e.rawPath || other.rawPath.startsWith(e.rawPath === "/" ? "/" : `${e.rawPath}/`))
    );
    return !hasChild;
  });

  // Finally strip component wrapper prefix & deduplicate
  const seen = new Set();
  const out = [];
  for (const item of specific) {
    let segs = item.rawSegments;
    if (stripPrefix.length > 0) {
      if (stripPrefix.every((p, idx) => segs[idx] === p)) {
        segs = segs.slice(stripPrefix.length);
      } else {
        // Ignore wrapper-level artifacts outside the edited component
        continue;
      }
    }
    const path = segs.length > 0 ? `/${segs.join("/")}` : "/";
    const sig = `${path}::${item.message}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    out.push({ segments: segs, path, message: item.message });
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

export function isHierarchiesFileName(fileName) {
  return /^hierarchies\.ya?ml$/i.test(String(fileName || "").trim());
}

/**
 * Validates YAML text for the given editor target against the shared Draft-07 JSON Schemas
 * and returns CodeMirror-compatible diagnostics:
 *   [{ from, to, line, severity: "error" | "warning", message, path }]
 */
export function validateYamlDocument(text, target, schemas, ValidatorCtor = cachedValidatorCtor) {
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

    if (isHierarchiesFileName(target.fileName)) {
      const hSchema = getHierarchiesSchema(schemas?.flow);
      const validator = hSchema ? getValidator(hSchema, ValidatorCtor) : null;
      if (validator) {
        const res = validator.validate(parsed);
        if (!res.valid) {
          for (const err of simplifySchemaErrors(res.errors)) {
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
      return diagnostics;
    }

    const sourceKeysPresent = ["csv", "jsonl", "jdbc", "command"].filter((k) => parsed[k] != null).length;
    if (sourceKeysPresent !== 1) {
      const loc = locateYamlPointer(raw, []);
      diagnostics.push({
        from: loc.from,
        to: loc.to,
        line: loc.line,
        severity: "error",
        path: "/",
        message: "Must specify exactly one source block: 'csv:', 'jsonl:', 'jdbc:', or 'command:'.",
      });
    }

    const validator = schemas?.flow ? getValidator(schemas.flow, ValidatorCtor) : null;
    if (validator) {
      const res = validator.validate(parsed);
      if (!res.valid) {
        const simplified = simplifySchemaErrors(res.errors, { suppressRootOneOf: true });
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
  const validator = schemas?.dashboard ? getValidator(schemas.dashboard, ValidatorCtor) : null;
  if (!validator) return [];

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

  const res = validator.validate(wrapped);
  if (!res.valid) {
    const simplified = simplifySchemaErrors(res.errors, { stripPrefix });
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
