// Shared helpers for the browser tests: one Chrome, a fresh page per test, the web build served locally.
import { chromium } from "playwright";
import { startServer } from "./server.mjs";

let server, browser;

export async function setup() {
  server = await startServer();
  // CHROME_PATH lets a machine use an installed Chrome instead of Playwright's own Chromium.
  browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});
}
export async function teardown() { await browser?.close(); await server?.close(); }

/** A fresh app page. `errors` collects uncaught errors and console errors, so tests can assert there were none. */
export async function newApp() {
  const ctx = await browser.newContext({ acceptDownloads: true, viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
  page.on("console", (m) => { if (m.type() === "error") errors.push("console: " + m.text()); });
  // APP_DIR=dist tests the release build (npm run build:web first) instead of the source
  await page.goto(server.url + `/${process.env.APP_DIR || "src"}/index.html`);
  await page.waitForFunction(() => !!window.flipleaf?.pro);
  return { page, errors, close: () => ctx.close() };
}

/** Opens PDF bytes in the app and waits until the pages are shown. */
export async function openPdf(page, bytes, name = "test.pdf") {
  await page.setInputFiles("#fileInput", { name, mimeType: "application/pdf", buffer: Buffer.from(bytes) });
  await page.waitForFunction((n) => window.flipleaf.doc.name === n && window.flipleaf.doc.pdf?.numPages > 0, name);
  await page.waitForSelector(".page canvas");
}

/** The bytes of the document now open in the app. */
export async function currentBytes(page) {
  const arr = await page.evaluate(async () => Array.from(await window.flipleaf.doc.pdf.getData()));
  return Uint8Array.from(arr);
}

/** Waits for the document in the viewer to be replaced (after a tool changed it). */
export async function waitForNewDocument(page) {
  await page.waitForFunction(() => window.flipleaf.doc.pdf && !window.flipleaf.doc.pdf.__seen, null, { timeout: 20000 });
}
/** Marks the document now open, so waitForNewDocument can tell when it has been replaced (its fingerprint may stay the same). */
export const fingerprint = (page) => page.evaluate(() => { if (window.flipleaf.doc.pdf) window.flipleaf.doc.pdf.__seen = true; });

/** Starts a tool (by its id in the catalogue) without waiting for it to finish. */
export function startTool(page, id) {
  return page.evaluate((x) => { window.__toolDone = false; Promise.resolve(window.flipleaf.pro.runTool(x)).finally(() => (window.__toolDone = true)); }, id);
}
export const toolFinished = (page) => page.waitForFunction(() => window.__toolDone === true, null, { timeout: 30000 });

/** Waits for the app's dialog, lets `fill` set its fields, then presses the button with `value` (default: the main one). */
export async function answerDialog(page, fill = null, value = "ok") {
  await page.waitForSelector("#dlg[open]");
  if (fill) await fill(page.locator("#dlg"));
  await page.locator(`#dlgFoot button[value="${value}"]`).click();
}

/** Answers the next file chooser with these files. */
export async function chooseFiles(page, files, action) {
  // the waiter must be listening before the action that opens the chooser
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), action ? action() : null]);
  await chooser.setFiles(files.map((f) => ({ name: f.name, mimeType: f.type, buffer: Buffer.from(f.bytes) })));
}

/** Collects the next download's name and bytes. */
export async function nextDownload(page, action) {
  const [dl] = await Promise.all([page.waitForEvent("download", { timeout: 30000 }), action ? action() : null]);
  const stream = await dl.createReadStream();
  const chunks = [];
  for await (const c of stream) chunks.push(c);
  return { name: dl.suggestedFilename(), bytes: new Uint8Array(Buffer.concat(chunks)) };
}

/** Drags a rectangle on page `pageNumber` (1-based) between fractions of the page's size. */
export async function dragOnPage(page, pageNumber, [fx0, fy0, fx1, fy1]) {
  const box = await page.locator(`.page[data-page-number="${pageNumber}"]`).boundingBox();
  const at = (fx, fy) => [box.x + box.width * fx, box.y + box.height * fy];
  await page.mouse.move(...at(fx0, fy0));
  await page.mouse.down();
  await page.mouse.move(...at((fx0 + fx1) / 2, (fy0 + fy1) / 2), { steps: 4 });
  await page.mouse.move(...at(fx1, fy1), { steps: 4 });
  await page.mouse.up();
}

/**
 * Checks a PDF with PDFium (in the page) and reports what it contains:
 * { pages, text: [per page], annots: [per page: subtypes], fields, encrypted, meta: {Title, Author…}, cropBoxes }
 * Throws if PDFium can't open it.
 */
export async function inspect(page, bytes, password = "") {
  return page.evaluate(async ({ arr, password }) => {
    const { PdfDoc, pdfium, malloc, free, M } = await import("/src/pdfium.js");
    const doc = await PdfDoc.open(Uint8Array.from(arr), password);
    const P = pdfium();
    const out = { pages: doc.count, text: [], annots: [], encrypted: !!P.EPDF_IsEncrypted?.(doc.h), meta: {}, cropBoxes: [], formFields: 0 };
    try {
      for (const key of ["Title", "Author", "Subject", "Keywords", "Creator", "Producer"]) {
        const n = P.FPDF_GetMetaText(doc.h, key, 0, 0);
        if (n <= 2) { out.meta[key] = ""; continue; } // only the terminator: no value
        const p = malloc(n); P.FPDF_GetMetaText(doc.h, key, p, n);
        out.meta[key] = M().UTF16ToString(p); free(p);
      }
      for (let i = 0; i < doc.count; i++) {
        const pg = doc.page(i), tp = P.FPDFText_LoadPage(pg), n = P.FPDFText_CountChars(tp);
        let text = "";
        if (n > 0) { const buf = malloc(2 * (n + 1)); P.FPDFText_GetText(tp, 0, n, buf); text = M().UTF16ToString(buf); free(buf); }
        out.text.push(text); P.FPDFText_ClosePage(tp);
        const subs = [];
        for (let k = 0, c = P.FPDFPage_GetAnnotCount(pg); k < c; k++) { const a = P.FPDFPage_GetAnnot(pg, k); subs.push(P.FPDFAnnot_GetSubtype(a)); P.FPDFPage_CloseAnnot(a); }
        out.annots.push(subs);
        const b = malloc(16);
        out.cropBoxes.push(P.FPDFPage_GetCropBox(pg, b, b + 4, b + 8, b + 12) ? [0, 1, 2, 3].map((k) => M().getValue(b + 4 * k, "float")) : null);
        free(b);
      }
    } finally { doc.close(); }
    return out;
  }, { arr: Array.from(bytes), password });
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
