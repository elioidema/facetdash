import { html, useState, useEffect, useRef, useCallback, useMemo } from "../../vendor/htm-preact.mjs";
import { parseYamlText, dumpYaml } from "../discovery.js";
import {
  getYamlAutocompleteContext,
  applyYamlAutocomplete,
  findAddableSections,
  insertSectionItem,
} from "../yaml-assist.js";
import { TrashIcon, PlusIcon } from "./Icons.js";

export function buildFlowRunCommand(project, fileName = "flow.yaml", isWindows = false) {
  const bin = isWindows ? ".\\engine\\bin\\flow.cmd" : "./engine/bin/flow.sh";
  const fileFlag = fileName && fileName !== "flow.yaml" ? ` --file ${fileName}` : "";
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
 * Focused YAML Editor Drawer:
 *   - Opens strictly to the clicked target (component, full dashboard, or flow.yaml)
 *   - Auto-applies valid edits live on close (Close button, backdrop click, Escape, or Ctrl/Cmd+Enter)
 *   - Shows fixed-option autocomplete dropdowns when editing enumerated YAML fields
 *   - Renders inline `+` icons at the end of list sections directly inside the code editor
 */
export function YamlEditorDrawer({
  target,          // { mode: "component" | "dashboard" | "flow" | "solr_query", title, section?, index? }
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
  const [statusMsg, setStatusMsg] = useState("");
  const [ac, setAc] = useState(null);
  const [acIndex, setAcIndex] = useState(0);
  const [caretLine, setCaretLine] = useState(-1);
  const [scrollPos, setScrollPos] = useState({ top: 0, left: 0 });
  const [editorMetrics, setEditorMetrics] = useState({
    lineHeight: 20,
    charWidth: 7.5,
    paddingTop: 12,
    paddingLeft: 12,
    clientWidth: 560,
    clientHeight: 400,
  });

  const textareaRef = useRef(null);
  const measureRef = useRef(null);
  const acListRef = useRef(null);
  const acRef = useRef(null);
  const dismissedSigRef = useRef(null);
  const initialTextRef = useRef("");
  const fileHandles = useRef({});
  const tr = t || ((k) => k);

  acRef.current = ac;

  useEffect(() => {
    setParseError(null);
    setStatusMsg("");
    setAc(null);
    setAcIndex(0);
    setCaretLine(-1);
    setScrollPos({ top: 0, left: 0 });
    dismissedSigRef.current = null;
    if (!target) return;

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
    initialTextRef.current = initial;
    setText(initial);
    requestAnimationFrame(() => {
      if (textareaRef.current) {
        textareaRef.current.scrollTop = 0;
        textareaRef.current.scrollLeft = 0;
      }
    });
  }, [target, dashboard, flowYamlText, solrQueryText]);

  const syncEditorMetrics = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    const cs = window.getComputedStyle(el);
    const lineHeight = parseFloat(cs.lineHeight) || 20;
    const paddingTop = parseFloat(cs.paddingTop) || 12;
    const paddingLeft = parseFloat(cs.paddingLeft) || 12;
    let charWidth = 7.5;
    if (measureRef.current) {
      const w = measureRef.current.getBoundingClientRect().width;
      if (w > 0) charWidth = w / 10;
    }
    setEditorMetrics({
      lineHeight,
      charWidth,
      paddingTop,
      paddingLeft,
      clientWidth: el.clientWidth || 560,
      clientHeight: el.clientHeight || 400,
    });
  }, []);

  useEffect(() => {
    if (!target) return;
    const rafId = requestAnimationFrame(syncEditorMetrics);
    const el = textareaRef.current;
    let ro = null;
    if (el && typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(syncEditorMetrics);
      ro.observe(el);
    }
    window.addEventListener("resize", syncEditorMetrics);
    return () => {
      cancelAnimationFrame(rafId);
      if (ro) ro.disconnect();
      window.removeEventListener("resize", syncEditorMetrics);
    };
  }, [target, syncEditorMetrics]);

  // Keep active autocomplete option scrolled into view
  useEffect(() => {
    if (!ac || !acListRef.current) return;
    const activeEl = acListRef.current.querySelector(".yaml-ac-item.active");
    if (activeEl && typeof activeEl.scrollIntoView === "function") {
      activeEl.scrollIntoView({ block: "nearest" });
    }
  }, [ac, acIndex]);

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
    const isModified = text !== initialTextRef.current;

    if (!isModified) {
      onClose();
      return;
    }

    try {
      if (target.mode === "flow") {
        const parsed = parseYamlText(text);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error(tr("drawer.errFlowObject"));
        }
        onUpdateFlowYaml(text);
        setParseError(null);
        onClose();
        return;
      }
      const nextDash = buildFullDashboardFromEditor(text);
      setParseError(null);
      onApplyDashboard(nextDash);
      onClose();
    } catch (e) {
      setParseError(e.message);
    }
  }, [target, text, buildFullDashboardFromEditor, onApplyDashboard, onUpdateFlowYaml, onClose, tr]);

  useEffect(() => {
    if (!target) return;
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        if (acRef.current) {
          dismissedSigRef.current = `${acRef.current.lineIdx}:${acRef.current.key}:${acRef.current.anchorPos}`;
          setAc(null);
          return;
        }
        handleCloseWithApply();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [target, handleCloseWithApply]);

  const addableSections = useMemo(
    () => (target?.mode === "solr_query" ? [] : findAddableSections(text, target)),
    [text, target]
  );

  if (!target) return null;

  const updateAutocomplete = (docText, cursorPos, { force = false } = {}) => {
    if (typeof cursorPos !== "number") {
      setAc(null);
      return;
    }
    const lineIdx = docText.slice(0, cursorPos).split("\n").length - 1;
    setCaretLine(lineIdx);

    const ctx = getYamlAutocompleteContext(docText, cursorPos, target, schemaFields || []);
    if (!ctx) {
      dismissedSigRef.current = null;
      setAc(null);
      return;
    }
    const sig = `${ctx.lineIdx}:${ctx.key}:${ctx.anchorPos}`;
    if (!force && dismissedSigRef.current === sig) {
      setAc(null);
      return;
    }
    if (force || dismissedSigRef.current !== sig) {
      dismissedSigRef.current = null;
    }
    setAc(ctx);
    const exactIdx = ctx.exactMatch ? ctx.options.indexOf(ctx.exactMatch) : -1;
    setAcIndex(exactIdx >= 0 ? exactIdx : 0);
  };

  const handleTextChange = (next, cursorPos = null, opts = {}) => {
    setText(next);
    setStatusMsg("");
    try {
      parseYamlText(next);
      setParseError(null);
    } catch (e) {
      setParseError(e.message);
    }
    if (opts.suppressAutocomplete) {
      setAc(null);
    } else if (typeof cursorPos === "number") {
      updateAutocomplete(next, cursorPos, { force: true });
    }
  };

  const applyOption = (option) => {
    if (!ac) return;
    const el = textareaRef.current;
    const { nextText, nextCursorPos } = applyYamlAutocomplete(text, ac, option);
    dismissedSigRef.current = `${ac.lineIdx}:${ac.key}:${ac.anchorPos}`;
    handleTextChange(nextText, nextCursorPos, { suppressAutocomplete: true });
    requestAnimationFrame(() => {
      if (!el) return;
      el.focus();
      el.selectionStart = el.selectionEnd = nextCursorPos;
    });
  };

  const insertAtCursor = (snippet) => {
    const el = textareaRef.current;
    if (!el) return;
    const start = el.selectionStart ?? text.length;
    const end = el.selectionEnd ?? text.length;
    const next = text.slice(0, start) + snippet + text.slice(end);
    const nextPos = start + snippet.length;
    handleTextChange(next, nextPos);
    requestAnimationFrame(() => {
      el.focus();
      el.selectionStart = el.selectionEnd = nextPos;
    });
  };

  const handleInlineAdd = (sec) => {
    const el = textareaRef.current;
    const { nextText, selectionStart, selectionEnd, insertedStartLine } = insertSectionItem(
      text,
      sec,
      schemaFields || []
    );
    dismissedSigRef.current = null;
    handleTextChange(nextText, selectionStart, { suppressAutocomplete: true });
    requestAnimationFrame(() => {
      if (!el) return;
      el.focus();
      el.selectionStart = selectionStart;
      el.selectionEnd = selectionEnd;
      const targetY = Math.max(0, editorMetrics.paddingTop + (insertedStartLine - 2) * editorMetrics.lineHeight);
      if (targetY < el.scrollTop || targetY > el.scrollTop + el.clientHeight - editorMetrics.lineHeight * 4) {
        el.scrollTop = targetY;
        setScrollPos({ top: el.scrollTop, left: el.scrollLeft });
      }
      setCaretLine(insertedStartLine);
    });
  };

  const handleKeyDown = (e) => {
    if (ac && ac.options.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setAcIndex((idx) => (idx + 1) % ac.options.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setAcIndex((idx) => (idx - 1 + ac.options.length) % ac.options.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        applyOption(ac.options[acIndex] ?? ac.options[0]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        dismissedSigRef.current = `${ac.lineIdx}:${ac.key}:${ac.anchorPos}`;
        setAc(null);
        return;
      }
    }

    if (e.key === "Tab") {
      e.preventDefault();
      insertAtCursor("  ");
    } else if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      handleCloseWithApply();
    }
  };

  const handleKeyUp = (e) => {
    setScrollPos({ top: e.target.scrollTop, left: e.target.scrollLeft });
    if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) {
      if (ac && (e.key === "ArrowUp" || e.key === "ArrowDown")) return;
      updateAutocomplete(e.target.value, e.target.selectionStart);
    }
  };

  const handleCursorClick = (e) => {
    setScrollPos({ top: e.target.scrollTop, left: e.target.scrollLeft });
    updateAutocomplete(e.target.value, e.target.selectionStart, { force: true });
  };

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
    if (target.mode === "flow") {
      parseYamlText(text);
      const flowName = target.fileName || "flow.yaml";
      return { filename: flowName, content: text, handleKey: `${project}::${flowName}` };
    }
    const nextDash = buildFullDashboardFromEditor(text);
    const outName = dashFile && dashFile.toLowerCase().endsWith(".json")
      ? dashFile.replace(/\.json$/i, ".yaml")
      : (dashFile || "dashboard.yaml");
    return { filename: outName, content: dumpYaml(nextDash), handleKey: `${project}::${outName}`, nextDash };
  };

  const handleDownload = () => {
    try {
      const { filename, content, nextDash } = getSavePayload();
      if (target.mode !== "flow" && nextDash) {
        onApplyDashboard(nextDash);
        initialTextRef.current = content;
      } else if (target.mode === "flow") {
        onUpdateFlowYaml(content);
        initialTextRef.current = content;
      }
      triggerDownload(filename, content);
      setStatusMsg(tr("drawer.downloaded", { file: filename }));
    } catch (e) {
      setParseError(e.message);
    }
  };

  const handleSaveToFile = async () => {
    try {
      const { filename, content, handleKey, nextDash } = getSavePayload();
      if (target.mode !== "flow" && nextDash) {
        onApplyDashboard(nextDash);
      } else {
        onUpdateFlowYaml(content);
      }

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
        initialTextRef.current = content;
        if (target.mode !== "flow" && nextDash && onMarkSaved) {
          onMarkSaved(nextDash);
        }
        setStatusMsg(tr("drawer.savedDirectly", { file: handle.name }));
      } else {
        initialTextRef.current = content;
        triggerDownload(filename, content);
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
    navigator.clipboard?.writeText(text);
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

  // Compute floating position for the autocomplete dropdown
  let acStyle = null;
  if (ac) {
    const lineStart = text.lastIndexOf("\n", Math.max(0, ac.anchorPos - 1)) + 1;
    const anchorCol = Math.max(0, ac.anchorPos - lineStart);
    const estHeight = Math.min(220, 30 + ac.options.length * 28);
    const belowTop = editorMetrics.paddingTop + (ac.lineIdx + 1) * editorMetrics.lineHeight - scrollPos.top + 3;
    const aboveTop = editorMetrics.paddingTop + ac.lineIdx * editorMetrics.lineHeight - scrollPos.top - estHeight - 3;
    const top =
      belowTop + estHeight > editorMetrics.clientHeight && aboveTop > 4
        ? aboveTop
        : Math.max(4, Math.min(belowTop, editorMetrics.clientHeight - 60));
    const rawLeft = editorMetrics.paddingLeft + anchorCol * editorMetrics.charWidth - scrollPos.left;
    const menuWidth = ac.kind === "field" ? 280 : 210;
    const left = Math.max(8, Math.min(rawLeft, Math.max(8, editorMetrics.clientWidth - menuWidth)));
    acStyle = `top:${Math.round(top)}px;left:${Math.round(left)}px;`;
  }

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

          <div class="yaml-editor-wrap">
            <span ref=${measureRef} class="yaml-measure-char" aria-hidden="true">0000000000</span>
            <textarea
              ref=${textareaRef}
              class="yaml-textarea ${isReadOnly ? "yaml-textarea-readonly" : ""}"
              wrap="off"
              spellCheck="false"
              readOnly=${isReadOnly}
              value=${text}
              onInput=${isReadOnly ? undefined : (e) => handleTextChange(e.target.value, e.target.selectionStart)}
              onKeyDown=${isReadOnly ? undefined : handleKeyDown}
              onKeyUp=${isReadOnly ? undefined : handleKeyUp}
              onClick=${isReadOnly ? undefined : handleCursorClick}
              onScroll=${(e) => setScrollPos({ top: e.target.scrollTop, left: e.target.scrollLeft })}
              onBlur=${() => {
                setAc(null);
                setCaretLine(-1);
              }}
            ></textarea>

            <!-- Inline '+' buttons at the end of list sections -->
            ${addableSections.length > 0 && html`
              <div class="yaml-section-overlay" aria-hidden="false">
                ${addableSections.map((sec) => {
                  const top =
                    editorMetrics.paddingTop +
                    sec.endLine * editorMetrics.lineHeight -
                    scrollPos.top +
                    (editorMetrics.lineHeight - 18) / 2;
                  if (top < -20 || top > editorMetrics.clientHeight + 4) return null;

                  const rawLeft =
                    editorMetrics.paddingLeft +
                    sec.lineText.length * editorMetrics.charWidth -
                    scrollPos.left +
                    10;
                  const maxLeft = Math.max(editorMetrics.paddingLeft, editorMetrics.clientWidth - 30);
                  if (caretLine === sec.endLine && rawLeft > maxLeft - 14) return null;
                  const left = Math.max(editorMetrics.paddingLeft, Math.min(rawLeft, maxLeft));
                  const label = tr(`drawer.inlineAdd.${sec.section}`);

                  return html`
                    <button
                      key=${`${sec.section}-${sec.headerLine}`}
                      type="button"
                      class="yaml-inline-add-btn"
                      style=${`top:${Math.round(top)}px;left:${Math.round(left)}px;`}
                      onMouseDown=${(e) => e.preventDefault()}
                      onClick=${() => handleInlineAdd(sec)}
                      title=${label}
                      aria-label=${label}
                    >
                      <${PlusIcon} size=${11} />
                    </button>
                  `;
                })}
              </div>
            `}

            <!-- Fixed-Option & Indexed-Field YAML Autocomplete Dropdown -->
            ${ac && acStyle && html`
              <div
                class="yaml-ac-menu ${ac.kind === "field" ? "yaml-ac-menu-wide" : ""}"
                style=${acStyle}
                role="listbox"
                aria-label=${ac.key}
                onMouseDown=${(e) => e.preventDefault()}
              >
                <div class="yaml-ac-header">
                  <span class="yaml-ac-key">${ac.key}</span>
                  <span class="yaml-ac-hint">${tr("drawer.autocompleteHint")}</span>
                </div>
                <div class="yaml-ac-list" ref=${acListRef}>
                  ${ac.options.map((opt, idx) => {
                    const isActive = idx === acIndex;
                    const isCurrent = ac.exactMatch === opt;
                    const meta = ac.optionMeta?.[opt] || null;
                    return html`
                      <button
                        key=${opt}
                        type="button"
                        role="option"
                        aria-selected=${isActive}
                        class="yaml-ac-item ${isActive ? "active" : ""} ${isCurrent ? "current" : ""}"
                        title=${meta ? `${opt} (${meta.type})` : opt}
                        onMouseEnter=${() => setAcIndex(idx)}
                        onMouseDown=${(e) => {
                          e.preventDefault();
                          applyOption(opt);
                        }}
                      >
                        <span class="yaml-ac-opt">${opt}</span>
                        <span class="yaml-ac-right">
                          ${meta && html`<span class="yaml-ac-group yaml-ac-group-${meta.group}">${meta.group}</span>`}
                          ${isCurrent && html`<span class="yaml-ac-check" aria-hidden="true">✓</span>`}
                        </span>
                      </button>
                    `;
                  })}
                </div>
              </div>
            `}
          </div>

          ${parseError && html`<div class="yaml-error">${parseError}</div>`}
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
