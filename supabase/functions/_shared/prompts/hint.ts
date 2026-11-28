// Hint when the user is stuck (REQ-34). Gives a direction, never the answer.
import { ai } from "../ai.ts";
import { type AiStudent, STUDENTS } from "./student.ts";

export const FALLBACK_HINT = "잠깐! 방금 질문에 **예시를 하나** 들어서 다시 설명해 보세요.";

export async function generateHint(input: {
  student: AiStudent;
  question: string | null;
  concept: string | null;
  recentExplanation: string[];
  evidence: { page: number; content: string }[];
}): Promise<string> {
  const s = STUDENTS[input.student];
  const result = await ai.chatJson<{ hint?: string }>(
    [
      {
        role: "system",
        content: `너는 학생을 가르치는 사용자를 돕는 코치다. 정답을 직접 알려주지 않고 "어떻게 설명하면 좋을지" 방향만 알려준다.
AI 학생 "${s.name}"(${s.persona})가 지금 가진 착각이나 궁금증을 짚고, 예시·반례·비유 중 하나로 설명해 보라고 안내한다.
2~3문장, "잠깐!"으로 시작, 존댓말. 가장 중요한 표현 1~2개만 **굵게** 표시한다.
JSON 으로만 답: {"hint":"..."}`,
      },
      {
        role: "user",
        content: `현재 질문: ${input.question ?? "(없음)"}
관련 개념: ${input.concept ?? "-"}
선생님 최근 설명: ${input.recentExplanation.join(" / ") || "-"}
교재 근거:
${input.evidence.map((e) => `[p.${e.page}] ${e.content}`).join("\n") || "-"}`,
      },
    ],
    { temperature: 0.5, maxTokens: 300, timeoutMs: 12_000 },
  );
  return String(result.hint ?? "").trim() || FALLBACK_HINT;
}
