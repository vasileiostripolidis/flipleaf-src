// Builds the app into dist/: copies src/, bundles Flipleaf's own modules into one minified file and
// blocks the developer tools. Open-source libraries in vendor/ are copied unchanged (their licenses
// require it). Usage: node .github/scripts/protect.mjs [--dev]
//
// The code is minified, not obfuscated: obfuscation made app.js almost 4× bigger (1.3 MB instead of
// ~0.36 MB) and slower to start and to run (wrapped strings, flattened control flow, a debugger trap
// on the web), and it protected nothing while the source repository is public.
import { build, transform } from "esbuild";
import { cpSync, rmSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const SRC = "src", OUT = "dist";
const dev = process.argv.includes("--dev");
const desktop = process.argv.includes("--desktop");
rmSync(OUT, { recursive: true, force: true });
cpSync(SRC, OUT, { recursive: true });
// PDF.js only loads these JavaScript copies of its image decoders where WebAssembly is unavailable; Flipleaf
// needs WebAssembly anyway (PDFium), so they would never be used: ~470 KB less in every download.
for (const f of ["jbig2_nowasm_fallback.js", "openjpeg_nowasm_fallback.js"]) rmSync(join(OUT, "vendor/pdfjs/wasm", f), { force: true });
if (dev) { console.log("dist/: plain copy (dev)"); process.exit(0); }

// Stops casual inspection: developer-tools shortcuts, "view source" and the browser's right-click menu
// (right-click still works in text fields, so copy/paste stays available).
const GUARD = `
const __editable = (t) => t && t.closest && t.closest("input, textarea, [contenteditable=''], [contenteditable='true']");
addEventListener("keydown", (e) => {
  const k = (e.key || "").toUpperCase(), c = e.ctrlKey || e.metaKey;
  if (k === "F12" || (c && (e.shiftKey || e.altKey) && ["I", "J", "C", "K"].includes(k)) || (c && k === "U") || (e.metaKey && e.altKey && k === "U")) {
    e.preventDefault(); e.stopImmediatePropagation();
  }
}, true);
addEventListener("contextmenu", (e) => { if (!__editable(e.target) && !e.defaultPrevented) e.preventDefault(); });
`;

const bundled = await build({
  entryPoints: [join(SRC, "app.js")], bundle: true, format: "esm", write: false, minify: true,
  target: "es2022", legalComments: "inline", external: ["./vendor/*"], charset: "utf8",
  drop: ["console", "debugger"], // as before: no console output in release builds
  banner: { js: GUARD },
});
const code = bundled.outputFiles[0].text;
writeFileSync(join(OUT, "app.js"), code);

// the other own modules are now inside app.js; only the service worker stays separate
const own = readdirSync(SRC).filter((f) => f.endsWith(".js") && !["app.js", "sw.js"].includes(f));
for (const f of own) rmSync(join(OUT, f));
let sw = readFileSync(join(SRC, "sw.js"), "utf8");
for (const f of own) sw = sw.replace(new RegExp(`\\s*"${f.replace(".", "\\.")}",`), "");
writeFileSync(join(OUT, "sw.js"), (await transform(sw, { minify: true, legalComments: "none" })).code);
writeFileSync(join(OUT, "style.css"), (await transform(readFileSync(join(SRC, "style.css"), "utf8"), { loader: "css", minify: true, legalComments: "none" })).code);
writeFileSync(join(OUT, "index.html"), readFileSync(join(SRC, "index.html"), "utf8").replace(/\n\s*/g, "\n").replace(/<!--[\s\S]*?-->/g, ""));
console.log(`dist/: ${desktop ? "desktop" : "web"} build (${(code.length / 1024).toFixed(0)} KB app.js)`);
