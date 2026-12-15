import { html, useState, useEffect, useRef, useCallback } from "../../vendor/htm-preact.mjs";
import { parseYamlText, dumpYaml } from "../discovery.js";
import {
  getYamlAutocompleteContext,
  applyYamlAutocomplete,
  findAddableSections,
  insertSectionItem,
} from "../yaml-assist.js";
import {
  loadYamlSchemas,
  validateYamlDocument,
  isHierarchiesFileName,
  setValidatorConstructor,
} from "../yaml-validator.js";
import { TrashIcon } from "./Icons.js";

let cm6ModulePromise = null;

function loadCm6() {
  if (!cm6ModulePromise) {
    cm6ModulePromise = import("../../vendor/cm6-yaml.mjs").then((mod) => {
      if (mod?.Validator) setValidatorConstructor(mod.Validator);
      return mod;
    });
  }
  return cm6ModulePromise;
}

export function buildFlowRunCommand(project, fileName = "flow.yaml", isWindows = false) {
  const bin = isWindows ? ".\\engine\\bin\\flow.cmd" : "./engine/bin/flow.sh";
  const skipFileFlag = !fileName || fileName === "flow.yaml" || fileName === "flow.yml" || isHierarchiesFileName(fileName);
  const fileFlag = skipFileFlag ? "" : ` --file ${fileName}`;
  return `${bin} run ${project}${fileFlag}`;
}

function triggerDownload(filename, content) {
  const blob = new Blob([content], { type: "text/yaml;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function extractComponent(dash, section, index) {
  if (section === "kpis") return dash.kpis || [];
  if (section === "presets") return dash.presets || [];
  if (section === "records_table") return dash.records_table || {};
  if (section === "facets") return (dash.facets || [])[index];
  if (section === "charts") return (dash.charts || [])[index];
  if (section === "pivots") return (dash.pivots || [])[index];
  return dash;
}

/**
 * Computes a minimal single-range CodeMirror change between oldDoc and newDoc
 * so replacing an option or inserting a section item preserves unrelated code folds.
 */
function computeMinimalChange(oldDoc, newDoc) {
  let start = 0;
  const minLen = Math.min(oldDoc.length, newDoc.length);
  while (start < minLen && oldDoc.charCodeAt(start) === newDoc.charCodeAt(start)) {
    start++;
  }
  let oldEnd = oldDoc.length;
  let newEnd = newDoc.length;
  while (oldEnd > start && newEnd > start && oldDoc.charCodeAt(oldEnd - 1) === newDoc.charCodeAt(newEnd - 1)) {
    oldEnd--;
    newEnd--;
  }
  return { from: start, to: oldEnd, insert: newDoc.slice(start, newEnd) };
}

function createCm6ThemeAndHighlight(cm6) {
  const { EditorView, HighlightStyle, tags } = cm6;
  const darkYamlHighlight = HighlightStyle.define([
    { tag: [tags.propertyName, tags.attributeName], color: "#7dd3fc" },
    { tag: [tags.string, tags.special(tags.string)], color: "#86efac" },
    { tag: [tags.number, tags.integer, tags.float], color: "#fcd34d" },
    { tag: [tags.bool, tags.null, tags.atom], color: "#f9a8d4" },
    { tag: [tags.comment], color: "#64748b", fontStyle: "italic" },
    { tag: [tags.punctuation, tags.separator, tags.bracket], color: "#94a3b8" },
    { tag: [tags.keyword, tags.operator], color: "#c4b5fd" },
  ]);

  const darkDrawerTheme = EditorView.theme({
    "&": {
      height: "100%",
      width: "100%",
      backgroundColor: "#0f172a",
      color: "#e2e8f0",
      fontSize: "12.5px",
      fontFamily: "ui-monospace, SFMono-Regular, Consolas, Menlo, monospace",
      borderRadius: "8px",
      border: "1px solid #334155",
      overflow: "hidden",
    },
    "&.cm-focused": {
      outline: "2px solid #38bdf8",
      outlineOffset: "-1px",
    },
    ".cm-scroller": {
      overflow: "auto",
      lineHeight: "20px",
      fontFamily: "inherit",
    },
    ".cm-content": {
      padding: "10px 4px",
      caretColor: "#38bdf8",
    },
    ".cm-gutters": {
      backgroundColor: "#0b1220",
      color: "#64748b",
      borderRight: "1px solid #1e293b",
      paddingRight: "2px",
    },
    ".cm-activeLine": {
      backgroundColor: "rgba(56, 189, 248, 0.08)",
    },
    ".cm-activeLineGutter": {
      backgroundColor: "rgba(56, 189, 248, 0.14)",
      color: "#cbd5e1",
    },
    ".cm-selectionBackground, ::selection": {
      backgroundColor: "rgba(37, 99, 235, 0.42) !important",
    },
    ".cm-cursor": {
      borderLeftColor: "#38bdf8",
    },
    ".cm-foldPlaceholder": {
      backgroundColor: "#1e293b",
      border: "1px solid #334155",
      color: "#94a3b8",
      padding: "0 4px",
      borderRadius: "4px",
    },
    ".cm-tooltip": {
      backgroundColor: "#1e293b",
      border: "1px solid #475569",
      borderRadius: "7px",
      color: "#e2e8f0",
      boxShadow: "0 12px 28px rgba(2, 6, 23, 0.55)",
    },
    ".cm-tooltip-autocomplete > ul": {
      fontFamily: "ui-monospace, SFMono-Regular, Consolas, Menlo, monospace",
      fontSize: "12px",
      maxHeight: "230px",
    },
    ".cm-tooltip-autocomplete > ul > li": {
      padding: "4px 9px",
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      gap: "10px",
    },
    ".cm-tooltip-autocomplete > ul > li[aria-selected]": {
      backgroundColor: "#2563eb",
      color: "#ffffff",
    },
    ".cm-completionDetail": {
      fontSize: "10px",
      fontWeight: "700",
      textTransform: "uppercase",
      opacity: "0.78",
      marginLeft: "8px",
    },
    ".cm-diagnostic-error": {
      borderLeft: "3px solid #ef4444",
      padding: "4px 8px",
      fontSize: "12px",
    },
    ".cm-diagnostic-warning": {
      borderLeft: "3px solid #f59e0b",
      padding: "4px 8px",
      fontSize: "12px",
    },
  }, { dark: true });

  return { darkDrawerTheme, darkYamlHighlight };
}

function buildInlineAddPlugin(cm6, targetRef, trRef, onAdd) {
  const { WidgetType, ViewPlugin, Decoration, RangeSetBuilder } = cm6;

  class InlineAddWidget extends WidgetType {
    constructor(sec, label) {
      super();
      this.sec = sec;
      this.label = label;
    }

    eq(other) {
      return (
        other.sec.section === this.sec.section &&
        other.sec.endLine === this.sec.endLine &&
        other.label === this.label
      );
    }

    toDOM(view) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "yaml-inline-add-btn";
      btn.title = this.label;
      btn.setAttribute("aria-label", this.label);
      btn.innerHTML =
        '<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M8 3.2v9.6M3.2 8h9.6" /></svg>';
      btn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        onAdd(view, this.sec);
      });
      return btn;
    }

    ignoreEvent() {
      return true;
    }
  }

  return ViewPlugin.fromClass(
    class {
      constructor(view) {
        this.decorations = this.compute(view);
      }
      update(update) {
        if (update.docChanged || update.viewportChanged) {
          this.decorations = this.compute(update.view);
        }
      }
      compute(view) {
        const target = targetRef.current;
        if (!target || target.mode === "solr_query" || target.mode === "flow") {
          return Decoration.none;
        }
        const docText = view.state.doc.toString();
        const sections = findAddableSections(docText, target);
        if (sections.length === 0) return Decoration.none;

        const builder = new RangeSetBuilder();
        const tr = trRef.current;
        const sorted = [...sections].sort((a, b) => a.endLine - b.endLine);
        for (const sec of sorted) {
          const lineNo = sec.endLine + 1;
          if (lineNo < 1 || lineNo > view.state.doc.lines) continue;
          const line = view.state.doc.line(lineNo);
          const label = tr(`drawer.inlineAdd.${sec.section}`);
          builder.add(
            line.to,
            line.to,
            Decoration.widget({
              widget: new InlineAddWidget(sec, label),
              side: 1,
            })
          );
        }
        return builder.finish();
      }
    },
    { decorations: (v) => v.decorations }
  );
}

/**
 * Focused YAML / JSON Editor Drawer powered by lazy-loaded offline CodeMirror 6
 * + Draft-07 JSON Schema linting (0 KiB startup cost for read-only viewers).
 */
export function YamlEditorDrawer({
  target,          // { mode: "component" | "dashboard" | "flow" | "solr_query", title, section?, index?, fileName? }
  project,
  dashFile,
  dashboard,
  isDirty,
  flowYamlText,
  flowError,
  solrQueryText,
  solrTiming,
  schemaFields,
  t,
  onClose,
  onApplyDashboard,
  onMarkSaved,
  onResetDashboard,
  onUpdateFlowYaml,
}) {
  const [text, setText] = useState("");
  const [parseError, setParseError] = useState(null);
  const [schemaDiagnostics, setSchemaDiagnostics] = useState([]);
  const [statusMsg, setStatusMsg] = useState("");

  const cmHostRef = useRef(null);
  const cm6Ref = useRef(null);
  const viewRef = useRef(null);
  const mountedTargetRef = useRef(null);
  const skipNextSelfRemountRef = useRef(false);
  const initialTextRef = useRef("");
  const textRef = useRef("");
  const fileHandles = useRef({});
  const schemasRef = useRef({ dashboard: null, flow: null });
  const targetRef = useRef(target);
  const schemaFieldsRef = useRef(schemaFields || []);
  const tr = t || ((k) => k);
  const trRef = useRef(tr);

  targetRef.current = target;
  schemaFieldsRef.current = schemaFields || [];
  trRef.current = tr;
  textRef.current = text;

  const buildFullDashboardFromEditor = useCallback((rawText) => {
    const parsed = parseYamlText(rawText);
    if (target.mode === "dashboard") {
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error(tr("drawer.errDashboardObject"));
      }
      return parsed;
    }
    const nextDash = JSON.parse(JSON.stringify(dashboard));
    if (target.mode === "component") {
      if (target.section === "kpis") {
        if (!Array.isArray(parsed)) throw new Error(tr("drawer.errKpisList"));
        nextDash.kpis = parsed;
      } else if (target.section === "presets") {
        if (!Array.isArray(parsed)) throw new Error(tr("drawer.errPresetsList"));
        nextDash.presets = parsed;
      } else if (target.section === "records_table") {
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error(tr("drawer.errRecordsTableObject"));
        }
        nextDash.records_table = parsed;
      } else if (target.section === "facets" || target.section === "charts" || target.section === "pivots") {
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error(tr("drawer.errComponentObject"));
        }
        const arr = [...(nextDash[target.section] || [])];
        arr[target.index] = parsed;
        nextDash[target.section] = arr;
      }
      return nextDash;
    }
    return dashboard;
  }, [target, dashboard, tr]);

  const handleCloseWithApply = useCallback(() => {
    if (!target) return;
    if (target.mode === "solr_query") {
      onClose();
      return;
    }
    const currentText = viewRef.current ? viewRef.current.state.doc.toString() : textRef.current;
    const isModified = currentText !== initialTextRef.current;

    if (!isModified) {
      onClose();
      return;
    }

    try {
      if (target.mode === "flow") {
        const parsed = parseYamlText(currentText);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error(tr("drawer.errFlowObject"));
        }
        onUpdateFlowYaml(currentText);
        setParseError(null);
        onClose();
        return;
      }
      const nextDash = buildFullDashboardFromEditor(currentText);
      setParseError(null);
      onApplyDashboard(nextDash);
      onClose();
    } catch (e) {
      setParseError(e.message);
    }
  }, [target, buildFullDashboardFromEditor, onApplyDashboard, onUpdateFlowYaml, onClose, tr]);

  const closeApplyRef = useRef(handleCloseWithApply);
  closeApplyRef.current = handleCloseWithApply;

  // Lazy-load CodeMirror 6 + shared Draft-07 JSON Schemas on first drawer open,
  // and mount EditorView (skipping destructive remount on self-originated Save/Download updates).
  useEffect(() => {
    if (!target) {
      if (viewRef.current) {
        viewRef.current.destroy();
        viewRef.current = null;
      }
      mountedTargetRef.current = null;
      skipNextSelfRemountRef.current = false;
      setParseError(null);
      setSchemaDiagnostics([]);
      setStatusMsg("");
      return;
    }

    let initial = "";
    if (target.mode === "solr_query") {
      initial = solrQueryText ?? "";
    } else if (target.mode === "flow") {
      initial = flowYamlText ?? "";
    } else if (target.mode === "dashboard") {
      initial = dashboard ? dumpYaml(dashboard) : "";
    } else if (target.mode === "component" && dashboard) {
      const snippet = extractComponent(dashboard, target.section, target.index);
      initial = snippet !== undefined ? dumpYaml(snippet) : "";
    }

    // Preserve active CodeMirror 6 instance (undo stack, cursor, folds, statusMsg) on self-originated Save/Download
    if (skipNextSelfRemountRef.current && viewRef.current && mountedTargetRef.current === target) {
      skipNextSelfRemountRef.current = false;
      initialTextRef.current = viewRef.current.state.doc.toString();
      return;
    }

    setParseError(null);
    setSchemaDiagnostics([]);
    setStatusMsg("");
    initialTextRef.current = initial;
    textRef.current = initial;
    setText(initial);

    let cancelled = false;

    Promise.all([loadCm6(), loadYamlSchemas()]).then(([cm6, loadedSchemas]) => {
      if (cancelled) return;
      cm6Ref.current = cm6;
      schemasRef.current = loadedSchemas;

      const host = cmHostRef.current;
      if (!host) return;

      if (viewRef.current) {
        viewRef.current.destroy();
        viewRef.current = null;
      }

      const {
        EditorState,
        EditorView,
        keymap,
        lineNumbers,
        highlightActiveLine,
        highlightActiveLineGutter,
        drawSelection,
        defaultKeymap,
        history,
        historyKeymap,
        indentWithTab,
        syntaxHighlighting,
        indentOnInput,
        bracketMatching,
        foldGutter,
        foldKeymap,
        indentUnit,
        yaml,
        json,
        linter,
        lintGutter,
        forceLinting,
        autocompletion,
        completionKeymap,
        startCompletion,
      } = cm6;

      const { darkDrawerTheme, darkYamlHighlight } = createCm6ThemeAndHighlight(cm6);
      const isReadOnlyMode = target.mode === "solr_query";

      const yamlCompletionSource = (context) => {
        const docText = context.state.doc.toString();
        const ctx = getYamlAutocompleteContext(docText, context.pos, targetRef.current, schemaFieldsRef.current);
        if (!ctx || !ctx.options || ctx.options.length === 0) return null;

        return {
          from: ctx.replaceFrom,
          to: ctx.replaceTo,
          filter: false,
          options: ctx.options.map((opt) => {
            const meta = ctx.optionMeta?.[opt] || null;
            return {
              label: opt,
              detail: meta?.group || (ctx.exactMatch === opt ? "✓" : ""),
              info: meta?.type ? `${opt} (${meta.type})` : undefined,
              apply: (view) => {
                const curDoc = view.state.doc.toString();
                const freshCtx =
                  getYamlAutocompleteContext(curDoc, view.state.selection.main.head, targetRef.current, schemaFieldsRef.current) || ctx;
                const { nextText, nextCursorPos } = applyYamlAutocomplete(curDoc, freshCtx, opt);
                view.dispatch({
                  changes: computeMinimalChange(curDoc, nextText),
                  selection: { anchor: nextCursorPos },
                });
              },
            };
          }),
        };
      };

      const schemaLinter = linter(
        (view) => {
          const curTarget = targetRef.current;
          if (!curTarget || curTarget.mode === "solr_query") return [];
          const docText = view.state.doc.toString();
          const diags = validateYamlDocument(docText, curTarget, schemasRef.current);
          setSchemaDiagnostics(diags);
          const docLen = view.state.doc.length;
          return diags.map((d) => {
            const from = Math.max(0, Math.min(docLen, d.from));
            const to = Math.max(from, Math.min(docLen, Math.max(d.to, Math.min(docLen, from + 1))));
            return {
              from,
              to,
              severity: d.severity || "error",
              message: d.path && d.path !== "/" ? `${d.path}: ${d.message}` : d.message,
            };
          });
        },
        { delay: 220 }
      );

      const handleInlineAdd = (view, sec) => {
        const curDoc = view.state.doc.toString();
        const { nextText, selectionStart, selectionEnd } = insertSectionItem(
          curDoc,
          sec,
          schemaFieldsRef.current
        );
        view.dispatch({
          changes: computeMinimalChange(curDoc, nextText),
          selection: { anchor: selectionStart, head: selectionEnd },
          scrollIntoView: true,
        });
        view.focus();
      };

      const extensions = [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        drawSelection(),
        bracketMatching(),
        foldGutter(),
        indentUnit.of("  "),
        darkDrawerTheme,
        syntaxHighlighting(darkYamlHighlight),
        isReadOnlyMode ? json() : yaml(),
      ];

      if (isReadOnlyMode) {
        extensions.push(
          EditorState.readOnly.of(true),
          EditorView.editable.of(false),
          keymap.of([...foldKeymap])
        );
      } else {
        extensions.push(
          history(),
          indentOnInput(),
          lintGutter(),
          schemaLinter,
          autocompletion({
            override: [yamlCompletionSource],
            activateOnTyping: true,
            icons: false,
            maxRenderedOptions: 40,
          }),
          buildInlineAddPlugin(cm6, targetRef, trRef, handleInlineAdd),
          keymap.of([
            {
              key: "Mod-Enter",
              run: () => {
                closeApplyRef.current();
                return true;
              },
            },
            ...completionKeymap,
            {
              key: "Escape",
              run: () => {
                closeApplyRef.current();
                return true;
              },
            },
            ...defaultKeymap,
            ...historyKeymap,
            ...foldKeymap,
            indentWithTab,
          ]),
          EditorView.domEventHandlers({
            mouseup: (_event, view) => {
              requestAnimationFrame(() => {
                if (!viewRef.current || !view.state.selection.main.empty) return;
                const docText = view.state.doc.toString();
                const pos = view.state.selection.main.head;
                const ctx = getYamlAutocompleteContext(docText, pos, targetRef.current, schemaFieldsRef.current);
                if (ctx && ctx.options.length > 0) {
                  startCompletion(view);
                }
              });
              return false;
            },
          }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) {
              const next = update.state.doc.toString();
              textRef.current = next;
              setText(next);
              setStatusMsg("");
              try {
                parseYamlText(next);
                setParseError(null);
              } catch (e) {
                setParseError(e.message);
              }
            }
          })
        );
      }

      const view = new EditorView({
        state: EditorState.create({ doc: initial, extensions }),
        parent: host,
      });
      viewRef.current = view;
      mountedTargetRef.current = target;

      if (!isReadOnlyMode) {
        forceLinting(view);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [target, dashboard, flowYamlText, solrQueryText]);

  // Destroy EditorView cleanly if the component itself unmounts
  useEffect(() => {
    return () => {
      if (viewRef.current) {
        viewRef.current.destroy();
        viewRef.current = null;
      }
    };
  }, []);

  // Escape closes autocomplete first (handled by CM6 completionKeymap), then closes & applies the drawer
  useEffect(() => {
    if (!target) return;
    const onKey = (e) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        const view = viewRef.current;
        const cm6 = cm6Ref.current;
        if (view && cm6 && cm6.completionStatus(view.state) !== null) {
          return;
        }
        e.preventDefault();
        closeApplyRef.current();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [target]);

  if (!target) return null;

  const handleRemoveComponent = () => {
    if (target.mode !== "component") return;
    if (!["facets", "charts", "pivots"].includes(target.section)) return;
    const nextDash = JSON.parse(JSON.stringify(dashboard));
    const arr = [...(nextDash[target.section] || [])];
    arr.splice(target.index, 1);
    nextDash[target.section] = arr;
    onApplyDashboard(nextDash);
    onClose();
  };

  const getSavePayload = () => {
    const currentText = viewRef.current ? viewRef.current.state.doc.toString() : text;
    if (target.mode === "flow") {
      parseYamlText(currentText);
      const flowName = target.fileName || "flow.yaml";
      return { filename: flowName, content: currentText, handleKey: `${project}::${flowName}` };
    }
    const nextDash = buildFullDashboardFromEditor(currentText);
    const outName = dashFile && dashFile.toLowerCase().endsWith(".json")
      ? dashFile.replace(/\.json$/i, ".yaml")
      : (dashFile || "dashboard.yaml");
    return { filename: outName, content: dumpYaml(nextDash), handleKey: `${project}::${outName}`, nextDash };
  };

  const handleDownload = () => {
    try {
      const { filename, content, nextDash } = getSavePayload();
      triggerDownload(filename, content);
      skipNextSelfRemountRef.current = true;
      initialTextRef.current = viewRef.current ? viewRef.current.state.doc.toString() : content;
      if (target.mode !== "flow" && nextDash) {
        onApplyDashboard(nextDash);
      } else if (target.mode === "flow") {
        onUpdateFlowYaml(content);
      }
      setStatusMsg(tr("drawer.downloaded", { file: filename }));
    } catch (e) {
      setParseError(e.message);
    }
  };

  const handleSaveToFile = async () => {
    try {
      const { filename, content, handleKey, nextDash } = getSavePayload();

      if (typeof window.showSaveFilePicker === "function") {
        let handle = fileHandles.current[handleKey];
        if (!handle) {
          handle = await window.showSaveFilePicker({
            suggestedName: filename,
            types: [{ description: "YAML File", accept: { "text/yaml": [".yaml", ".yml"] } }],
          });
          fileHandles.current[handleKey] = handle;
        }
        const writable = await handle.createWritable();
        await writable.write(content);
        await writable.close();

        // Only mutate live state AFTER disk write succeeds (canceling picker leaves state untouched)
        skipNextSelfRemountRef.current = true;
        initialTextRef.current = viewRef.current ? viewRef.current.state.doc.toString() : content;
        if (target.mode !== "flow" && nextDash) {
          onApplyDashboard(nextDash);
          if (onMarkSaved) onMarkSaved(nextDash);
        } else if (target.mode === "flow") {
          onUpdateFlowYaml(content);
        }
        setStatusMsg(tr("drawer.savedDirectly", { file: handle.name }));
      } else {
        triggerDownload(filename, content);
        skipNextSelfRemountRef.current = true;
        initialTextRef.current = viewRef.current ? viewRef.current.state.doc.toString() : content;
        if (target.mode !== "flow" && nextDash) {
          onApplyDashboard(nextDash);
        } else if (target.mode === "flow") {
          onUpdateFlowYaml(content);
        }
        setStatusMsg(tr("drawer.downloaded", { file: filename }));
      }
    } catch (e) {
      if (e.name !== "AbortError") setParseError(e.message);
    }
  };

  const isWindowsClient = typeof navigator !== "undefined" && /Win/i.test(navigator.platform || navigator.userAgent || "");
  const flowRunCmd = buildFlowRunCommand(project, target?.fileName, isWindowsClient);

  const copyFlowCmd = () => {
    navigator.clipboard?.writeText(flowRunCmd);
    setStatusMsg(tr("drawer.copied", { cmd: flowRunCmd }));
  };

  const copySolrJson = () => {
    const currentText = viewRef.current ? viewRef.current.state.doc.toString() : text;
    navigator.clipboard?.writeText(currentText);
    setStatusMsg(tr("solrQuery.copied"));
  };

  const isReadOnly = target.mode === "solr_query";
  const isFileMode = target.mode === "dashboard" || target.mode === "flow";
  const isModified = !isReadOnly && text !== initialTextRef.current;
  const canDelete = target.mode === "component" && ["facets", "charts", "pivots"].includes(target.section);
  const canDiscard = !isReadOnly && (isModified || Boolean(parseError));
  const canReset = target.mode === "dashboard" && isDirty;
  const canDirectSave = typeof window.showSaveFilePicker === "function";
  const showFooter = isReadOnly || isFileMode || canDelete || canDiscard || canReset;
  const schemaErrors = schemaDiagnostics.filter((d) => d.severity === "error");

  return html`
    <div class="drawer-backdrop" onClick=${handleCloseWithApply}>
      <aside class="drawer-panel" onClick=${(e) => e.stopPropagation()}>
        <div class="drawer-header">
          <div>
            <div class="drawer-title">
              ${target.title || tr("drawer.defaultTitle")}
              ${!isReadOnly && target.mode !== "flow" && (isDirty || isModified) && html`<span class="dirty-badge">${tr("topbar.unsaved")}</span>`}
            </div>
            <div class="drawer-subtitle">
              ${isReadOnly
                ? `POST /solr/${project}/query${solrTiming ? ` · ${solrTiming}` : ""}`
                : target.mode === "flow"
                  ? `projects/${project}/flow/${target.fileName || "flow.yaml"}`
                  : `projects/${project}/dashboards/${dashFile}`}
            </div>
          </div>
          <button
            class="btn"
            onClick=${handleCloseWithApply}
            title=${isModified ? tr("drawer.closeApplyTooltip") : tr("drawer.closeTooltip")}
          >
            ${tr("common.close")}
          </button>
        </div>

        <!-- Body -->
        <div class="drawer-body">
          ${target.mode === "flow" && flowError && html`
            <div class="error-banner" style="margin-bottom:8px;">${flowError}</div>
          `}

          <div class="yaml-editor-wrap ${isReadOnly ? "yaml-editor-readonly" : ""}">
            <div class="cm-host" ref=${cmHostRef}></div>
          </div>

          ${parseError && html`<div class="yaml-error">${parseError}</div>`}
          ${!parseError && schemaErrors.length > 0 && html`
            <div class="yaml-schema-summary" role="status">
              <strong>${tr("drawer.schemaErrors", { n: schemaErrors.length })}</strong>
              <span>
                L${schemaErrors[0].line + 1}: ${schemaErrors[0].path && schemaErrors[0].path !== "/" ? `${schemaErrors[0].path} — ` : ""}${schemaErrors[0].message}
              </span>
            </div>
          `}
          ${statusMsg && !parseError && html`<div class="yaml-status">${statusMsg}</div>`}
        </div>

        <!-- Footer Actions (only shown when relevant) -->
        ${showFooter && html`
          <div class="drawer-footer">
            <div class="drawer-actions-left">
              ${canDiscard && html`
                <button class="btn" onClick=${onClose} title=${tr("drawer.discardTooltip")}>
                  ${tr("common.discard")}
                </button>
              `}
              ${canReset && html`
                <button class="btn" onClick=${onResetDashboard} title=${tr("drawer.resetTooltip")}>
                  ${tr("common.reset")}
                </button>
              `}
              ${canDelete && html`
                <button
                  class="icon-danger-btn"
                  onClick=${handleRemoveComponent}
                  title=${tr("drawer.removeTooltip")}
                  aria-label=${tr("drawer.removeTooltip")}
                >
                  <${TrashIcon} size=${14} />
                </button>
              `}
            </div>

            ${isReadOnly && html`
              <div class="drawer-actions-right">
                <button class="btn" onClick=${copySolrJson}>
                  ${tr("solrQuery.copyJson")}
                </button>
              </div>
            `}

            ${isFileMode && html`
              <div class="drawer-actions-right">
                <button class="btn" disabled=${Boolean(parseError)} onClick=${handleDownload}>
                  ${tr("drawer.downloadYaml")}
                </button>
                ${canDirectSave && html`
                  <button class="btn btn-save" disabled=${Boolean(parseError)} onClick=${handleSaveToFile}>
                    ${tr("drawer.saveToFile")}
                  </button>
                `}
              </div>
            `}
          </div>
        `}

        ${target.mode === "flow" && html`
          <div class="drawer-hint">
            <span>${tr("drawer.flowHint")}</span>
            <code class="hint-cmd" onClick=${copyFlowCmd} title=${tr("drawer.clickToCopy")}>${flowRunCmd}</code>
          </div>
        `}
      </aside>
    </div>
  `;
}
