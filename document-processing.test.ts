import { describe, expect, it, mock } from "bun:test";
import { extractPdfDocument, validateUploadedDocument, type PdfTextParser } from "./document-processing";
import { parseDocumentPages, selectDocumentContext, serializeDocumentPages } from "./document-context";
import { describeOllamaTimeout } from "./llm";
import { PDFParse } from "pdf-parse";

function tinyPdf(text: string): Buffer {
  const stream = "BT /F1 18 Tf 72 720 Td (" + text + ") Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Length " + stream.length + " >>\nstream\n" + stream + "\nendstream",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += (index + 1) + " 0 obj\n" + object + "\nendobj\n";
  }
  const xrefOffset = Buffer.byteLength(pdf);
  pdf += "xref\n0 " + (objects.length + 1) + "\n0000000000 65535 f \n";
  for (const offset of offsets.slice(1)) pdf += String(offset).padStart(10, "0") + " 00000 n \n";
  pdf += "trailer\n<< /Size " + (objects.length + 1) + " /Root 1 0 R >>\nstartxref\n" + xrefOffset + "\n%%EOF";
  return Buffer.from(pdf, "binary");
}

function parser(pages: { num: number; text: string }[]): PdfTextParser {
  return {
    getText: async () => ({ pages }),
    getScreenshot: async ({ partial }) => ({ pages: [{ pageNumber: partial[0]!, data: new Uint8Array([1, 2, 3]) }] }),
    destroy: async () => {},
  };
}

describe("PDF extraction and document context", () => {
  it("extracts a real small PDF with the installed parser", async () => {
    const pdf = new PDFParse({ data: tinyPdf("Travel age limits and benefits.") });
    const result = await extractPdfDocument(pdf, async () => "");
    expect(result.pageCount).toBe(1);
    expect(result.text).toContain("Travel age limits and benefits.");
  });

  it("extracts a small PDF completely with page boundaries", async () => {
    const pdf = parser([{ num: 1, text: "Policy summary and terms." }, { num: 2, text: "Age limits and exceptions." }]);
    const out = await extractPdfDocument(pdf, async () => "unused");
    expect(out.pageCount).toBe(2);
    expect(out.text).toContain("[[PAGE 1]]");
    expect(out.text).toContain("[[PAGE 2]]");
    expect(out.text).toContain("Age limits and exceptions.");
    expect(parseDocumentPages(out.text).map((page) => page.page)).toEqual([1, 2]);
  });

  it("selects relevant chunks from a large multipage PDF and reports omitted pages", () => {
    const pages = Array.from({ length: 8 }, (_, index) => ({
      page: index + 1,
      text: index === 5
        ? "The maximum eligible age is 65 years. Exceptions apply to dependents."
        : ("General travel policy information on documentation, claims and terms. ").repeat(12),
    }));
    const selected = selectDocumentContext([{ filename: "pa-age-limits.pdf", text: serializeDocumentPages(pages) }], "What is the maximum eligible age?", 500, { chunkChars: 200, overlapChars: 20 });
    expect(selected.attachments[0]?.text).toContain("65 years");
    expect(selected.includedPages["pa-age-limits.pdf"] ?? []).toContain(6);
    expect((selected.omittedPages["pa-age-limits.pdf"] ?? []).length).toBeGreaterThan(0);
  });

  it("uses OCR for scanned pages and releases the parser", async () => {
    const pdf = parser([{ num: 1, text: "" }]);
    const destroy = mock(async () => {});
    pdf.destroy = destroy;
    const out = await extractPdfDocument(pdf, async (image) => {
      expect(image).toEqual(new Uint8Array([1, 2, 3]));
      return "OCR policy text";
    });
    expect(out.ocrPageCount).toBe(1);
    expect(out.text).toContain("OCR policy text");
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it("reports a scanned page with no OCR text instead of treating it as an empty answer", async () => {
    await expect(extractPdfDocument(parser([{ num: 1, text: "" }]), async () => ""))
      .rejects.toThrow("scanned PDF contains no readable text");
  });

  it("distinguishes corrupted and password-protected PDFs", async () => {
    const corrupted = parser([]);
    corrupted.getText = async () => { throw new Error("Invalid PDF structure"); };
    await expect(extractPdfDocument(corrupted, async () => "")).rejects.toThrow("corrupted");
    const encrypted = parser([]);
    encrypted.getText = async () => { throw new Error("PasswordException: No password given"); };
    await expect(extractPdfDocument(encrypted, async () => "")).rejects.toThrow("password-protected");
  });

  it("rejects invalid and unsupported file types", () => {
    expect(() => validateUploadedDocument("bad.pdf", "application/pdf", new TextEncoder().encode("not a pdf")))
      .toThrow("not a valid PDF");
    expect(() => validateUploadedDocument("script.exe", "application/octet-stream", new Uint8Array([1, 2])))
      .toThrow("Unsupported file type");
  });

  it("keeps a short PDF whole and can retrieve a different passage on a follow-up query", () => {
    const document = {
      filename: "pa-age-limits.pdf",
      text: serializeDocumentPages([
        { page: 1, text: "Travel benefits include medical cover and baggage protection." },
        { page: 2, text: "The maximum age for new applicants is 65 years." },
      ]),
    };
    const first = selectDocumentContext([document], "read", 2_000);
    expect(first.attachments[0]?.text).toContain("medical cover");
    expect(first.attachments[0]?.text).toContain("65 years");
    const followUp = selectDocumentContext([document], "What is the maximum age for new applicants?", 2_000);
    expect(followUp.attachments[0]?.text).toContain("65 years");
  });

  it("reports the model timeout stage with document-specific guidance", () => {
    expect(describeOllamaTimeout("timeout_first_byte", true)).toContain("document wait limit");
    expect(describeOllamaTimeout("timeout_idle", false)).toContain("stopped sending");
    expect(describeOllamaTimeout("timeout_total", true)).toContain("one section or page");
  });
});
