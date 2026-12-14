// AI provider boundary.
//
// ALL AI calls (LLM, STT, embeddings, OCR) go through this file. Edge Functions
// import `ai` from here and never talk to a provider API directly. To switch
// away from OpenAI, only the implementation in this file should change.
//
// Prompts live in `_shared/prompts/` and call `ai.chatJson` with their own messages.
//
// Secrets: OPENAI_API_KEY (required)
// Optional model overrides: OPENAI_CHAT_MODEL, OPENAI_STT_MODEL, OPENAI_EMBED_MODEL

import { AppError } from "./errors.ts";

const OPENAI_URL = "https://api.openai.com/v1";

export const AI_MODELS = {
  chat: Deno.env.get("OPENAI_CHAT_MODEL") ?? "gpt-4.1-mini",
  stt: Deno.env.get("OPENAI_STT_MODEL") ?? "gpt-4o-mini-transcribe",
  /** Must match `material_chunks.embedding vector(1536)`. */
  embed: Deno.env.get("OPENAI_EMBED_MODEL") ?? "text-embedding-3-small",
} as const;

export const EMBEDDING_DIMENSIONS = 1536;

export type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

export interface ChatJsonOptions {
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
}

export interface TranscribeOptions {
  /** Domain words (subject, unit) to improve recognition. */
  prompt?: string;
  fileName?: string;
}

/**
 * Quality signals for one piece of recognized text. Which fields are filled depends on the model:
 *  - whisper-1 (verbose_json): one entry per segment with no_speech_prob, avg_logprob, compression_ratio.
 *  - gpt-4o-*-transcribe (json + logprobs): one entry for the whole text, with the mean token
 *    logprob only. These models have no verbose_json, so no_speech_prob does not exist for them.
 */
export interface TranscribeSegment {
  text: string;
  noSpeechProb: number | null;
  avgLogprob: number | null;
  compressionRatio: number | null;
}

export interface TranscribeResult {
  text: string;
  segments: TranscribeSegment[];
}

/**
 * A study material for the model to read. Nothing is parsed inside the Edge Function
 * (its CPU budget is ~2s): PDFs are uploaded to OpenAI Files, images are passed by URL.
 */
export interface OcrInput {
  file: Blob;
  mimeType: "application/pdf" | "image/png" | "image/jpeg";
  fileName: string;
  /** Short-lived URL of the same file (used for images). */
  url?: string;
  /** Only these pages, when the user wrote a range in the material note. */
  pageRange?: { from: number; to: number } | null;
}

export interface OcrPage {
  page: number;
  text: string;
}

export interface AiProvider {
  /** Chat completion that must answer with one JSON object. */
  chatJson<T>(messages: ChatMessage[], options?: ChatJsonOptions): Promise<T>;
  /** Speech-to-text (Korean). */
  transcribe(audio: Blob, options?: TranscribeOptions): Promise<TranscribeResult>;
  /** Text embeddings for pgvector, same order as `texts`. */
  embed(texts: string[]): Promise<number[][]>;
  /** Reads the text of a PDF or an image (done by the model, not in the Edge Function). */
  ocr(input: OcrInput): Promise<OcrPage[]>;
}

// ---------------------------------------------------------------------------
// OpenAI implementation
// ---------------------------------------------------------------------------

function apiKey(): string {
  const key = Deno.env.get("OPENAI_API_KEY");
  if (!key) {
    console.error("ai: OPENAI_API_KEY is not set");
    throw new AppError(500, "server_misconfigured", "Server is not configured");
  }
  return key;
}

async function openai(path: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(`${OPENAI_URL}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${apiKey()}`, ...(init.headers ?? {}) },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err instanceof AppError) throw err;
    const timedOut = err instanceof DOMException && err.name === "TimeoutError";
    throw new AppError(502, timedOut ? "ai_timeout" : "ai_error", "AI is unavailable");
  }
  if (!res.ok) {
    // The body may echo the request; log only the status and a short prefix.
    const body = (await res.text()).slice(0, 300);
    console.error(`ai: OpenAI ${path} responded with HTTP ${res.status}: ${body}`);
    throw new AppError(502, res.status === 429 ? "ai_rate_limited" : "ai_error", "AI is unavailable");
  }
  return res;
}

async function chatJson<T>(messages: unknown[], options: ChatJsonOptions = {}): Promise<T> {
  const res = await openai(
    "/chat/completions",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: AI_MODELS.chat,
        messages,
        temperature: options.temperature ?? 0.7,
        max_tokens: options.maxTokens ?? 800,
        response_format: { type: "json_object" },
      }),
    },
    options.timeoutMs ?? 30_000,
  );
  const data = await res.json();
  const content: string = data?.choices?.[0]?.message?.content ?? "";
  if (data?.choices?.[0]?.finish_reason === "length") {
    console.warn(`ai: chat response was cut off by max_tokens (${options.maxTokens ?? 800})`);
  }
  try {
    return JSON.parse(content) as T;
  } catch {
    console.error("ai: chat response was not JSON");
    throw new AppError(502, "ai_bad_response", "AI returned an invalid response");
  }
}

const finiteOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** whisper-1 verbose_json → segments. Exported for tests. */
export function whisperSegments(data: unknown): TranscribeSegment[] {
  const raw = (data as { segments?: Record<string, unknown>[] } | null)?.segments;
  if (!Array.isArray(raw)) return [];
  return raw.map((s) => ({
    text: String(s?.text ?? "").trim(),
    noSpeechProb: finiteOrNull(s?.no_speech_prob),
    avgLogprob: finiteOrNull(s?.avg_logprob),
    compressionRatio: finiteOrNull(s?.compression_ratio),
  }));
}

/** gpt-4o-*-transcribe json + logprobs → one segment with the mean token logprob. Exported for tests. */
export function tokenSegment(text: string, logprobs: unknown): TranscribeSegment {
  const values = (Array.isArray(logprobs) ? logprobs : [])
    .map((t) => finiteOrNull((t as { logprob?: unknown } | null)?.logprob))
    .filter((v): v is number => v !== null);
  const avgLogprob = values.length > 0 ? values.reduce((a, b) => a + b, 0) / values.length : null;
  return { text, noSpeechProb: null, avgLogprob, compressionRatio: null };
}

const EMBED_BATCH = 64;
/** Keeps the transcript inside one response (max_tokens) when no page range is given. */
const OCR_MAX_PAGES = 30;
/**
 * Reading is slow because the model writes the whole transcript token by token. Pages are split into groups
 * read by parallel calls on the same uploaded file, so the wait is one group instead of the whole file.
 */
const OCR_PAGES_PER_CALL = 3;
const OCR_MAX_PARALLEL = 8;

const OCR_SYSTEM =
  "You transcribe study material for a tutoring app. Copy every readable word exactly as written " +
  "(Korean and English), keep headings and list items as separate lines, and describe tables row by row " +
  "and diagrams in one short sentence. Do not summarize. Use the real page numbers of the file. " +
  'Answer as JSON: {"total_pages":<number of pages in the whole file>,"pages":[{"page":1,"text":"..."}]}';

type OcrResult = { total_pages?: number; pages?: { page?: number; text?: string }[] };

/**
 * Page count read from the PDF bytes without parsing (counts page objects). Null when the pages sit in
 * compressed object streams; the first group's answer gives the count then.
 */
async function countPdfPages(file: Blob): Promise<number | null> {
  if (file.size > 40 * 1024 * 1024) return null;
  const text = new TextDecoder("latin1").decode(await file.arrayBuffer());
  const n = text.match(/\/Type\s*\/Page(?![a-zA-Z])/g)?.length ?? 0;
  return n > 0 ? n : null;
}

function pageGroups(from: number, to: number): { from: number; to: number }[] {
  const total = to - from + 1;
  const size = Math.max(OCR_PAGES_PER_CALL, Math.ceil(total / OCR_MAX_PARALLEL));
  const groups: { from: number; to: number }[] = [];
  for (let a = from; a <= to; a += size) groups.push({ from: a, to: Math.min(to, a + size - 1) });
  return groups;
}

export const ai: AiProvider = {
  chatJson: (messages, options) => chatJson(messages, options),

  async transcribe(audio, options = {}) {
    const form = new FormData();
    form.append("file", audio, options.fileName ?? "speech.m4a");
    form.append("model", AI_MODELS.stt);
    form.append("language", "ko");
    // Deterministic decoding: fewer invented words on silence / noise.
    form.append("temperature", "0");
    if (options.prompt) form.append("prompt", options.prompt.slice(0, 500));
    const whisper = AI_MODELS.stt.startsWith("whisper");
    if (whisper) {
      form.append("response_format", "verbose_json");
    } else {
      // gpt-4o-*-transcribe only supports json; logprobs is the only quality signal it can return.
      form.append("response_format", "json");
      form.append("include[]", "logprobs");
    }
    const res = await openai("/audio/transcriptions", { method: "POST", body: form }, 30_000);
    const data = await res.json();
    const text = String(data?.text ?? "").trim();
    return { text, segments: whisper ? whisperSegments(data) : [tokenSegment(text, data?.logprobs)] };
  },

  async embed(texts) {
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += EMBED_BATCH) {
      const batch = texts.slice(i, i + EMBED_BATCH).map((t) => t.slice(0, 8000));
      const res = await openai(
        "/embeddings",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: AI_MODELS.embed, input: batch }),
        },
        30_000,
      );
      const data = await res.json();
      const rows = (data?.data ?? []) as { index: number; embedding: number[] }[];
      rows.sort((a, b) => a.index - b.index);
      out.push(...rows.map((r) => r.embedding));
    }
    return out;
  },

  async ocr(input) {
    let filePart: unknown;
    let uploadedId: string | null = null;
    if (input.mimeType === "application/pdf") {
      const form = new FormData();
      form.append("purpose", "user_data");
      form.append("file", input.file, input.fileName.endsWith(".pdf") ? input.fileName : `${input.fileName}.pdf`);
      const up = await openai("/files", { method: "POST", body: form }, 60_000);
      uploadedId = String((await up.json()).id ?? "");
      if (!uploadedId) throw new AppError(502, "ai_error", "AI is unavailable");
      filePart = { type: "file", file: { file_id: uploadedId } };
    } else {
      if (!input.url) throw new AppError(500, "internal_error", "Image URL is required");
      filePart = { type: "image_url", image_url: { url: input.url } };
    }

    const readPages = async (from: number, to: number): Promise<OcrResult> => {
      const ask = () =>
        chatJson<OcrResult>(
          [
            { role: "system", content: OCR_SYSTEM },
            {
              role: "user",
              content: [
                filePart,
                {
                  type: "text",
                  text: `Transcribe only pages ${from} to ${to} of this material, page by page (skip all other pages). ` +
                    "If some of these pages do not exist, leave them out.",
                },
              ],
            },
          ],
          { temperature: 0, maxTokens: 16_000, timeoutMs: 120_000 },
        );
      try {
        return await ask();
      } catch {
        return await ask(); // one retry: a single slow or failed group should not fail the whole file
      }
    };
    const keep = (r: OcrResult, from: number, to: number) =>
      (r.pages ?? [])
        .map((p, i) => ({ page: Number(p.page) || from + i, text: String(p.text ?? "").trim() }))
        .filter((p) => p.text.length > 0 && p.page >= from && p.page <= to);

    try {
      // Images are one page: a single call, as before.
      if (input.mimeType !== "application/pdf") {
        const r = await readPages(1, 1);
        return (r.pages ?? [])
          .map((p, i) => ({ page: Number(p.page) || i + 1, text: String(p.text ?? "").trim() }))
          .filter((p) => p.text.length > 0);
      }

      const from = input.pageRange?.from ?? 1;
      let to = input.pageRange?.to ?? null;
      const pages: OcrPage[] = [];
      if (to === null) {
        const counted = await countPdfPages(input.file).catch(() => null);
        if (counted) {
          to = Math.min(counted, from + OCR_MAX_PAGES - 1);
        } else {
          // Unknown length: read the first group, which also tells the page count, then the rest in parallel.
          const firstTo = from + OCR_PAGES_PER_CALL - 1;
          const first = await readPages(from, firstTo);
          pages.push(...keep(first, from, firstTo));
          const total = Number(first.total_pages) || 0;
          to = Math.min(Math.max(total, firstTo), from + OCR_MAX_PAGES - 1);
          if (to <= firstTo) return pages;
          const rest = pageGroups(firstTo + 1, to);
          const results = await Promise.all(rest.map((g) => readPages(g.from, g.to).then((r) => keep(r, g.from, g.to))));
          return [...pages, ...results.flat()].sort((x, y) => x.page - y.page);
        }
      }
      const groups = pageGroups(from, Math.max(from, to));
      const results = await Promise.all(groups.map((g) => readPages(g.from, g.to).then((r) => keep(r, g.from, g.to))));
      return results.flat().sort((x, y) => x.page - y.page);
    } finally {
      if (uploadedId) {
        // Best effort: the file is not needed after reading.
        openai(`/files/${uploadedId}`, { method: "DELETE" }, 10_000).catch(() => {});
      }
    }
  },
};
