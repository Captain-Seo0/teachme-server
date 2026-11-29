// Picks the best highlight among a few candidate windows and writes its title (REQ-52).
// The candidates come from `pickWindows` (right length, near solved questions); the model only
// decides which one explains best. Any failure falls back to the first candidate.

import { ai } from "../_shared/ai.ts";

import type { Clip, Window } from "./timeline.ts";

export interface Highlight {
  window: Window;
  title: string;
}

const MAX_TITLE = 40;

function scriptOf(clips: Clip[], w: Window): string {
  return clips.slice(w.from, w.to + 1).map((c) => c.text).join(" ");
}

export function fallbackTitle(subjectName: string, unitTitle: string | null): string {
  return (unitTitle?.trim() || `${subjectName} 설명`).slice(0, MAX_TITLE);
}

export async function chooseHighlight(input: {
  subjectName: string;
  unitTitle: string | null;
  clips: Clip[];
  windows: Window[];
}): Promise<Highlight> {
  const { subjectName, unitTitle, clips, windows } = input;
  const fallback: Highlight = { window: windows[0], title: fallbackTitle(subjectName, unitTitle) };
  if (windows.length === 1) {
    // Still ask for a title, but there is nothing to choose between.
    try {
      const raw = await askModel(subjectName, unitTitle, clips, windows);
      return { window: windows[0], title: cleanTitle(raw.title) ?? fallback.title };
    } catch (err) {
      console.warn("shorts: title generation failed", err);
      return fallback;
    }
  }

  try {
    const raw = await askModel(subjectName, unitTitle, clips, windows);
    const choice = Number.isInteger(raw.choice) && raw.choice! >= 0 && raw.choice! < windows.length
      ? raw.choice!
      : 0;
    return { window: windows[choice], title: cleanTitle(raw.title) ?? fallback.title };
  } catch (err) {
    console.warn("shorts: highlight selection failed, using the first candidate", err);
    return fallback;
  }
}

function cleanTitle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const title = value.replace(/\s+/g, " ").trim().replace(/^["'“”]+|["'“”]+$/g, "");
  return title ? title.slice(0, MAX_TITLE) : null;
}

async function askModel(
  subjectName: string,
  unitTitle: string | null,
  clips: Clip[],
  windows: Window[],
): Promise<{ choice?: number; title?: string }> {
  const candidates = windows
    .map((w, i) => `[${i}] (${Math.round(w.totalSec)}초) ${scriptOf(clips, w)}`)
    .join("\n\n");
  return await ai.chatJson<{ choice?: number; title?: string }>(
    [
      {
        role: "system",
        content:
          "너는 학습 숏폼 편집자야. 학생이 친구에게 가르치듯 설명한 내용 중 가장 이해하기 쉽고 완결된 구간을 고른다. " +
          "내용을 지어내지 말고 주어진 후보만 평가한다. 반드시 JSON 객체 하나로만 답한다.",
      },
      {
        role: "user",
        content: `과목: ${subjectName}\n단원: ${unitTitle ?? "미정"}\n\n후보:\n${candidates}\n\n` +
          `가장 좋은 후보의 번호를 choice(숫자)로, 그 구간 내용을 한 줄로 요약한 숏폼 제목을 title(한국어, ${MAX_TITLE}자 이내)로 답해.`,
      },
    ],
    { temperature: 0.2, maxTokens: 200, timeoutMs: 20000 },
  );
}
