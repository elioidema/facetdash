import { useState, useEffect, useMemo } from "../../vendor/htm-preact.mjs";
import { writeUrlState } from "../state.js";
import { compileSolrQuery, parseSolrResponse, resolveSearchFields } from "../solr-compiler.js";

/**
 * Executes abortable Solr JSON Facet queries whenever project, dashboard, navState,
 * formatting options, factMap, schema search fields, or refreshTick change.
 */
export function useSolrQuery({
  project,
  dashFile,
  dashboard,
  navState,
  schemaFields,
  schemaFieldsRef,
  factMap,
  formatOpts,
  refreshTick,
  setError,
}) {
  const [result, setResult] = useState(null);
  const [loading, setLoading] = useState(false);
  const [roundTripMs, setRoundTripMs] = useState(0);
  const [lastPayload, setLastPayload] = useState(null);

  const searchFieldsKey = useMemo(
    () => (navState?.q?.trim() ? resolveSearchFields(dashboard, schemaFields).join(",") : ""),
    [dashboard, schemaFields, navState?.q]
  );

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
  }, [project, dashFile, dashboard, navState, formatOpts, factMap, searchFieldsKey, refreshTick, schemaFieldsRef, setError]);

  return { result, setResult, loading, roundTripMs, lastPayload };
}
