// POST /sessions/turn — one chunk of the user's explanation → one AI student reaction.

import { ai } from "../_shared/ai.ts";
import { AppError, jsonResponse } from "../_shared/errors.ts";
import { generateStudentNudge, generateStudentTurn } from "../_shared/prompts/student.ts";

import {
  conceptNames,
  insertQuestion,
  lessonState,
  MAX_FOLLOW_UPS,
  timesAsked,
  loadLesson,
  PLANNED_QUESTIONS,
  requireLessonId,
  searchEvidence,
} from "./context.ts";
import { buildSttPrompt, cleanTranscript, shouldSkipAudio } from "./speech.ts";

declare const EdgeRuntime: { waitUntil(promise: Promise<unknown>): void } | undefined;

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

const EXT_MIME: Record<string, string> = {
  m4a: "audio/m4a",
  aac: "audio/aac",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  webm: "audio/webm",
};

type Input = {
  lessonId: string;
  text: string;
  audio: File | null;
  /**
   * The app uploaded the recording to the lesson-audio bucket itself and sends only its path.
   * Large multipart bodies are sometimes blocked by the gateway firewall (403 from Cloudflare),
   * so this JSON form is the one the app uses.
   */
  audioPath: string | null;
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
      audioPath: null,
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
    audioPath: typeof body.audio_path === "string" && body.audio_path ? body.audio_path : null,
    startSec,
    endSec: Math.max(startSec, toSec(body.end_sec)),
    speech: readSpeech(body.speech_start_ms, body.speech_end_ms),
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

  // ---- audio already uploaded by the app: read it back from storage ----
  let audio = input.audio;
  let uploadedPath: string | null = null;
  if (!audio && input.audioPath) {
    const prefix = `${lesson.user_id}/${lesson.id}/`;
    if (!input.audioPath.startsWith(prefix) || input.audioPath.includes("..")) {
      throw new AppError(400, "invalid_audio_path", "audio_path must be inside this lesson's folder");
    }
    const { data, error } = await admin.storage.from(AUDIO_BUCKET).download(input.audioPath);
    if (error || !data) throw new AppError(400, "audio_not_found", "The uploaded audio was not found");
    const ext = input.audioPath.split(".").pop()?.toLowerCase() ?? "m4a";
    const type = data.type && AUDIO_EXT[data.type.split(";")[0]] ? data.type : (EXT_MIME[ext] ?? "audio/m4a");
    audio = new File([data], `speech.${ext}`, { type });
    uploadedPath = input.audioPath;
  }
  /** Ignored chunks keep no file: remove the app's upload in the background. */
  const ignore = () => {
    if (uploadedPath) {
      const job = admin.storage.from(AUDIO_BUCKET).remove([uploadedPath]).then(({ error }) => {
        if (error) console.warn("sessions: could not remove ignored audio", error.message);
      });
      if (typeof EdgeRuntime !== "undefined") EdgeRuntime.waitUntil(job);
    }
    return ignoredResponse();
  };

  // ---- speech → text (and keep the audio for shorts) ----
  let text = input.text.trim();
  let audioPath: string | null = null;
  if (audio) {
    if (audio.size > MAX_AUDIO_BYTES) {
      ignore();
      throw new AppError(413, "audio_too_large", "Audio must be 25MB or less");
    }
    const mime = (audio.type || "audio/m4a").split(";")[0];
    const ext = AUDIO_EXT[mime] ?? "m4a";
    // Too short / too small to hold speech: no STT, no upload, nothing saved.
    if (shouldSkipAudio({ sizeBytes: audio.size, startSec: input.startSec, endSec: input.endSec })) {
      console.info("sessions: audio skipped (too short)", { bytes: audio.size, sec: input.endSec - input.startSec });
      return ignore();
    }

    const path = `${lesson.user_id}/${lesson.id}/${String(input.startSec).padStart(5, "0")}.${ext}`;
    const prompt = buildSttPrompt(lesson.subject_name, await conceptNames(admin, lesson.id));
    const stt = await ai.transcribe(audio, { fileName: `speech.${ext}`, prompt });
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
      return ignore();
    }
    text = cleaned.text;

    if (uploadedPath) {
      audioPath = uploadedPath;
    } else {
      // Upload only for real speech, so ignored chunks leave no orphan file.
      const upload = await admin.storage.from(AUDIO_BUCKET).upload(path, audio, { contentType: mime, upsert: true });
      if (upload.error) console.warn("sessions: audio upload failed", upload.error.message);
      else audioPath = path;
    }
  }
  if (!text) return ignore();

  // ---- this explanation answers the latest pending question, if any ----
  const { data: pending } = await admin
    .from("lesson_questions")
    .select("id, seq, text, my_answer")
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

  /** Every answered turn carries the lesson state; the app renders only that. */
  const respond = async (event: Record<string, unknown>) =>
    jsonResponse({ transcript: text, event, state: await lessonState(admin, lesson.id) });

  if (text.length < MIN_TURN_CHARS) return respond({ type: "listening" });

  // ---- context for the AI student ----
  const [evidence, history, concepts, askedQuestions] = await Promise.all([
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
      .select("text")
      .eq("lesson_id", lesson.id)
      .order("seq")
      .then(({ data }) => ((data ?? []) as { text: string }[]).map((q) => q.text)),
  ]);
  const asked = askedQuestions.length;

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
    askedQuestions,
  });

  if (turn.action === "understood") {
    // The next question comes with the reaction (same LLM call), so the app shows it 2.5 s later
    // instead of waiting for a silence timer. Only if the model left it out, ask for one here.
    let next = turn.next;
    if (!next && asked < PLANNED_QUESTIONS) {
      try {
        next = await generateStudentNudge({
          student: lesson.ai_student,
          subjectName: lesson.subject_name,
          reason: "silence",
          concepts,
          evidence,
          history,
          pendingQuestion: null,
          askedQuestions,
        });
      } catch (err) {
        console.warn("sessions: next question failed", err);
      }
    }
    await Promise.all([
      pending ? admin.from("lesson_questions").update({ result: "solved" }).eq("id", pending.id) : null,
      admin.from("lesson_utterances").insert({
        lesson_id: lesson.id,
        user_id: lesson.user_id,
        speaker: "student",
        text: turn.line,
        start_sec: input.endSec,
      }),
    ]);
    // Saved now, shown by the app right after the reaction (UNDERSTOOD_SHOW_MS ≈ 3 s).
    const nextQuestion = next ? await insertQuestion(admin, lesson, next, input.endSec + 3) : null;
    return respond({ type: "understood", text: turn.line, next_question: nextQuestion });
  }

  if (turn.action === "question" && pending && (await timesAsked(admin, pending.id)) > MAX_FOLLOW_UPS) {
    // Follow-ups used up and still not explained: blocked, and the student moves on to the next question.
    await admin.from("lesson_questions").update({ result: "blocked" }).eq("id", pending.id);
    let next = null;
    if (asked < PLANNED_QUESTIONS) {
      try {
        next = await generateStudentNudge({
          student: lesson.ai_student,
          subjectName: lesson.subject_name,
          reason: "silence",
          concepts,
          evidence,
          history,
          pendingQuestion: null,
          askedQuestions,
        });
      } catch (err) {
        console.warn("sessions: next question failed", err);
      }
    }
    const q = next ? await insertQuestion(admin, lesson, next, input.endSec) : null;
    return respond(q ? { type: "question", question: q } : { type: "listening" });
  }

  if (turn.action === "question" && pending) {
    // One question at a time: a follow-up stays on the waiting question (same row, count unchanged).
    await admin.from("lesson_utterances").insert({
      lesson_id: lesson.id,
      user_id: lesson.user_id,
      speaker: "student",
      text: turn.line,
      start_sec: input.endSec,
      question_id: pending.id,
    });
    return respond({
      type: "question",
      question: { id: pending.id, seq: pending.seq, text: turn.line, asked_at_sec: input.endSec },
    });
  }

  if (turn.action === "question") {
    const q = await insertQuestion(admin, lesson, turn, input.endSec);
    return respond(q ? { type: "question", question: q } : { type: "listening" });
  }

  return respond({ type: "listening" });
}
