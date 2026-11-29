// Pure logic for the shorts job: choose highlight windows and build the Creatomate render script.
// No Deno / network imports here so it can be unit-tested with plain Node.

export interface UtteranceRow {
  id: number;
  text: string;
  start_sec: number;
  end_sec: number | null;
  audio_path: string | null;
}

/** One teacher utterance that has a recording: the unit a highlight is made of. */
export interface Clip {
  id: number;
  text: string;
  audioPath: string;
  /** Position in the lesson (seconds). Used to find explanations that led to a solved question. */
  lessonStartSec: number;
  durationSec: number;
}

export interface Window {
  from: number; // index into clips, inclusive
  to: number; // inclusive
  totalSec: number;
  score: number;
}

/** A recording shorter than this is noise; the shortest video we publish. */
export const MIN_CLIP_SEC = 1;
export const MAX_CLIP_SEC = 40;
export const MIN_TOTAL_SEC = 15;
export const TOLERANCE_SEC = 5;

/** Korean speech is about 4 characters per second; used only when end_sec is missing. */
function estimateSec(text: string): number {
  return Math.min(MAX_CLIP_SEC, Math.max(2, Math.round(text.length / 4)));
}

/** Teacher utterances with a recording and some text, in lesson order. */
export function toClips(rows: UtteranceRow[]): Clip[] {
  const clips: Clip[] = [];
  for (const row of rows) {
    const text = row.text.trim();
    if (!row.audio_path || !text) continue;
    const measured = row.end_sec != null ? row.end_sec - row.start_sec : 0;
    const durationSec = measured >= MIN_CLIP_SEC ? Math.min(measured, MAX_CLIP_SEC) : estimateSec(text);
    clips.push({ id: row.id, text, audioPath: row.audio_path, lessonStartSec: row.start_sec, durationSec });
  }
  return clips;
}

/**
 * Windows of consecutive clips whose total length is close to `targetSec`.
 * An explanation that came right before a question the student then got right ("solved")
 * is a better highlight, so each such clip lowers the score.
 * Returns up to `limit` non-identical windows, best first. Empty when there is not enough audio.
 */
export function pickWindows(
  clips: Clip[],
  targetSec: number,
  solvedAtSec: number[],
  limit = 3,
): Window[] {
  const total = clips.reduce((n, c) => n + c.durationSec, 0);
  if (total < MIN_TOTAL_SEC) return [];

  const hits = (c: Clip) =>
    solvedAtSec.some((t) => t >= c.lessonStartSec && t - c.lessonStartSec <= 60) ? 1 : 0;

  const candidates: Window[] = [];
  for (let from = 0; from < clips.length; from++) {
    let sum = 0;
    let solvedHits = 0;
    for (let to = from; to < clips.length; to++) {
      sum += clips[to].durationSec;
      solvedHits += hits(clips[to]);
      if (sum > targetSec + TOLERANCE_SEC) break;
      if (sum < MIN_TOTAL_SEC) continue;
      candidates.push({ from, to, totalSec: sum, score: Math.abs(sum - targetSec) - 4 * solvedHits });
    }
  }

  if (candidates.length === 0) {
    // Everything fits under the target (short lesson) or no run lands in range: take it all up to the cap.
    let sum = 0;
    let to = -1;
    for (let i = 0; i < clips.length && sum + clips[i].durationSec <= targetSec + TOLERANCE_SEC; i++) {
      sum += clips[i].durationSec;
      to = i;
    }
    if (to >= 0 && sum >= MIN_TOTAL_SEC) return [{ from: 0, to, totalSec: sum, score: 0 }];
    return [];
  }

  candidates.sort((a, b) => a.score - b.score || a.from - b.from);
  // Drop near-duplicates (same start) so the model gets real alternatives.
  const picked: Window[] = [];
  for (const w of candidates) {
    if (picked.some((p) => Math.abs(p.from - w.from) < 2)) continue;
    picked.push(w);
    if (picked.length >= limit) break;
  }
  return picked;
}

// ---------------------------------------------------------------------------
// Creatomate RenderScript
// ---------------------------------------------------------------------------

export type AiStudent = "dapdapi" | "chorongi" | "ttokttogi" | "kkanjogi";

export interface RenderInput {
  /** Clips in play order with a ready-to-fetch audio URL. */
  clips: { text: string; durationSec: number; audioUrl: string }[];
  /** Public URL prefix of the `shorts-assets` bucket (no trailing slash). */
  assetsBaseUrl: string;
  student: AiStudent;
  subjectName: string;
  webhookUrl: string;
  metadata: string;
}

export const CANVAS = { width: 1080, height: 1920, frameRate: 30 } as const;
export const AI_LABEL = "AI로 자동 생성됨";

/** Files expected in the public `shorts-assets` bucket. */
export const ASSET_FILES = {
  chalkboard: "chalkboard.png",
  floor: "classroom-floor.png",
  student: (s: AiStudent) => `${s}-full.png`,
} as const;

export function totalDuration(clips: { durationSec: number }[]): number {
  return Math.round(clips.reduce((n, c) => n + c.durationSec, 0) * 100) / 100;
}

/**
 * Builds the `source` of a render request: classroom background, the AI student, one audio + subtitle
 * per clip placed back to back, and the "AI generated" label (REQ-55).
 * Layout numbers are the first draft; tweak them here after looking at a real render.
 */
export function buildRenderRequest(input: RenderInput) {
  const url = (file: string) => `${input.assetsBaseUrl}/${file}`;
  const duration = totalDuration(input.clips);

  const elements: Record<string, unknown>[] = [
    { type: "shape", path: "M 0 0 L 100 0 L 100 100 L 0 100 L 0 0 Z", fill_color: "#F3E9D2", x: "50%", y: "50%", width: "100%", height: "100%" },
    { type: "image", source: url(ASSET_FILES.chalkboard), x: "50%", y: "19%", width: "86%", fit: "contain" },
    { type: "image", source: url(ASSET_FILES.floor), x: "50%", y: "76%", width: "100%", height: "48%", fit: "cover" },
    { type: "image", source: url(ASSET_FILES.student(input.student)), x: "50%", y: "58%", width: "52%", fit: "contain" },
    {
      type: "text",
      text: input.subjectName,
      x: "50%",
      y: "13%",
      width: "70%",
      x_alignment: "50%",
      y_alignment: "50%",
      font_family: "Noto Sans KR",
      font_weight: "700",
      font_size: "5 vmin",
      fill_color: "#FFFFFF",
    },
    {
      type: "text",
      text: AI_LABEL,
      x: "50%",
      y: "95%",
      width: "80%",
      x_alignment: "50%",
      y_alignment: "50%",
      font_family: "Noto Sans KR",
      font_size: "2.4 vmin",
      fill_color: "rgba(60,40,20,0.75)",
    },
  ];

  let t = 0;
  for (const clip of input.clips) {
    elements.push({ type: "audio", source: clip.audioUrl, time: t, duration: clip.durationSec });
    elements.push({
      type: "text",
      text: clip.text,
      time: t,
      duration: clip.durationSec,
      x: "50%",
      y: "84%",
      width: "88%",
      x_alignment: "50%",
      y_alignment: "50%",
      font_family: "Noto Sans KR",
      font_weight: "700",
      font_size: "4.2 vmin",
      fill_color: "#FFFFFF",
      stroke_color: "#000000",
      stroke_width: "0.5 vmin",
    });
    t = Math.round((t + clip.durationSec) * 100) / 100;
  }

  return {
    source: {
      output_format: "mp4",
      width: CANVAS.width,
      height: CANVAS.height,
      frame_rate: CANVAS.frameRate,
      duration,
      elements,
    },
    webhook_url: input.webhookUrl,
    metadata: input.metadata,
  };
}
