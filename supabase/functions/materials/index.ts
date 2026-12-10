// materials: study material processing (async job, REQ-12/14/16).
//
// POST /materials  { "lesson_id": "<uuid>" }
//
// Starts processing every `pending` / `failed` material of the lesson and returns 202 right away.
// The job runs in the background (EdgeRuntime.waitUntil):
//   file → the model reads it (PDF via OpenAI Files, image via a signed URL; nothing is parsed here
//   because Edge Functions only get ~2s of CPU) → keep the page range written in `note`
//   → ~800-char chunks → embeddings → material_chunks
//   → key concepts for the whole lesson → material_concepts
// Progress is `lesson_materials.processing_status` (pending → processing → done | failed).
// The app reads that column directly (RLS) to show progress.

import type { SupabaseClient } from "npm:@supabase/supabase-js@2";

import { ai } from "../_shared/ai.ts";
import { AppError, jsonResponse, withErrorHandling } from "../_shared/errors.ts";
import { extractConcepts } from "../_shared/prompts/concepts.ts";
import { createAdminClient, createUserClient } from "../_shared/supabase.ts";

import { chunkPages, filterPages, parsePageRange } from "./text.ts";

declare const EdgeRuntime: { waitUntil(promise: Promise<unknown>): void } | undefined;

const BUCKET = "lesson-materials";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** OpenAI file input limit for PDFs. */
const MAX_READ_BYTES = 32 * 1024 * 1024;
/** A job killed by the runtime leaves `processing` behind; after this long it is retried. */
const STALE_PROCESSING_MS = 5 * 60 * 1000;

type MaterialRow = {
  id: string;
  lesson_id: string;
  user_id: string;
  file_path: string;
  file_name: string;
  mime_type: "application/pdf" | "image/png" | "image/jpeg";
  note: string | null;
  processing_status: "pending" | "processing" | "done" | "failed";
  created_at: string;
};

Deno.serve(withErrorHandling(async (req) => {
  if (req.method !== "POST") throw new AppError(405, "method_not_allowed", "Use POST");

  let body: { lesson_id?: unknown };
  try {
    body = await req.json();
  } catch {
    throw new AppError(400, "invalid_request", "Body must be JSON");
  }
  const lessonId = typeof body.lesson_id === "string" ? body.lesson_id : "";
  if (!UUID_RE.test(lessonId)) throw new AppError(400, "invalid_lesson_id", "lesson_id must be a uuid");

  // Ownership check with the caller's JWT (RLS): other users' lessons are simply not found.
  const userClient = createUserClient(req);
  const { data: lesson, error: lessonError } = await userClient
    .from("lessons")
    .select("id, user_id, subject_name")
    .eq("id", lessonId)
    .maybeSingle();
  if (lessonError) throw lessonError;
  if (!lesson) throw new AppError(404, "lesson_not_found", "Lesson not found");

  const { data: materials, error: materialsError } = await userClient
    .from("lesson_materials")
    .select("id, lesson_id, user_id, file_path, file_name, mime_type, note, processing_status, created_at")
    .eq("lesson_id", lessonId)
    .order("created_at");
  if (materialsError) throw materialsError;

  const rows = (materials ?? []) as MaterialRow[];
  const stale = (m: MaterialRow) =>
    m.processing_status === "processing" && Date.now() - Date.parse(m.created_at) > STALE_PROCESSING_MS;
  const todo = rows.filter((m) => m.processing_status === "pending" || m.processing_status === "failed" || stale(m));

  if (todo.length === 0) {
    return jsonResponse({ lesson_id: lessonId, started: false, materials: statusList(rows) });
  }

  const admin = createAdminClient();
  const { error: markError } = await admin
    .from("lesson_materials")
    .update({ processing_status: "processing", processing_error: null })
    .in("id", todo.map((m) => m.id));
  if (markError) throw markError;

  const job = processLesson(admin, lesson.id, lesson.user_id, lesson.subject_name, todo, rows);
  if (typeof EdgeRuntime !== "undefined") EdgeRuntime.waitUntil(job);
  else await job; // local tests without the edge runtime

  return jsonResponse(
    {
      lesson_id: lessonId,
      started: true,
      materials: statusList(rows.map((m) => (todo.includes(m) ? { ...m, processing_status: "processing" } : m))),
    },
    202,
  );
}));

function statusList(rows: Pick<MaterialRow, "id" | "processing_status">[]) {
  return rows.map((m) => ({ id: m.id, processing_status: m.processing_status }));
}

async function processLesson(
  admin: SupabaseClient,
  lessonId: string,
  userId: string,
  subjectName: string,
  todo: MaterialRow[],
  all: MaterialRow[],
): Promise<void> {
  for (const material of todo) {
    try {
      await processMaterial(admin, material);
      await admin.from("lesson_materials").update({ processing_status: "done" }).eq("id", material.id);
    } catch (err) {
      const message = err instanceof AppError ? err.message : "Processing failed";
      console.error(`materials: ${material.id} failed`, err);
      await admin
        .from("lesson_materials")
        .update({ processing_status: "failed", processing_error: message.slice(0, 300) })
        .eq("id", material.id);
    }
  }

  // Concepts are per lesson (all materials together), so rebuild them once at the end.
  try {
    await rebuildConcepts(admin, lessonId, userId, subjectName, all);
  } catch (err) {
    const message = err instanceof Error ? err.message : JSON.stringify(err);
    const stack = err instanceof Error ? (err.stack ?? "").split("\n").slice(0, 4).join("\n") : "";
    console.error(`materials: concepts for lesson ${lessonId} failed: ${message}\n${stack}`);
  }
}

async function processMaterial(admin: SupabaseClient, material: MaterialRow): Promise<void> {
  const { data: file, error } = await admin.storage.from(BUCKET).download(material.file_path);
  if (error || !file) throw new AppError(502, "download_failed", "Could not read the uploaded file");
  if (file.size > MAX_READ_BYTES) {
    throw new AppError(413, "file_too_large", "Files over 32MB cannot be read. Split the PDF or set a page range");
  }

  let url: string | undefined;
  if (material.mime_type !== "application/pdf") {
    const signed = await admin.storage.from(BUCKET).createSignedUrl(material.file_path, 10 * 60);
    if (signed.error || !signed.data) throw new AppError(502, "download_failed", "Could not read the uploaded file");
    url = signed.data.signedUrl;
  }

  const range = parsePageRange(material.note);
  const pages = await ai.ocr({ file, mimeType: material.mime_type, fileName: material.file_name, url, pageRange: range });
  const chunks = chunkPages(filterPages(pages, range));
  if (chunks.length === 0) throw new AppError(422, "no_text", "No readable text in this file");

  const embeddings = await ai.embed(chunks.map((c) => c.content));

  // Retry-safe: replace whatever an earlier failed attempt left behind.
  await admin.from("material_chunks").delete().eq("material_id", material.id);
  const rows = chunks.map((c, i) => ({
    material_id: material.id,
    lesson_id: material.lesson_id,
    user_id: material.user_id,
    page: c.page,
    chunk_index: c.chunkIndex,
    content: c.content,
    embedding: JSON.stringify(embeddings[i]),
  }));
  for (let i = 0; i < rows.length; i += 100) {
    const { error: insertError } = await admin.from("material_chunks").insert(rows.slice(i, i + 100));
    if (insertError) throw insertError;
  }
}

async function rebuildConcepts(
  admin: SupabaseClient,
  lessonId: string,
  userId: string,
  subjectName: string,
  materials: MaterialRow[],
): Promise<void> {
  const { data: chunks, error } = await admin
    .from("material_chunks")
    .select("material_id, page, content")
    .eq("lesson_id", lessonId)
    .order("material_id")
    .order("chunk_index");
  if (error) throw error;
  if (!chunks || chunks.length === 0) return;

  const concepts = await extractConcepts({
    subjectName,
    notes: materials.map((m) => m.note ?? ""),
    pages: chunks.map((c) => ({ page: c.page, text: c.content })),
  });

  if (concepts.length === 0) console.warn(`materials: lesson ${lessonId} ended with 0 concepts`);
  await admin.from("material_concepts").delete().eq("lesson_id", lessonId);
  if (concepts.length === 0) return;
  const { error: insertError } = await admin.from("material_concepts").insert(
    concepts.map((c, i) => ({
      lesson_id: lessonId,
      user_id: userId,
      name: c.name,
      definition: c.definition,
      source_text: c.source_text,
      page: c.page,
      elements: c.elements,
      misconceptions: c.misconceptions,
      sort_order: i,
    })),
  );
  if (insertError) throw insertError;
}
