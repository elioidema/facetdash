import { getDefaultLocaleForLang } from "./i18n/index.js";

const HTML_ESCAPE_MAP = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(str) {
  return String(str ?? "").replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch]);
}

const symbolCache = new Map();

export function getCurrencySymbol(currency = "USD", locale = "en-US") {
  const code = String(currency || "USD").trim().toUpperCase() || "USD";
  const loc = String(locale || "en-US").trim() || "en-US";
  const cacheKey = `${loc}::${code}`;
  if (symbolCache.has(cacheKey)) return symbolCache.get(cacheKey);

  let sym = code;
  try {
    const parts = new Intl.NumberFormat(loc, {
      style: "currency",
      currency: code,
      currencyDisplay: "narrowSymbol",
    }).formatToParts(0);
    sym = parts.find((p) => p.type === "currency")?.value || code;
  } catch {
    try {
      const parts = new Intl.NumberFormat("en-US", {
        style: "currency",
        currency: code,
      }).formatToParts(0);
      sym = parts.find((p) => p.type === "currency")?.value || code;
    } catch {
      sym = code === "EUR" ? "€" : code === "GBP" ? "£" : code === "USD" ? "$" : code;
    }
  }
  symbolCache.set(cacheKey, sym);
  return sym;
}

export function getFormatOptions(dashboard, engineConfig = null, lang = null) {
  const currency = String(dashboard?.currency || engineConfig?.currency || "USD").trim().toUpperCase() || "USD";
  const fallbackLocale = lang ? getDefaultLocaleForLang(lang) : "en-US";
  const locale = String(dashboard?.locale || engineConfig?.locale || fallbackLocale).trim() || fallbackLocale;
  const currencySymbol = getCurrencySymbol(currency, locale);
  return { currency, locale, currencySymbol };
}

function formatCurrencyStandard(n, currency, locale) {
  try {
    return n.toLocaleString(locale, { style: "currency", currency, maximumFractionDigits: 2 });
  } catch {
    try {
      return n.toLocaleString("en-US", { style: "currency", currency, maximumFractionDigits: 2 });
    } catch {
      const sym = getCurrencySymbol(currency, locale);
      const sign = n < 0 ? "-" : "";
      return `${sign}${sym}${Math.abs(n).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
    }
  }
}

function formatNumberLocale(n, locale, options) {
  try {
    return n.toLocaleString(locale, options);
  } catch {
    return n.toLocaleString("en-US", options);
  }
}

export function formatValue(val, fmt = "number", opts = null) {
  if (val === null || val === undefined || Number.isNaN(val)) return "—";
  const currency = opts?.currency || "USD";
  const locale = opts?.locale || "en-US";
  const sym = opts?.currencySymbol || getCurrencySymbol(currency, locale);

  switch (fmt) {
    case "integer":
      return formatNumberLocale(Math.round(Number(val)), locale);
    case "currency": {
      const n = Number(val);
      const abs = Math.abs(n);
      const sign = n < 0 ? "-" : "";
      if (abs >= 1e9) return `${sign}${sym}${(abs / 1e9).toFixed(2)}B`;
      if (abs >= 1e6) return `${sign}${sym}${(abs / 1e6).toFixed(2)}M`;
      if (abs >= 1e4) return `${sign}${sym}${(abs / 1e3).toFixed(1)}K`;
      return formatCurrencyStandard(n, currency, locale);
    }
    case "currency_full":
      return formatCurrencyStandard(Number(val), currency, locale);
    case "percent":
      return `${(Number(val) * 100).toFixed(1)}%`;
    case "date":
      return String(val).slice(0, 10);
    case "datetime": {
      const s = String(val);
      return s.length >= 16 && s.includes("T") ? s.slice(0, 16).replace("T", " ") : s.slice(0, 16);
    }
    case "number": {
      const n = Number(val);
      const abs = Math.abs(n);
      const sign = n < 0 ? "-" : "";
      if (abs >= 1e6) return `${sign}${(abs / 1e6).toFixed(2)}M`;
      return formatNumberLocale(n, locale, { maximumFractionDigits: 2 });
    }
    default:
      return String(val);
  }
}

/**
 * Parses a simple derived binary ratio expression such as
 * "sum(num_profit) / sum(num_revenue)" into left/op/right Solr aggregation expressions.
 */
export function parseDerivedExpr(derived) {
  const m = String(derived).trim().match(/^(.+?)\s*([+\-*/])\s*(.+)$/);
  if (!m) return null;
  return { left: m[1].trim(), op: m[2], right: m[3].trim() };
}

export function evalDerived(parsed, leftVal, rightVal) {
  const a = Number(leftVal ?? 0);
  const b = Number(rightVal ?? 0);
  switch (parsed.op) {
    case "+": return a + b;
    case "-": return a - b;
    case "*": return a * b;
    case "/": return b === 0 ? 0 : a / b;
    default: return 0;
  }
}
