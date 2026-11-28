// POST /sessions/nudge — the AI student speaks first.
//   reason "opening": right after the countdown, when no question has been asked yet.
//   reason "silence": the user has been quiet for a while (the app decides when).
// With an unanswered question, "silence" re-asks it more simply (same question row).
// Otherwise a new question row is created, up to PLANNED_QUESTIONS.

import { AppError, jsonResponse } from "../_shared/errors.ts";
import { generateStudentNudge, type NudgeReason } from "../_shared/prompts/student.ts";

import { conceptNames, elapsedSec, loadLesson, PLANNED_QUESTIONS, readJson, requireLessonId, searchEvidence } from "./context.ts";

const HISTORY_SIZE = 12;

export async function handleNudge(req: Request): Promise<Response> {
  const body = await readJson(req);
  const reason: NudgeReason = body.reason === "silence" ? "silence" : "opening";
  const { lesson, admin } = await loadLesson(req, requireLessonId(body.lesson_id));
  if (lesson.status !== "live") throw new AppError(409, "lesson_not_live", "The lesson is not in progress");

  const { data: questionRows } = await admin
    .from("lesson_questions")
    .select("id, seq, text, result")
    .eq("lesson_id", lesson.id)
    .order("seq");
  const questions = (questionRows ?? []) as { id: string; seq: number; text: string; result: string }[];
  const pending = [...questions].reverse().find((q) => q.result === "pending") ?? null;

  // Opening only once; later calls (e.g. re-entering the screen) do nothing.
  if (reason === "opening" && questions.length > 0) return jsonResponse({ event: { type: "listening" } });
  if (!pending && questions.length >= PLANNED_QUESTIONS) return jsonResponse({ event: { type: "listening" } });

  const [history, concepts] = await Promise.all([
    admin
      .from("lesson_utterances")
      .select("speaker, text")
      .eq("lesson_id", lesson.id)
      .order("id", { ascending: false })
      .limit(HISTORY_SIZE)
      .then(({ data }) => ((data ?? []) as { speaker: "teacher" | "student"; text: string }[]).reverse()),
    conceptNames(admin, lesson.id),
  ]);
  const evidence = await searchEvidence(
    admin,
    lesson.id,
    pending?.text ?? (history.map((h) => h.text).join(" ") || [lesson.subject_name, ...concepts.slice(0, 3)].join(" ")),
    3,
  );

  const nudge = await generateStudentNudge({
    student: lesson.ai_student,
    subjectName: lesson.subject_name,
    reason,
    concepts,
    evidence,
    history,
    pendingQuestion: reason === "silence" ? pending?.text ?? null : null,
    askedQuestions: questions.map((q) => q.text),
  });
  const now = elapsedSec(lesson);

  // Re-ask: keep the same question (the report counts it once).
  if (reason === "silence" && pending) {
    await admin.from("lesson_utterances").insert({
      lesson_id: lesson.id,
      user_id: lesson.user_id,
      speaker: "student",
      text: nudge.line,
      start_sec: now,
      question_id: pending.id,
    });
    return jsonResponse({
      event: { type: "question", question: { id: pending.id, seq: pending.seq, text: nudge.line, asked_at_sec: now } },
    });
  }

  const seq = (questions.at(-1)?.seq ?? 0) + 1;
  const { data: q, error } = await admin
    .from("lesson_questions")
    .insert({
      lesson_id: lesson.id,
      user_id: lesson.user_id,
      seq,
      text: nudge.line,
      concept: nudge.concept,
      asked_at_sec: now,
    })
    .select("id, seq, text, asked_at_sec")
    .single();
  if (error?.code === "23505") return jsonResponse({ event: { type: "listening" } }); // a turn asked at the same moment
  if (error) throw error;

  await admin.from("lesson_utterances").insert({
    lesson_id: lesson.id,
    user_id: lesson.user_id,
    speaker: "student",
    text: q.text,
    start_sec: now,
    question_id: q.id,
  });
  return jsonResponse({ event: { type: "question", question: q } });
}
