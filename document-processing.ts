import { isLikelyScannedPdf, serializeDocumentPages, type DocumentPage } from "./document-context";

export interface PdfTextParser {
  getText(): Promise<{ pages: { num: number; text: string }[] }>;
  getScreenshot(options: { partial: number[]; scale: number }): Promise<{ pages: { pageNumber: number; data: Uint8Array }[] }>;
  destroy(): Promise<void>;
}

export interface ProcessedPdf {
  text: string;
  pageCount: number;
  ocrPageCount: number;
}

export async function extractPdfDocument(
  parser: PdfTextParser,
  ocrPage: (image: Uint8Array) => Promise<string>,
  maxOcrPages = 40,
): Promise<ProcessedPdf> {
  try {
    const result = await parser.getText();
    const pages: DocumentPage[] = result.pages.map((page) => ({ page: page.num, text: page.text }));
    let ocrPageCount = 0;
    const hasText = pages.some((page) => page.text.trim().length >= 20);
    const scanned = isLikelyScannedPdf(pages.map((page) => page.text));
    if (scanned || (hasText && pages.some((page) => page.text.trim().length < 20))) {
      const pagesToOcr = pages.filter((page) => page.text.trim().length < 20);
      if (pagesToOcr.length > maxOcrPages) {
        throw new Error("This scanned PDF has " + pages.length + " pages with unreadable text; OCR is limited to " + maxOcrPages + " pages per upload.");
      }
      let recognizedPages = 0;
      for (const page of pagesToOcr) {
        const screenshot = await parser.getScreenshot({ partial: [page.page], scale: 1.5 });
        const rendered = screenshot.pages.find((image) => image.pageNumber === page.page);
        page.text = rendered ? await ocrPage(rendered.data) : "";
        if (page.text.trim()) recognizedPages++;
        else page.text = "[OCR could not recover text from this page]";
        ocrPageCount++;
      }
      if (scanned && recognizedPages === 0) {
        throw new Error("This scanned PDF contains no readable text. Check the scan quality and Tesseract language configuration.");
      }
    }
    if (!pages.length || pages.every((page) => !page.text.trim())) {
      throw new Error("No selectable text was found in this PDF.");
    }
    return { text: serializeDocumentPages(pages), pageCount: pages.length, ocrPageCount };
  } catch (error) {
    const message = error instanceof Error ? error.message : "PDF extraction failed.";
    if (/password|encrypted/i.test(message)) throw new Error("This PDF is password-protected. Remove its password and upload it again.");
    if (/scanned|OCR|Tesseract|pages per upload|readable text/i.test(message)) throw error;
    throw new Error("The PDF could not be read. It may be corrupted or use unsupported encryption.");
  } finally {
    await parser.destroy();
  }
}

export function validateUploadedDocument(filename: string, mimeType: string, bytes: Uint8Array): "pdf" | "docx" | "text" {
  const name = filename.toLowerCase();
  if (name.endsWith(".pdf") || mimeType === "application/pdf") {
    const header = new TextDecoder().decode(bytes.slice(0, 5));
    if (header !== "%PDF-") throw new Error("The uploaded file is not a valid PDF.");
    return "pdf";
  }
  if (name.endsWith(".docx") || mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") {
    if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) throw new Error("The uploaded file is not a valid Word document.");
    return "docx";
  }
  const textExtensions = [".txt", ".md", ".markdown", ".csv", ".json", ".log", ".js", ".ts", ".py", ".html", ".css"];
  if (mimeType.startsWith("text/") || textExtensions.some((extension) => name.endsWith(extension))) {
    if (bytes.includes(0)) throw new Error("The uploaded file does not contain readable text.");
    return "text";
  }
  throw new Error("Unsupported file type. Please upload a text file, PDF, or Word (.docx) document.");
}
