// Test PDFs, made on the fly so no binary files live in the repository.
import { deflateSync } from "node:zlib";
import { PDFDocument, StandardFonts, rgb, degrees } from "pdf-lib";

/** A plain text document: `pages` A4 pages, each saying "Page N" plus a known sentence. */
export async function textPdf(pages = 3, { title = "Flipleaf test" } = {}) {
  const doc = await PDFDocument.create();
  doc.setTitle(title);
  doc.setAuthor("Test Author");
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= pages; i++) {
    const p = doc.addPage([595, 842]);
    p.drawText(`Page ${i}`, { x: 72, y: 760, size: 24, font });
    p.drawText("The quick brown fox jumps over the lazy dog.", { x: 72, y: 720, size: 12, font });
    p.drawText(`Secret number ${1000 + i}`, { x: 72, y: 690, size: 12, font });
  }
  return doc.save();
}

/** A document with a big, slanted, see-through "CONFIDENTIAL" on every page (unmarked watermark). */
export async function watermarkedPdf(pages = 3) {
  const doc = await PDFDocument.load(await textPdf(pages));
  const font = await doc.embedFont(StandardFonts.HelveticaBold);
  for (const p of doc.getPages()) {
    p.drawText("CONFIDENTIAL", { x: 120, y: 300, size: 64, font, color: rgb(0.8, 0.1, 0.1), opacity: 0.25, rotate: degrees(45) });
  }
  return doc.save();
}

/** A one-page document with an AcroForm text field and a checkbox. */
export async function formPdf() {
  const doc = await PDFDocument.create();
  const p = doc.addPage([595, 842]);
  const form = doc.getForm();
  const name = form.createTextField("name");
  name.addToPage(p, { x: 72, y: 700, width: 200, height: 24 });
  const agree = form.createCheckBox("agree");
  agree.addToPage(p, { x: 72, y: 650, width: 16, height: 16 });
  return doc.save();
}

/** A small PNG (solid colour), for images → PDF. */
export function pngBytes() {
  // 8x8 red PNG
  return Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC", "base64"));
}

/** A PNG of w×h pixels with a colourful, noisy pattern (like a photo: compresses badly without JPEG). */
export function photoPng(w = 1200, h = 1200) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const t = Buffer.from(type), len = Buffer.alloc(4), sum = Buffer.alloc(4);
    len.writeUInt32BE(data.length); sum.writeUInt32BE(crc(Buffer.concat([t, data])));
    return Buffer.concat([len, t, data, sum]);
  };
  let seed = 7;
  const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0, o = 0; y < h; y++) {
    raw[o++] = 0;
    for (let x = 0; x < w; x++) { raw[o++] = (x * 255 / w + rand() * 40) & 255; raw[o++] = (y * 255 / h + rand() * 40) & 255; raw[o++] = (128 + rand() * 60) & 255; }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return new Uint8Array(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]));
}

/** A page with a big high-resolution picture (about 600 dpi) and a line of text. */
export async function photoPdf() {
  const doc = await PDFDocument.create();
  const p = doc.addPage([595, 842]);
  const img = await doc.embedPng(photoPng());
  p.drawImage(img, { x: 72, y: 400, width: 144, height: 144 });
  p.drawText("Photo page", { x: 72, y: 760, size: 18, font: await doc.embedFont(StandardFonts.Helvetica) });
  return doc.save();
}
