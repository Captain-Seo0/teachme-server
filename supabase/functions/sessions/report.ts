// POST /sessions/end    — save the lesson, start the report job (202)
// POST /sessions/report — report status, and the report once done

import type { SupabaseClient } from "npm:@supabase/supabase-js@2";

import { AI_MODELS } from "../_shared/ai.ts";
import { AppError, jsonResponse } from "../_shared/errors.ts";
import { coverageOf, coveredOnly, generateReport } from "../_shared/prompts/report.ts";
import { STUDENTS } from "../_shared/prompts/student.ts";

import { elapsedSec, type LessonRow, loadLesson, PLANNED_QUESTIONS, readJson, requireLessonId } from "./context.ts";

declare const EdgeRuntime: { waitUntil(promise: Promise<unknown>): void } | undefined;

type MemoInput = { mode?: unknown; strokes?: unknown; text?: unknown };

export async function handleEnd(req: Request): Promise<Response> {
  const body = await readJson(req);
  const { lesson, admin } = await loadLesson(req, requireLessonId(body.lesson_id));

  // 1) Close the lesson (idempotent: ending twice keeps the first end time).
  if (lesson.status !== "ended") {
    const sent = Number(body.duration_sec);
    const duration = Number.isFinite(sent) && sent >= 0 ? Math.round(sent) : elapsedSec(lesson);
    const { error } = await admin
      .from("lessons")
      .update({ status: "ended", ended_at: new Date().toISOString(), duration_sec: duration })
      .eq("id", lesson.id);
    if (error) throw error;
  }

  // 2) Memo (REQ-30). The app may also save it on its own while the lesson runs.
  const memo = body.memo as MemoInput | undefined;
  if (memo && typeof memo === "object") {
    const { error } = await admin.from("lesson_memos").upsert({
      lesson_id: lesson.id,
      user_id: lesson.user_id,
      mode: memo.mode === "keyboard" ? "keyboard" : "handwriting",
      strokes: Array.isArray(memo.strokes) ? memo.strokes : [],
      text: typeof memo.text === "string" ? memo.text.slice(0, 5000) : "",
    });
    if (error) console.warn("sessions: memo save failed", error.message);
  }

  // 3) Report job. Already running or done → just report the status.
  const { data: existing } = await admin
    .from("lesson_reports")
    .select("status")
    .eq("lesson_id", lesson.id)
    .maybeSingle();
  if (existing && (existing.status === "processing" || existing.status === "done")) {
    return jsonResponse({ lesson_id: lesson.id, status: existing.status });
  }

  const { error: upsertError } = await admin
    .from("lesson_reports")
    .upsert({ lesson_id: lesson.id, user_id: lesson.user_id, status: "processing", error: null });
  if (upsertError) throw upsertError;

  const job = buildReport(admin, lesson);
  if (typeof EdgeRuntime !== "undefined") EdgeRuntime.waitUntil(job);
  else await job;

  return jsonResponse({ lesson_id: lesson.id, status: "processing" }, 202);
}

async function buildReport(admin: SupabaseClient, lesson: LessonRow & { ai_student: NonNullable<LessonRow["ai_student"]> }) {
  try {
    const [{ data: questions }, { data: utterances }, { data: concepts }, { data: chunks }] = await Promise.all([
      admin
        .from("lesson_questions")
        .select("id, seq, text, concept, result, asked_at_sec, my_answer, hint_used")
        .eq("lesson_id", lesson.id)
        .order("seq"),
      admin
        .from("lesson_utterances")
        .select("start_sec, text, speaker")
        .eq("lesson_id", lesson.id)
        .order("id")
        .limit(1000),
      admin
        .from("material_concepts")
        .select("id, name, definition, page, source_text, elements")
        .eq("lesson_id", lesson.id)
        .order("sort_order"),
      admin
        .from("material_chunks")
        .select("page, content")
        .eq("lesson_id", lesson.id)
        .order("page")
        .order("chunk_index")
        .limit(40),
    ]);

    const qs = questions ?? [];
    const everything = utterances ?? [];
    const talk = everything.filter((u) => u.speaker === "teacher");

    if (talk.length === 0) {
      // Ended without explaining anything: no AI call.
      await admin.from("lesson_questions").update({ result: "blocked" }).eq("lesson_id", lesson.id).eq("result", "pending");
      await admin.from("lesson_reports").update({
        status: "done",
        understanding: 0,
        concept_results: [],
        weak_concepts: [],
        summary: "설명한 내용이 없어요.",
        model: null,
      }).eq("lesson_id", lesson.id);
      return;
    }

    const result = await generateReport({
      student: lesson.ai_student,
      subjectName: lesson.subject_name,
      concepts: (concepts ?? []).map((c) => ({
        id: c.id,
        name: c.name,
        definition: c.definition,
        page: c.page,
        source_text: c.source_text,
        elements: Array.isArray(c.elements) ? c.elements : [],
      })),
      material: chunks ?? [],
      questions: qs.map((q) => ({
        seq: q.seq,
        text: q.text,
        askedAtSec: q.asked_at_sec,
        myAnswer: q.my_answer,
        hintUsed: q.hint_used,
        concept: q.concept,
        result: q.result,
      })),
      explanation: talk.map((u) => ({ startSec: u.start_sec, text: u.text })),
      dialogue: everything.map((u) => ({ speaker: u.speaker === "teacher" ? "teacher" as const : "student" as const, text: u.text })),
    });

    const bySeq = new Map(result.questions.map((q) => [q.seq, q]));
    await Promise.all(
      qs.map((q) => {
        const r = bySeq.get(q.seq);
        return admin
          .from("lesson_questions")
          .update({ result: r?.result ?? "blocked", my_answer: r?.myAnswer || q.my_answer })
          .eq("id", q.id);
      }),
    );

    const { error } = await admin.from("lesson_reports").update({
      status: "done",
      understanding: result.understanding,
      unit_title: result.unitTitle,
      concept_results: result.conceptResults,
      weak_concepts: result.weakConcepts,
      summary: result.summary,
      model: AI_MODELS.chat,
      error: null,
    }).eq("lesson_id", lesson.id);
    if (error) throw error;
  } catch (err) {
    console.error(`sessions: report for ${lesson.id} failed`, err);
    await admin
      .from("lesson_reports")
      .update({ status: "failed", error: err instanceof AppError ? err.message : "Report generation failed" })
      .eq("lesson_id", lesson.id);
  }
}

export async function handleReport(req: Request): Promise<Response> {
  const body = await readJson(req);
  const { lesson, admin } = await loadLesson(req, requireLessonId(body.lesson_id));

  const { data: report } = await admin.from("lesson_reports").select("*").eq("lesson_id", lesson.id).maybeSingle();
  if (!report) throw new AppError(404, "report_not_found", "End the lesson first");
  if (report.status !== "done") {
    return jsonResponse({ lesson_id: lesson.id, status: report.status, error: report.error ?? null });
  }

  const { data: questions } = await admin
    .from("lesson_questions")
    .select("id, seq, text, asked_at_sec, result, my_answer, hint_used")
    .eq("lesson_id", lesson.id)
    .order("seq");

  return jsonResponse({
    lesson_id: lesson.id,
    status: "done",
    report: {
      subject_name: lesson.subject_name,
      unit_title: report.unit_title,
      ai_student: lesson.ai_student,
      ai_student_name: STUDENTS[lesson.ai_student].name,
      started_at: lesson.started_at,
      duration_sec: lesson.duration_sec ?? 0,
      used_hint: lesson.used_hint,
      understanding: report.understanding,
      planned_questions: PLANNED_QUESTIONS,
      questions: (questions ?? []).map((q) => ({
        id: q.id,
        seq: q.seq,
        text: q.text,
        asked_at_sec: q.asked_at_sec,
        result: q.result === "solved" ? "solved" : "blocked",
        my_answer: q.my_answer ?? "",
        hint_used: q.hint_used,
      })),
      weak_concepts: report.weak_concepts,
      // Only the concepts the user talked about; the rest is the count in coverage ("다루지 못한 개념 N개").
      concept_results: coveredOnly(report.concept_results),
      coverage: coverageOf(report.concept_results),
      summary: report.summary,
    },
  });
}
