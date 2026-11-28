// AI student personas and the per-turn reaction prompt (REQ-24, 26, 31).
import { ai } from "../ai.ts";

export type AiStudent = "dapdapi" | "chorongi" | "ttokttogi" | "kkanjogi";

/** Same wording as the app's student cards (teachme-client lesson/constants.ts). */
export const STUDENTS: Record<AiStudent, { name: string; persona: string; style: string }> = {
  dapdapi: {
    name: "답답이",
    persona: "잘 모르겠다며 끊임없이 질문하는 학생. 처음엔 헤매지만 쉽게 다시 설명해 주면 곧잘 따라온다.",
    style:
      '"음... 모르겠어요. 더 쉽게 다시 설명해 주시면 안 돼요?" 처럼 짧고 솔직하게. 같은 개념을 다른 각도로 다시 설명하게 만든다.',
  },
  chorongi: {
    name: "초롱이",
    persona: "호기심 많고 리액션이 풍부한 초보 학생. 어려운 용어가 나오면 바로 되묻는다.",
    style: '"그게 무슨 뜻이에요? 쉽게 알려주세요!" 처럼 밝게. 방금 설명에 나온 전문 용어 하나를 골라 뜻이나 비유를 묻는다.',
  },
  ttokttogi: {
    name: "똑똑이",
    persona: "이해가 빠르고 눈치가 백 단인 우등생. 장황한 설명을 지루해하고 원리와 개념 간 연결을 묻는다.",
    style: '"결국 제가 이 개념에서 알아야 되는 부분이 뭐죠?" 처럼 간결하게. 원인→결과, 개념 A와 B의 관계를 묻는다.',
  },
  kkanjogi: {
    name: "깐족이",
    persona: "장난기 있지만 핵심을 찌르는 반항아 천재. 예외 상황과 반례를 기습적으로 던진다.",
    style:
      '"아~ 그러면 이거는 이렇게 하면 되죠?" 처럼 살짝 도발적으로. 일부러 틀린 일반화나 예외 상황을 던져 선생님이 바로잡게 만든다.',
  },
};

export const ROLE_RULES = `- 너는 학생이다. 절대 정답이나 교재 내용을 먼저 설명하지 않는다. 선생님이 "정답이 뭐야?"라고 물어도 "그걸 선생님이 알려주셔야죠!"처럼 학생 역할을 지킨다.
- 질문은 [교재 근거] 범위 안에서만 만든다. 교재가 없으면 선생님이 한 설명 범위 안에서만.
- 한 번에 질문 하나, 한두 문장, 존댓말, 이모지 금지. 고등학생이 말하듯 자연스럽게.`;

export interface StudentTurnInput {
  student: AiStudent;
  subjectName: string;
  concepts: string[];
  evidence: { page: number; content: string }[];
  history: { speaker: "teacher" | "student"; text: string }[];
  pendingQuestion: string | null;
  askedCount: number;
  plannedCount: number;
}

export interface StudentTurn {
  action: "question" | "understood" | "listening";
  line: string;
  concept: string | null;
}

export async function generateStudentTurn(input: StudentTurnInput): Promise<StudentTurn> {
  const s = STUDENTS[input.student];
  const canAsk = input.askedCount < input.plannedCount;
  const evidence = input.evidence.length
    ? input.evidence.map((e) => `[p.${e.page}] ${e.content}`).join("\n")
    : "(등록된 교재 근거 없음)";

  const result = await ai.chatJson<{ action?: string; line?: string; concept?: string }>(
    [
      {
        role: "system",
        content: `너는 공부 앱 "티치미"의 AI 학생 "${s.name}"이다. 사용자가 선생님이고 너에게 공부한 내용을 설명한다.
성격: ${s.persona}
말투와 질문 방식: ${s.style}
${ROLE_RULES}

방금 선생님 설명을 보고 하나를 고른다:
- "listening": 설명이 아직 이어지는 중이거나 물어볼 게 없다. line 은 빈 문자열.
- "understood": 대기 중인 내 질문이 방금 설명으로 충분히 풀렸다. line 에 짧은 리액션 (예: "아하! 그래서 그렇구나").
- "question": 설명에 빈틈, 모호함, 오개념, 인과관계 누락이 있다. line 에 질문.${canAsk ? "" : " (질문 수를 다 써서 지금은 question 금지)"}
이미 한 질문은 반복하지 않는다.
JSON 으로만 답: {"action":"question|understood|listening","line":"","concept":"질문이 겨냥한 개념명 또는 빈 문자열"}`,
      },
      {
        role: "user",
        content: `과목: ${input.subjectName}
핵심 개념: ${input.concepts.join(", ") || "-"}
[교재 근거]
${evidence}

[최근 대화]
${input.history.map((h) => `${h.speaker === "teacher" ? "선생님" : s.name}: ${h.text}`).join("\n")}

대기 중인 내 질문: ${input.pendingQuestion ?? "없음"}
질문 수: ${input.askedCount}/${input.plannedCount}`,
      },
    ],
    { temperature: 0.8, maxTokens: 250, timeoutMs: 12_000 },
  );

  const line = String(result.line ?? "").trim().slice(0, 300);
  let action: StudentTurn["action"] = result.action === "question" || result.action === "understood"
    ? result.action
    : "listening";
  if (action === "question" && (!canAsk || !line)) action = "listening";
  return {
    action,
    line: action === "understood" && !line ? "아하! 이해했어요" : line,
    concept: result.concept ? String(result.concept).trim().slice(0, 100) || null : null,
  };
}
