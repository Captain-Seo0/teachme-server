// materials: study material processing (async job, REQ-12/14/16).
//
// POST /materials  { "lesson_id": "<uuid>" }
//
// Starts processing every `pending` / `failed` material of the lesson and returns 202 right away.
// The job runs in the background (EdgeRuntime.waitUntil):
//   file → the model reads it (PDF via OpenAI Files, image via a signed URL; nothing is parsed here
//   because Edge Functions only get ~2s of CPU) → keep the page range written in `note`
//   → ~800-char chunks → embeddings → material_chunks
// Key concepts (material_concepts) are a separate request: when the chunks are done the job calls this same
// endpoint again with { "lesson_id", "step": "concepts" }, so concept extraction gets its own 150s.
// That call also works as a retry: POST { "lesson_id", "step": "concepts" } rebuilds the concepts from the
// stored chunks (202), or answers { started: false } when the lesson has no chunks.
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

  let body: { lesson_id?: unknown; step?: unknown };
  try {
    body = await req.json();
  } catch {
    throw new AppError(400, "invalid_request", "Body must be JSON");
  }
  const lessonId = typeof body.lesson_id === "string" ? body.lesson_id : "";
  if (!UUID_RE.test(lessonId)) throw new AppError(400, "invalid_lesson_id", "lesson_id must be a uuid");
  if (body.step !== undefined && body.step !== "concepts") {
    throw new AppError(400, "invalid_step", 'step must be "concepts" when given');
  }

  // Ownership check with the caller's JWT (RLS): other users' lessons are simply not found.
  const userClient = createUserClient(req);
  const { data: lesson, error: lessonError } = await userClient
    .from("lessons")
    .select("id, user_id, subject_name")
    .eq("id", lessonId)
    .maybeSingle();
  if (lessonError) throw lessonError;
  if (!lesson) throw new AppError(404, "lesson_not_found", "Lesson not found");

  if (body.step === "concepts") return await startConceptsStep(req, userClient, lesson);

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

  const job = processLesson(admin, lesson.id, lesson.user_id, lesson.subject_name, todo, req);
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

/** step "concepts": rebuild the concepts from the stored chunks in the background. Independent of material status. */
async function startConceptsStep(
  req: Request,
  userClient: SupabaseClient,
  lesson: { id: string; user_id: string; subject_name: string },
): Promise<Response> {
  const { count, error } = await userClient
    .from("material_chunks")
    .select("id", { count: "exact", head: true })
    .eq("lesson_id", lesson.id);
  if (error) throw error;
  if (!count) return jsonResponse({ lesson_id: lesson.id, step: "concepts", started: false });

  const { data: notes, error: notesError } = await userClient
    .from("lesson_materials")
    .select("note")
    .eq("lesson_id", lesson.id)
    .order("created_at");
  if (notesError) throw notesError;

  const job = rebuildConcepts(createAdminClient(), lesson.id, lesson.user_id, lesson.subject_name, (notes ?? []) as { note: string | null }[])
    .catch((err) => logConceptsFailure(lesson.id, err));
  if (typeof EdgeRuntime !== "undefined") EdgeRuntime.waitUntil(job);
  else await job;

  return jsonResponse({ lesson_id: lesson.id, step: "concepts", started: true }, 202);
}

function logConceptsFailure(lessonId: string, err: unknown) {
  const message = err instanceof Error ? err.message : JSON.stringify(err);
  const stack = err instanceof Error ? (err.stack ?? "").split("\n").slice(0, 4).join("\n") : "";
  console.error(`materials: concepts for lesson ${lessonId} failed: ${message}\n${stack}`);
}

/** Starts the concepts step as a new request so it gets its own time limit. Never touches material status. */
async function requestConceptsStep(lessonId: string, req: Request): Promise<void> {
  const base = Deno.env.get("SUPABASE_URL");
  const auth = req.headers.get("Authorization");
  if (!base || !auth) {
    console.error(`materials: cannot start concepts for lesson ${lessonId}: ${!base ? "SUPABASE_URL" : "Authorization"} missing`);
    return;
  }
  const headers: Record<string, string> = { "Content-Type": "application/json", Authorization: auth };
  const apikey = req.headers.get("apikey");
  if (apikey) headers.apikey = apikey;
  try {
    const res = await fetch(`${base.replace(/\/$/, "")}/functions/v1/materials`, {
      method: "POST",
      headers,
      body: JSON.stringify({ lesson_id: lessonId, step: "concepts" }),
      signal: AbortSignal.timeout(20_000),
    });
    await res.text();
    if (res.status !== 202 && res.status !== 200) {
      console.error(`materials: concepts step for lesson ${lessonId} answered ${res.status}`);
    }
  } catch (err) {
    console.error(`materials: concepts step for lesson ${lessonId} could not be requested: ${err instanceof Error ? err.message : err}`);
  }
}

function statusList(rows: Pick<MaterialRow, "id" | "processing_status">[]) {
  return rows.map((m) => ({ id: m.id, processing_status: m.processing_status }));
}

async function processLesson(
  admin: SupabaseClient,
  lessonId: string,
  userId: string,
  subjectName: string,
  todo: MaterialRow[],
  req: Request,
): Promise<void> {
  // All materials at once (at most 5): the slow part is waiting on the model, so the total time is
  // the slowest file instead of the sum of all files.
  const hits = new Map<string, CacheHit>(); // new material id → where its chunks were copied from
  await Promise.all(todo.map(async (material) => {
    try {
      const hit = await processMaterial(admin, material);
      if (hit) hits.set(material.id, hit);
      await admin.from("lesson_materials").update({ processing_status: "done" }).eq("id", material.id);
    } catch (err) {
      const message = err instanceof AppError ? err.message : "Processing failed";
      console.error(`materials: ${material.id} failed`, err);
      await admin
        .from("lesson_materials")
        .update({ processing_status: "failed", processing_error: message.slice(0, 300) })
        .eq("id", material.id);
    }
  }));

  // Every material was read before (same file, same note): reuse that lesson's concepts too, no model call.
  if (hits.size === todo.length && (await copyConcepts(admin, lessonId, userId, hits))) {
    console.info(`materials: lesson ${lessonId} reused cached chunks and concepts`);
    return;
  }

  // Concepts are per lesson (all materials together) and slow, so they run as their own request.
  await requestConceptsStep(lessonId, req);
}

type CacheHit = { materialId: string; lessonId: string };

/** SHA-256 of the file. Native digest, so it costs almost no Edge Function CPU. */
async function fileHash(file: Blob): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Same file bytes, same note (the note can hold a page range) and already done: copy its chunks with their
 * embeddings instead of reading the file again. Any account: whoever uploads the exact same bytes already has
 * the file, so the text read from it reveals nothing new (lets a freshly signed-up demo account start fast).
 */
async function copyCachedChunks(admin: SupabaseClient, material: MaterialRow, hash: string): Promise<CacheHit | null> {
  let query = admin
    .from("lesson_materials")
    .select("id, lesson_id")
    .eq("content_hash", hash)
    .eq("processing_status", "done")
    .neq("id", material.id)
    .order("created_at", { ascending: false })
    .limit(1);
  query = material.note ? query.eq("note", material.note) : query.is("note", null);
  const { data: source } = await query.maybeSingle();
  if (!source) return null;

  const { data: chunks, error } = await admin
    .from("material_chunks")
    .select("page, chunk_index, content, embedding")
    .eq("material_id", source.id)
    .order("chunk_index");
  if (error || !chunks || chunks.length === 0) return null;

  await admin.from("material_chunks").delete().eq("material_id", material.id);
  const rows = chunks.map((c) => ({ ...c, material_id: material.id, lesson_id: material.lesson_id, user_id: material.user_id }));
  for (let i = 0; i < rows.length; i += 100) {
    const { error: insertError } = await admin.from("material_chunks").insert(rows.slice(i, i + 100));
    if (insertError) throw insertError;
  }
  return { materialId: source.id, lessonId: source.lesson_id };
}

/** Copies the concepts of the cached lesson when all materials came from that one lesson and it has the same count. */
async function copyConcepts(
  admin: SupabaseClient,
  lessonId: string,
  userId: string,
  hits: Map<string, CacheHit>,
): Promise<boolean> {
  const sources = new Set([...hits.values()].map((h) => h.lessonId));
  if (sources.size !== 1) return false;
  const [sourceLesson] = sources;
  const [{ count: newCount }, { count: oldCount }] = await Promise.all([
    admin.from("lesson_materials").select("id", { count: "exact", head: true }).eq("lesson_id", lessonId),
    admin.from("lesson_materials").select("id", { count: "exact", head: true }).eq("lesson_id", sourceLesson),
  ]);
  if (!newCount || newCount !== oldCount || newCount !== hits.size) return false;

  const { data: concepts } = await admin
    .from("material_concepts")
    .select("material_id, name, definition, source_text, page, elements, misconceptions, sort_order")
    .eq("lesson_id", sourceLesson)
    .order("sort_order");
  if (!concepts || concepts.length === 0) return false;

  const byOld = new Map([...hits.entries()].map(([newId, h]) => [h.materialId, newId]));
  await admin.from("material_concepts").delete().eq("lesson_id", lessonId);
  const { error } = await admin.from("material_concepts").insert(
    concepts.map((c) => ({
      ...c,
      material_id: c.material_id ? (byOld.get(c.material_id) ?? null) : null,
      lesson_id: lessonId,
      user_id: userId,
    })),
  );
  if (error) {
    console.warn(`materials: copying cached concepts failed: ${error.message}`);
    return false;
  }
  return true;
}

/** Returns where the chunks were copied from when the same file was read before (cache hit), else null. */
async function processMaterial(admin: SupabaseClient, material: MaterialRow): Promise<CacheHit | null> {
  const { data: file, error } = await admin.storage.from(BUCKET).download(material.file_path);
  if (error || !file) throw new AppError(502, "download_failed", "Could not read the uploaded file");

  const hash = await fileHash(file).catch(() => null);
  if (hash) {
    await admin.from("lesson_materials").update({ content_hash: hash }).eq("id", material.id);
    const hit = await copyCachedChunks(admin, material, hash).catch((err) => {
      console.warn(`materials: cache lookup for ${material.id} failed`, err);
      return null;
    });
    if (hit) return hit;
  }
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

  // Retry-safe: replace whatever an earlier failed attempt left behind (runs while the embeddings are made).
  const [embeddings] = await Promise.all([
    ai.embed(chunks.map((c) => c.content)),
    admin.from("material_chunks").delete().eq("material_id", material.id),
  ]);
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
  return null;
}

async function rebuildConcepts(
  admin: SupabaseClient,
  lessonId: string,
  userId: string,
  subjectName: string,
  materials: { note: string | null }[],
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

  if (concepts.length === 0) {
    // Keep what the lesson already has rather than wiping it for nothing.
    console.warn(`materials: lesson ${lessonId} ended with 0 concepts`);
    return;
  }

  // Insert first, delete the older rows after: a run cut off midway never leaves the lesson empty.
  // Old rows are told apart by created_at, so overlapping runs end with the newest run's rows only.
  const { data: inserted, error: insertError } = await admin.from("material_concepts").insert(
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
  ).select("created_at");
  if (insertError) throw insertError;

  const newest = (inserted ?? []).map((r: { created_at: string }) => r.created_at).sort()[0];
  if (!newest) return;
  const { error: deleteError } = await admin.from("material_concepts").delete().eq("lesson_id", lessonId).lt("created_at", newest);
  if (deleteError) throw deleteError;
}
