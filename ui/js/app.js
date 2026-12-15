import { html, render, useState, useReducer, useEffect, useCallback, useMemo, useRef } from "../vendor/htm-preact.mjs";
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
  compileSolrQuery,
  compileTypeaheadQuery,
  buildCsvExportParams,
  parseSolrResponse,
  resolveSearchFields,
  addSolrDateGap,
  parseCustomRange,
} from "./solr-compiler.js";
import { getFormatOptions } from "./metrics.js";
import {
  readStoredLanguage,
  writeStoredLanguage,
  resolveLanguage,
  createTranslator,
} from "./i18n/index.js";
import {
  navReducer,
  hasNavFilters,
  hasNavViewChanges,
  upsertPresetInDashboard,
  removePresetFromDashboard,
  groupChartRows,
} from "./nav-reducer.js";
import { TopBar } from "./components/TopBar.js";
import { FacetSidebar } from "./components/FacetSidebar.js";
import { ActiveFiltersBar } from "./components/ActiveFiltersBar.js";
import { PresetsBar } from "./components/PresetsBar.js";
import { KpiStrip } from "./components/KpiStrip.js";
import { ChartCard } from "./components/ChartCard.js";
import { PivotCard } from "./components/PivotCard.js";
import { RecordsTable } from "./components/RecordsTable.js";
import { RecordInspectorModal } from "./components/RecordInspectorModal.js";
import { YamlEditorDrawer } from "./components/YamlEditorDrawer.js";

const MAIN_SECTIONS = new Set(["charts", "pivots", "records_table"]);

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
  const [navState, dispatchNav] = useReducer(navReducer, null);
  const [customRanges, setCustomRanges] = useState({});
  const [invalidRanges, setInvalidRanges] = useState({});
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [autoRefreshPaused, setAutoRefreshPaused] = useState(false);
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
  const [flowFiles, setFlowFiles] = useState(["flow.yaml"]);
  const [factMap, setFactMap] = useState(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const debounceTimers = useRef({});
  const taTimer = useRef(null);
  const taAbortRef = useRef(null);
  const searchInputRef = useRef(null);
  const toolsMenuRef = useRef(null);
  const presetInputRef = useRef(null);
  const presetNoticeTimer = useRef(null);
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

  const lang = useMemo(
    () => resolveLanguage(dashboard, engineConfig, userLang),
    [dashboard, engineConfig, userLang]
  );

  const t = useMemo(() => createTranslator(lang), [lang]);

  const confirmDiscardIfDirty = useCallback(() => {
    if (!isDirty) return true;
    return window.confirm(t("topbar.unsavedConfirm"));
  }, [isDirty, t]);

  const selectProject = useCallback((nextProject, { force = false } = {}) => {
    if (!force && nextProject !== project && !confirmDiscardIfDirty()) return false;
    cancelTypeahead();
    setProject(nextProject);
    setDashboards([]);
    setDashFile("");
    setDashboard(null);
    setSavedDashboard(null);
    setIsDirty(false);
    setSidebarOpen(false);
    dispatchNav({ type: "INIT", dashboard: null });
    setResult(null);
    setFactMap(null);
    setFlowFiles(["flow.yaml"]);
    setEditorTarget(null);
    return true;
  }, [cancelTypeahead, confirmDiscardIfDirty, project]);

  const selectDashboard = useCallback((nextDash) => {
    if (nextDash === dashFile) return true;
    if (!confirmDiscardIfDirty()) return false;
    setDashFile(nextDash);
    return true;
  }, [confirmDiscardIfDirty, dashFile]);

  // 2a. Discover dashboards, indexed schema fields, and multi-fact field map (independent of engineConfig)
  useEffect(() => {
    if (!project) return;
    let cancelled = false;
    setError(null);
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
  }, [project]);

  // 2b. Optionally discover flow/*.yaml ONLY when expose_flow_yaml: true in engine/config.yaml
  useEffect(() => {
    if (!project) return;
    let cancelled = false;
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
        const init = navReducer(null, { type: "INIT", dashboard: spec, restored });
        dispatchNav({ type: "INIT", dashboard: spec, restored });
        setSearchDraft(init.q || "");
        setFacetSearchDraft({});
        setCustomRanges({});
        setInvalidRanges({});
        setAutoRefreshPaused(false);
        setActivePresetId(null);
        setPresetFormOpen(false);
        setPresetNameDraft("");
        setPresetNotice("");
        writeUrlState(project, dashFile, init, true);
        const yamlParam = initialYamlParam.current;
        initialYamlParam.current = null;
        if (yamlParam === "dashboard") {
          setEditorTarget({ mode: "dashboard", title: `Full Dashboard (${dashFile})` });
        } else if (yamlParam === "flow" && engineConfig?.expose_flow_yaml === true) {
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

  // 3b. Support browser Back / Forward navigation (guarding unsaved YAML changes)
  useEffect(() => {
    const onPopState = () => {
      const parsed = readUrlState();
      const changingProject = Boolean(parsed.project && parsed.project !== project);
      const changingDash = Boolean(parsed.dashFile && parsed.dashFile !== dashFile);
      if ((changingProject || changingDash) && !confirmDiscardIfDirty()) {
        if (project && dashFile && navState) writeUrlState(project, dashFile, navState, false);
        return;
      }
      if (changingProject) {
        pendingUrlNav.current = parsed.nav;
        initialUrl.current.dashFile = parsed.dashFile;
        selectProject(parsed.project, { force: true });
      } else if (changingDash) {
        pendingUrlNav.current = parsed.nav;
        setDashFile(parsed.dashFile);
      } else if (dashboard) {
        const next = navReducer(null, { type: "INIT", dashboard, restored: parsed.nav });
        dispatchNav({ type: "INIT", dashboard, restored: parsed.nav });
        setSearchDraft(next.q || "");
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [project, dashFile, dashboard, navState, confirmDiscardIfDirty, selectProject]);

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

  // 3d. Guard browser tab close / reload when dashboard YAML has unsaved edits
  useEffect(() => {
    if (!isDirty) return;
    const onBeforeUnload = (e) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [isDirty]);

  // 3e. Optional dashboard auto_refresh_sec polling (pauses when hidden, paused, or YAML drawer open)
  const rawAutoRefreshSec = Number(dashboard?.auto_refresh_sec);
  const autoRefreshSec = Number.isFinite(rawAutoRefreshSec) && rawAutoRefreshSec >= 2 ? rawAutoRefreshSec : 0;

  useEffect(() => {
    if (!autoRefreshSec || autoRefreshPaused || editorTarget) return;
    const id = setInterval(() => {
      if (!document.hidden) setRefreshTick((n) => n + 1);
    }, autoRefreshSec * 1000);
    return () => clearInterval(id);
  }, [autoRefreshSec, autoRefreshPaused, editorTarget]);

  // 3f. Global keyboard ergonomics: '/' focuses search input, Escape closes mobile filter drawer
  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.key === "Escape" && sidebarOpen) {
        setSidebarOpen(false);
        return;
      }
      if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
      const el = e.target;
      const tag = el?.tagName;
      if (
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        el?.isContentEditable ||
        el?.closest?.(".cm-editor")
      ) {
        return;
      }
      if (searchInputRef.current) {
        e.preventDefault();
        searchInputRef.current.focus();
        searchInputRef.current.select();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [sidebarOpen]);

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
  }, [project, dashFile, dashboard, navState, formatOpts, factMap, searchFieldsKey, refreshTick]);

  const toggleTerm = useCallback((field, value) => dispatchNav({ type: "TOGGLE_TERM", field, value }), []);
  const refinePair = useCallback((rowField, rowVal, colField, colVal) => dispatchNav({ type: "REFINE_PAIR", rowField, rowVal, colField, colVal }), []);
  const toggleHierarchy = useCallback((field, path) => dispatchNav({ type: "TOGGLE_HIERARCHY", field, path }), []);
  const browseHierarchy = useCallback((field, path) => dispatchNav({ type: "BROWSE_HIERARCHY", field, path }), []);
  const toggleRange = useCallback((field, start, end, label, inclusive = false) => dispatchNav({ type: "TOGGLE_RANGE", field, start, end, label, inclusive }), []);
  const toggleSort = useCallback((field) => dispatchNav({ type: "TOGGLE_SORT", field }), []);
  const closeInspector = useCallback(() => setSelectedDoc(null), []);

  const clearFacet = useCallback((field) => {
    dispatchNav({ type: "CLEAR_FACET", field });
    setCustomRanges((prev) => {
      if (!prev[field]) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
    setInvalidRanges((prev) => {
      if (!prev[field]) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  }, []);

  const applyCustomRange = useCallback((def) => {
    const draft = customRanges[def.field] || {};
    const parsed = parseCustomRange(def, draft.min, draft.max, formatOpts, t);
    if (!parsed) {
      setInvalidRanges((prev) => ({ ...prev, [def.field]: true }));
      return;
    }
    setInvalidRanges((prev) => {
      if (!prev[def.field]) return prev;
      const next = { ...prev };
      delete next[def.field];
      return next;
    });
    if (parsed.min !== (draft.min ?? "").trim() || parsed.max !== (draft.max ?? "").trim()) {
      setCustomRanges((prev) => ({ ...prev, [def.field]: { min: parsed.min, max: parsed.max } }));
    }
    dispatchNav({
      type: "SET_RANGE",
      field: def.field,
      start: parsed.start,
      end: parsed.end,
      label: parsed.label,
      inclusive: parsed.inclusive,
    });
  }, [customRanges, formatOpts, t]);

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

  const applyPreset = (preset) => {
    if (!dashboard) return;
    setActivePresetId(preset.id || preset.label || null);
    setSearchDraft(preset.q || "");
    dispatchNav({ type: "APPLY_PRESET", dashboard, preset });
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
    const res = upsertPresetInDashboard(dashboard, navState, presetNameDraft);
    if (!res) return;
    handleApplyDashboard(res.nextDashboard);
    setActivePresetId(res.id);
    setPresetFormOpen(false);
    setPresetNameDraft("");
    setPresetNotice(
      res.updated
        ? t("presets.updatedNotice", { label: res.label })
        : t("presets.addedNotice", { label: res.label })
    );
    clearTimeout(presetNoticeTimer.current);
    presetNoticeTimer.current = setTimeout(() => setPresetNotice(""), 6000);
  };

  const removePreset = (presetKey) => {
    const nextDash = removePresetFromDashboard(dashboard, presetKey);
    if (!nextDash) return;
    handleApplyDashboard(nextDash);
    if (activePresetId === presetKey) setActivePresetId(null);
  };

  const handleChartClick = useCallback((chartDef, bucket, seriesName = null) => {
    const cf = chartDef.facet;
    if (!cf) return;
    if ((chartDef.type === "stacked_bar" || chartDef.type === "stacked_area") && chartDef.stack_by?.field && seriesName) {
      toggleTerm(chartDef.stack_by.field, String(seriesName));
    }
    if (!cf.type || cf.type === "terms") {
      toggleTerm(cf.field, String(bucket.val));
    } else if (cf.type === "date_range") {
      const startIso = String(bucket.val);
      toggleRange(cf.field, startIso, addSolrDateGap(startIso, cf.gap || "+1MONTH"), bucket.label);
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
      dispatchNav({ type: "SET_FACET_SEARCH", field, value });
    }, 200);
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
        const titles = (raw.response?.docs || []).map((d) => d[titleField]).filter(Boolean);
        setSuggestions(dims.length > 0 || titles.length > 0 ? { dims: dims.slice(0, 6), titles } : null);
      } catch (e) {
        if (e?.name !== "AbortError" && !controller.signal.aborted) setSuggestions(null);
      }
    }, 180);
  };

  const handleSearchSubmit = (e) => {
    e.preventDefault();
    cancelTypeahead();
    dispatchNav({ type: "SET_QUERY", q: searchDraft });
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

  const clearAll = () => {
    if (!dashboard) return;
    cancelTypeahead();
    setActivePresetId(null);
    setSearchDraft("");
    setFacetSearchDraft({});
    dispatchNav({ type: "CLEAR_ALL", dashboard });
  };

  const hasFilters = hasNavFilters(navState);
  const activeFilterCount = useMemo(() => {
    if (!navState) return 0;
    let count = navState.q?.trim() ? 1 : 0;
    for (const vals of Object.values(navState.filters || {})) count += (vals || []).length;
    for (const paths of Object.values(navState.hierFilter || {})) {
      count += Array.isArray(paths) ? paths.length : (paths ? 1 : 0);
    }
    count += Object.keys(navState.rangeFilters || {}).length;
    return count;
  }, [navState]);
  const hasViewChanges = hasNavViewChanges(dashboard, navState);
  const orderedSections = dashboard ? Object.keys(dashboard).filter((k) => MAIN_SECTIONS.has(k)) : [];
  const chartRows = groupChartRows(result?.charts);
  const pageSize = dashboard?.records_table?.page_size || 25;
  const totalPages = result ? Math.max(1, Math.ceil(result.numFound / pageSize)) : 1;
  const isWindows = typeof navigator !== "undefined" && /win/i.test(navigator.userAgent || "");
  const flowIngestCmd = isWindows ? `engine\\bin\\flow.cmd run ${project}` : `./engine/bin/flow.sh run ${project}`;

  return html`
    <div>
      <${TopBar}
        project=${project}
        projects=${projects}
        dashFile=${dashFile}
        dashboards=${dashboards}
        dashboard=${dashboard}
        navState=${navState}
        engineConfig=${engineConfig}
        flowFiles=${flowFiles}
        result=${result}
        roundTripMs=${roundTripMs}
        lang=${lang}
        formatOpts=${formatOpts}
        t=${t}
        searchDraft=${searchDraft}
        searchInputRef=${searchInputRef}
        suggestions=${suggestions}
        isDirty=${isDirty}
        showToolsMenu=${showToolsMenu}
        editorTarget=${editorTarget}
        toolsMenuRef=${toolsMenuRef}
        autoRefreshSec=${autoRefreshSec}
        autoRefreshPaused=${autoRefreshPaused}
        activeFilterCount=${activeFilterCount}
        onToggleSidebar=${() => setSidebarOpen((v) => !v)}
        onSelectProject=${selectProject}
        onSelectDashboard=${selectDashboard}
        onRefresh=${() => setRefreshTick((n) => n + 1)}
        onToggleAutoRefreshPause=${() => setAutoRefreshPaused((v) => !v)}
        loading=${loading}
        onSearchInput=${handleSearchInput}
        onSearchSubmit=${handleSearchSubmit}
        onCancelTypeahead=${cancelTypeahead}
        onDismissSuggestions=${() => setSuggestions(null)}
        onSelectTypeaheadDim=${(field, val) => {
          cancelTypeahead();
          setSearchDraft("");
          toggleTerm(field, val);
        }}
        onSelectTypeaheadTitle=${(titleText) => {
          cancelTypeahead();
          setSearchDraft(titleText);
          dispatchNav({ type: "SET_QUERY", q: titleText });
        }}
        onToggleRollup=${(enabled) => dispatchNav({ type: "SET_ROLLUP", enabled })}
        onToggleToolsMenu=${() => setShowToolsMenu((v) => !v)}
        onOpenDashboardYaml=${() => {
          setShowToolsMenu(false);
          setEditorTarget({ mode: "dashboard", title: t("drawer.fullDashboardTitle", { file: dashFile }) });
        }}
        onOpenFlowYaml=${(fName) => {
          setShowToolsMenu(false);
          setFlowError(null);
          loadFlowYaml(project, fName)
            .then((txt) => setFlowYamlText(txt))
            .catch((e) => { setFlowYamlText(""); setFlowError(e.message); });
          setEditorTarget({ mode: "flow", fileName: fName, title: t("drawer.datasetTitle", { file: fName }) });
        }}
        onSelectLanguage=${handleSelectLanguage}
        onToggleSolrQuery=${() => {
          setShowToolsMenu(false);
          setEditorTarget((cur) => (cur?.mode === "solr_query" ? null : { mode: "solr_query", title: t("solrQuery.title") }));
        }}
        onCloseToolsMenu=${() => setShowToolsMenu(false)}
      />

      ${loading && html`<div class="top-loading-bar" role="progressbar" aria-label="Loading"></div>`}

      ${sidebarOpen && html`<div class="sidebar-backdrop" onClick=${() => setSidebarOpen(false)}></div>`}

      <div class="workspace">
        <${FacetSidebar}
          facets=${result?.facets}
          navState=${navState}
          facetSearchDraft=${facetSearchDraft}
          customRanges=${customRanges}
          invalidRanges=${invalidRanges}
          sidebarOpen=${sidebarOpen}
          formatOpts=${formatOpts}
          t=${t}
          onCloseSidebar=${() => setSidebarOpen(false)}
          onClearFacet=${clearFacet}
          onToggleFacetSort=${(field, currentSort) => dispatchNav({ type: "TOGGLE_FACET_SORT", field, currentSort })}
          onEditFacet=${(facetIdx, def) => setEditorTarget({ mode: "component", section: "facets", index: facetIdx, title: t("drawer.facetTitle", { name: def.label }) })}
          onBrowseHierarchy=${browseHierarchy}
          onToggleHierarchy=${toggleHierarchy}
          onFacetSearchInput=${handleFacetSearchInput}
          onCustomRangeInput=${(field, bound, val) => {
            setCustomRanges((p) => ({ ...p, [field]: { ...p[field], [bound]: val } }));
            setInvalidRanges((prev) => {
              if (!prev[field]) return prev;
              const next = { ...prev };
              delete next[field];
              return next;
            });
          }}
          onApplyCustomRange=${applyCustomRange}
          onToggleRange=${toggleRange}
          onToggleTerm=${toggleTerm}
          onExpandFacetLimit=${(field, currentLimit, step) => dispatchNav({ type: "EXPAND_FACET_LIMIT", field, currentLimit, step })}
          onResetFacetLimit=${(field) => dispatchNav({ type: "RESET_FACET_LIMIT", field })}
        />

        <main class="main-col">
          ${error && html`
            <div class="error-banner" role="alert">
              <span>${error}</span>
              <div class="error-banner-actions">
                <button type="button" class="btn" onClick=${() => setRefreshTick((n) => n + 1)}>${t("error.retry")}</button>
                <button type="button" class="btn" onClick=${() => setError(null)}>${t("error.dismiss")}</button>
              </div>
            </div>
          `}

          ${project && result && result.numFound === 0 && !hasFilters && !loading && html`
            <div class="empty-project-card">
              <strong>${t("table.emptyTitle")}</strong>
              <span>${t("table.emptyProject", { cmd: flowIngestCmd })}</span>
            </div>
          `}

          ${hasFilters && html`
            <${ActiveFiltersBar}
              dashboard=${dashboard}
              navState=${navState}
              factMap=${factMap}
              formatOpts=${formatOpts}
              t=${t}
              onClearSearch=${() => { setSearchDraft(""); dispatchNav({ type: "SET_QUERY", q: "" }); }}
              onClearFacet=${clearFacet}
              onToggleTerm=${toggleTerm}
              onToggleRange=${toggleRange}
              onClearAll=${clearAll}
            />
          `}

          ${dashboard && ((dashboard.presets?.length || 0) > 0 || hasViewChanges || presetFormOpen || presetNotice) && html`
            <${PresetsBar}
              presets=${dashboard.presets}
              activePresetId=${activePresetId}
              hasViewChanges=${hasViewChanges}
              presetFormOpen=${presetFormOpen}
              presetNameDraft=${presetNameDraft}
              presetNotice=${presetNotice}
              presetInputRef=${presetInputRef}
              t=${t}
              onApplyPreset=${applyPreset}
              onRemovePreset=${removePreset}
              onOpenSavePresetForm=${openSavePresetForm}
              onSavePreset=${handleSavePreset}
              onPresetNameInput=${setPresetNameDraft}
              onClosePresetForm=${() => setPresetFormOpen(false)}
              onViewDashboardYaml=${() => setEditorTarget({ mode: "dashboard", title: t("drawer.fullDashboardTitle", { file: dashFile }) })}
            />
          `}

          <${KpiStrip}
            kpis=${result?.kpis}
            formatOpts=${formatOpts}
            t=${t}
            onEditYaml=${() => setEditorTarget({ mode: "component", section: "kpis", title: t("drawer.kpisTitle") })}
          />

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

            if (sec === "pivots" && result?.pivots?.length > 0) {
              return result.pivots.map((pv, pivotIdx) => html`
                <${PivotCard}
                  key=${pv.def.id}
                  pivot=${pv}
                  formatOpts=${formatOpts}
                  t=${t}
                  onCellClick=${(rowField, rowVal, colField, colVal) => refinePair(rowField, rowVal, colField, colVal)}
                  onSingleRefine=${(field, val) => toggleTerm(field, val)}
                  onEditYaml=${() => setEditorTarget({
                    mode: "component",
                    section: "pivots",
                    index: pivotIdx,
                    title: t("drawer.pivotTitle", { name: pv.def.title }),
                  })}
                />
              `);
            }

            if (sec === "records_table") {
              return html`
                <${RecordsTable}
                  key="sec-records-table"
                  dashboard=${dashboard}
                  navState=${navState}
                  result=${result}
                  schemaFields=${schemaFields}
                  formatOpts=${formatOpts}
                  exporting=${exporting}
                  totalPages=${totalPages}
                  hasFilters=${hasFilters}
                  t=${t}
                  onToggleSort=${toggleSort}
                  onSelectDoc=${setSelectedDoc}
                  onExportCsv=${handleExportCsv}
                  onEditYaml=${() => setEditorTarget({ mode: "component", section: "records_table", title: t("drawer.recordsTableTitle") })}
                  onPageChange=${(page) => dispatchNav({ type: "SET_PAGE", page })}
                  onClearAll=${clearAll}
                />
              `;
            }

            return null;
          })}
        </main>
      </div>

      <${RecordInspectorModal}
        doc=${selectedDoc}
        dashboard=${dashboard}
        formatOpts=${formatOpts}
        t=${t}
        onClose=${closeInspector}
      />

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
