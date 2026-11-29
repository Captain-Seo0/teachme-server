// POST /sessions/turn — one chunk of the user's explanation → one AI student reaction.

import { ai } from "../_shared/ai.ts";
import { AppError, jsonResponse } from "../_shared/errors.ts";
import { generateStudentTurn } from "../_shared/prompts/student.ts";

import { conceptNames, loadLesson, PLANNED_QUESTIONS, requireLessonId, searchEvidence } from "./context.ts";
import { buildSttPrompt, cleanTranscript, shouldSkipAudio } from "./speech.ts";

const AUDIO_BUCKET = "lesson-audio";
const MAX_AUDIO_BYTES = 25 * 1024 * 1024;
/** Shorter explanations are recorded but the student only listens. */
const MIN_TURN_CHARS = 12;
const HISTORY_SIZE = 12;

const AUDIO_EXT: Record<string, string> = {
  "audio/m4a": "m4a",
  "audio/x-m4a": "m4a",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "audio/mpeg": "mp3",
  "audio/wav": "wav",
  "audio/webm": "webm",
};

type Input = {
  lessonId: string;
  text: string;
  audio: File | null;
  startSec: number;
  endSec: number;
  /** Voice range inside the audio file (ms), measured by the app. Null when unknown. */
  speech: { startMs: number; endMs: number } | null;
};

/** Longest chunk the app records is 25 s; anything far beyond is a bad value. */
const MAX_SPEECH_MS = 60_000;

function readSpeech(start: unknown, end: unknown): Input["speech"] {
  if (start == null || end == null || start === "" || end === "") return null;
  const s = Math.round(Number(start));
  const e = Math.round(Number(end));
  if (!Number.isFinite(s) || !Number.isFinite(e) || s < 0 || e <= s || e > MAX_SPEECH_MS) return null;
  return { startMs: s, endMs: e };
}

async function readInput(req: Request): Promise<Input> {
  const type = req.headers.get("content-type") ?? "";
  const toSec = (v: unknown) => Math.max(0, Math.round(Number(v) || 0));

  if (type.includes("multipart/form-data")) {
    let form: FormData;
    try {
      form = await req.formData();
    } catch {
      throw new AppError(400, "invalid_request", "Invalid multipart body");
    }
    const audio = form.get("audio");
    const startSec = toSec(form.get("start_sec"));
    return {
      lessonId: requireLessonId(form.get("lesson_id")),
      text: String(form.get("text") ?? ""),
      audio: audio instanceof File && audio.size > 0 ? audio : null,
      startSec,
      endSec: Math.max(startSec, toSec(form.get("end_sec"))),
      speech: readSpeech(form.get("speech_start_ms"), form.get("speech_end_ms")),
    };
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    throw new AppError(400, "invalid_request", "Body must be JSON or multipart/form-data");
  }
  const startSec = toSec(body.start_sec);
  return {
    lessonId: requireLessonId(body.lesson_id),
    text: typeof body.text === "string" ? body.text : "",
    audio: null,
    startSec,
    endSec: Math.max(startSec, toSec(body.end_sec)),
    speech: null,
  };
}

/**
 * Nothing usable was heard (silence, noise, an STT hallucination). Nothing is saved and the AI
 * student does not react. The shape is the old `retry` response plus `ignored: true`, so existing
 * clients keep working; clients may use `ignored` to skip the "say it again" toast.
 */
function ignoredResponse(): Response {
  return jsonResponse({ transcript: "", ignored: true, event: { type: "retry" } });
}

export async function handleTurn(req: Request): Promise<Response> {
  const input = await readInput(req);
  const { lesson, admin } = await loadLesson(req, input.lessonId);
  if (lesson.status !== "live") throw new AppError(409, "lesson_not_live", "The lesson is not in progress");

  // ---- speech → text (and keep the audio for shorts) ----
  let text = input.text.trim();
  let audioPath: string | null = null;
  if (input.audio) {
    if (input.audio.size > MAX_AUDIO_BYTES) throw new AppError(413, "audio_too_large", "Audio must be 25MB or less");
    const mime = (input.audio.type || "audio/m4a").split(";")[0];
    const ext = AUDIO_EXT[mime] ?? "m4a";
    // Too short / too small to hold speech: no STT, no upload, nothing saved.
    if (shouldSkipAudio({ sizeBytes: input.audio.size, startSec: input.startSec, endSec: input.endSec })) {
      console.info("sessions: audio skipped (too short)", { bytes: input.audio.size, sec: input.endSec - input.startSec });
      return ignoredResponse();
    }

    const path = `${lesson.user_id}/${lesson.id}/${String(input.startSec).padStart(5, "0")}.${ext}`;
    const prompt = buildSttPrompt(lesson.subject_name, await conceptNames(admin, lesson.id));
    const stt = await ai.transcribe(input.audio, { fileName: `speech.${ext}`, prompt });
    const cleaned = cleanTranscript(stt, prompt);
    if (cleaned.dropped) {
      // Metrics only, never the text itself (it is the user's speech).
      console.info("sessions: transcript ignored", {
        reason: cleaned.dropped,
        segments: stt.segments.map((s) => ({
          noSpeech: s.noSpeechProb,
          logprob: s.avgLogprob,
          compression: s.compressionRatio,
        })),
      });
      return ignoredResponse();
    }
    text = cleaned.text;

    // Upload only for real speech, so ignored chunks leave no orphan file.
    const upload = await admin.storage.from(AUDIO_BUCKET).upload(path, input.audio, { contentType: mime, upsert: true });
    if (upload.error) console.warn("sessions: audio upload failed", upload.error.message);
    else audioPath = path;
  }
  if (!text) return ignoredResponse();

  // ---- this explanation answers the latest pending question, if any ----
  const { data: pending } = await admin
    .from("lesson_questions")
    .select("id, text, my_answer")
    .eq("lesson_id", lesson.id)
    .eq("result", "pending")
    .order("seq", { ascending: false })
    .limit(1)
    .maybeSingle();

  const { error: utterError } = await admin.from("lesson_utterances").insert({
    lesson_id: lesson.id,
    user_id: lesson.user_id,
    speaker: "teacher",
    text,
    start_sec: input.startSec,
    end_sec: input.endSec,
    question_id: pending?.id ?? null,
    audio_path: audioPath,
    // Only meaningful with the recording it was measured on.
    speech_start_ms: audioPath && input.speech ? input.speech.startMs : null,
    speech_end_ms: audioPath && input.speech ? input.speech.endMs : null,
  });
  if (utterError) throw utterError;
  if (pending) {
    const answer = [pending.my_answer, text].filter(Boolean).join(" ").slice(-2000);
    await admin.from("lesson_questions").update({ my_answer: answer }).eq("id", pending.id);
  }

  if (text.length < MIN_TURN_CHARS) return jsonResponse({ transcript: text, event: { type: "listening" } });

  // ---- context for the AI student ----
  const [evidence, history, concepts, asked] = await Promise.all([
    searchEvidence(admin, lesson.id, text),
    admin
      .from("lesson_utterances")
      .select("speaker, text")
      .eq("lesson_id", lesson.id)
      .order("id", { ascending: false })
      .limit(HISTORY_SIZE)
      .then(({ data }) => ((data ?? []) as { speaker: "teacher" | "student"; text: string }[]).reverse()),
    conceptNames(admin, lesson.id),
    admin
      .from("lesson_questions")
      .select("id", { count: "exact", head: true })
      .eq("lesson_id", lesson.id)
      .then(({ count }) => count ?? 0),
  ]);

  // Teacher chunks since the student last spoke (history is oldest → newest and includes this one).
  let turnsSinceStudent = 0;
  for (let i = history.length - 1; i >= 0 && history[i].speaker === "teacher"; i--) turnsSinceStudent++;

  const turn = await generateStudentTurn({
    student: lesson.ai_student,
    subjectName: lesson.subject_name,
    concepts,
    evidence,
    history,
    pendingQuestion: pending?.text ?? null,
    askedCount: asked,
    plannedCount: PLANNED_QUESTIONS,
    turnsSinceStudent,
  });

  if (turn.action === "understood") {
    if (pending) await admin.from("lesson_questions").update({ result: "solved" }).eq("id", pending.id);
    await admin.from("lesson_utterances").insert({
      lesson_id: lesson.id,
      user_id: lesson.user_id,
      speaker: "student",
      text: turn.line,
      start_sec: input.endSec,
    });
    return jsonResponse({ transcript: text, event: { type: "understood", text: turn.line } });
  }

  if (turn.action === "question") {
    let seq = asked + 1;
    let inserted = await admin
      .from("lesson_questions")
      .insert({
        lesson_id: lesson.id,
        user_id: lesson.user_id,
        seq,
        text: turn.line,
        concept: turn.concept,
        asked_at_sec: input.endSec,
      })
      .select("id, seq, text, asked_at_sec")
      .single();
    if (inserted.error?.code === "23505") {
      // Two turns raced for the same seq: take the next free one.
      const { data: last } = await admin
        .from("lesson_questions")
        .select("seq")
        .eq("lesson_id", lesson.id)
        .order("seq", { ascending: false })
        .limit(1)
        .single();
      seq = (last?.seq ?? asked) + 1;
      if (seq > PLANNED_QUESTIONS) return jsonResponse({ transcript: text, event: { type: "listening" } });
      inserted = await admin
        .from("lesson_questions")
        .insert({
          lesson_id: lesson.id,
          user_id: lesson.user_id,
          seq,
          text: turn.line,
          concept: turn.concept,
          asked_at_sec: input.endSec,
        })
        .select("id, seq, text, asked_at_sec")
        .single();
    }
    if (inserted.error) throw inserted.error;
    const q = inserted.data;
    await admin.from("lesson_utterances").insert({
      lesson_id: lesson.id,
      user_id: lesson.user_id,
      speaker: "student",
      text: q.text,
      start_sec: input.endSec,
      question_id: q.id,
    });
    return jsonResponse({
      transcript: text,
      event: { type: "question", question: { id: q.id, seq: q.seq, text: q.text, asked_at_sec: q.asked_at_sec } },
    });
  }

  return jsonResponse({ transcript: text, event: { type: "listening" } });
}
