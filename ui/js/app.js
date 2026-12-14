import { html, render, useState, useEffect, useCallback, useMemo, useRef } from "../vendor/htm-preact.mjs";
import {
  listProjects,
  listDashboards,
  loadDashboard,
  loadEngineConfig,
  listFlowFiles,
  loadFlowYaml,
  listSchemaFields,
  discoverFactFieldMap,
} from "./discovery.js";
import { readUrlState, writeUrlState, shouldLoadDashboard, resolveDashboardSelection } from "./state.js";
import {
  createInitialState,
  compileSolrQuery,
  compileTypeaheadQuery,
  buildCsvExportParams,
  parseSolrResponse,
  describeFilterScope,
  normalizeHierPaths,
  toggleHierPath,
  isHierDescendantSelected,
  resolveSearchFields,
  addSolrDateGap,
  isFacetMetricSortable,
  isColumnSortable,
  parseCustomRange,
} from "./solr-compiler.js";
import { formatValue, getFormatOptions } from "./metrics.js";
import {
  SUPPORTED_LANGUAGES,
  readStoredLanguage,
  writeStoredLanguage,
  resolveLanguage,
  createTranslator,
  localizeText,
} from "./i18n/index.js";
import { ChartCard } from "./components/ChartCard.js";
import { PivotCard } from "./components/PivotCard.js";
import { YamlEditorDrawer } from "./components/YamlEditorDrawer.js";
import { PencilIcon, SortDescIcon, ClearIcon } from "./components/Icons.js";

function getFieldLabel(dashboard, field) {
  if (!field) return "";
  const facet = (dashboard?.facets || []).find((f) => f.field === field);
  if (facet?.label) return facet.label;
  const col = (dashboard?.records_table?.columns || []).find((c) => c.field === field);
  if (col?.label) return col.label;
  for (const pv of dashboard?.pivots || []) {
    if (pv.rows?.field === field && pv.rows?.label) return pv.rows.label;
    if (pv.cols?.field === field && pv.cols?.label) return pv.cols.label;
  }
  return String(field)
    .replace(/^(dim|hier|num|int|dt|txt|bool)_/i, "")
    .replace(/_/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function formatDashboardName(fileName) {
  if (!fileName) return "";
  return String(fileName)
    .replace(/\.(ya?ml|json)$/i, "")
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function formatRangeChipLabel(dashboard, field, range, formatOpts, t) {
  if (range?.label) return range.label;
  const fDef = (dashboard?.facets || []).find((f) => f.field === field);
  const start = range?.start;
  const end = range?.end;
  if (fDef?.type === "date_range" || field.startsWith("dt_")) {
    const s = start && start !== "*" ? String(start).slice(0, 10) : "…";
    const e = end && end !== "*" ? String(end).slice(0, 10) : "…";
    return t ? t("facet.rangeTo", { start: s, end: e }) : `${s} to ${e}`;
  }
  const isPlainNum = fDef?.format === "number" || fDef?.format === "integer";
  const sym = isPlainNum ? "" : (formatOpts?.currencySymbol || "$");
  const s = start !== undefined && start !== null && start !== "" && start !== "*" ? `${sym}${start}` : `${sym}0`;
  const e = end !== undefined && end !== null && end !== "" && end !== "*" ? `${sym}${end}` : "∞";
  return `${s} – ${e}`;
}

function formatInspectorValue(dashboard, field, value, formatOpts) {
  if (value === null || value === undefined) return "—";
  if (field.startsWith("hier_")) {
    const arr = Array.isArray(value) ? value : [value];
    const parsed = arr
      .map((s) => String(s))
      .map((s) => {
        const idx = s.indexOf("/");
        const depth = idx > 0 ? parseInt(s.slice(0, idx), 10) : -1;
        return { depth: Number.isNaN(depth) ? -1 : depth, path: idx > 0 ? s.slice(idx + 1) : s };
      })
      .sort((a, b) => b.depth - a.depth);
    if (parsed.length > 0 && parsed[0].depth >= 0) {
      return parsed[0].path.replace(/\//g, " › ");
    }
  }
  const col = (dashboard?.records_table?.columns || []).find((c) => c.field === field);
  if (col?.format) {
    return formatValue(value, col.format === "currency" ? "currency_full" : col.format, formatOpts);
  }
  if (field.startsWith("dt_") && !Array.isArray(value)) {
    return formatValue(value, "date", formatOpts);
  }
  return Array.isArray(value) ? value.join(", ") : String(value);
}

function formatSortLabel(dashboard, sortStr, t) {
  if (!sortStr) return "";
  const parts = String(sortStr).trim().split(/\s+/);
  const field = parts[0];
  const dir = (parts[1] || "").toLowerCase();
  if (field === "score") {
    const rel = t ? t("table.relevance") : "Relevance";
    return dir ? `${rel} ${dir}` : rel;
  }
  const label = getFieldLabel(dashboard, field);
  return dir ? `${label} ${dir}` : label;
}

function App() {
  const initialUrl = useRef(readUrlState());
  const pendingUrlNav = useRef(initialUrl.current.nav);
  const initialYamlParam = useRef(new URLSearchParams(window.location.search).get("yaml"));

  const [engineConfig, setEngineConfig] = useState({});
  const [userLang, setUserLang] = useState(() => readStoredLanguage());
  const [projects, setProjects] = useState([]);
  const [project, setProject] = useState("");
  const [dashboards, setDashboards] = useState([]);
  const [dashFile, setDashFile] = useState("");
  const [dashboard, setDashboard] = useState(null);
  const [savedDashboard, setSavedDashboard] = useState(null);
  const [isDirty, setIsDirty] = useState(false);
  const [flowYamlText, setFlowYamlText] = useState("");
  const [flowError, setFlowError] = useState(null);
  const [schemaFields, setSchemaFields] = useState([]);
  const [editorTarget, setEditorTarget] = useState(null);
  const [navState, setNavState] = useState(null);
  const [customRanges, setCustomRanges] = useState({});
  const [activePresetId, setActivePresetId] = useState(null);
  const [presetFormOpen, setPresetFormOpen] = useState(false);
  const [presetNameDraft, setPresetNameDraft] = useState("");
  const [presetNotice, setPresetNotice] = useState("");
  const [showToolsMenu, setShowToolsMenu] = useState(false);
  const [searchDraft, setSearchDraft] = useState("");
  const [facetSearchDraft, setFacetSearchDraft] = useState({});
  const [result, setResult] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [roundTripMs, setRoundTripMs] = useState(0);
  const [lastPayload, setLastPayload] = useState(null);
  const [selectedDoc, setSelectedDoc] = useState(null);
  const [suggestions, setSuggestions] = useState(null);
  const [exporting, setExporting] = useState(false);
  const debounceTimers = useRef({});
  const taTimer = useRef(null);
  const taAbortRef = useRef(null);
  const toolsMenuRef = useRef(null);
  const presetInputRef = useRef(null);
  const presetNoticeTimer = useRef(null);
  const [flowFiles, setFlowFiles] = useState(["flow.yaml"]);
  const [factMap, setFactMap] = useState(null);
  const schemaFieldsRef = useRef([]);
  schemaFieldsRef.current = schemaFields;
  const factMapRef = useRef(null);
  factMapRef.current = factMap;

  // 1. Load engine defaults & discover projects from Solr cores on startup (honoring ?p= from URL)
  useEffect(() => {
    loadEngineConfig().then(setEngineConfig);
    listProjects()
      .then((list) => {
        setProjects(list);
        const requested = initialUrl.current.project;
        const match = list.find((p) => p.name === requested);
        if (match) setProject(match.name);
        else if (list.length > 0) setProject(list[0].name);
      })
      .catch((e) => setError(e.message));
  }, []);

  const cancelTypeahead = useCallback(() => {
    clearTimeout(taTimer.current);
    if (taAbortRef.current) {
      taAbortRef.current.abort();
      taAbortRef.current = null;
    }
    setSuggestions(null);
  }, []);

  const selectProject = useCallback((nextProject) => {
    cancelTypeahead();
    setProject(nextProject);
    setDashboards([]);
    setDashFile("");
    setDashboard(null);
    setSavedDashboard(null);
    setIsDirty(false);
    setNavState(null);
    setResult(null);
    setFactMap(null);
    setFlowFiles(["flow.yaml"]);
    setEditorTarget(null);
  }, [cancelTypeahead]);

  // 2. Discover dashboards, flow YAML files, indexed schema fields, and multi-fact field map
  useEffect(() => {
    if (!project) return;
    let cancelled = false;
    setError(null);
    setFlowError(null);
    if (engineConfig?.expose_flow_yaml === true) {
      listFlowFiles(project)
        .then((files) => {
          if (cancelled) return;
          setFlowFiles(files);
          const primaryFlow = files.includes("flow.yaml") ? "flow.yaml" : files[0];
          return loadFlowYaml(project, primaryFlow).then((txt) => {
            if (!cancelled) setFlowYamlText(txt);
          });
        })
        .catch((e) => {
          if (!cancelled) {
            setFlowYamlText("");
            setFlowError(e.message);
          }
        });
    } else {
      setFlowFiles([]);
      setFlowYamlText("");
    }
    listSchemaFields(project)
      .then((fields) => {
        if (cancelled) return;
        setSchemaFields(fields);
        return discoverFactFieldMap(project, fields).then((fm) => {
          if (!cancelled) setFactMap(fm);
        });
      })
      .catch(() => {
        if (!cancelled) {
          setSchemaFields([]);
          setFactMap(null);
        }
      });

    listDashboards(project)
      .then((files) => {
        if (cancelled) return;
        setDashboards(files);
        const { dashFile: nextFile, consumedRequested } = resolveDashboardSelection(files, initialUrl.current.dashFile);
        if (consumedRequested) initialUrl.current.dashFile = "";
        setDashFile(nextFile);
      })
      .catch((e) => { if (!cancelled) setError(e.message); });

    return () => { cancelled = true; };
  }, [project, engineConfig?.expose_flow_yaml]);

  // 3. Load dashboard YAML/JSON when selected
  useEffect(() => {
    if (!shouldLoadDashboard(project, dashFile, dashboards)) return;
    let cancelled = false;
    setError(null);
    loadDashboard(project, dashFile)
      .then((spec) => {
        if (cancelled) return;
        setDashboard(spec);
        setSavedDashboard(spec);
        setIsDirty(false);
        const restored = pendingUrlNav.current;
        pendingUrlNav.current = null;
        const init = createInitialState(spec, restored);
        setNavState(init);
        setSearchDraft(init.q || "");
        setFacetSearchDraft({});
        setCustomRanges({});
        setActivePresetId(null);
        setPresetFormOpen(false);
        setPresetNameDraft("");
        setPresetNotice("");
        writeUrlState(project, dashFile, init, true);
        // Optional deep-link (?yaml=dashboard | ?yaml=flow | ?yaml=charts:1)
        const yamlParam = initialYamlParam.current;
        initialYamlParam.current = null;
        if (yamlParam === "dashboard") {
          setEditorTarget({ mode: "dashboard", title: `Full Dashboard (${dashFile})` });
        } else if (yamlParam === "flow") {
          setEditorTarget({ mode: "flow", title: "Dataset Mapping (flow.yaml)" });
        } else if (yamlParam && yamlParam.includes(":")) {
          const [sec, idxStr] = yamlParam.split(":");
          const idx = parseInt(idxStr, 10);
          const item = spec?.[sec]?.[idx];
          if (item) {
            const kind = sec.replace(/s$/, "");
            const label = kind.charAt(0).toUpperCase() + kind.slice(1);
            setEditorTarget({ mode: "component", section: sec, index: idx, title: `${label}: ${item.title || item.label || item.field}` });
          }
        }
      })
      .catch((e) => { if (!cancelled) setError(e.message); });

    return () => { cancelled = true; };
  }, [project, dashFile, dashboards]);

  // 3b. Support browser Back / Forward navigation
  useEffect(() => {
    const onPopState = () => {
      const parsed = readUrlState();
      if (parsed.project && parsed.project !== project) {
        pendingUrlNav.current = parsed.nav;
        initialUrl.current.dashFile = parsed.dashFile;
        selectProject(parsed.project);
      } else if (parsed.dashFile && parsed.dashFile !== dashFile) {
        pendingUrlNav.current = parsed.nav;
        setDashFile(parsed.dashFile);
      } else if (dashboard) {
        const next = createInitialState(dashboard, parsed.nav);
        setNavState(next);
        setSearchDraft(next.q || "");
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [project, dashFile, dashboard, selectProject]);

  // 3c. Close topbar tools menu on outside click or Escape
  useEffect(() => {
    if (!showToolsMenu) return;
    const onDown = (e) => {
      if (toolsMenuRef.current && !toolsMenuRef.current.contains(e.target)) {
        setShowToolsMenu(false);
      }
    };
    const onKey = (e) => {
      if (e.key === "Escape") setShowToolsMenu(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [showToolsMenu]);

  // 3d. Close Record Inspector modal on Escape
  useEffect(() => {
    if (!selectedDoc) return;
    const onKey = (e) => {
      if (e.key === "Escape") setSelectedDoc(null);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [selectedDoc]);

  const lang = useMemo(
    () => resolveLanguage(dashboard, engineConfig, userLang),
    [dashboard, engineConfig, userLang]
  );

  const t = useMemo(() => createTranslator(lang), [lang]);

  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);

  const handleSelectLanguage = useCallback((nextLang) => {
    setUserLang(nextLang);
    writeStoredLanguage(nextLang);
  }, []);

  const formatOpts = useMemo(
    () => getFormatOptions(dashboard, engineConfig, lang),
    [dashboard, engineConfig, lang]
  );

  const searchFieldsKey = useMemo(
    () => (navState?.q?.trim() ? resolveSearchFields(dashboard, schemaFields).join(",") : ""),
    [dashboard, schemaFields, navState?.q]
  );

  // 4. Execute Solr JSON Facet query whenever dashboard or navState changes
  useEffect(() => {
    if (!project || !dashboard || !navState) return;
    writeUrlState(project, dashFile, navState, false);

    const controller = new AbortController();
    const { solrPayload, derivedMap } = compileSolrQuery(dashboard, navState, schemaFieldsRef.current, factMap);
    setLastPayload(solrPayload);
    setLoading(true);
    setError(null);

    const t0 = performance.now();
    fetch(`/solr/${encodeURIComponent(project)}/query`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(solrPayload),
      signal: controller.signal,
    })
      .then(async (resp) => {
        if (!resp.ok) {
          const txt = await resp.text();
          throw new Error(`Solr query error (${resp.status}): ${txt.slice(0, 260)}`);
        }
        return resp.json();
      })
      .then((raw) => {
        if (controller.signal.aborted) return;
        setRoundTripMs(Math.round(performance.now() - t0));
        setResult(parseSolrResponse(dashboard, raw, derivedMap, navState, formatOpts));
      })
      .catch((e) => {
        if (e.name !== "AbortError" && !controller.signal.aborted) setError(e.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => controller.abort();
  }, [project, dashFile, dashboard, navState, formatOpts, factMap, searchFieldsKey]);

  const toggleTerm = useCallback((field, val) => {
    setNavState((prev) => {
      const current = prev.filters[field] || [];
      const nextVals = current.includes(val)
        ? current.filter((v) => v !== val)
        : [...current, val];
      const nextFilters = { ...prev.filters };
      if (nextVals.length === 0) delete nextFilters[field];
      else nextFilters[field] = nextVals;
      return { ...prev, filters: nextFilters, page: 0 };
    });
  }, []);

  const refinePair = useCallback((rowField, rowVal, colField, colVal) => {
    setNavState((prev) => {
      const nextFilters = { ...prev.filters };
      const addVal = (field, val) => {
        const cur = nextFilters[field] || [];
        if (!cur.includes(val)) nextFilters[field] = [...cur, val];
      };
      addVal(rowField, rowVal);
      addVal(colField, colVal);
      return { ...prev, filters: nextFilters, page: 0 };
    });
  }, []);

  const toggleHierarchy = useCallback((field, pathVal) => {
    setNavState((prev) => {
      const nextPaths = toggleHierPath(prev.hierFilter[field], pathVal);
      const nextHier = { ...prev.hierFilter };
      if (nextPaths.length === 0) delete nextHier[field];
      else nextHier[field] = nextPaths;
      return { ...prev, hierFilter: nextHier, page: 0 };
    });
  }, []);

  const browseHierarchy = useCallback((field, pathVal) => {
    setNavState((prev) => {
      const nextBrowse = { ...(prev.hierBrowse || {}) };
      if (!pathVal) delete nextBrowse[field];
      else nextBrowse[field] = pathVal;
      return { ...prev, hierBrowse: nextBrowse };
    });
  }, []);

  const toggleRange = useCallback((field, start, end, label, inclusive = false) => {
    setNavState((prev) => {
      const nextRanges = { ...prev.rangeFilters };
      if (nextRanges[field]?.start === start && nextRanges[field]?.end === end) {
        delete nextRanges[field];
      } else {
        nextRanges[field] = { start, end, label, inclusive };
      }
      return { ...prev, rangeFilters: nextRanges, page: 0 };
    });
  }, []);

  const clearFacet = useCallback((field) => {
    setNavState((prev) => {
      if (!prev) return prev;
      const nextFilters = { ...prev.filters };
      const nextHier = { ...prev.hierFilter };
      const nextRanges = { ...prev.rangeFilters };
      delete nextFilters[field];
      delete nextHier[field];
      delete nextRanges[field];
      return { ...prev, filters: nextFilters, hierFilter: nextHier, rangeFilters: nextRanges, page: 0 };
    });
    setCustomRanges((prev) => {
      if (!prev[field]) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  }, []);

  const applyCustomRange = (def) => {
    const draft = customRanges[def.field] || {};
    const parsed = parseCustomRange(def, draft.min, draft.max, formatOpts, t);
    if (!parsed) return;
    if (parsed.min !== (draft.min ?? "").trim() || parsed.max !== (draft.max ?? "").trim()) {
      setCustomRanges((prev) => ({ ...prev, [def.field]: { min: parsed.min, max: parsed.max } }));
    }
    setNavState((prev) => ({
      ...prev,
      rangeFilters: {
        ...prev.rangeFilters,
        [def.field]: { start: parsed.start, end: parsed.end, label: parsed.label, inclusive: parsed.inclusive },
      },
      page: 0,
    }));
  };

  const applyPreset = (preset) => {
    if (!dashboard) return;
    const presetBrowse = {};
    if (preset.hierFilter && typeof preset.hierFilter === "object") {
      for (const [field, rawVal] of Object.entries(preset.hierFilter)) {
        const paths = normalizeHierPaths(rawVal);
        if (paths.length === 1) {
          const p = paths[0];
          const slashIdx = p.indexOf("/");
          const depth = slashIdx > 0 ? parseInt(p.slice(0, slashIdx), 10) : 0;
          const segs = slashIdx > 0 ? p.slice(slashIdx + 1).split("/") : [];
          if (depth > 0 && segs.length > 1) {
            presetBrowse[field] = `${depth - 1}/${segs.slice(0, -1).join("/")}`;
          }
        }
      }
    }
    const next = createInitialState(dashboard, {
      q: preset.q || "",
      filters: preset.filters || {},
      hierFilter: preset.hierFilter || {},
      hierBrowse: presetBrowse,
      rangeFilters: preset.rangeFilters || {},
      rollup: typeof preset.rollup === "boolean" ? preset.rollup : Boolean(dashboard.default_rollup?.enabled),
      sort: preset.sort || dashboard.records_table?.default_sort || "score desc",
    });
    setActivePresetId(preset.id || preset.label || null);
    setSearchDraft(next.q || "");
    setNavState(next);
  };

  const openSavePresetForm = () => {
    const activePr = (dashboard?.presets || []).find((p) => (p.id || p.label) === activePresetId);
    setPresetNameDraft(activePr ? activePr.label : "");
    setPresetFormOpen(true);
    requestAnimationFrame(() => {
      if (presetInputRef.current) {
        presetInputRef.current.focus();
        presetInputRef.current.select();
      }
    });
  };

  const handleSavePreset = (e) => {
    e.preventDefault();
    if (!dashboard || !navState) return;
    const label = presetNameDraft.trim();
    if (!label) return;

    const existing = [...(dashboard.presets || [])];
    const matchIdx = existing.findIndex((p) => (p.label || "").toLowerCase() === label.toLowerCase());

    const baseSlug = label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || "preset";
    let id = matchIdx >= 0 ? (existing[matchIdx].id || baseSlug) : baseSlug;
    if (matchIdx < 0) {
      const usedIds = new Set(existing.map((p) => p.id));
      let n = 2;
      while (usedIds.has(id)) {
        id = `${baseSlug}_${n++}`;
      }
    }

    const entry = { id, label };
    if (navState.q && navState.q.trim()) entry.q = navState.q.trim();
    if (navState.filters && Object.keys(navState.filters).length > 0) {
      entry.filters = JSON.parse(JSON.stringify(navState.filters));
    }
    if (navState.hierFilter && Object.keys(navState.hierFilter).length > 0) {
      entry.hierFilter = JSON.parse(JSON.stringify(navState.hierFilter));
    }
    if (navState.rangeFilters && Object.keys(navState.rangeFilters).length > 0) {
      entry.rangeFilters = JSON.parse(JSON.stringify(navState.rangeFilters));
    }
    const defaultRollup = Boolean(dashboard.default_rollup?.enabled);
    if (Boolean(navState.rollup) !== defaultRollup) {
      entry.rollup = Boolean(navState.rollup);
    }
    const defaultSort = dashboard.records_table?.default_sort || "score desc";
    if (navState.sort && navState.sort !== defaultSort) {
      entry.sort = navState.sort;
    }

    if (matchIdx >= 0) existing[matchIdx] = entry;
    else existing.push(entry);

    let nextDash;
    if (Object.prototype.hasOwnProperty.call(dashboard, "presets")) {
      nextDash = JSON.parse(JSON.stringify(dashboard));
      nextDash.presets = existing;
    } else {
      nextDash = {};
      let inserted = false;
      for (const [k, v] of Object.entries(JSON.parse(JSON.stringify(dashboard)))) {
        if (!inserted && (k === "default_rollup" || k === "kpis" || k === "facets")) {
          nextDash.presets = existing;
          inserted = true;
        }
        nextDash[k] = v;
      }
      if (!inserted) nextDash.presets = existing;
    }

    handleApplyDashboard(nextDash);
    setActivePresetId(id);
    setPresetFormOpen(false);
    setPresetNameDraft("");
    setPresetNotice(
      matchIdx >= 0
        ? t("presets.updatedNotice", { label })
        : t("presets.addedNotice", { label })
    );
    clearTimeout(presetNoticeTimer.current);
    presetNoticeTimer.current = setTimeout(() => setPresetNotice(""), 6000);
  };

  const removePreset = (presetKey) => {
    if (!dashboard) return;
    const nextDash = JSON.parse(JSON.stringify(dashboard));
    nextDash.presets = (nextDash.presets || []).filter((p) => (p.id || p.label) !== presetKey);
    handleApplyDashboard(nextDash);
    if (activePresetId === presetKey) setActivePresetId(null);
  };

  const handleChartClick = useCallback((chartDef, bucket, seriesName = null) => {
    const cf = chartDef.facet;
    if (!cf) return;
    // Stacked charts cross-filter BOTH the X-axis bucket and the stacked series dimension
    if ((chartDef.type === "stacked_bar" || chartDef.type === "stacked_area") && chartDef.stack_by?.field && seriesName) {
      toggleTerm(chartDef.stack_by.field, String(seriesName));
    }
    if (!cf.type || cf.type === "terms") {
      toggleTerm(cf.field, String(bucket.val));
    } else if (cf.type === "date_range") {
      const startIso = String(bucket.val);
      const endIso = addSolrDateGap(startIso, cf.gap || "+1MONTH");
      toggleRange(cf.field, startIso, endIso, bucket.label);
    } else if (cf.type === "range") {
      const startNum = Number(bucket.val);
      const gapNum = Number(cf.gap ?? 500);
      if (Number.isFinite(startNum) && Number.isFinite(gapNum)) {
        toggleRange(cf.field, startNum, startNum + gapNum, bucket.label);
      }
    }
  }, [toggleTerm, toggleRange]);

  const handleFacetSearchInput = (field, value) => {
    setFacetSearchDraft((prev) => ({ ...prev, [field]: value }));
    clearTimeout(debounceTimers.current[field]);
    debounceTimers.current[field] = setTimeout(() => {
      setNavState((prev) => ({
        ...prev,
        facetSearch: { ...prev.facetSearch, [field]: value },
      }));
    }, 200);
  };

  const expandFacetLimit = (field, currentLimit, step = 15) => {
    setNavState((prev) => ({
      ...prev,
      facetLimits: { ...prev.facetLimits, [field]: currentLimit + step },
    }));
  };

  const resetFacetLimit = (field) => {
    setNavState((prev) => {
      const next = { ...prev.facetLimits };
      delete next[field];
      return { ...prev, facetLimits: next };
    });
  };

  const toggleFacetSort = (field, currentSort) => {
    const nextSort = currentSort === "metric_desc" ? "count_desc" : "metric_desc";
    setNavState((prev) => ({
      ...prev,
      facetSorts: { ...prev.facetSorts, [field]: nextSort },
    }));
  };

  const handleSearchInput = (val) => {
    setSearchDraft(val);
    clearTimeout(taTimer.current);
    if (taAbortRef.current) {
      taAbortRef.current.abort();
      taAbortRef.current = null;
    }
    if (!project || !dashboard || val.trim().length < 2) {
      setSuggestions(null);
      return;
    }
    taTimer.current = setTimeout(async () => {
      const controller = new AbortController();
      taAbortRef.current = controller;
      try {
        const payload = compileTypeaheadQuery(dashboard, val, schemaFieldsRef.current);
        const resp = await fetch(`/solr/${encodeURIComponent(project)}/query`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        if (controller.signal.aborted || !resp.ok) return;
        const raw = await resp.json();
        if (controller.signal.aborted) return;
        const dims = [];
        const facetFields = raw.facet_counts?.facet_fields || {};
        for (const f of (dashboard.facets || []).filter((x) => !x.type || x.type === "terms").slice(0, 3)) {
          const pairs = facetFields[f.field] || [];
          for (let i = 0; i < pairs.length; i += 2) {
            dims.push({ field: f.field, label: f.label, val: String(pairs[i]), count: Number(pairs[i + 1]) });
          }
        }
        const titleField = (dashboard.records_table?.columns || []).find((c) => c.field.startsWith("txt_"))?.field || "txt_title";
        const titles = (raw.response?.docs || [])
          .map((d) => d[titleField])
          .filter(Boolean);
        if (dims.length > 0 || titles.length > 0) {
          setSuggestions({ dims: dims.slice(0, 6), titles });
        } else {
          setSuggestions(null);
        }
      } catch (e) {
        if (e?.name !== "AbortError" && !controller.signal.aborted) setSuggestions(null);
      }
    }, 180);
  };

  const handleApplyDashboard = useCallback((nextDash) => {
    setDashboard(nextDash);
    setIsDirty(true);
  }, []);

  const handleMarkSaved = useCallback((savedDash) => {
    setSavedDashboard(savedDash);
    setIsDirty(false);
  }, []);

  const handleResetDashboard = useCallback(() => {
    if (!savedDashboard) return;
    setDashboard(savedDashboard);
    setIsDirty(false);
  }, [savedDashboard]);

  const handleSearchSubmit = (e) => {
    e.preventDefault();
    cancelTypeahead();
    setNavState((prev) => ({ ...prev, q: searchDraft, page: 0 }));
  };

  const handleExportCsv = async () => {
    if (!project || !dashboard || !navState || exporting) return;
    setExporting(true);
    try {
      const form = buildCsvExportParams(dashboard, navState, 50000, schemaFieldsRef.current, factMapRef.current);
      const resp = await fetch(`/solr/${encodeURIComponent(project)}/select`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: form.toString(),
      });
      if (!resp.ok) throw new Error(`CSV export failed (HTTP ${resp.status})`);
      const blob = await resp.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${project}_${dashboard.id || "export"}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(e.message);
    } finally {
      setExporting(false);
    }
  };

  const renderHighlighted = (text) => {
    const str = String(text ?? "—");
    if (!str.includes("[[HL]]")) return str;
    const parts = str.split(/(\[\[HL\]\].*?\[\[\/HL\]\])/g);
    return parts.map((part) => {
      if (part.startsWith("[[HL]]") && part.endsWith("[[/HL]]")) {
        return html`<mark class="hl-mark">${part.slice(6, -7)}</mark>`;
      }
      return part;
    });
  };

  const clearAll = () => {
    if (!dashboard) return;
    cancelTypeahead();
    setActivePresetId(null);
    setSearchDraft("");
    setFacetSearchDraft({});
    setNavState(createInitialState(dashboard));
  };

  const toggleSort = (field) => {
    setNavState((prev) => {
      const cur = prev.sort || "";
      const nextSort = cur === `${field} desc` ? `${field} asc` : `${field} desc`;
      return { ...prev, sort: nextSort, page: 0 };
    });
  };

  const hasFilters = navState && (
    Boolean(navState.q) ||
    Object.keys(navState.filters).length > 0 ||
    Object.keys(navState.hierFilter).length > 0 ||
    Object.keys(navState.rangeFilters).length > 0
  );

  const defaultRollupEnabled = Boolean(dashboard?.default_rollup?.enabled);
  const defaultSort = dashboard?.records_table?.default_sort || "score desc";
  const hasViewChanges = Boolean(
    navState && (
      hasFilters ||
      Boolean(navState.rollup) !== defaultRollupEnabled ||
      (navState.sort && navState.sort !== defaultSort)
    )
  );

  const MAIN_SECTIONS = new Set(["charts", "pivots", "records_table"]);
  const orderedSections = dashboard
    ? Object.keys(dashboard).filter((k) => MAIN_SECTIONS.has(k))
    : [];

  const chartRows = [];
  if (result?.charts?.length) {
    let currentRow = [];
    for (const item of result.charts) {
      if (item.isNewline) {
        if (currentRow.length > 0) {
          chartRows.push(currentRow);
          currentRow = [];
        }
        continue;
      }
      currentRow.push(item);
    }
    if (currentRow.length > 0) chartRows.push(currentRow);
  }

  const pageSize = dashboard?.records_table?.page_size || 25;
  const totalPages = result ? Math.max(1, Math.ceil(result.numFound / pageSize)) : 1;

  return html`
    <div>
      <header class="topbar">
        <div class="brand">
          <img class="brand-logo" src="favicon.svg" alt="FacetDash" />
          <span>FacetDash</span>
        </div>

        <select value=${project} onChange=${(e) => selectProject(e.target.value)} title=${t("topbar.projectTitle")}>
          ${projects.map((p) => html`
            <option value=${p.name}>${p.name} (${t("topbar.docsCount", { n: formatValue(p.numDocs, "integer", formatOpts) })})</option>
          `)}
        </select>

        ${dashboards.length > 0 && html`
          <select value=${dashFile} onChange=${(e) => setDashFile(e.target.value)} title=${t("topbar.dashboardTitle")}>
            ${dashboards.map((f) => html`<option value=${f}>${formatDashboardName(f)}</option>`)}
          </select>
        `}

        <form class="search-form" onSubmit=${handleSearchSubmit}>
          <div class="search-wrap">
            <input
              class="search-input"
              type="text"
              value=${searchDraft}
              onInput=${(e) => handleSearchInput(e.target.value)}
              onKeyDown=${(e) => { if (e.key === "Escape") cancelTypeahead(); }}
              onBlur=${() => setTimeout(() => setSuggestions(null), 180)}
              placeholder=${localizeText(dashboard?.default_search?.placeholder, lang, t("topbar.searchPlaceholder"))}
            />
            ${suggestions && html`
              <div class="typeahead-menu" onMouseDown=${(e) => e.preventDefault()}>
                ${suggestions.dims.length > 0 && html`
                  <div class="ta-section">${t("typeahead.refinements")}</div>
                  ${suggestions.dims.map((d) => html`
                    <div
                      class="ta-item"
                      onClick=${() => {
                        setSuggestions(null);
                        setSearchDraft("");
                        toggleTerm(d.field, d.val);
                      }}
                    >
                      <span><span class="ta-badge">${d.label}</span> ${d.val}</span>
                      <span class="ta-count">${formatValue(d.count, "integer", formatOpts)}</span>
                    </div>
                  `)}
                `}
                ${suggestions.titles.length > 0 && html`
                  <div class="ta-section">${t("typeahead.records")}</div>
                  ${suggestions.titles.map((titleText) => html`
                    <div
                      class="ta-item"
                      onClick=${() => {
                        setSuggestions(null);
                        setSearchDraft(titleText);
                        setNavState((prev) => ({ ...prev, q: titleText, page: 0 }));
                      }}
                    >
                      <span>${titleText}</span>
                    </div>
                  `)}
                `}
              </div>
            `}
          </div>
          <button type="submit" class="btn btn-primary">${t("topbar.searchBtn")}</button>
        </form>

        ${dashboard?.default_rollup && html`
          <label class="rollup-toggle" title=${localizeText(dashboard.default_rollup.label, lang, t("topbar.rollupDefault"))}>
            <input
              type="checkbox"
              role="switch"
              checked=${Boolean(navState?.rollup)}
              onChange=${(e) => setNavState((prev) => ({ ...prev, rollup: e.target.checked, page: 0 }))}
            />
            <span class="toggle-track" aria-hidden="true">
              <span class="toggle-thumb"></span>
            </span>
            <span class="toggle-label">${localizeText(dashboard.default_rollup.label, lang, t("topbar.rollupDefault"))}</span>
          </label>
        `}

        ${(dashboard || project) && html`
          <div class="topbar-menu-wrap" ref=${toolsMenuRef}>
            <button
              type="button"
              class="icon-menu-btn ${showToolsMenu ? "open" : ""}"
              onClick=${() => setShowToolsMenu((v) => !v)}
              title=${t("topbar.toolsTitle")}
              aria-haspopup="menu"
              aria-expanded=${showToolsMenu}
            >
              <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                <circle cx="8" cy="3" r="1.4" />
                <circle cx="8" cy="8" r="1.4" />
                <circle cx="8" cy="13" r="1.4" />
              </svg>
              ${isDirty && html`<span class="menu-dirty-dot" title=${t("topbar.unsavedTooltip")}></span>`}
            </button>

            ${showToolsMenu && html`
              <div class="topbar-menu" role="menu">
                ${dashboard && html`
                  <button
                    type="button"
                    class="topbar-menu-item"
                    role="menuitem"
                    onClick=${() => {
                      setShowToolsMenu(false);
                      setEditorTarget({ mode: "dashboard", title: t("drawer.fullDashboardTitle", { file: dashFile }) });
                    }}
                  >
                    <span>${t("topbar.dashboardYaml")}</span>
                    ${isDirty && html`<span class="menu-badge-dirty">${t("topbar.unsaved")}</span>`}
                  </button>
                `}
                ${project && engineConfig?.expose_flow_yaml === true && flowFiles.map((fName) => html`
                  <button
                    key=${fName}
                    type="button"
                    class="topbar-menu-item"
                    role="menuitem"
                    onClick=${() => {
                      setShowToolsMenu(false);
                      setFlowError(null);
                      loadFlowYaml(project, fName)
                        .then((txt) => setFlowYamlText(txt))
                        .catch((e) => { setFlowYamlText(""); setFlowError(e.message); });
                      setEditorTarget({ mode: "flow", fileName: fName, title: t("drawer.datasetTitle", { file: fName }) });
                    }}
                  >
                    <span>${t("topbar.datasetYaml")}</span>
                    <span class="menu-meta">${fName}</span>
                  </button>
                `)}
                <div class="topbar-menu-sep"></div>
                <div class="topbar-menu-row">
                  <span>${t("topbar.language")}</span>
                  <div class="lang-pills">
                    ${SUPPORTED_LANGUAGES.map((opt) => html`
                      <button
                        key=${opt.code}
                        type="button"
                        class="lang-pill ${lang === opt.code ? "active" : ""}"
                        onClick=${() => handleSelectLanguage(opt.code)}
                        title=${opt.label}
                      >
                        ${opt.short}
                      </button>
                    `)}
                  </div>
                </div>
                <div class="topbar-menu-sep"></div>
                ${result && html`
                  <button
                    type="button"
                    class="topbar-menu-item"
                    role="menuitem"
                    onClick=${() => {
                      setShowToolsMenu(false);
                      setEditorTarget((cur) =>
                        cur?.mode === "solr_query"
                          ? null
                          : { mode: "solr_query", title: t("solrQuery.title") }
                      );
                    }}
                  >
                    <div>
                      <div>${t("topbar.solrQuery")}</div>
                      <div class="menu-sub">${t("topbar.solrQueryTiming", { solr: result.qTime, total: roundTripMs })}</div>
                    </div>
                    ${editorTarget?.mode === "solr_query" && html`<span class="menu-check">✓</span>`}
                  </button>
                `}
                <a
                  class="topbar-menu-item topbar-menu-link"
                  role="menuitem"
                  href="/solr/"
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick=${() => setShowToolsMenu(false)}
                >
                  <span>${t("topbar.solrConsole")}</span>
                  <span class="menu-meta" aria-hidden="true">↗</span>
                </a>
              </div>
            `}
          </div>
        `}
      </header>

      <div class="workspace ${loading ? "loading-dim" : ""}">
        <!-- Left Guided Navigation Sidebar -->
        <aside class="sidebar">
          ${(result?.facets || []).map(({ def, buckets, maxMetric, numBuckets }, facetIdx) => {
            const selectedHierPaths = def.type === "hierarchy"
              ? normalizeHierPaths(navState?.hierFilter?.[def.field])
              : [];
            const activeBrowse = def.type === "hierarchy" ? (navState?.hierBrowse?.[def.field] || "") : "";
            const hierCrumbs = activeBrowse ? activeBrowse.slice(activeBrowse.indexOf("/") + 1).split("/") : [];
            const defaultLimit = def.limit || 15;
            const currentLimit = navState?.facetLimits?.[def.field] || defaultLimit;
            const activeSort = navState?.facetSorts?.[def.field] || def.sort_by || (def.metric ? "metric_desc" : "count_desc");
            const canShowMore = def.type !== "range" && buckets.length < numBuckets;
            const isExpanded = currentLimit > defaultLimit;
            const selectedCount = def.type === "hierarchy"
              ? selectedHierPaths.length
              : (def.type === "range" || def.type === "date_range")
                ? (navState?.rangeFilters?.[def.field] ? 1 : 0)
                : (navState?.filters?.[def.field] || []).length;

            return html`
              <div class="facet-card" key=${def.field}>
                <div class="facet-header">
                  <span>${def.label}</span>
                  <div style="display:flex; align-items:center; gap:5px;">
                    ${selectedCount > 0 && html`
                      <button
                        type="button"
                        class="facet-clear-btn"
                        onClick=${() => clearFacet(def.field)}
                        title=${selectedCount > 1 ? `${t("facet.clearTooltip")} (${selectedCount})` : t("facet.clearTooltip")}
                        aria-label=${selectedCount > 1 ? `${t("facet.clearTooltip")} (${selectedCount})` : t("facet.clearTooltip")}
                      >
                        <${ClearIcon} size=${12} />
                      </button>
                    `}
                    ${isFacetMetricSortable(def) && html`
                      <button
                        class="facet-sort-btn"
                        onClick=${() => toggleFacetSort(def.field, activeSort)}
                        title=${t("facet.sortTooltip")}
                        aria-label=${t("facet.sortTooltip")}
                      >
                        <${SortDescIcon} size=${11} />
                        <span>
                          ${activeSort === "metric_desc"
                            ? (def.metric_format && def.metric_format !== "currency" ? "Σ" : formatOpts.currencySymbol)
                            : "#"}
                        </span>
                      </button>
                    `}
                    <button
                      class="yaml-edit-btn"
                      onClick=${() => setEditorTarget({ mode: "component", section: "facets", index: facetIdx, title: t("drawer.facetTitle", { name: def.label }) })}
                      title=${t("facet.editTooltip")}
                      aria-label=${t("facet.editTooltip")}
                    >
                      <${PencilIcon} />
                    </button>
                  </div>
                </div>

                ${def.type === "hierarchy" && hierCrumbs.length > 0 && html`
                  <div class="hier-trail">
                    <span class="hier-crumb" onClick=${() => browseHierarchy(def.field, null)}>${t("facet.all")}</span>
                    ${hierCrumbs.map((seg, idx) => {
                      const targetPath = `${idx}/${hierCrumbs.slice(0, idx + 1).join("/")}`;
                      return html`
                        <span>›</span>
                        <span class="hier-crumb" onClick=${() => browseHierarchy(def.field, targetPath)}>${seg}</span>
                      `;
                    })}
                  </div>
                `}

                ${def.searchable && html`
                  <input
                    class="facet-search"
                    type="text"
                    placeholder=${t("facet.filterPlaceholder", { label: def.label.toLowerCase() })}
                    value=${facetSearchDraft[def.field] ?? ""}
                    onInput=${(e) => handleFacetSearchInput(def.field, e.target.value)}
                  />
                `}

                ${(def.type === "range" || def.type === "date_range") && html`
                  <form
                    class="custom-range-form"
                    onSubmit=${(e) => { e.preventDefault(); applyCustomRange(def); }}
                  >
                    <input
                      class="range-input"
                      type=${def.type === "date_range" ? "date" : "number"}
                      placeholder=${def.type === "date_range" ? t("facet.from") : t("facet.min")}
                      value=${customRanges[def.field]?.min ?? ""}
                      onInput=${(e) => setCustomRanges((p) => ({ ...p, [def.field]: { ...p[def.field], min: e.target.value } }))}
                    />
                    <span style="color:#94a3b8; font-size:11px;">–</span>
                    <input
                      class="range-input"
                      type=${def.type === "date_range" ? "date" : "number"}
                      placeholder=${def.type === "date_range" ? t("facet.to") : t("facet.max")}
                      value=${customRanges[def.field]?.max ?? ""}
                      onInput=${(e) => setCustomRanges((p) => ({ ...p, [def.field]: { ...p[def.field], max: e.target.value } }))}
                    />
                    <button type="submit" class="range-go-btn">${t("facet.go")}</button>
                  </form>
                `}

                <ul class="facet-list">
                  ${buckets.length === 0 && html`
                    <li style="padding:6px 8px; color:#94a3b8; font-size:12px;">${t("facet.noRefinements")}</li>
                  `}
                  ${buckets.map((b) => {
                    const isHierarchy = def.type === "hierarchy";
                    const isSelected = isHierarchy
                      ? selectedHierPaths.includes(String(b.val))
                      : def.type === "range" || def.type === "date_range"
                        ? navState?.rangeFilters?.[def.field]?.start === b.val
                        : (navState?.filters?.[def.field] || []).includes(String(b.val));
                    const hasSelectedDescendant = isHierarchy && !isSelected && isHierDescendantSelected(selectedHierPaths, String(b.val));
                    const barPct = maxMetric > 0
                      ? Math.round((Number(b.metricVal ?? b.count) / maxMetric) * 100)
                      : 0;

                    const onRowClick = () => {
                      if (isHierarchy) {
                        browseHierarchy(def.field, String(b.val));
                      } else if (def.type === "range") {
                        toggleRange(def.field, b.val, Number(b.val) + Number(def.gap ?? 500), b.label);
                      } else if (def.type === "date_range") {
                        const startIso = String(b.val);
                        const gap = def.gap || "+6MONTHS";
                        toggleRange(def.field, startIso, addSolrDateGap(startIso, gap), b.label);
                      } else {
                        toggleTerm(def.field, String(b.val));
                      }
                    };

                    return html`
                      <li class="facet-item ${isSelected ? "selected" : ""}" onClick=${onRowClick}>
                        <div class="facet-bar" style="width:${barPct}%"></div>
                        <div class="facet-item-left">
                          ${isHierarchy ? html`
                            <span
                              class="hier-check-wrap"
                              onClick=${(e) => {
                                e.stopPropagation();
                                toggleHierarchy(def.field, String(b.val));
                              }}
                            >
                              <input type="checkbox" checked=${isSelected} readOnly style="pointer-events:none" />
                            </span>
                          ` : html`
                            <input type="checkbox" checked=${isSelected} readOnly style="pointer-events:none" />
                          `}
                          <span class="facet-label" title=${isHierarchy ? `${b.label} — ${t("facet.drillTooltip")}` : b.label}>
                            ${b.label}
                            ${hasSelectedDescendant && html`<span class="hier-child-dot" aria-hidden="true"></span>`}
                          </span>
                        </div>
                        <div class="facet-item-right">
                          ${b.metricVal !== null && html`
                            <span class="facet-metric">${formatValue(b.metricVal, def.metric_format || "currency", formatOpts)}</span>
                          `}
                          <span>${formatValue(b.count, "integer", formatOpts)}</span>
                          ${isHierarchy && html`<span class="hier-drill-chevron" aria-hidden="true">›</span>`}
                        </div>
                      </li>
                    `;
                  })}
                </ul>

                ${(canShowMore || isExpanded) && html`
                  <div class="facet-footer">
                    ${canShowMore && html`
                      <button class="facet-more-btn" onClick=${() => expandFacetLimit(def.field, currentLimit, 15)}>
                        ${t("facet.showMore", { n: formatValue(numBuckets - buckets.length, "integer", formatOpts) })}
                      </button>
                    `}
                    ${isExpanded && html`
                      <button class="facet-more-btn" onClick=${() => resetFacetLimit(def.field)}>
                        ${t("facet.showLess")}
                      </button>
                    `}
                  </div>
                `}
              </div>
            `;
          })}
        </aside>

        <!-- Main Analytics Canvas -->
        <main class="main-col">
          ${error && html`<div class="error-banner">${error}</div>`}

          ${hasFilters && html`
            <div class="breadcrumbs">
              <strong style="font-size:12px; color:#475569;">${t("filters.active")}</strong>
              ${navState.q && html`
                <span class="chip">
                  ${t("filters.searchChip", { q: navState.q })}
                  <button onClick=${() => { setSearchDraft(""); setNavState((p) => ({ ...p, q: "", page: 0 })); }}>×</button>
                </span>
              `}
              ${Object.entries(navState.hierFilter).map(([field, rawVal]) => {
                const paths = normalizeHierPaths(rawVal);
                if (paths.length === 0) return null;
                const fieldLabel = getFieldLabel(dashboard, field);
                const prettyPaths = paths.map((p) => p.slice(p.indexOf("/") + 1).replace(/\//g, " › "));
                const clip = (s) => (s.length > 26 ? `${s.slice(0, 24)}…` : s);
                const displayVal = prettyPaths.length === 1
                  ? prettyPaths[0]
                  : prettyPaths.length === 2
                    ? `${clip(prettyPaths[0])}, ${clip(prettyPaths[1])}`
                    : `${clip(prettyPaths[0])}, ${clip(prettyPaths[1])}, ... (${t("filters.multiSelected", { n: prettyPaths.length })})`;
                const scope = describeFilterScope(field, factMap, paths);
                const scopeTip = scope?.kind === "hier_pinned"
                  ? t("filters.scopeHierPinned", { facts: scope.facts.join(", "), parent: scope.parentLabel })
                  : scope?.kind === "fact_subset"
                    ? t("filters.scopeFactSubset", { facts: scope.facts.join(", ") })
                    : "";
                const valuesTip = prettyPaths.length > 1 ? `${fieldLabel}: ${prettyPaths.join(", ")}` : "";
                const fullTip = [valuesTip, scopeTip].filter(Boolean).join(" · ");
                return html`
                  <span key=${field} class="chip" title=${fullTip || undefined}>
                    ${fieldLabel}: ${displayVal}
                    ${scope && html`<span style="opacity:0.75;font-size:10.5px;">(${scope.kind === "hier_pinned" ? `${scope.facts.join(",")}: ${scope.parentLabel}` : scope.facts.join(",")})</span>`}
                    <button
                      onClick=${() => clearFacet(field)}
                      title=${t("facet.clearTooltip")}
                      aria-label=${t("facet.clearTooltip")}
                    >×</button>
                  </span>
                `;
              })}
              ${Object.entries(navState.filters).map(([field, vals]) => {
                if (!vals || vals.length === 0) return null;
                const scope = describeFilterScope(field, factMap);
                const scopeTip = scope?.kind === "fact_subset"
                  ? t("filters.scopeFactSubset", { facts: scope.facts.join(", ") })
                  : "";
                const fieldLabel = getFieldLabel(dashboard, field);
                const isMulti = vals.length > 1;
                const clip = (s) => (s.length > 22 ? `${s.slice(0, 20)}…` : s);
                const displayVal = vals.length === 1
                  ? vals[0]
                  : vals.length === 2
                    ? `${clip(vals[0])}, ${clip(vals[1])}`
                    : `${clip(vals[0])}, ${clip(vals[1])}, ... (${t("filters.multiSelected", { n: vals.length })})`;
                const valuesTip = isMulti ? `${fieldLabel}: ${vals.join(", ")}` : "";
                const fullTip = [valuesTip, scopeTip].filter(Boolean).join(" · ");
                return html`
                  <span key=${field} class="chip" title=${fullTip || undefined}>
                    ${fieldLabel}: ${displayVal}
                    ${scope && html`<span style="opacity:0.75;font-size:10.5px;">(${scope.facts.join(",")})</span>`}
                    <button
                      onClick=${() => (isMulti ? clearFacet(field) : toggleTerm(field, vals[0]))}
                      title=${t("facet.clearTooltip")}
                      aria-label=${t("facet.clearTooltip")}
                    >×</button>
                  </span>
                `;
              })}
              ${Object.entries(navState.rangeFilters).map(([field, r]) => {
                const chipLabel = formatRangeChipLabel(dashboard, field, r, formatOpts, t);
                const scope = describeFilterScope(field, factMap);
                const scopeTip = scope?.kind === "fact_subset"
                  ? t("filters.scopeFactSubset", { facts: scope.facts.join(", ") })
                  : "";
                return html`
                  <span class="chip" title=${scopeTip || undefined}>
                    ${getFieldLabel(dashboard, field)}: ${chipLabel}
                    ${scope && html`<span style="opacity:0.75;font-size:10.5px;">(${scope.facts.join(",")})</span>`}
                    <button onClick=${() => toggleRange(field, r.start, r.end, r.label)}>×</button>
                  </span>
                `;
              })}
              <button class="btn" style="margin-left:auto;" onClick=${clearAll}>${t("filters.clearAll")}</button>
            </div>
          `}

          ${dashboard && ((dashboard.presets?.length || 0) > 0 || hasViewChanges || presetFormOpen || presetNotice) && html`
            <div class="presets-bar">
              <span class="presets-label">${t("presets.label")}</span>
              ${(dashboard.presets || []).map((pr) => {
                const key = pr.id || pr.label;
                const isActive = activePresetId === key;
                return html`
                  <span key=${key} class="preset-pill ${isActive ? "preset-active" : ""}">
                    <button type="button" class="preset-apply-btn" onClick=${() => applyPreset(pr)}>
                      ${pr.label}
                    </button>
                    <button
                      type="button"
                      class="preset-del"
                      onClick=${() => removePreset(key)}
                      title=${t("presets.removeTooltip")}
                    >×</button>
                  </span>
                `;
              })}
              ${hasViewChanges && !presetFormOpen && html`
                <button type="button" class="preset-pill preset-pin" onClick=${openSavePresetForm}>
                  ${t("presets.saveBtn")}
                </button>
              `}
              ${presetFormOpen && html`
                <form class="preset-save-form" onSubmit=${handleSavePreset}>
                  <input
                    ref=${presetInputRef}
                    class="preset-save-input"
                    type="text"
                    placeholder=${t("presets.namePlaceholder")}
                    value=${presetNameDraft}
                    onInput=${(e) => setPresetNameDraft(e.target.value)}
                    onKeyDown=${(e) => { if (e.key === "Escape") setPresetFormOpen(false); }}
                  />
                  <button type="submit" class="btn btn-primary preset-save-btn" disabled=${!presetNameDraft.trim()}>
                    ${t("common.save")}
                  </button>
                  <button type="button" class="btn preset-save-btn" onClick=${() => setPresetFormOpen(false)}>
                    ${t("common.cancel")}
                  </button>
                </form>
              `}
              ${presetNotice && html`
                <span class="preset-notice">
                  ${presetNotice}
                  <button
                    type="button"
                    class="preset-notice-link"
                    onClick=${() => setEditorTarget({ mode: "dashboard", title: t("drawer.fullDashboardTitle", { file: dashFile }) })}
                  >${t("presets.viewYaml")}</button>
                </span>
              `}
            </div>
          `}

          <!-- KPI Strip -->
          ${result?.kpis?.length > 0 && html`
            <section class="kpi-section">
              <button
                class="yaml-edit-btn kpi-edit-btn"
                onClick=${() => setEditorTarget({ mode: "component", section: "kpis", title: t("drawer.kpisTitle") })}
                title=${t("kpi.editTooltip")}
                aria-label=${t("kpi.editTooltip")}
              >
                <${PencilIcon} />
              </button>
              <div class="kpi-grid">
                ${result.kpis.map((k) => html`
                  <div class="kpi-card" key=${k.id}>
                    <div class="kpi-label">${k.label}</div>
                    <div class="kpi-value">${formatValue(k.value, k.format, formatOpts)}</div>
                    ${k.shareOfTotal !== null && k.shareOfTotal !== undefined && html`
                      <div class="kpi-share">${t("kpi.shareOfTotal", { pct: (k.shareOfTotal * 100).toFixed(1) })}</div>
                    `}
                  </div>
                `)}
              </div>
            </section>
          `}

          <!-- Main Sections in exact YAML key order (charts, pivots, records_table) -->
          ${orderedSections.map((sec) => {
            if (sec === "charts" && chartRows.length > 0) {
              return html`
                <div class="chart-rows" key="sec-charts">
                  ${chartRows.map((row, rowIdx) => html`
                    <section class="chart-grid" key=${`chart-row-${rowIdx}`}>
                      ${row.map((ch) => html`
                        <${ChartCard}
                          key=${ch.def.id || ch.chartIndex}
                          chart=${ch}
                          formatOpts=${formatOpts}
                          t=${t}
                          onBucketClick=${handleChartClick}
                          onEditYaml=${() => setEditorTarget({
                            mode: "component",
                            section: "charts",
                            index: ch.chartIndex,
                            title: t("drawer.chartTitle", { name: ch.def.title }),
                          })}
                        />
                      `)}
                    </section>
                  `)}
                </div>
              `;
            }

            if (sec === "pivots" && (result?.pivots?.length || 0) > 0) {
              return result.pivots.map((pv, pivotIdx) => html`
                <${PivotCard}
                  key=${pv.def.id || `pivot-${pivotIdx}`}
                  pivot=${pv}
                  formatOpts=${formatOpts}
                  t=${t}
                  onCellClick=${refinePair}
                  onSingleRefine=${toggleTerm}
                  onEditYaml=${() => setEditorTarget({
                    mode: "component",
                    section: "pivots",
                    index: pivotIdx,
                    title: t("drawer.pivotTitle", { name: pv.def.title }),
                  })}
                />
              `);
            }

            if (sec === "records_table" && result && dashboard?.records_table) {
              const sortField = String(navState.sort || "").trim().split(/\s+/)[0];
              const isColumnSorted = (dashboard.records_table.columns || []).some((c) => c.field === sortField);
              return html`
                <section class="card" key="sec-records-table">
                  <div class="card-header">
                    <span>
                      ${navState?.rollup
                        ? t("table.rolledUpEntities", { n: formatValue(result.numFound, "integer", formatOpts) })
                        : t("table.matchingRecords", { n: formatValue(result.numFound, "integer", formatOpts) })}
                    </span>
                    <div style="display:flex; align-items:center; gap:8px;">
                      ${navState.sort && !isColumnSorted && html`
                        <span style="font-size:12px; color:#64748b; font-weight:400;">
                          ${t("table.sort", { sort: formatSortLabel(dashboard, navState.sort, t) })}
                        </span>
                      `}
                      <button class="btn" disabled=${exporting} onClick=${handleExportCsv} title=${t("table.exportTooltip")}>
                        ${exporting ? t("table.exporting") : t("table.exportCsv")}
                      </button>
                      <button
                        class="yaml-edit-btn"
                        onClick=${() => setEditorTarget({ mode: "component", section: "records_table", title: t("drawer.recordsTableTitle") })}
                        title=${t("table.editTooltip")}
                        aria-label=${t("table.editTooltip")}
                      >
                        <${PencilIcon} />
                      </button>
                    </div>
                  </div>
                  <div class="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          ${(dashboard.records_table.columns || []).map((col) => {
                            const sortable = isColumnSortable(col, schemaFields);
                            return html`
                              <th
                                class=${sortable ? "th-sortable" : "th-unsortable"}
                                onClick=${sortable ? () => toggleSort(col.field) : undefined}
                              >
                                ${col.label}
                                ${sortable && (navState.sort === `${col.field} desc` ? " ▼" : navState.sort === `${col.field} asc` ? " ▲" : "")}
                              </th>
                            `;
                          })}
                        </tr>
                      </thead>
                      <tbody>
                        ${result.docs.map((doc) => html`
                          <tr key=${doc.id} class="row-clickable" onClick=${() => setSelectedDoc(doc)}>
                            ${(dashboard.records_table.columns || []).map((col) => {
                              const isHier = col.field.startsWith("hier_");
                              const rawVal = isHier
                                ? formatInspectorValue(dashboard, col.field, doc[col.field], formatOpts)
                                : Array.isArray(doc[col.field])
                                  ? doc[col.field].join(", ")
                                  : doc[col.field];
                              const hlVal = result.highlighting?.[doc.id]?.[col.field]?.[0];
                              const isNumeric = col.format === "currency" || col.format === "integer" || col.format === "number";
                              return html`
                                <td class=${isNumeric ? "td-num" : "td-text"} title=${rawVal ?? ""}>
                                  ${hlVal
                                    ? renderHighlighted(hlVal)
                                    : col.format && !isHier
                                      ? formatValue(rawVal, col.format === "currency" ? "currency_full" : col.format, formatOpts)
                                      : (rawVal ?? "—")}
                                </td>
                              `;
                            })}
                          </tr>
                        `)}
                      </tbody>
                    </table>
                  </div>
                  <div class="pagination">
                    <span>
                      ${t("table.pageOf", {
                        page: formatValue((navState.page || 0) + 1, "integer", formatOpts),
                        total: formatValue(totalPages, "integer", formatOpts),
                      })}
                    </span>
                    <div style="display:flex; gap:6px;">
                      <button
                        class="btn"
                        disabled=${(navState.page || 0) <= 0}
                        onClick=${() => setNavState((p) => ({ ...p, page: Math.max(0, p.page - 1) }))}
                      >${t("table.previous")}</button>
                      <button
                        class="btn"
                        disabled=${(navState.page || 0) + 1 >= totalPages}
                        onClick=${() => setNavState((p) => ({ ...p, page: p.page + 1 }))}
                      >${t("table.next")}</button>
                    </div>
                  </div>
                </section>
              `;
            }

            return null;
          })}
        </main>
      </div>

      <!-- Record Detail Inspector Modal -->
      ${selectedDoc && html`
        <div class="modal-backdrop" onClick=${() => setSelectedDoc(null)}>
          <div class="modal-card" onClick=${(e) => e.stopPropagation()}>
            <div class="card-header">
              <span>${t("inspector.title", { id: selectedDoc.id })}</span>
              <button class="btn" onClick=${() => setSelectedDoc(null)}>${t("common.close")}</button>
            </div>
            <div class="modal-body">
              <table class="inspector-table">
                <tbody>
                  ${Object.entries(selectedDoc)
                    .filter(([k]) => k !== "_version_")
                    .sort(([a], [b]) => getFieldLabel(dashboard, a).localeCompare(getFieldLabel(dashboard, b)))
                    .map(([k, v]) => html`
                      <tr key=${k}>
                        <td class="inspector-key" title=${k}>${getFieldLabel(dashboard, k)}</td>
                        <td class="inspector-val">
                          ${formatInspectorValue(dashboard, k, v, formatOpts)}
                        </td>
                      </tr>
                    `)}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      `}
      <!-- YAML Editor & Read-Only Solr Query Slide-Over Drawer -->
      <${YamlEditorDrawer}
        target=${editorTarget}
        project=${project}
        dashFile=${dashFile}
        dashboard=${dashboard}
        isDirty=${isDirty}
        flowYamlText=${flowYamlText}
        flowError=${flowError}
        solrQueryText=${lastPayload ? JSON.stringify(lastPayload, null, 2) : ""}
        solrTiming=${result ? t("topbar.solrQueryTiming", { solr: result.qTime, total: roundTripMs }) : ""}
        schemaFields=${schemaFields}
        t=${t}
        onClose=${() => setEditorTarget(null)}
        onApplyDashboard=${handleApplyDashboard}
        onMarkSaved=${handleMarkSaved}
        onResetDashboard=${handleResetDashboard}
        onUpdateFlowYaml=${(txt) => setFlowYamlText(txt)}
      />
    </div>
  `;
}

render(html`<${App} />`, document.getElementById("root"));
