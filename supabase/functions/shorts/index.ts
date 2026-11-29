// shorts: turns a finished lesson into a highlight short-form video (Creatomate, async job).
//
// POST /shorts   { lesson_id, target_duration_sec? (30~60, default 45) }
//   → 202 { shortform: { id, lesson_id, status: "rendering", ai_generated, title, duration_sec, created_at }, poll_after_ms }
// GET  /shorts?lesson_id=...
//   → 200 { shortform: { id, status, title, duration_sec, error_code, published_at } | null }
//
// Flow: check the lesson/report → pick a highlight (selecting) → sign the audio → ask Creatomate to render
// (rendering) → `creatomate-webhook` stores the mp4 and marks it ready. GET repairs a row the webhook missed.
//
// Secrets: CREATOMATE_API_KEY, CREATOMATE_WEBHOOK_SECRET (see creatomate-webhook).
// The public `shorts-assets` bucket must hold the background and student images (see timeline.ts ASSET_FILES).

import { AppError, jsonResponse, withErrorHandling } from "../_shared/errors.ts";
import { fetchRender, finishShortform } from "../_shared/shortformRender.ts";
import { createAdminClient, createUserClient } from "../_shared/supabase.ts";

import { chooseHighlight } from "./highlight.ts";
import {
  type AiStudent,
  bubbleTextFor,
  buildRenderRequest,
  lineBefore,
  MIN_TOTAL_SEC,
  pickWindows,
  type StudentLine,
  toClips,
  totalDuration,
  type UtteranceRow,
} from "./timeline.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AUDIO_BUCKET = "lesson-audio";
const AUDIO_URL_TTL_SEC = 60 * 60; // long enough for the render to fetch every clip
const POLL_AFTER_MS = 5000;
const CREATOMATE_RENDERS_URL = "https://api.creatomate.com/v1/renders";
/** A row still rendering after this long is checked with Creatomate directly (the webhook may have been missed). */
const REPAIR_AFTER_MS = 60 * 1000;

function requireEnv(name: string): string {
  const value = Deno.env.get(name);
  if (!value) {
    console.error(`shorts: ${name} is not set`);
    throw new AppError(500, "server_misconfigured", "Short-form rendering is not configured");
  }
  return value;
}

async function readJson(req: Request): Promise<Record<string, unknown>> {
  try {
    const body = await req.json();
    if (body && typeof body === "object") return body as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new AppError(400, "invalid_request", "Body must be a JSON object");
}

function requireLessonId(value: unknown): string {
  const id = typeof value === "string" ? value : "";
  if (!UUID_RE.test(id)) throw new AppError(400, "invalid_lesson_id", "lesson_id must be a uuid");
  return id;
}

function requireTarget(value: unknown): number {
  if (value === undefined || value === null) return 45;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 30 || value > 60) {
    throw new AppError(400, "validation_error", "target_duration_sec must be an integer from 30 to 60");
  }
  return value;
}

async function handleCreate(req: Request): Promise<Response> {
  const body = await readJson(req);
  const lessonId = requireLessonId(body.lesson_id);
  const target = requireTarget(body.target_duration_sec);

  // Secrets first: a misconfigured server should not leave half-made rows behind.
  const apiKey = requireEnv("CREATOMATE_API_KEY");
  const webhookSecret = requireEnv("CREATOMATE_WEBHOOK_SECRET");
  const supabaseUrl = requireEnv("SUPABASE_URL");

  // 1) Ownership + preconditions, with the caller's JWT (RLS): someone else's lesson is "not found".
  const userDb = createUserClient(req);
  const { data: lesson, error: lessonError } = await userDb
    .from("lessons")
    .select("id, user_id, subject_name, ai_student, status")
    .eq("id", lessonId)
    .maybeSingle();
  if (lessonError) throw lessonError;
  if (!lesson) throw new AppError(404, "lesson_not_found", "Lesson not found");
  if (lesson.status !== "ended") throw new AppError(409, "lesson_not_ended", "Finish the lesson first");
  if (!lesson.ai_student) throw new AppError(409, "student_not_selected", "The lesson has no AI student");

  const { data: report, error: reportError } = await userDb
    .from("lesson_reports")
    .select("status, unit_title")
    .eq("lesson_id", lessonId)
    .maybeSingle();
  if (reportError) throw reportError;
  if (!report || report.status !== "done") {
    throw new AppError(409, "report_not_ready", "The report is not ready yet");
  }

  const { data: existing, error: existingError } = await userDb
    .from("shortforms")
    .select("id, status")
    .eq("lesson_id", lessonId)
    .maybeSingle();
  if (existingError) throw existingError;
  if (existing && existing.status !== "failed") {
    throw new AppError(409, "shortform_already_exists", "A short-form already exists for this lesson", {
      shortform_id: existing.id,
    });
  }

  // 2) Highlight candidates. Everything below runs as the service role, scoped to this lesson.
  const admin = createAdminClient();
  const [utterances, solved] = await Promise.all([
    admin
      .from("lesson_utterances")
      .select("id, speaker, text, start_sec, end_sec, audio_path, speech_start_ms, speech_end_ms")
      .eq("lesson_id", lessonId)
      .order("id", { ascending: true }),
    admin.from("lesson_questions").select("asked_at_sec").eq("lesson_id", lessonId).eq("result", "solved"),
  ]);
  if (utterances.error) throw utterances.error;
  if (solved.error) throw solved.error;

  const rows = (utterances.data ?? []) as (UtteranceRow & { speaker: "teacher" | "student" })[];
  // The teacher's recordings become the video; the AI student's lines become speech-bubble text.
  const clips = toClips(rows.filter((r) => r.speaker === "teacher"));
  const students: StudentLine[] = rows
    .filter((r) => r.speaker === "student" && r.text.trim())
    .map((r) => ({ id: r.id, text: r.text }));
  const windows = pickWindows(
    clips,
    target,
    (solved.data ?? []).map((q: { asked_at_sec: number }) => q.asked_at_sec),
  );
  if (windows.length === 0) {
    throw new AppError(422, "no_highlight_found", "There is not enough recorded explanation for a short-form", {
      min_sec: MIN_TOTAL_SEC,
    });
  }

  // 3) The row exists from here on, so every failure below must end in status "failed".
  const baseRow = {
    subject_name: lesson.subject_name as string,
    unit_name: (report.unit_title as string | null) ?? null,
    ai_student: lesson.ai_student as AiStudent,
    target_duration_sec: target,
  };
  let shortformId: string;
  if (existing) {
    shortformId = existing.id as string;
    const { error } = await admin
      .from("shortforms")
      .update({ ...baseRow, status: "selecting", error_code: null, creatomate_render_id: null })
      .eq("id", shortformId);
    if (error) throw error;
  } else {
    const { data, error } = await admin
      .from("shortforms")
      .insert({ lesson_id: lessonId, user_id: lesson.user_id, ...baseRow })
      .select("id")
      .single();
    if (error) {
      // A concurrent request won the unique(lesson_id) race.
      if (error.code === "23505") throw new AppError(409, "shortform_already_exists", "A short-form already exists for this lesson");
      throw error;
    }
    shortformId = data.id as string;
  }

  const fail = async (code: string) => {
    await admin.from("shortforms").update({ status: "failed", error_code: code }).eq("id", shortformId);
  };

  try {
    const highlight = await chooseHighlight({
      subjectName: lesson.subject_name,
      unitTitle: report.unit_title,
      clips,
      windows,
    });
    const chosen = clips.slice(highlight.window.from, highlight.window.to + 1);

    const signed = await admin.storage.from(AUDIO_BUCKET).createSignedUrls(
      chosen.map((c) => c.audioPath),
      AUDIO_URL_TTL_SEC,
    );
    if (signed.error) throw signed.error;
    const urlByPath = new Map<string, string>();
    for (const item of signed.data ?? []) {
      if (item.path && item.signedUrl && !item.error) urlByPath.set(item.path, item.signedUrl);
    }
    const playable = chosen
      .filter((c) => urlByPath.has(c.audioPath))
      .map((c) => {
        const line = lineBefore(c, students);
        return {
          text: c.text,
          durationSec: c.durationSec,
          trimStartSec: c.trimStartSec,
          audioUrl: urlByPath.get(c.audioPath)!,
          bubble: line ? bubbleTextFor(line.text) : null,
        };
      });
    if (totalDuration(playable) < MIN_TOTAL_SEC) {
      await fail("audio_unavailable");
      throw new AppError(422, "no_highlight_found", "The recordings for this highlight are not available");
    }

    const render = buildRenderRequest({
      clips: playable,
      assetsBaseUrl: `${supabaseUrl}/storage/v1/object/public/shorts-assets`,
      student: lesson.ai_student as AiStudent,
      subjectName: lesson.subject_name,
      webhookUrl: `${supabaseUrl}/functions/v1/creatomate-webhook?token=${encodeURIComponent(webhookSecret)}`,
      metadata: shortformId,
    });
    const duration = totalDuration(playable);

    const renderId = await requestRender(apiKey, render);

    const { error: updateError } = await admin
      .from("shortforms")
      .update({
        status: "rendering",
        title: highlight.title,
        script: playable.map((c) => c.text).join(" "),
        duration_sec: Math.round(duration),
        creatomate_render_id: renderId,
      })
      .eq("id", shortformId);
    if (updateError) throw updateError;

    return jsonResponse(
      {
        shortform: {
          id: shortformId,
          lesson_id: lessonId,
          status: "rendering",
          ai_generated: true,
          title: highlight.title,
          duration_sec: Math.round(duration),
          created_at: new Date().toISOString(),
        },
        poll_after_ms: POLL_AFTER_MS,
      },
      202,
    );
  } catch (err) {
    if (err instanceof AppError && err.code === "no_highlight_found") throw err;
    console.error("shorts: creating the short-form failed", err);
    await fail(err instanceof AppError ? err.code : "internal_error");
    if (err instanceof AppError) throw err;
    throw new AppError(502, "render_request_failed", "Could not start the video render");
  }
}

/** Starts a render and returns its id. Creatomate answers with an array of renders. */
async function requestRender(apiKey: string, body: unknown): Promise<string> {
  let res: Response;
  try {
    res = await fetch(CREATOMATE_RENDERS_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(25000),
    });
  } catch (err) {
    console.error("shorts: Creatomate request failed", err);
    throw new AppError(502, "render_request_failed", "Could not reach the video renderer");
  }
  if (!res.ok) {
    console.error("shorts: Creatomate rejected the render", res.status, await res.text().catch(() => ""));
    throw new AppError(502, "render_request_failed", "The video renderer rejected the request");
  }
  const json = await res.json().catch(() => null);
  const first = Array.isArray(json) ? json[0] : json;
  if (!first || typeof first.id !== "string") {
    throw new AppError(502, "render_request_failed", "The video renderer sent an unexpected answer");
  }
  return first.id;
}

async function handleStatus(req: Request): Promise<Response> {
  const lessonId = requireLessonId(new URL(req.url).searchParams.get("lesson_id"));
  const columns = "id, lesson_id, status, title, duration_sec, error_code, published_at";
  const userClient = createUserClient(req);
  const { data, error } = await userClient
    .from("shortforms")
    .select(`${columns}, user_id, creatomate_render_id, updated_at`)
    .eq("lesson_id", lessonId)
    .maybeSingle();
  if (error) throw error;
  if (!data) return jsonResponse({ shortform: null });

  let row = data;
  if (
    row.status === "rendering" &&
    row.creatomate_render_id &&
    Date.now() - new Date(row.updated_at as string).getTime() > REPAIR_AFTER_MS
  ) {
    row = await repairStuck(row) ?? row;
  }
  const { user_id: _u, creatomate_render_id: _r, updated_at: _t, ...shortform } = row;
  return jsonResponse({ shortform });
}

/**
 * The webhook was missed or arrived too early: ask Creatomate and finish the row here.
 * Errors are logged, never thrown, so the app still gets the current status.
 */
// deno-lint-ignore no-explicit-any
async function repairStuck(row: Record<string, any>): Promise<Record<string, any> | null> {
  const apiKey = Deno.env.get("CREATOMATE_API_KEY");
  if (!apiKey) return null;
  try {
    const admin = createAdminClient();
    const render = await fetchRender(apiKey, row.creatomate_render_id);
    const result = await finishShortform(admin, { id: row.id, user_id: row.user_id, status: row.status }, render);
    if (result === "pending") return null;
    const { data } = await admin
      .from("shortforms")
      .select("id, lesson_id, status, title, duration_sec, error_code, published_at, user_id, creatomate_render_id, updated_at")
      .eq("id", row.id)
      .single();
    console.log("shorts: repaired a stuck render", row.id, result);
    return data;
  } catch (err) {
    console.error("shorts: repair failed", row.id, err);
    return null;
  }
}

Deno.serve(withErrorHandling((req) => {
  if (req.method === "POST") return handleCreate(req);
  if (req.method === "GET") return handleStatus(req);
  throw new AppError(405, "method_not_allowed", "Use POST or GET");
}));
