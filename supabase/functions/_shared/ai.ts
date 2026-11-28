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

export interface TranscribeResult {
  text: string;
}

/** A file to read with a vision model (scanned PDF or photo of notes). */
export interface OcrInput {
  bytes: Uint8Array;
  mimeType: "application/pdf" | "image/png" | "image/jpeg";
  fileName: string;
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
  /** Reads text from an image or a PDF without a text layer. */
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

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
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
  try {
    return JSON.parse(content) as T;
  } catch {
    console.error("ai: chat response was not JSON");
    throw new AppError(502, "ai_bad_response", "AI returned an invalid response");
  }
}

const EMBED_BATCH = 64;

export const ai: AiProvider = {
  chatJson: (messages, options) => chatJson(messages, options),

  async transcribe(audio, options = {}) {
    const form = new FormData();
    form.append("file", audio, options.fileName ?? "speech.m4a");
    form.append("model", AI_MODELS.stt);
    form.append("language", "ko");
    if (options.prompt) form.append("prompt", options.prompt.slice(0, 500));
    const res = await openai("/audio/transcriptions", { method: "POST", body: form }, 30_000);
    const data = await res.json();
    return { text: String(data?.text ?? "").trim() };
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
    const dataUrl = `data:${input.mimeType};base64,${toBase64(input.bytes)}`;
    const filePart = input.mimeType === "application/pdf"
      ? { type: "file", file: { filename: input.fileName, file_data: dataUrl } }
      : { type: "image_url", image_url: { url: dataUrl } };
    const result = await chatJson<{ pages?: { page?: number; text?: string }[] }>(
      [
        {
          role: "system",
          content:
            "You transcribe study material. Copy every readable word exactly as written (Korean and English), " +
            "keep headings and list structure as plain text lines, and describe tables row by row. " +
            'Do not summarize. Answer as JSON: {"pages":[{"page":1,"text":"..."}]}',
        },
        { role: "user", content: [filePart, { type: "text", text: "Transcribe this material page by page." }] },
      ],
      { temperature: 0, maxTokens: 16_000, timeoutMs: 120_000 },
    );
    return (result.pages ?? [])
      .map((p, i) => ({ page: Number(p.page) || i + 1, text: String(p.text ?? "").trim() }))
      .filter((p) => p.text.length > 0);
  },
};
