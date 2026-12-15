// End-to-end tests of Flipleaf's document tools, in a real browser against the web build.
// Run: npm test   (set CHROME_PATH to use an installed Chrome instead of Playwright's Chromium)
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { PDFDocument, PDFName, PDFString } from "pdf-lib";
import {
  setup, teardown, newApp, openPdf, currentBytes, waitForNewDocument, fingerprint, startTool, toolFinished,
  answerDialog, chooseFiles, nextDownload, dragOnPage, inspect,
} from "./helpers.mjs";
import { textPdf, watermarkedPdf, formPdf, pngBytes, photoPdf } from "./fixtures.mjs";

before(setup);
after(teardown);

/** Runs fn with a fresh app and a document open; fails if the page logged any error. */
async function withDoc(bytes, fn, { allowErrors = false } = {}) {
  const app = await newApp();
  try {
    if (bytes) await openPdf(app.page, bytes);
    await fn(app.page, app);
    if (!allowErrors) assert.deepEqual(app.errors, [], "no errors in the page");
  } finally { await app.close(); }
}

/** Runs a tool that changes the open document, and returns the new document's bytes. */
async function changeDoc(page, id, steps) {
  await fingerprint(page);
  await startTool(page, id);
  await steps?.();
  await waitForNewDocument(page);
  await toolFinished(page);
  return currentBytes(page);
}

/** Bounds [left, bottom, right, top] of the first occurrence of `needle` on a page (PDFium text). */
async function textBounds(page, bytes, pageIndex, needle) {
  return page.evaluate(async ({ arr, pageIndex, needle }) => {
    const { PdfDoc, pdfium, malloc, free, M } = await import("/src/pdfium.js");
    const doc = await PdfDoc.open(Uint8Array.from(arr)), P = pdfium(); // open first: it loads PDFium
    try {
      const tp = P.FPDFText_LoadPage(doc.page(pageIndex)), n = P.FPDFText_CountChars(tp);
      const buf = malloc(2 * (n + 1)); P.FPDFText_GetText(tp, 0, n, buf);
      const text = M().UTF16ToString(buf); free(buf);
      const at = text.indexOf(needle);
      if (at < 0) { P.FPDFText_ClosePage(tp); return null; }
      const b = malloc(32); let l = 1e9, bt = 1e9, r = -1e9, t = -1e9;
      for (let k = at; k < at + needle.length; k++) {
        if (!P.FPDFText_GetCharBox(tp, k, b, b + 8, b + 16, b + 24)) continue;
        const [cl, cr, cb, ct] = [0, 1, 2, 3].map((j) => M().getValue(b + 8 * j, "double"));
        if (cr - cl <= 0) continue;
        l = Math.min(l, cl); r = Math.max(r, cr); bt = Math.min(bt, cb); t = Math.max(t, ct);
      }
      free(b); P.FPDFText_ClosePage(tp);
      return [l, bt, r, t];
    } finally { doc.close(); }
  }, { arr: Array.from(bytes), pageIndex, needle });
}

const isZip = (b) => b[0] === 0x50 && b[1] === 0x4b;
const zipEntries = (b) => { let n = 0; for (let k = 0; k + 3 < b.length; k++) if (b[k] === 0x50 && b[k + 1] === 0x4b && b[k + 2] === 1 && b[k + 3] === 2) n++; return n; };

/* ------------------------------------------------------------------ reading */

test("opens a PDF and shows its pages without errors", async () => {
  await withDoc(await textPdf(3), async (page) => {
    assert.equal(await page.evaluate(() => window.flipleaf.doc.pdf.numPages), 3);
    assert.equal(await page.locator("#pageCount").textContent(), "/ 3");
  });
});

/* ------------------------------------------------------------------ edit & organize */

test("combine: appends a second file after the open one", async () => {
  await withDoc(await textPdf(3), async (page) => {
    const other = { name: "b.pdf", type: "application/pdf", bytes: await textPdf(2, { title: "B" }) };
    await fingerprint(page);
    await chooseFiles(page, [other], () => startTool(page, "combine"));
    await answerDialog(page);
    await waitForNewDocument(page);
    const info = await inspect(page, await currentBytes(page));
    assert.equal(info.pages, 5);
    assert.match(info.text[3], /Page 1/); // first page of the second file
  });
});

test("insert pages: inserts after the current page", async () => {
  await withDoc(await textPdf(3), async (page) => {
    const other = { name: "b.pdf", type: "application/pdf", bytes: await textPdf(1) };
    await fingerprint(page);
    await chooseFiles(page, [other], () => startTool(page, "insertPages"));
    await waitForNewDocument(page);
    const out = await currentBytes(page);
    const info = await inspect(page, out);
    assert.equal(info.pages, 4);
    assert.match(info.text[0], /Page 1/);
    assert.match(info.text[1], /Page 1/); // the inserted page
    assert.match(info.text[2], /Page 2/);
  });
});

test("extract: saves the chosen pages as a new PDF", async () => {
  await withDoc(await textPdf(4), async (page) => {
    await startTool(page, "extract");
    const dl = await nextDownload(page, () => answerDialog(page, (d) => d.locator(".field").fill("2-3")));
    assert.match(dl.name, /\.pdf$/);
    const info = await inspect(page, dl.bytes);
    assert.equal(info.pages, 2);
    assert.match(info.text[0], /Page 2/);
    assert.match(info.text[1], /Page 3/);
  });
});

test("split: every 2 pages gives a zip with 2 PDFs", async () => {
  await withDoc(await textPdf(4), async (page) => {
    await startTool(page, "split");
    const dl = await nextDownload(page, () => answerDialog(page, (d) => d.locator("input").fill("2")));
    assert.match(dl.name, /\.zip$/);
    assert.ok(isZip(dl.bytes));
    assert.equal(zipEntries(dl.bytes), 2);
  });
});

test("crop: sets a smaller crop box", async () => {
  await withDoc(await textPdf(2), async (page) => {
    const out = await changeDoc(page, "crop", () => answerDialog(page));
    const info = await inspect(page, out);
    const [l, b, r, t] = info.cropBoxes[0];
    const mm10 = 10 * 72 / 25.4;
    assert.ok(Math.abs(l - mm10) < 1 && Math.abs(b - mm10) < 1, `crop box ${info.cropBoxes[0]}`);
    assert.ok(Math.abs(r - (595 - mm10)) < 1 && Math.abs(t - (842 - mm10)) < 1);
  });
});

test("header & footer: page numbers are written on every page", async () => {
  await withDoc(await textPdf(3), async (page) => {
    const out = await changeDoc(page, "headerFooter", () => answerDialog(page, (d) => d.locator('[data-k="fc"]').fill("{page} / {pages}")));
    const info = await inspect(page, out);
    assert.match(info.text[0], /1 \/ 3/);
    assert.match(info.text[2], /3 \/ 3/);
  });
});

test("header & footer: a margin of 0 is kept (not replaced by the default)", async () => {
  await withDoc(await textPdf(1), async (page) => {
    const out = await changeDoc(page, "headerFooter", () => answerDialog(page, async (d) => {
      await d.locator('[data-k="fc"]').fill("EDGE");
      await d.locator('[data-k="margin"]').fill("0");
    }));
    const [, bottom] = await textBounds(page, out, 0, "EDGE");
    assert.ok(bottom < 6, `footer bottom at ${bottom}pt, expected near the page edge`);
  });
});

test("header & footer: on a cropped page the footer is inside the visible area", async () => {
  // a page whose visible area (crop box) is the middle of a larger media box, like many scans
  const src = await PDFDocument.load(await textPdf(1));
  src.getPage(0).setCropBox(100, 200, 395, 442);
  await withDoc(await src.save(), async (page) => {
    const out = await changeDoc(page, "headerFooter", () => answerDialog(page, (d) => d.locator('[data-k="fc"]').fill("FOOTER")));
    const [l, b, r, t] = await textBounds(page, out, 0, "FOOTER");
    assert.ok(l >= 100 && r <= 495 && b >= 200 && t <= 642, `footer at ${[l, b, r, t].map(Math.round)}, crop box 100 200 495 642`);
  });
});

test("watermark, then remove watermark: the text comes and goes", async () => {
  await withDoc(await textPdf(2), async (page) => {
    let out = await changeDoc(page, "watermark", () => answerDialog(page, (d) => d.locator('[data-k="text"]').fill("DRAFTCOPY")));
    let info = await inspect(page, out);
    assert.match(info.text[0], /DRAFTCOPY/);
    assert.match(info.text[1], /DRAFTCOPY/);
    out = await changeDoc(page, "removeWatermark", () => answerDialog(page));
    info = await inspect(page, out);
    assert.doesNotMatch(info.text.join(" "), /DRAFTCOPY/);
    assert.match(info.text[0], /quick brown fox/); // the rest stays
  });
});

test("remove watermark: finds an unmarked slanted see-through text", async () => {
  await withDoc(await watermarkedPdf(3), async (page) => {
    const out = await changeDoc(page, "removeWatermark", () => answerDialog(page));
    const info = await inspect(page, out);
    assert.doesNotMatch(info.text.join(" "), /CONFIDENTIAL/);
    assert.match(info.text[2], /Page 3/);
  });
});

test("Bates numbering: numbers every page", async () => {
  await withDoc(await textPdf(3), async (page) => {
    const out = await changeDoc(page, "bates", () => answerDialog(page));
    const info = await inspect(page, out);
    assert.match(info.text[0], /DOC-000001/);
    assert.match(info.text[2], /DOC-000003/);
  });
});

test("organize: deleting a page and applying", async () => {
  await withDoc(await textPdf(3), async (page) => {
    await fingerprint(page);
    await startTool(page, "organize");
    await page.locator(".organizer .ocard").nth(1).click();
    await page.locator('.organizer [data-a="del"]').click();
    await page.locator('.organizer [data-a="apply"]').click();
    await waitForNewDocument(page);
    const info = await inspect(page, await currentBytes(page));
    assert.equal(info.pages, 2);
    assert.match(info.text[1], /Page 3/);
  });
});

test("organize: a blank page goes right after the selected page", async () => {
  await withDoc(await textPdf(3), async (page) => {
    await fingerprint(page);
    await startTool(page, "organize");
    await page.locator(".organizer .ocard").nth(0).click();
    await page.locator('.organizer [data-a="blank"]').click();
    await page.locator('.organizer [data-a="apply"]').click();
    await waitForNewDocument(page);
    const info = await inspect(page, await currentBytes(page));
    assert.equal(info.pages, 4);
    assert.match(info.text[0], /Page 1/);
    assert.equal(info.text[1].trim(), "");
    assert.match(info.text[2], /Page 2/);
  });
});

test("organize: typing in a dialog does not delete the selected pages", async () => {
  await withDoc(await textPdf(3), async (page) => {
    await fingerprint(page);
    await startTool(page, "organize");
    await page.locator(".organizer .ocard").nth(0).click();
    await page.locator('.organizer [data-a="split"]').click();
    await page.waitForSelector("#dlg[open]");
    const input = page.locator("#dlg input");
    await input.focus();
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Escape"); // closes the dialog only
    await page.waitForSelector("#dlg[open]", { state: "detached" });
    assert.equal(await page.locator(".organizer .ocard").count(), 3, "pages were deleted while typing");
    assert.equal(await page.locator(".organizer").count(), 1, "Escape in the dialog closed the organizer too");
    await page.locator('.organizer [data-a="rotR"]').click();
    await page.locator('.organizer [data-a="apply"]').click();
    await waitForNewDocument(page);
    assert.equal((await inspect(page, await currentBytes(page))).pages, 3);
  });
});

/* ------------------------------------------------------------------ convert */

test("images → PDF: one page per image", async () => {
  await withDoc(null, async (page) => {
    await startTool(page, "imagesToPdf");
    await chooseFiles(page, [{ name: "red.png", type: "image/png", bytes: pngBytes() }], () => answerDialog(page));
    await page.waitForFunction(() => window.flipleaf.doc.pdf?.numPages === 1);
    const info = await inspect(page, await currentBytes(page));
    assert.equal(info.pages, 1);
  });
});

test("export text: a .txt with the document's text", async () => {
  await withDoc(await textPdf(2), async (page) => {
    const dl = await nextDownload(page, () => startTool(page, "exportText"));
    assert.match(dl.name, /\.txt$/);
    const text = new TextDecoder().decode(dl.bytes);
    assert.match(text, /quick brown fox/);
    assert.match(text, /Page 2/);
  });
});

for (const mode of ["exact", "flow"]) {
  test(`export to Word (${mode}): a valid .docx`, async () => {
    await withDoc(await textPdf(2), async (page) => {
      await startTool(page, "exportWord");
      const dl = await nextDownload(page, () => answerDialog(page, (d) => d.locator(`input[value="${mode}"]`).check()));
      assert.match(dl.name, /\.docx$/);
      assert.ok(isZip(dl.bytes));
      const raw = Buffer.from(dl.bytes).toString("latin1");
      assert.ok(raw.includes("word/document.xml"));
    });
  });
}

test("export images: a PNG of one page", async () => {
  await withDoc(await textPdf(1), async (page) => {
    await startTool(page, "exportImages");
    const dl = await nextDownload(page, () => answerDialog(page));
    assert.match(dl.name, /\.png$/);
    assert.deepEqual([...dl.bytes.slice(1, 4)], [0x50, 0x4e, 0x47]);
  });
});

test("compress: a text-only file runs without errors", async () => {
  await withDoc(await textPdf(2), async (page) => {
    await startTool(page, "compress");
    await answerDialog(page);
    await toolFinished(page);
  });
});

test("compress: a high-resolution photo makes the file much smaller and keeps the page", async () => {
  const before = await photoPdf();
  await withDoc(before, async (page) => {
    const out = await changeDoc(page, "compress", () => answerDialog(page));
    assert.ok(out.length < before.length / 3, `${before.length} → ${out.length} bytes`);
    const info = await inspect(page, out);
    assert.equal(info.pages, 1);
    assert.match(info.text[0], /Photo page/);
  });
});

/* ------------------------------------------------------------------ forms */

test("prepare form: drawing a box adds a text field", async () => {
  await withDoc(await textPdf(1), async (page) => {
    const out = await changeDoc(page, "prepareForm", async () => {
      await page.waitForSelector("body.picking");
      await dragOnPage(page, 1, [0.2, 0.5, 0.5, 0.55]);
      await page.locator("#pickBar .btn.primary").click();
    });
    const info = await inspect(page, out);
    assert.deepEqual(info.annots[0], [20]); // one widget
  });
});

test("flatten: a filled-in form becomes part of the page", async () => {
  const src = await PDFDocument.load(await formPdf());
  src.getForm().getTextField("name").setText("Jane Doe");
  await withDoc(await src.save(), async (page) => {
    const out = await changeDoc(page, "flatten", () => answerDialog(page));
    const info = await inspect(page, out);
    assert.deepEqual(info.annots[0], [], "no fields or comments left");
    assert.match(info.text[0], /Jane Doe/, "the filled-in value is now page text");
    const reloaded = await PDFDocument.load(out);
    assert.equal(reloaded.getForm().getFields().length, 0, "the form's fields were left in the file");
  });
});

test("document properties: title and author are saved", async () => {
  await withDoc(await textPdf(1), async (page) => {
    const out = await changeDoc(page, "properties", () => answerDialog(page, async (d) => {
      assert.equal(await d.locator('[data-k="Title"]').inputValue(), "Flipleaf test"); // shows the current values
      await d.locator('[data-k="Title"]').fill("Νέος τίτλος");
      await d.locator('[data-k="Author"]').fill("Γεράσιμος");
    }));
    const info = await inspect(page, out);
    assert.equal(info.meta.Title, "Νέος τίτλος");
    assert.equal(info.meta.Author, "Γεράσιμος");
  });
});

/* ------------------------------------------------------------------ security */

test("protect with a password, then remove security", async () => {
  await withDoc(await textPdf(1), async (page) => {
    let out = await changeDoc(page, "protect", () => answerDialog(page, (d) => d.locator("[data-u]").fill("secret1")));
    await assert.rejects(inspect(page, out), /password/);
    assert.equal((await inspect(page, out, "secret1")).pages, 1);
    out = await changeDoc(page, "removeSecurity");
    assert.equal((await inspect(page, out)).pages, 1);
  });
});

test("sanitize: removes the document information and the XMP metadata", async () => {
  const src = await PDFDocument.load(await textPdf(1));
  const xmp = `<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator>Hidden Person</dc:creator></rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;
  const stream = src.context.stream(xmp, { Type: "Metadata", Subtype: "XML" });
  src.catalog.set(PDFName.of("Metadata"), src.context.register(stream));
  await withDoc(await src.save({ useObjectStreams: false }), async (page) => {
    const out = await changeDoc(page, "sanitize");
    const info = await inspect(page, out);
    assert.equal(info.meta.Title, "");
    assert.equal(info.meta.Author, "");
    const raw = Buffer.from(out).toString("latin1");
    assert.ok(!raw.includes("Hidden Person"), "XMP metadata is still in the file");
    assert.ok(!raw.includes("Test Author"), "author is still in the file");
  });
});

test("redact: found text is removed from the page content", async () => {
  await withDoc(await textPdf(2), async (page) => {
    const out = await changeDoc(page, "redact", async () => {
      await page.waitForSelector("body.picking");
      await page.locator("#pickBar button", { hasText: "Find & mark" }).click();
      await answerDialog(page, (d) => d.locator("input").fill("Secret number"));
      await page.locator("#pickBar .btn.primary").click();
    });
    const info = await inspect(page, out);
    assert.doesNotMatch(info.text.join(" "), /Secret number/);
    assert.match(info.text[0], /quick brown fox/);
  });
});

test("redact: comments and form fields in the area are removed too", async () => {
  const src = await PDFDocument.load(await formPdf());
  const form = src.getForm();
  form.getTextField("name").setText("Jane Secret");
  const pg = src.getPage(0);
  // a sticky note with private text inside the same area
  const note = src.context.obj({ Type: "Annot", Subtype: "Text", Rect: [80, 705, 100, 720], Contents: PDFString.of("private note") });
  pg.node.addAnnot(src.context.register(note));
  await withDoc(await src.save(), async (page) => {
    const out = await changeDoc(page, "redact", async () => {
      await page.waitForSelector("body.picking");
      // field at x 72–272, y 700–724 on a 595×842 page
      await dragOnPage(page, 1, [60 / 595, 1 - 735 / 842, 290 / 595, 1 - 690 / 842]);
      await page.locator("#pickBar .btn.primary").click();
    });
    const info = await inspect(page, out);
    assert.deepEqual(info.annots[0], [20], "only the checkbox (outside the area) should be left");
    const raw = Buffer.from(out).toString("latin1");
    assert.ok(!raw.includes("Jane Secret") && !raw.includes("private note"), "redacted text is still in the file");
  });
});

/* ------------------------------------------------------------------ comments */

test("note: clicking on the page adds a note", async () => {
  await withDoc(await textPdf(1), async (page) => {
    const out = await changeDoc(page, "notes", async () => {
      await page.waitForSelector("body.picking");
      const box = await page.locator('.page[data-page-number="1"]').boundingBox();
      await page.mouse.click(box.x + 100, box.y + 100);
      await answerDialog(page, (d) => d.locator("textarea").fill("Hello"));
    });
    assert.deepEqual((await inspect(page, out)).annots[0], [1]);
  });
});

test("shapes: a rectangle comment", async () => {
  await withDoc(await textPdf(1), async (page) => {
    const out = await changeDoc(page, "shapes", async () => {
      await page.waitForSelector("body.picking");
      await dragOnPage(page, 1, [0.2, 0.3, 0.6, 0.5]);
      await page.locator("#pickBar .btn.primary").click();
    });
    assert.deepEqual((await inspect(page, out)).annots[0], [5]);
  });
});

test("compare: reports the changed lines", async () => {
  await withDoc(await textPdf(2), async (page) => {
    const other = await PDFDocument.load(await textPdf(2));
    other.removePage(1);
    await chooseFiles(page, [{ name: "other.pdf", type: "application/pdf", bytes: await other.save() }], () => startTool(page, "compare"));
    await page.waitForSelector("#dlg[open] .difflist");
    const text = await page.locator("#dlg").textContent();
    assert.match(text, /Secret number 1002/);
    await page.locator('#dlgFoot button[value="ok"]').click();
  });
});
