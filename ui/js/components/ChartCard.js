import { html, useEffect, useRef } from "../../vendor/htm-preact.mjs";
import { formatValue, escapeHtml } from "../metrics.js";
import { PencilIcon } from "./Icons.js";

const PALETTE = ["#2563eb", "#0ea5e9", "#10b981", "#f59e0b", "#8b5cf6", "#ec4899", "#14b8a6", "#64748b"];

export function formatPieTooltip(p, format, formatOpts) {
  const safeName = escapeHtml(p?.name ?? "");
  const safeVal = escapeHtml(formatValue(p?.value, format, formatOpts));
  const safePct = escapeHtml(p?.percent ?? 0);
  return `${safeName}: <b>${safeVal}</b> (${safePct}%)`;
}

export function formatAxisTooltip(paramsList, metrics, formatOpts) {
  const items = Array.isArray(paramsList) ? paramsList : [paramsList].filter(Boolean);
  if (items.length === 0) return "";
  const header = escapeHtml(items[0].axisValueLabel ?? items[0].name ?? "");
  const lines = items.map((p) => {
    const metric = metrics?.[p.seriesIndex] || metrics?.[0];
    const fmt = metric?.format || "number";
    const safeSeries = escapeHtml(p.seriesName ?? metric?.label ?? metric?.id ?? "");
    const safeVal = escapeHtml(formatValue(p.value, fmt, formatOpts));
    const marker = p.marker || "";
    return `${marker}${safeSeries}: <b>${safeVal}</b>`;
  });
  return `${header}<br/>${lines.join("<br/>")}`;
}

export function ChartCard({ chart, formatOpts, t, onBucketClick, onEditYaml }) {
  const containerRef = useRef(null);
  const instanceRef = useRef(null);

  useEffect(() => {
    if (!containerRef.current || !window.echarts) return;
    const inst = window.echarts.init(containerRef.current);
    instanceRef.current = inst;
    const onResize = () => inst.resize();
    window.addEventListener("resize", onResize);
    let ro = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => inst.resize());
      ro.observe(containerRef.current);
    }
    return () => {
      window.removeEventListener("resize", onResize);
      if (ro) ro.disconnect();
      inst.dispose();
      instanceRef.current = null;
    };
  }, []);

  useEffect(() => {
    const inst = instanceRef.current;
    if (!inst) return;

    const { def, buckets, stackSeries } = chart;
    const primaryMetric = def.metrics?.[0] || { id: "count", format: "number", label: "Count" };
    let option;

    if (def.type === "pie" || def.type === "donut") {
      option = {
        animationDuration: 220,
        color: PALETTE,
        tooltip: {
          trigger: "item",
          formatter: (p) => formatPieTooltip(p, primaryMetric.format, formatOpts),
        },
        legend: { bottom: 0, textStyle: { fontSize: 11 } },
        series: [
          {
            name: primaryMetric.label || primaryMetric.id,
            type: "pie",
            radius: def.type === "donut" ? ["44%", "72%"] : "70%",
            center: ["50%", "44%"],
            itemStyle: { borderRadius: 4, borderColor: "#fff", borderWidth: 2 },
            label: { fontSize: 11, formatter: "{b}: {d}%" },
            data: buckets.map((b) => ({
              name: b.label,
              value: b.metrics[primaryMetric.id] ?? 0,
            })),
          },
        ],
      };
    } else if (def.type === "horizontal_bar") {
      const reversed = [...buckets].reverse();
      option = {
        animationDuration: 220,
        tooltip: {
          trigger: "axis",
          axisPointer: { type: "shadow" },
          valueFormatter: (val) => formatValue(val, primaryMetric.format, formatOpts),
        },
        grid: { left: 110, right: 24, top: 14, bottom: 28 },
        xAxis: {
          type: "value",
          axisLabel: {
            fontSize: 11,
            color: "#64748b",
            formatter: (v) => formatValue(v, primaryMetric.format, formatOpts),
          },
          splitLine: { lineStyle: { color: "#f1f5f9" } },
        },
        yAxis: {
          type: "category",
          data: reversed.map((b) => b.label),
          axisLabel: { fontSize: 11, color: "#334155" },
        },
        series: [
          {
            name: primaryMetric.label || primaryMetric.id,
            type: "bar",
            data: reversed.map((b) => b.metrics[primaryMetric.id] ?? 0),
            itemStyle: { color: "#2563eb", borderRadius: [0, 4, 4, 0] },
          },
        ],
      };
    } else if ((def.type === "stacked_bar" || def.type === "stacked_area") && stackSeries?.length > 0) {
      const isArea = def.type === "stacked_area";
      option = {
        animationDuration: 220,
        color: PALETTE,
        tooltip: {
          trigger: "axis",
          axisPointer: { type: isArea ? "line" : "shadow" },
          valueFormatter: (val) => formatValue(val, primaryMetric.format, formatOpts),
        },
        legend: { bottom: 0, textStyle: { fontSize: 11 } },
        grid: { left: 64, right: 18, top: 18, bottom: 42 },
        xAxis: {
          type: "category",
          data: buckets.map((b) => b.label),
          axisLabel: { fontSize: 11, color: "#475569" },
        },
        yAxis: {
          type: "value",
          axisLabel: {
            fontSize: 11,
            color: "#64748b",
            formatter: (v) => formatValue(v, primaryMetric.format, formatOpts),
          },
          splitLine: { lineStyle: { color: "#f1f5f9" } },
        },
        series: stackSeries.map((sName) => ({
          name: sName,
          type: isArea ? "line" : "bar",
          stack: "total",
          smooth: isArea,
          areaStyle: isArea ? { opacity: 0.72 } : undefined,
          emphasis: { focus: "series" },
          data: buckets.map((b) => b.stackValues?.[sName] ?? 0),
        })),
      };
    } else {
      const labels = buckets.map((b) => b.label);
      const hasSecondAxis = (def.metrics || []).some((m) => m.yAxisIndex === 1);

      const series = (def.metrics || []).map((m, idx) => ({
        name: m.label || m.id,
        type: def.type === "line" ? "line" : "bar",
        smooth: def.type === "line",
        yAxisIndex: m.yAxisIndex || 0,
        data: buckets.map((b) => b.metrics[m.id] ?? 0),
        itemStyle: {
          color: PALETTE[idx % PALETTE.length],
          borderRadius: def.type === "bar" ? [4, 4, 0, 0] : 0,
        },
        areaStyle: def.type === "line" && idx === 0 ? { color: "rgba(37, 99, 235, 0.10)" } : undefined,
      }));

      const yAxis = [
        {
          type: "value",
          axisLabel: {
            fontSize: 11,
            color: "#64748b",
            formatter: (v) => formatValue(v, primaryMetric.format, formatOpts),
          },
          splitLine: { lineStyle: { color: "#f1f5f9" } },
        },
      ];
      if (hasSecondAxis) {
        const m1 = def.metrics.find((m) => m.yAxisIndex === 1);
        yAxis.push({
          type: "value",
          axisLabel: {
            fontSize: 11,
            color: "#64748b",
            formatter: (v) => formatValue(v, m1?.format || "number", formatOpts),
          },
          splitLine: { show: false },
        });
      }

      option = {
        animationDuration: 220,
        tooltip: {
          trigger: "axis",
          formatter: (params) => formatAxisTooltip(params, def.metrics || [primaryMetric], formatOpts),
        },
        legend: series.length > 1 ? { bottom: 0, textStyle: { fontSize: 11 } } : undefined,
        grid: { left: 64, right: hasSecondAxis ? 64 : 18, top: 18, bottom: series.length > 1 ? 42 : 34 },
        xAxis: {
          type: "category",
          data: labels,
          axisLabel: { fontSize: 11, color: "#475569", rotate: def.type === "bar" ? 22 : 0 },
        },
        yAxis,
        series,
      };
    }

    inst.setOption(option, true);
    inst.off("click");
    inst.on("click", (params) => {
      const idx = def.type === "horizontal_bar" ? buckets.length - 1 - params.dataIndex : params.dataIndex;
      const bucket = buckets[idx];
      if (bucket && onBucketClick) onBucketClick(def, bucket, params.seriesName);
    });
  }, [chart, formatOpts, onBucketClick]);

  return html`
    <div class="card">
      <div class="card-header">
        <span>${chart.def.title}</span>
        ${onEditYaml && html`
          <button
            class="yaml-edit-btn"
            onClick=${onEditYaml}
            title=${t ? t("chart.editTooltip") : "Edit this chart's YAML"}
            aria-label=${t ? t("chart.editTooltip") : "Edit this chart's YAML"}
          >
            <${PencilIcon} />
          </button>
        `}
      </div>
      <div class="chart-canvas" ref=${containerRef}></div>
    </div>
  `;
}
