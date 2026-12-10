// POST /sessions/nudge — the AI student speaks first.
//   reason "opening": right after the countdown, when no question has been asked yet.
//   reason "silence": the user has been quiet for a while (the app decides when).
// With an unanswered question, "silence" re-asks it more simply (same question row); once it has
// had MAX_FOLLOW_UPS follow-ups, it is marked blocked and the student moves on to a new question.
// Otherwise a new question row is created, up to PLANNED_QUESTIONS.

import { AppError, jsonResponse } from "../_shared/errors.ts";
import { generateStudentNudge, type NudgeReason } from "../_shared/prompts/student.ts";

import {
  conceptNames,
  elapsedSec,
  insertQuestion,
  lessonState,
  loadLesson,
  MAX_FOLLOW_UPS,
  PLANNED_QUESTIONS,
  readJson,
  requireLessonId,
  searchEvidence,
  stateOf,
  timesAsked,
} from "./context.ts";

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
  let pending = [...questions].reverse().find((q) => q.result === "pending") ?? null;

  // Moving on: the question already had MAX_FOLLOW_UPS follow-ups (by voice or silence) and still no answer.
  // It is marked blocked (막힌 질문) and the student asks the next one, so the lesson never stalls.
  if (reason === "silence" && pending) {
    if ((await timesAsked(admin, pending.id)) > MAX_FOLLOW_UPS) {
      await admin.from("lesson_questions").update({ result: "blocked" }).eq("id", pending.id);
      pending.result = "blocked";
      pending = null;
    }
  }

  // Opening only once; later calls (e.g. re-entering the screen) do nothing.
  if ((reason === "opening" && questions.length > 0) || (!pending && questions.length >= PLANNED_QUESTIONS)) {
    return jsonResponse({ event: { type: "listening" }, state: stateOf(questions) });
  }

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
      state: stateOf(questions),
    });
  }

  const q = await insertQuestion(admin, lesson, nudge, now);
  return jsonResponse({
    event: q ? { type: "question", question: q } : { type: "listening" },
    state: await lessonState(admin, lesson.id),
  });
}
