// Shared helpers for the sessions routes.

import type { SupabaseClient } from "npm:@supabase/supabase-js@2";

import { ai } from "../_shared/ai.ts";
import { AppError } from "../_shared/errors.ts";
import type { AiStudent } from "../_shared/prompts/student.ts";
import { createAdminClient, createUserClient } from "../_shared/supabase.ts";

/** AI student questions per lesson (report: "12개 중 5개 막혔어요"). */
export const PLANNED_QUESTIONS = 12;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type LessonRow = {
  id: string;
  user_id: string;
  subject_name: string;
  ai_student: AiStudent | null;
  status: "setup" | "live" | "ended";
  started_at: string | null;
  ended_at: string | null;
  duration_sec: number | null;
  used_hint: boolean;
};

export interface SessionContext {
  lesson: LessonRow & { ai_student: AiStudent };
  /** Service role. Use only after the ownership check below. */
  admin: SupabaseClient;
}

export function requireLessonId(value: unknown): string {
  const id = typeof value === "string" ? value : "";
  if (!UUID_RE.test(id)) throw new AppError(400, "invalid_lesson_id", "lesson_id must be a uuid");
  return id;
}

export async function readJson(req: Request): Promise<Record<string, unknown>> {
  try {
    const body = await req.json();
    if (body && typeof body === "object") return body as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new AppError(400, "invalid_request", "Body must be a JSON object");
}

/**
 * Loads the lesson with the caller's JWT (RLS): someone else's lesson is "not found".
 * Writes then go through the admin client, scoped to this lesson id.
 */
export async function loadLesson(req: Request, lessonId: string): Promise<SessionContext> {
  const { data, error } = await createUserClient(req)
    .from("lessons")
    .select("id, user_id, subject_name, ai_student, status, started_at, ended_at, duration_sec, used_hint")
    .eq("id", lessonId)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new AppError(404, "lesson_not_found", "Lesson not found");
  const lesson = data as LessonRow;
  if (!lesson.ai_student) throw new AppError(409, "student_not_selected", "Pick an AI student first");
  return { lesson: lesson as SessionContext["lesson"], admin: createAdminClient() };
}

/**
 * Where the lesson stands, sent with every turn/nudge so the app only renders it:
 * asking = a question waits for an answer, listening = the user explains freely,
 * finished = all planned questions were asked and answered (the app shows the end notice).
 */
export type LessonState = { phase: "asking" | "listening" | "finished"; asked: number; planned: number };

export function stateOf(questions: { result: string }[]): LessonState {
  const asked = questions.length;
  const phase = questions.some((q) => q.result === "pending")
    ? "asking"
    : asked >= PLANNED_QUESTIONS
    ? "finished"
    : "listening";
  return { phase, asked, planned: PLANNED_QUESTIONS };
}

export async function lessonState(admin: SupabaseClient, lessonId: string): Promise<LessonState> {
  const { data, error } = await admin.from("lesson_questions").select("result").eq("lesson_id", lessonId);
  if (error) throw error;
  return stateOf((data ?? []) as { result: string }[]);
}

/**
 * Follow-ups (re-asks) one question may get before the student gives up on it: the question is
 * marked blocked (막힌 질문) and the next one is asked. Without a cap the student would keep asking
 * until the answer is right, so no question could ever be blocked.
 */
export const MAX_FOLLOW_UPS = 2;

/** Times the student has said this question so far (the first ask + follow-ups). */
export async function timesAsked(admin: SupabaseClient, questionId: string): Promise<number> {
  const { count } = await admin
    .from("lesson_utterances")
    .select("id", { count: "exact", head: true })
    .eq("question_id", questionId)
    .eq("speaker", "student");
  return count ?? 0;
}

export type AskedQuestion = { id: string; seq: number; text: string; asked_at_sec: number };

/**
 * Saves a new student question (row + utterance) with the next free seq.
 * Null when the planned count is used up (also when a parallel request took the last seq).
 */
export async function insertQuestion(
  admin: SupabaseClient,
  lesson: LessonRow,
  q: { line: string; concept: string | null },
  atSec: number,
): Promise<AskedQuestion | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const { data: last } = await admin
      .from("lesson_questions")
      .select("seq")
      .eq("lesson_id", lesson.id)
      .order("seq", { ascending: false })
      .limit(1)
      .maybeSingle();
    const seq = (last?.seq ?? 0) + 1;
    if (seq > PLANNED_QUESTIONS) return null;
    const { data, error } = await admin
      .from("lesson_questions")
      .insert({ lesson_id: lesson.id, user_id: lesson.user_id, seq, text: q.line, concept: q.concept, asked_at_sec: atSec })
      .select("id, seq, text, asked_at_sec")
      .single();
    if (error?.code === "23505") continue; // another request took this seq: read again
    if (error) throw error;
    const { error: utterError } = await admin.from("lesson_utterances").insert({
      lesson_id: lesson.id,
      user_id: lesson.user_id,
      speaker: "student",
      text: data.text,
      start_sec: atSec,
      question_id: data.id,
    });
    if (utterError) throw utterError;
    return data as AskedQuestion;
  }
  return null;
}

export function elapsedSec(lesson: LessonRow, now = Date.now()): number {
  if (!lesson.started_at) return 0;
  return Math.max(0, Math.round((now - Date.parse(lesson.started_at)) / 1000));
}

/** Material chunks most related to `query`. Empty when there are no materials or embedding fails. */
export async function searchEvidence(
  admin: SupabaseClient,
  lessonId: string,
  query: string,
  count = 4,
): Promise<{ page: number; content: string }[]> {
  if (!query.trim()) return [];
  try {
    const [embedding] = await ai.embed([query]);
    if (!embedding) return [];
    const { data, error } = await admin.rpc("match_material_chunks", {
      p_lesson_id: lessonId,
      p_query_embedding: JSON.stringify(embedding),
      p_match_count: count,
    });
    if (error) throw error;
    return ((data ?? []) as { page: number; content: string }[]).map((c) => ({ page: c.page, content: c.content }));
  } catch (err) {
    // A lesson can go on without evidence; the AI student then sticks to what the user said.
    console.warn("sessions: evidence search failed", err);
    return [];
  }
}

export async function conceptNames(admin: SupabaseClient, lessonId: string): Promise<string[]> {
  const { data } = await admin
    .from("material_concepts")
    .select("name")
    .eq("lesson_id", lessonId)
    .order("sort_order")
    .limit(20);
  return (data ?? []).map((c: { name: string }) => c.name);
}
