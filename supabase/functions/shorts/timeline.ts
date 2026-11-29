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

/** A line the AI student said (shown as text in the speech bubble; there is no recording). */
export interface StudentLine {
  id: number;
  text: string;
}

const MAX_BUBBLE_CHARS = 45;

/** One short line for the bubble: whitespace collapsed, cut at a word boundary with an ellipsis. */
export function bubbleTextFor(text: string, max = MAX_BUBBLE_CHARS): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/**
 * The student line a clip answers: the latest student line before it in the conversation
 * (`students` sorted by id). Null when the student has not spoken yet.
 */
export function lineBefore(clip: { id: number }, students: StudentLine[]): StudentLine | null {
  let found: StudentLine | null = null;
  for (const line of students) {
    if (line.id < clip.id) found = line;
    else break;
  }
  return found;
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
  clips: { text: string; durationSec: number; audioUrl: string; bubble?: string | null }[];
  /** Public URL prefix of the `shorts-assets` bucket (no trailing slash). */
  assetsBaseUrl: string;
  student: AiStudent;
  subjectName: string;
  webhookUrl: string;
  metadata: string;
}

export const CANVAS = { width: 1080, height: 1920, frameRate: 30 } as const;
export const AI_LABEL = "AI로 자동 생성됨";

/**
 * Layout, percent of the 1080x1920 canvas. Worked out from the real art:
 * - classroom-bg.png (444x789, 9:16): chalkboard x 21~84%, y 14~35%; lockers 43~59%; floor from 59%.
 * - <student>-full.png (412x508): the speech bubble is the ellipse at x 51~90%, y 0~19% of the image.
 * Change these if the art changes.
 */
export const LAYOUT = {
  /** Subject name inside the chalkboard. */
  subject: { x: "52.5%", y: "24.5%", width: "56%" },
  /** The student picture (desk + speech bubble). */
  student: { x: "50%", y: "66%", width: "80%", height: "55.5%" },
  /** Subtitle of the teacher's explanation, on the floor below the desk. */
  subtitle: { y: "89%", width: "88%" },
  /** "AI generated" label at the very bottom. */
  label: { y: "97%" },
} as const;

/** The AI student's text goes inside the empty speech bubble drawn in the student image. */
export const BUBBLE = { x: "66.5%", y: "43.5%", width: "28%", height: "8.5%" } as const;

/**
 * Files expected in the public `shorts-assets` bucket.
 * `background` is one finished 9:16 classroom picture (board, shelves, floor; 1080x1920 is ideal).
 * Replace the file with the same name to change the look, no code change needed.
 */
export const ASSET_FILES = {
  background: "classroom-bg.png",
  student: (s: AiStudent) => `${s}-full.png`,
} as const;

export function totalDuration(clips: { durationSec: number }[]): number {
  return Math.round(clips.reduce((n, c) => n + c.durationSec, 0) * 100) / 100;
}

/**
 * Builds the `source` of a render request: the classroom background picture, the AI student, one audio + subtitle
 * per clip placed back to back, and the "AI generated" label (REQ-55).
 * Layout numbers are the first draft; tweak them here after looking at a real render.
 */
export function buildRenderRequest(input: RenderInput) {
  const url = (file: string) => `${input.assetsBaseUrl}/${file}`;
  const duration = totalDuration(input.clips);

  const elements: Record<string, unknown>[] = [
    { type: "image", source: url(ASSET_FILES.background), x: "50%", y: "50%", width: "100%", height: "100%", fit: "cover" },
    {
      type: "image",
      source: url(ASSET_FILES.student(input.student)),
      x: LAYOUT.student.x,
      y: LAYOUT.student.y,
      width: LAYOUT.student.width,
      height: LAYOUT.student.height,
      fit: "contain",
    },
    {
      type: "text",
      text: input.subjectName,
      x: LAYOUT.subject.x,
      y: LAYOUT.subject.y,
      width: LAYOUT.subject.width,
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
      y: LAYOUT.label.y,
      width: "80%",
      x_alignment: "50%",
      y_alignment: "50%",
      font_family: "Noto Sans KR",
      font_size: "2.4 vmin",
      fill_color: "rgba(60,40,20,0.75)",
    },
  ];

  const bubbles: { text: string; start: number; end: number }[] = [];
  let t = 0;
  for (const clip of input.clips) {
    if (clip.bubble) {
      const last = bubbles[bubbles.length - 1];
      // The same question stays on screen while the teacher keeps answering it.
      if (last && last.text === clip.bubble && last.end === t) last.end = Math.round((t + clip.durationSec) * 100) / 100;
      else bubbles.push({ text: clip.bubble, start: t, end: Math.round((t + clip.durationSec) * 100) / 100 });
    }
    elements.push({ type: "audio", source: clip.audioUrl, time: t, duration: clip.durationSec });
    elements.push({
      type: "text",
      text: clip.text,
      time: t,
      duration: clip.durationSec,
      x: "50%",
      y: LAYOUT.subtitle.y,
      width: LAYOUT.subtitle.width,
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

  for (const b of bubbles) {
    elements.push({
      type: "text",
      text: b.text,
      time: b.start,
      duration: Math.round((b.end - b.start) * 100) / 100,
      x: BUBBLE.x,
      y: BUBBLE.y,
      width: BUBBLE.width,
      height: BUBBLE.height,
      x_alignment: "50%",
      y_alignment: "50%",
      font_family: "Noto Sans KR",
      font_weight: "700",
      font_size_maximum: "3.2 vmin",
      font_size_minimum: "1.6 vmin",
      fill_color: "#333333",
    });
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
