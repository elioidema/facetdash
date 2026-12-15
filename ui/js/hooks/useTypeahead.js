import { useState, useRef, useCallback } from "../../vendor/htm-preact.mjs";
import { compileTypeaheadQuery } from "../solr-compiler.js";

/**
 * Manages debounced, abortable search typeahead suggestions (refinements + matching record titles).
 */
export function useTypeahead({ project, dashboard, schemaFieldsRef }) {
  const [searchDraft, setSearchDraft] = useState("");
  const [suggestions, setSuggestions] = useState(null);
  const taTimer = useRef(null);
  const taAbortRef = useRef(null);

  const cancelTypeahead = useCallback(() => {
    clearTimeout(taTimer.current);
    if (taAbortRef.current) {
      taAbortRef.current.abort();
      taAbortRef.current = null;
    }
    setSuggestions(null);
  }, []);

  const handleSearchInput = useCallback((val) => {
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
  }, [project, dashboard, schemaFieldsRef]);

  return {
    searchDraft,
    setSearchDraft,
    suggestions,
    setSuggestions,
    cancelTypeahead,
    handleSearchInput,
  };
}
