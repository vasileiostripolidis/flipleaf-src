// Finding and removing watermarks.
//
// A watermark can be in a PDF in three ways, and all three are found:
//  1. marked as one: the PDF standard way (/Artifact with /Subtype /Watermark, as Acrobat, Word and most
//     programs, Flipleaf included, write it) — certain;
//  2. a Watermark annotation — certain;
//  3. not marked at all: then it is recognised by how it looks — text or a picture laid across the page at
//     a slant and/or see-through, usually the same on many pages.
// Similar pieces are put together ("CONFIDENTIAL" on 40 pages is one entry), so they can be removed together.

import { pdfium, M, malloc, free, heap, readFloats } from "./pdfium.js";

const TEXT = 1, PATH = 2, IMAGE = 3, FORM = 5, ANNOT_WATERMARK = 24;

const P = () => pdfium();

function utf16(fn) {
  const out = malloc(4);
  try {
    if (!fn(0, 0, out)) return "";
    const n = M().getValue(out, "i32") >>> 0;
    if (!n) return "";
    const buf = malloc(n);
    try { return fn(buf, n, out) ? M().UTF16ToString(buf) : ""; } finally { free(buf); }
  } finally { free(out); }
}

/* ---------------------------------------------------------- reading the page's own instructions
   PDFium tells which pieces are inside an /Artifact section, but cannot read a /Subtype that is a name
   (/Watermark — how Acrobat and Word write it). So the page's content is read here too: for every
   /Artifact section that draws something, in order, whether it is a watermark. */

const DRAW = new Set(["Tj", "TJ", "'", "\"", "Do", "f", "F", "f*", "S", "s", "B", "B*", "b", "b*", "sh", "EI"]);
const WS = (c) => c === 32 || c === 10 || c === 13 || c === 9 || c === 12 || c === 0;
const DELIM = (c) => WS(c) || c === 40 || c === 41 || c === 60 || c === 62 || c === 91 || c === 93 || c === 123 || c === 125 || c === 47 || c === 37;

function* tokens(b) {
  let i = 0;
  const n = b.length;
  while (i < n) {
    const c = b[i];
    if (WS(c)) { i++; continue; }
    if (c === 37) { while (i < n && b[i] !== 10 && b[i] !== 13) i++; continue; }
    if (c === 40) { // (string)
      let depth = 1; i++;
      while (i < n && depth) { if (b[i] === 92) i += 2; else { if (b[i] === 40) depth++; else if (b[i] === 41) depth--; i++; } }
      yield { s: true }; continue;
    }
    if (c === 60 && b[i + 1] === 60) { i += 2; yield { open: true }; continue; }
    if (c === 62 && b[i + 1] === 62) { i += 2; yield { close: true }; continue; }
    if (c === 60) { while (i < n && b[i] !== 62) i++; i++; yield { s: true }; continue; }
    if (c === 91 || c === 93 || c === 123 || c === 125) { i++; yield { p: true }; continue; }
    if (c === 47) { let j = i + 1; while (j < n && !DELIM(b[j])) j++; yield { name: String.fromCharCode(...b.subarray(i + 1, j)) }; i = j; continue; }
    let j = i; while (j < n && !DELIM(b[j])) j++;
    if (j === i) { i++; continue; }
    const w = String.fromCharCode(...b.subarray(i, j));
    i = j;
    if (w === "ID") { // inline image data: skip to EI
      i++;
      while (i < n && !(b[i] === 69 && b[i + 1] === 73 && WS(b[i - 1]) && (i + 2 >= n || WS(b[i + 2])))) i++;
      i += 2; yield { op: "EI" }; continue;
    }
    yield /^[+\-.\d]/.test(w) || w === "true" || w === "false" || w === "null" ? { num: true } : { op: w };
  }
}

/** For one page's content: [isWatermark…] for each /Artifact section that draws something, in order. */
export function artifactSections(content, properties) {
  const out = [], stack = [];
  let ops = [], dict = null, dictKey = null, depth = 0;
  for (const tk of tokens(content)) {
    if (tk.open) { depth++; if (depth === 1) { dict = {}; dictKey = null; } continue; }
    if (tk.close) { depth--; if (depth === 0) { ops.push({ dict }); dict = null; } continue; }
    if (depth > 0) { // inside << >>: keep only /Key /Name pairs of the outer level
      if (depth === 1 && tk.name != null) { if (dictKey == null) dictKey = tk.name; else { dict[dictKey] = tk.name; dictKey = null; } }
      else if (depth === 1) dictKey = null;
      continue;
    }
    if (!tk.op) { ops.push(tk); if (ops.length > 4) ops.shift(); continue; }
    if (tk.op === "BDC" || tk.op === "BMC") {
      const tag = tk.op === "BDC" ? ops[ops.length - 2]?.name : ops[ops.length - 1]?.name;
      let props = tk.op === "BDC" ? ops[ops.length - 1] : null;
      if (props?.name != null) props = { dict: properties?.(props.name) || {} };
      const sec = tag === "Artifact" ? { wm: /watermark/i.test(props?.dict?.Subtype || ""), drew: false, at: -1 } : null;
      if (sec) { sec.at = out.length; out.push(sec); }
      stack.push(sec);
    } else if (tk.op === "EMC") stack.pop();
    else if (DRAW.has(tk.op)) for (const sec of stack) if (sec) sec.drew = true;
    ops = [];
  }
  return out.filter((x) => x.drew).map((x) => x.wm);
}

/** For each page (by index): [isWatermark…] of its /Artifact sections, or null where it cannot be read. */
export async function readArtifactSections(bytes) {
  const { PDFDocument, PDFName, PDFDict, PDFArray, PDFRawStream, PDFStream, decodePDFRawStream } = await import("./vendor/pdf-lib/pdf-lib.esm.min.js");
  let pdf;
  try { pdf = await PDFDocument.load(bytes, { updateMetadata: false, throwOnInvalidObject: false }); } catch { return []; }
  if (pdf.isEncrypted) return [];
  const ctx = pdf.context, N = (s) => PDFName.of(s);
  const look = (v) => ctx.lookup(v);
  const decode = (st) => {
    if (st instanceof PDFRawStream) return st.dict.get(N("Filter")) ? decodePDFRawStream(st).decode() : st.contents;
    if (st instanceof PDFStream) return st.getContents();
    return new Uint8Array(0);
  };
  return pdf.getPages().map((page) => {
    try {
      let node = page.node, res = null;
      while (node && !res) { res = look(node.get(N("Resources"))); node = look(node.get(N("Parent"))); }
      const propsDict = res instanceof PDFDict ? look(res.get(N("Properties"))) : null;
      const properties = (name) => {
        const d = propsDict instanceof PDFDict ? look(propsDict.get(N(name))) : null;
        if (!(d instanceof PDFDict)) return {};
        const sub = d.get(N("Subtype"));
        return { Subtype: sub ? String(sub.decodeText?.() ?? sub.asString?.() ?? sub).replace(/^\//, "") : "" };
      };
      const c = look(page.node.get(N("Contents")));
      const parts = c instanceof PDFArray ? c.asArray().map(look) : c ? [c] : [];
      const chunks = parts.map(decode), total = chunks.reduce((a, x) => a + x.length + 1, 0), all = new Uint8Array(total);
      let at = 0;
      for (const x of chunks) { all.set(x, at); at += x.length; all[at++] = 10; }
      return artifactSections(all, properties);
    } catch (e) { console.warn(e); return null; }
  });
}

/** The /Artifact sections of a page as PDFium sees them: mark → its order (only sections that have pieces). */
function artifactOrder(pg) {
  const order = new Map();
  for (let k = 0, n = P().FPDFPage_CountObjects(pg); k < n; k++) {
    const obj = P().FPDFPage_GetObject(pg, k);
    for (let j = 0, m = P().FPDFPageObj_CountMarks(obj); j < m; j++) {
      const mk = P().FPDFPageObj_GetMark(obj, j);
      if (mk && !order.has(mk) && markName(mk) === "Artifact") order.set(mk, order.size);
    }
  }
  return order;
}
const markName = (m) => utf16((b, l, o) => P().FPDFPageObjMark_GetName(m, b, l, o));

/** Is the object marked as a watermark (/Artifact /Subtype /Watermark, or a /Watermark mark)? */
function isMarked(obj, sections, order) {
  const n = P().FPDFPageObj_CountMarks(obj);
  for (let k = 0; k < n; k++) {
    const m = P().FPDFPageObj_GetMark(obj, k);
    if (!m) continue;
    const name = markName(m);
    if (/watermark/i.test(name)) return true;
    if (name === "Artifact") {
      const sub = utf16((b, l, o) => P().FPDFPageObjMark_GetParamStringValue(m, "Subtype", b, l, o));
      if (/watermark/i.test(sub)) return true;
      if (sections && order?.has(m) && sections[order.get(m)]) return true;
    }
  }
  return false;
}

function boundsOf(obj) { return readFloats(4, (p) => P().FPDFPageObj_GetBounds(obj, p, p + 4, p + 8, p + 12)); }
function matrixOf(obj) {
  const p = malloc(24);
  try { return P().FPDFPageObj_GetMatrix(obj, p) ? [0, 1, 2, 3, 4, 5].map((k) => M().getValue(p + 4 * k, "float")) : null; } finally { free(p); }
}
function alphaOf(obj) {
  const p = malloc(16);
  try { return P().FPDFPageObj_GetFillColor(obj, p, p + 4, p + 8, p + 12) ? M().getValue(p + 12, "i32") >>> 0 : 255; } finally { free(p); }
}
function textOf(obj, tp) {
  if (!tp) return "";
  const n = P().FPDFTextObj_GetText(obj, tp, 0, 0);
  if (n <= 2) return "";
  const buf = malloc(n);
  try { P().FPDFTextObj_GetText(obj, tp, buf, n); return M().UTF16ToString(buf); } finally { free(buf); }
}
/** Does a picture have see-through parts (a soft mask)? Sampled on a 40×40 grid. */
function pictureSeeThrough(doc, pg, obj) {
  const bmp = P().FPDFImageObj_GetRenderedBitmap(doc.h, pg, obj);
  if (!bmp) return false;
  try {
    if (P().FPDFBitmap_GetFormat(bmp) !== 4) return false; // not BGRA
    const w = P().FPDFBitmap_GetWidth(bmp), h = P().FPDFBitmap_GetHeight(bmp), st = P().FPDFBitmap_GetStride(bmp), buf = P().FPDFBitmap_GetBuffer(bmp), src = heap();
    const sx = Math.max(1, Math.floor(w / 40)), sy = Math.max(1, Math.floor(h / 40));
    let n = 0, see = 0;
    for (let y = 0; y < h; y += sy) for (let x = 0; x < w; x += sx) { n++; if (src[buf + y * st + x * 4 + 3] < 250) see++; }
    return see > n * 0.05;
  } finally { P().FPDFBitmap_Destroy(bmp); }
}

/** The words drawn by a group (form) of pieces, for its name in the list. */
function formText(obj, tp) {
  const out = [];
  for (let c = 0, n = P().FPDFFormObj_CountObjects(obj); c < n && out.length < 20; c++) {
    const ch = P().FPDFFormObj_GetObject(obj, c);
    if (ch && P().FPDFPageObj_GetType(ch) === TEXT) out.push(textOf(ch, tp).trim());
  }
  return out.filter(Boolean).join(" ").slice(0, 80);
}

/** Slant in degrees, folded into 0..90 (0 / 90 = upright or turned a quarter, as ordinary text is). */
function slantOf(m) {
  if (!m) return 0;
  const a = Math.abs(Math.atan2(m[1], m[0]) * 180 / Math.PI) % 90;
  return Math.round(a);
}
const slanted = (deg) => deg > 4 && deg < 86;
const r10 = (v) => Math.round(v / 10) * 10;

/**
 * Looks through the document. Returns entries:
 *   { key, kind: "marked"|"annot"|"text"|"image"|"shape", label, pages: [i…], items: [{ page, obj?, parent?, annot? }] }
 */
export function findWatermarks(doc, artifacts = []) {
  const total = doc.count, groups = new Map();
  const add = (key, kind, label, page, item) => {
    let g = groups.get(key);
    if (!g) groups.set(key, g = { key, kind, label, pages: new Set(), items: [] });
    g.pages.add(page);
    g.items.push({ page, ...item });
    if (!g.label && label) g.label = label;
  };

  for (let i = 0; i < total; i++) {
    const pg = doc.page(i);
    const W = P().FPDF_GetPageWidthF(pg), H = P().FPDF_GetPageHeightF(pg), area = Math.max(1, W * H);
    // 2. annotations
    for (let k = 0, n = P().FPDFPage_GetAnnotCount(pg); k < n; k++) {
      const an = P().FPDFPage_GetAnnot(pg, k);
      if (!an) continue;
      if (P().FPDFAnnot_GetSubtype(an) === ANNOT_WATERMARK) add("annot", "annot", "", i, { annot: true });
      P().FPDFPage_CloseAnnot(an);
    }
    // which /Artifact sections are watermarks — used only when PDFium and the content agree on how many there are
    let sections = artifacts[i] || null, order = null;
    if (sections) { order = artifactOrder(pg); if (order.size !== sections.length) sections = null; }
    const tp = P().FPDFText_LoadPage(pg);
    try {
      const looks = new Map(); // unmarked pieces of this page that look like a watermark, by style
      for (let k = 0, n = P().FPDFPage_CountObjects(pg); k < n; k++) {
        const obj = P().FPDFPage_GetObject(pg, k), type = P().FPDFPageObj_GetType(obj);
        // 1. marked — the object itself, or (Acrobat) pieces inside a group
        if (isMarked(obj, sections, order)) { add("marked", "marked", type === TEXT ? textOf(obj, tp) : type === FORM ? formText(obj, tp) : "", i, { obj }); continue; }
        if (type === FORM) {
          let inner = 0;
          const cn = P().FPDFFormObj_CountObjects(obj);
          for (let c = 0; c < cn; c++) {
            const ch = P().FPDFFormObj_GetObject(obj, c);
            if (ch && isMarked(ch)) { inner++; add("marked", "marked", P().FPDFPageObj_GetType(ch) === TEXT ? textOf(ch, tp) : "", i, { obj: ch, parent: obj }); }
          }
          if (inner) continue;
        }
        // 3. by how it looks
        const b = boundsOf(obj);
        if (!b) continue;
        const frac = ((b[2] - b[0]) * (b[3] - b[1])) / area;
        const see = P().FPDFPageObj_HasTransparency(obj) || alphaOf(obj) < 250;
        const deg = slantOf(matrixOf(obj));
        if (type === TEXT) {
          if (!(see || slanted(deg))) continue;
          const txt = textOf(obj, tp).trim();
          if (!txt) continue;
          const st = `T|${Math.round(deg / 3)}|${see ? 1 : 0}`;
          let l = looks.get(st);
          if (!l) looks.set(st, l = { kind: "text", objs: [], text: [], box: [...b] });
          l.objs.push(obj); l.text.push(txt);
          l.box = [Math.min(l.box[0], b[0]), Math.min(l.box[1], b[1]), Math.max(l.box[2], b[2]), Math.max(l.box[3], b[3])];
        } else if (type === IMAGE || type === FORM || type === PATH) {
          // a picture filling (almost) the whole page is the page itself (a scan, a background), not a watermark
          if (frac < 0.04 || frac > 0.85) continue;
          if (!(see || slanted(deg) || (type === IMAGE && pictureSeeThrough(doc, pg, obj)))) continue;
          const kind = type === IMAGE ? "image" : "shape";
          looks.set(`O|${k}`, { kind, objs: [obj], sig: `${kind}|${r10(b[0])}|${r10(b[1])}|${r10(b[2])}|${r10(b[3])}|${deg}`, box: b });
        }
      }
      for (const l of looks.values()) {
        if (l.kind === "text") {
          const label = l.text.join(l.text.every((s) => s.length === 1) ? "" : " ").replace(/\s+/g, " ").slice(0, 80);
          const big = ((l.box[2] - l.box[0]) * (l.box[3] - l.box[1])) / area > 0.01;
          l.sig = `text|${label.toLowerCase()}`;
          l.label = label; l.big = big;
        }
        l.page = i;
        const cand = groups.get("~" + l.sig) || { key: "~" + l.sig, kind: l.kind, label: l.label || "", pages: new Set(), items: [], big: false };
        cand.pages.add(i); cand.big ||= !!l.big;
        for (const obj of l.objs) cand.items.push({ page: i, obj });
        groups.set(cand.key, cand);
      }
    } finally { if (tp) P().FPDFText_ClosePage(tp); }
  }

  // unmarked pieces count only if they are clearly a watermark: on several pages (or the only page),
  // or — for text — large across the page
  const out = [];
  for (const g of groups.values()) {
    const pages = [...g.pages].sort((a, b) => a - b);
    if (g.key.startsWith("~")) {
      const repeated = pages.length >= 2 || total === 1;
      if (!(repeated || (g.kind === "text" && g.big))) continue;
    }
    out.push({ ...g, pages });
  }
  const rank = { marked: 0, annot: 1, text: 2, image: 3, shape: 4 };
  return out.sort((a, b) => rank[a.kind] - rank[b.kind] || b.pages.length - a.pages.length);
}

/** Hides or shows entries in memory (for the preview). */
export function showEntries(doc, entries, on) {
  for (const g of entries) {
    for (const it of g.items) if (it.obj) P().FPDFPageObj_SetIsActive(it.obj, on);
    if (g.kind === "annot") for (const i of g.pages) {
      const pg = doc.page(i);
      for (let k = 0, n = P().FPDFPage_GetAnnotCount(pg); k < n; k++) {
        const an = P().FPDFPage_GetAnnot(pg, k);
        if (!an) continue;
        if (P().FPDFAnnot_GetSubtype(an) === ANNOT_WATERMARK) { const f = P().FPDFAnnot_GetFlags(an); P().FPDFAnnot_SetFlags(an, on ? f & ~2 : f | 2); }
        P().FPDFPage_CloseAnnot(an);
      }
    }
  }
}

/** Removes the entries from the document. Returns the pages whose content was changed. */
export function removeEntries(doc, entries) {
  const touched = new Set();
  for (const g of entries) {
    for (const it of g.items) {
      if (it.annot) continue;
      P().FPDFPageObj_SetIsActive(it.obj, true);
      const ok = it.parent ? P().FPDFFormObj_RemoveObject(it.parent, it.obj) : P().FPDFPage_RemoveObject(doc.page(it.page), it.obj);
      if (ok) { P().FPDFPageObj_Destroy(it.obj); touched.add(it.page); }
    }
    if (g.kind === "annot") {
      for (const i of g.pages) {
        const pg = doc.page(i);
        for (let k = P().FPDFPage_GetAnnotCount(pg) - 1; k >= 0; k--) {
          const an = P().FPDFPage_GetAnnot(pg, k);
          if (!an) continue;
          const wm = P().FPDFAnnot_GetSubtype(an) === ANNOT_WATERMARK;
          P().FPDFPage_CloseAnnot(an);
          if (wm) P().FPDFPage_RemoveAnnot(pg, k);
        }
      }
    }
  }
  return touched;
}

/** Marks an object as a watermark the standard way, so this tool (and others) can find it later. */
export function markAsWatermark(doc, obj) {
  const m = P().FPDFPageObj_AddMark(obj, "Artifact");
  if (m) { P().FPDFPageObjMark_SetStringParam(doc.h, obj, m, "Type", "Pagination"); P().FPDFPageObjMark_SetStringParam(doc.h, obj, m, "Subtype", "Watermark"); }
}

/** A small grey picture of a page as it is now in memory (to compare before / after). */
export function greyPage(pg, size = 300) {
  const pw = P().FPDF_GetPageWidthF(pg), ph = P().FPDF_GetPageHeightF(pg);
  const s = size / Math.max(pw, ph), w = Math.max(1, Math.round(pw * s)), h = Math.max(1, Math.round(ph * s));
  const bmp = P().FPDFBitmap_Create(w, h, 1);
  P().FPDFBitmap_FillRect(bmp, 0, 0, w, h, 0xffffffff);
  P().FPDF_RenderPageBitmap(bmp, pg, 0, 0, w, h, 0, 0);
  const buf = P().FPDFBitmap_GetBuffer(bmp), stride = P().FPDFBitmap_GetStride(bmp), src = heap(), out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const o = buf + y * stride + x * 4; out[y * w + x] = (src[o] * 29 + src[o + 1] * 150 + src[o + 2] * 77) >> 8; }
  P().FPDFBitmap_Destroy(bmp);
  return out;
}
export function sameLook(a, b) {
  if (a.length !== b.length) return false;
  let n = 0;
  for (let k = 0; k < a.length; k++) if (Math.abs(a[k] - b[k]) > 48) n++;
  return n <= Math.max(12, a.length * 0.0015);
}

/** A colour picture of a page as it is now in memory, for the preview. */
export function pagePicture(pg, size = 260) {
  const pw = P().FPDF_GetPageWidthF(pg), ph = P().FPDF_GetPageHeightF(pg);
  const s = size / Math.max(pw, ph), w = Math.max(1, Math.round(pw * s)), h = Math.max(1, Math.round(ph * s));
  const bmp = P().FPDFBitmap_Create(w, h, 1);
  P().FPDFBitmap_FillRect(bmp, 0, 0, w, h, 0xffffffff);
  P().FPDF_RenderPageBitmap(bmp, pg, 0, 0, w, h, 0, 0x01); // with annotations
  const buf = P().FPDFBitmap_GetBuffer(bmp), stride = P().FPDFBitmap_GetStride(bmp), src = heap();
  const img = new ImageData(w, h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const o = buf + y * stride + x * 4, d = (y * w + x) * 4;
    img.data[d] = src[o + 2]; img.data[d + 1] = src[o + 1]; img.data[d + 2] = src[o]; img.data[d + 3] = 255;
  }
  P().FPDFBitmap_Destroy(bmp);
  return img;
}
