// Pure helpers for material processing: page ranges, chunking, PDF text layer.
// No network or Supabase access here so they can be unit tested (text_test.ts).

import { extractText, getDocumentProxy } from "npm:unpdf@2";

export interface PageText {
  page: number;
  text: string;
}

export interface Chunk {
  page: number;
  chunkIndex: number;
  content: string;
}

export const CHUNK_TARGET_CHARS = 800;
export const CHUNK_MAX_CHARS = 1200;
/** Per material. Very long materials are cut here to keep one job within the time limit. */
export const MAX_CHUNKS_PER_MATERIAL = 300;
/** Below this many characters in total, a PDF is treated as scanned and sent to OCR. */
export const MIN_TEXT_LAYER_CHARS = 200;

/**
 * Reads a page range from the material note, e.g.
 * "자료구조 PPT 105P ~ 118P", "3~5쪽", "p.10-20", "12페이지부터 15페이지".
 * Returns null when there is no range (use every page).
 */
export function parsePageRange(note: string | null | undefined): { from: number; to: number } | null {
  if (!note) return null;
  const m = note.match(
    /(?:p\.?\s*)?(\d{1,4})\s*(?:p|P|쪽|페이지|page)?\s*(?:~|-|–|부터)\s*(?:p\.?\s*)?(\d{1,4})/,
  );
  if (!m) return null;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (!a || !b) return null;
  return { from: Math.min(a, b), to: Math.max(a, b) };
}

export function filterPages(pages: PageText[], range: { from: number; to: number } | null): PageText[] {
  if (!range) return pages;
  const inRange = pages.filter((p) => p.page >= range.from && p.page <= range.to);
  // A wrong range (e.g. slide numbers that are not PDF pages) should not wipe out the material.
  return inRange.length > 0 ? inRange : pages;
}

export function normalizeText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t ]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Splits pages into ~800-char chunks on paragraph / sentence boundaries. Never mixes pages. */
export function chunkPages(pages: PageText[], maxChunks = MAX_CHUNKS_PER_MATERIAL): Chunk[] {
  const chunks: Chunk[] = [];
  for (const { page, text } of pages) {
    const pieces = splitPieces(normalizeText(text));
    let current = "";
    const flush = () => {
      const content = current.trim();
      if (content) chunks.push({ page, chunkIndex: chunks.length, content });
      current = "";
    };
    for (const piece of pieces) {
      if (current && current.length + piece.length + 1 > CHUNK_TARGET_CHARS) flush();
      current = current ? `${current}\n${piece}` : piece;
    }
    flush();
    if (chunks.length >= maxChunks) return chunks.slice(0, maxChunks);
  }
  return chunks;
}

/** Paragraphs, and sentences/hard cuts for paragraphs longer than CHUNK_MAX_CHARS. */
function splitPieces(text: string): string[] {
  const out: string[] = [];
  for (const para of text.split(/\n+/)) {
    const p = para.trim();
    if (!p) continue;
    if (p.length <= CHUNK_MAX_CHARS) {
      out.push(p);
      continue;
    }
    let buf = "";
    for (const sentence of p.split(/(?<=[.!?。]|다\.)\s+/)) {
      if (buf && buf.length + sentence.length + 1 > CHUNK_TARGET_CHARS) {
        out.push(buf);
        buf = "";
      }
      buf = buf ? `${buf} ${sentence}` : sentence;
      while (buf.length > CHUNK_MAX_CHARS) {
        out.push(buf.slice(0, CHUNK_MAX_CHARS));
        buf = buf.slice(CHUNK_MAX_CHARS);
      }
    }
    if (buf) out.push(buf);
  }
  return out;
}

/** Text layer of a PDF, one entry per page (1-based). Empty strings for image-only pages. */
export async function readPdfTextLayer(bytes: Uint8Array): Promise<PageText[]> {
  const pdf = await getDocumentProxy(bytes);
  const { text } = await extractText(pdf, { mergePages: false });
  return text.map((t, i) => ({ page: i + 1, text: normalizeText(t) }));
}

export function totalChars(pages: PageText[]): number {
  return pages.reduce((n, p) => n + p.text.length, 0);
}
