/**
 * Reproducible dev-only script that bundles CodeMirror 6 (YAML + JSON + Lint + Autocomplete)
 * and @cfworker/json-schema into a single offline zero-build ES module at ui/vendor/cm6-yaml.mjs.
 *
 * Usage (from repository root):
 *   node scripts/build-vendor-cm6.mjs
 *
 * Zero runtime dependencies: end users never need Node.js or npm.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const outFile = path.join(repoRoot, "ui", "vendor", "cm6-yaml.mjs");

const tmpDir = path.join(os.tmpdir(), "facetdash-cm6-vendor-build");
fs.mkdirSync(tmpDir, { recursive: true });

const packages = [
  "esbuild@0.25.2",
  "@codemirror/state@6.5.2",
  "@codemirror/view@6.36.5",
  "@codemirror/commands@6.8.1",
  "@codemirror/language@6.11.0",
  "@codemirror/lang-yaml@6.1.2",
  "@codemirror/lang-json@6.0.1",
  "@codemirror/lint@6.8.5",
  "@codemirror/autocomplete@6.18.6",
  "@lezer/highlight@1.2.1",
  "@cfworker/json-schema@4.1.1",
];

const pkgJsonPath = path.join(tmpDir, "package.json");
fs.writeFileSync(
  pkgJsonPath,
  JSON.stringify({ name: "facetdash-cm6-build", private: true, type: "module" }, null, 2)
);

const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
console.log(`Installing pinned packages in ${tmpDir}...`);
execFileSync(npmBin, ["install", "--no-audit", "--no-fund", ...packages], {
  cwd: tmpDir,
  stdio: "inherit",
  shell: process.platform === "win32",
});

const entryFile = path.join(tmpDir, "entry.mjs");
fs.writeFileSync(
  entryFile,
  `
export {
  EditorState,
  StateEffect,
  StateField,
  Compartment,
  RangeSetBuilder,
} from "@codemirror/state";

export {
  EditorView,
  keymap,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
  drawSelection,
  Decoration,
  WidgetType,
  ViewPlugin,
  placeholder,
} from "@codemirror/view";

export {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from "@codemirror/commands";

export {
  syntaxHighlighting,
  HighlightStyle,
  indentOnInput,
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentUnit,
} from "@codemirror/language";

export { yaml } from "@codemirror/lang-yaml";
export { json } from "@codemirror/lang-json";

export {
  linter,
  lintGutter,
  setDiagnostics,
  forceLinting,
} from "@codemirror/lint";

export {
  autocompletion,
  completionKeymap,
  startCompletion,
  closeCompletion,
  completionStatus,
} from "@codemirror/autocomplete";

export { tags } from "@lezer/highlight";
export { Validator } from "@cfworker/json-schema";
`.trim() + "\n"
);

const banner = [
  "/**",
  " * FacetDash Offline Vendor Bundle: CodeMirror 6 (YAML/JSON/Lint/Autocomplete) + @cfworker/json-schema",
  " * Built with: node scripts/build-vendor-cm6.mjs",
  " * Licenses: MIT (CodeMirror 6, Lezer, @cfworker/json-schema)",
  " */",
].join("\n");

const buildRunner = path.join(tmpDir, "run-esbuild.mjs");
fs.writeFileSync(
  buildRunner,
  `
import * as esbuild from "esbuild";

await esbuild.build({
  entryPoints: [${JSON.stringify(entryFile)}],
  bundle: true,
  format: "esm",
  minify: true,
  target: ["es2022"],
  outfile: ${JSON.stringify(outFile)},
  banner: { js: ${JSON.stringify(banner)} },
});
`.trim() + "\n"
);

console.log(`Bundling ${outFile}...`);
execFileSync(process.execPath, [buildRunner], {
  cwd: tmpDir,
  stdio: "inherit",
});

const stats = fs.statSync(outFile);
console.log(`Done! Wrote ${outFile} (${(stats.size / 1024).toFixed(1)} KB).`);
