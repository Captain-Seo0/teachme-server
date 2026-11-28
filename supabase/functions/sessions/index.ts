// sessions: 가르치기 라이브 + AI 분석 리포트.
//
// POST /sessions/start   { lesson_id }                          → lesson goes live
// POST /sessions/turn    multipart(audio, lesson_id, start_sec, end_sec) | JSON { lesson_id, text, start_sec, end_sec }
//                                                              → AI student reaction
// POST /sessions/hint    { lesson_id, question_id? }            → hint text
// POST /sessions/nudge   { lesson_id, reason: opening|silence } → the student speaks first
// POST /sessions/end     { lesson_id, duration_sec, memo? }     → saves, starts the report job (202)
// POST /sessions/report  { lesson_id }                          → report status / report
//
// Every route checks ownership with the caller's JWT first (RLS), then writes with the service role.
// See docs/api-spec.md for request/response details.

import { AppError, jsonResponse, withErrorHandling } from "../_shared/errors.ts";
import { FALLBACK_HINT, generateHint } from "../_shared/prompts/hint.ts";

import { loadLesson, PLANNED_QUESTIONS, readJson, requireLessonId, searchEvidence } from "./context.ts";
import { handleNudge } from "./nudge.ts";
import { handleEnd, handleReport } from "./report.ts";
import { handleTurn } from "./turn.ts";

async function handleStart(req: Request): Promise<Response> {
  const body = await readJson(req);
  const { lesson, admin } = await loadLesson(req, requireLessonId(body.lesson_id));
  if (lesson.status === "ended") throw new AppError(409, "lesson_ended", "This lesson has already ended");

  let startedAt = lesson.started_at;
  if (lesson.status === "setup" || !startedAt) {
    startedAt = new Date().toISOString();
    const { error } = await admin
      .from("lessons")
      .update({ status: "live", started_at: startedAt })
      .eq("id", lesson.id);
    if (error) throw error;
  }

  const { count } = await admin
    .from("lesson_questions")
    .select("id", { count: "exact", head: true })
    .eq("lesson_id", lesson.id);

  return jsonResponse({
    lesson_id: lesson.id,
    status: "live",
    started_at: startedAt,
    planned_questions: PLANNED_QUESTIONS,
    asked_questions: count ?? 0,
  });
}

async function handleHint(req: Request): Promise<Response> {
  const body = await readJson(req);
  const { lesson, admin } = await loadLesson(req, requireLessonId(body.lesson_id));

  let query = admin.from("lesson_questions").select("id, text, concept").eq("lesson_id", lesson.id);
  query = typeof body.question_id === "string"
    ? query.eq("id", body.question_id)
    : query.order("seq", { ascending: false }).limit(1);
  const { data: question } = await query.maybeSingle();

  const { data: recent } = await admin
    .from("lesson_utterances")
    .select("text")
    .eq("lesson_id", lesson.id)
    .eq("speaker", "teacher")
    .order("id", { ascending: false })
    .limit(3);
  const recentExplanation = (recent ?? []).map((u: { text: string }) => u.text).reverse();

  const evidence = await searchEvidence(
    admin,
    lesson.id,
    question ? `${question.concept ?? ""} ${question.text}` : recentExplanation.join(" "),
    3,
  );

  let hint = FALLBACK_HINT;
  try {
    hint = await generateHint({
      student: lesson.ai_student,
      question: question?.text ?? null,
      concept: question?.concept ?? null,
      recentExplanation,
      evidence,
    });
  } catch (err) {
    // A hint should never block the lesson: fall back to a generic one.
    console.warn("sessions: hint generation failed", err);
  }

  await Promise.all([
    admin.from("lessons").update({ used_hint: true }).eq("id", lesson.id),
    question ? admin.from("lesson_questions").update({ hint_used: true }).eq("id", question.id) : null,
  ]);

  return jsonResponse({ hint, question_id: question?.id ?? null });
}

const ROUTES: Record<string, (req: Request) => Promise<Response>> = {
  start: handleStart,
  turn: handleTurn,
  hint: handleHint,
  nudge: handleNudge,
  end: handleEnd,
  report: handleReport,
};

Deno.serve(withErrorHandling((req) => {
  if (req.method !== "POST") throw new AppError(405, "method_not_allowed", "Use POST");
  const action = new URL(req.url).pathname.split("/").filter(Boolean).pop() ?? "";
  const route = ROUTES[action];
  if (!route) throw new AppError(404, "unknown_route", "Use /sessions/{start|turn|hint|nudge|end|report}");
  return route(req);
}));
