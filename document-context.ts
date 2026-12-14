export interface DocumentPage {
  page: number;
  text: string;
}

export interface StoredDocument {
  filename: string;
  text: string;
}

export interface DocumentContext {
  attachments: StoredDocument[];
  includedPages: Record<string, number[]>;
  omittedPages: Record<string, number[]>;
}

const PAGE_MARKER = /^\[\[PAGE (\d+)\]\]$/gm;
const STOP_WORDS = new Set([
  "about", "after", "also", "and", "are", "can", "could", "document", "for", "from", "have", "into",
  "please", "read", "section", "some", "that", "the", "their", "them", "there", "this", "those", "what",
  "when", "where", "which", "with", "would", "you", "your", "summarize", "summary", "overview",
]);

export function serializeDocumentPages(pages: DocumentPage[]): string {
  return pages.map(({ page, text }) => "[[PAGE " + page + "]]\n" + text.trim()).join("\n\n");
}

export function parseDocumentPages(text: string): DocumentPage[] {
  const markers = [...text.matchAll(PAGE_MARKER)];
  if (!markers.length) return [{ page: 1, text: text.trim() }];
  return markers.map((marker, index) => {
    const start = (marker.index ?? 0) + marker[0].length;
    const end = markers[index + 1]?.index ?? text.length;
    return { page: Number(marker[1]), text: text.slice(start, end).trim() };
  }).filter((page) => page.text.length > 0);
}

interface Chunk {
  filename: string;
  documentIndex: number;
  page: number;
  text: string;
  score: number;
}

function splitPage(page: DocumentPage, filename: string, documentIndex: number, maxChunkChars: number, overlapChars: number): Chunk[] {
  const text = page.text.trim();
  if (!text) return [];
  const chunks: Chunk[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + maxChunkChars);
    if (end < text.length) {
      const boundary = Math.max(text.lastIndexOf("\n", end), text.lastIndexOf(". ", end), text.lastIndexOf(" ", end));
      if (boundary > start + Math.floor(maxChunkChars * 0.6)) end = boundary + 1;
    }
    chunks.push({ filename, documentIndex, page: page.page, text: text.slice(start, end).trim(), score: 0 });
    if (end >= text.length) break;
    start = Math.max(start + 1, end - overlapChars);
  }
  return chunks;
}

function terms(value: string): string[] {
  return [...new Set(value.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])]
    .filter((term) => !STOP_WORDS.has(term));
}

function scoreChunk(chunk: Chunk, queryTerms: string[]): number {
  const haystack = chunk.text.toLowerCase();
  return queryTerms.reduce((score, term) => score + Math.max(0, haystack.split(term).length - 1), 0);
}

function spreadSample<T>(items: T[], count: number): T[] {
  if (count >= items.length) return items;
  if (count <= 1) return items.length ? [items[0]!] : [];
  return Array.from({ length: count }, (_, i) => items[Math.round(i * (items.length - 1) / (count - 1))]!);
}

/** Keep short files whole; retrieve relevant, page-aware passages from long files. */
export function selectDocumentContext(
  documents: StoredDocument[],
  query: string,
  maxChars: number,
  options: { chunkChars?: number; overlapChars?: number } = {},
): DocumentContext {
  const chunkChars = options.chunkChars ?? 1_600;
  const overlapChars = options.overlapChars ?? 160;
  const chunks = documents.flatMap((doc, documentIndex) => parseDocumentPages(doc.text)
    .flatMap((page) => splitPage(page, doc.filename, documentIndex, chunkChars, overlapChars)));
  const serializedLength = documents.reduce((sum, doc) => sum + doc.filename.length + doc.text.length, 0);
  const included = new Set<Chunk>();

  if (serializedLength <= maxChars) {
    chunks.forEach((chunk) => included.add(chunk));
  } else {
    const queryTerms = terms(query);
    chunks.forEach((chunk) => { chunk.score = scoreChunk(chunk, queryTerms); });
    const ranked = [...chunks].sort((a, b) => b.score - a.score || a.page - b.page);
    const candidates = queryTerms.length === 0 || !ranked.some((chunk) => chunk.score > 0)
      ? spreadSample(chunks, Math.ceil(maxChars / (chunkChars + 200)))
      : ranked;
    let remaining = maxChars;
    for (const chunk of candidates) {
      const cost = chunk.filename.length + chunk.text.length + 40;
      if (cost > remaining) continue;
      included.add(chunk);
      remaining -= cost;
    }
  }

  const includedPages: Record<string, number[]> = {};
  const omittedPages: Record<string, number[]> = {};
  for (const [documentIndex, doc] of documents.entries()) {
    const key = documents.slice(0, documentIndex).some((previous) => previous.filename === doc.filename)
      ? doc.filename + " (#" + (documents.slice(0, documentIndex).filter((previous) => previous.filename === doc.filename).length + 1) + ")"
      : doc.filename;
    const allPages = parseDocumentPages(doc.text).map((page) => page.page);
    const selectedPages = [...new Set(chunks.filter((chunk) => chunk.documentIndex === documentIndex && included.has(chunk)).map((chunk) => chunk.page))].sort((a, b) => a - b);
    includedPages[key] = selectedPages;
    omittedPages[key] = allPages.filter((page) => !selectedPages.includes(page));
  }

  const attachments = documents.map((doc, documentIndex) => {
    const key = documents.slice(0, documentIndex).some((previous) => previous.filename === doc.filename)
      ? doc.filename + " (#" + (documents.slice(0, documentIndex).filter((previous) => previous.filename === doc.filename).length + 1) + ")"
      : doc.filename;
    const selected = chunks.filter((chunk) => chunk.documentIndex === documentIndex && included.has(chunk));
    const text = selected.map((chunk) => "[[PAGE " + chunk.page + "]]\n" + chunk.text).join("\n\n");
    const omitted = omittedPages[key] ?? [];
    return {
      filename: doc.filename,
      text: omitted.length
        ? text + "\n\n[Some pages were omitted to fit the model context: " + omitted.join(", ") + ". Ask about a specific page or section to retrieve other passages.]"
        : text,
    };
  }).filter((doc) => doc.text.trim().length > 0);

  return { attachments, includedPages, omittedPages };
}

export function documentContextCharBudget(numCtx: number, numPredict: number): number {
  return Math.max(2_000, Math.min(20_000, Math.floor((numCtx - numPredict - 1_600) * 2.5)));
}

export function isLikelyScannedPdf(pageTexts: string[]): boolean {
  return pageTexts.length > 0 && pageTexts.every((text) => text.trim().length < 20);
}
