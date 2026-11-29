// Pure helpers that keep STT hallucinations out of the lesson (tested in speech_test.ts).
//
// Problem: on silence or noise the model sometimes answers with the `prompt` we gave it
// (subject + concept list). That text was saved as a teacher utterance and fed to the AI student
// and the report. Defence in layers: skip hopeless audio, shorten the prompt, drop low-confidence
// segments, and drop text that is just the prompt coming back.

import type { TranscribeResult, TranscribeSegment } from "../_shared/ai.ts";

/**
 * Whisper's own decoding fallbacks (openai/whisper `transcribe()` defaults): a segment is treated as
 * silence when no_speech_threshold = 0.6 AND logprob_threshold = -1.0 are both crossed, and as
 * a repetition loop when compression_ratio_threshold = 2.4 is crossed. Used as is for whisper-1.
 */
export const NO_SPEECH_PROB_MAX = 0.6;
export const AVG_LOGPROB_MIN = -1.0;
export const COMPRESSION_RATIO_MAX = 2.4;

/**
 * gpt-4o-*-transcribe returns no no_speech_prob, only token logprobs. The same -1.0 is reused as
 * a heuristic for the mean token logprob. Not validated for these models: tune with real chunks
 * (the dropped metrics are logged, never the text).
 */
export const AVG_LOGPROB_ONLY_MIN = -1.0;

/**
 * Audio shorter than this is not sent to STT. `start_sec` / `end_sec` are whole seconds from the
 * app, so a 1s threshold is only accurate to about ±1s.
 */
export const MIN_AUDIO_SEC = 1;
/**
 * Compressed speech is roughly 4-16 KB per second (m4a/aac 32-128 kbps) and the container header is
 * ~1-3 KB. A file under this size holds well under a second of sound, whatever the app reports.
 */
export const MIN_AUDIO_BYTES = 4_000;

/** Text is a prompt echo when at least this share of its distinct words come from the prompt. */
export const PROMPT_OVERLAP_MIN = 0.8;
/** Substring check only above this length, so one short real word is not mistaken for an echo. */
export const PROMPT_SUBSTRING_MIN_CHARS = 6;
/** The prompt carries the subject and at most this many concept names (5 words in total). */
export const PROMPT_MAX_CONCEPTS = 4;

export type DropReason = "no_speech" | "low_confidence" | "repetition" | "prompt_echo" | "empty";

/** True when the chunk is too short or too small to hold speech: do not call STT at all. */
export function shouldSkipAudio(input: { sizeBytes: number; startSec: number; endSec: number }): boolean {
  return input.sizeBytes < MIN_AUDIO_BYTES || input.endSec - input.startSec < MIN_AUDIO_SEC;
}

/**
 * Short context for the STT prompt: the subject and a few concept names (callers pass concepts
 * in importance order). A long keyword list invites the model to repeat it on silence.
 */
export function buildSttPrompt(subjectName: string, concepts: string[]): string {
  return [subjectName, ...concepts.slice(0, PROMPT_MAX_CONCEPTS)]
    .map((s) => s.trim())
    .filter(Boolean)
    .join(", ")
    .slice(0, 120);
}

const normalize = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
const words = (s: string) => [...new Set(s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean))];

/** True when `text` is (nearly) the prompt repeated back. */
export function isPromptEcho(text: string, prompt: string): boolean {
  const t = normalize(text);
  const p = normalize(prompt);
  if (!t || !p) return false;
  if (t.length >= PROMPT_SUBSTRING_MIN_CHARS && p.includes(t)) return true;

  const spoken = words(text);
  const promptWords = new Set(words(prompt));
  if (spoken.length === 0 || promptWords.size === 0) return false;
  const overlap = spoken.filter((w) => promptWords.has(w)).length / spoken.length;
  // One or two words that are all prompt words is not an explanation either.
  return spoken.length >= 3 ? overlap >= PROMPT_OVERLAP_MIN : overlap === 1;
}

/** Why a segment should be dropped, or null to keep it. */
export function segmentDropReason(s: TranscribeSegment): DropReason | null {
  if (!s.text.trim()) return "empty";
  if (s.noSpeechProb !== null && s.avgLogprob !== null) {
    if (s.noSpeechProb > NO_SPEECH_PROB_MAX && s.avgLogprob < AVG_LOGPROB_MIN) return "no_speech";
  } else if (s.avgLogprob !== null && s.avgLogprob < AVG_LOGPROB_ONLY_MIN) {
    return "low_confidence";
  }
  if (s.compressionRatio !== null && s.compressionRatio > COMPRESSION_RATIO_MAX) return "repetition";
  return null;
}

export interface CleanedTranscript {
  /** Empty when nothing trustworthy was heard. */
  text: string;
  /** Why the whole result was discarded (null when text is kept). */
  dropped: DropReason | null;
}

/** Applies the segment filter, then the prompt-echo check, to an STT result. */
export function cleanTranscript(stt: TranscribeResult, prompt: string): CleanedTranscript {
  // No quality data at all (unexpected response): judge the plain text only.
  const segments: TranscribeSegment[] = stt.segments.length > 0
    ? stt.segments
    : [{ text: stt.text, noSpeechProb: null, avgLogprob: null, compressionRatio: null }];

  const kept: string[] = [];
  let firstReason: DropReason | null = null;
  for (const s of segments) {
    const reason = segmentDropReason(s);
    if (reason) firstReason ??= reason;
    else kept.push(s.text.trim());
  }

  const text = kept.join(" ").trim();
  if (!text) return { text: "", dropped: firstReason ?? "empty" };
  if (isPromptEcho(text, prompt)) return { text: "", dropped: "prompt_echo" };
  return { text, dropped: null };
}
