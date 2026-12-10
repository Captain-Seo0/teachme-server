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
  /** Teacher chunks in a row without a student reaction (including this one). */
  turnsSinceStudent?: number;
  /** Questions already asked, so the next one is not a repeat. */
  askedQuestions?: string[];
}

/** After this many explanation chunks without a reaction, the student must react. */
export const MUST_REACT_AFTER = 2;

export interface StudentTurn {
  action: "question" | "understood" | "listening";
  line: string;
  concept: string | null;
  /**
   * With `understood`: the next question, made in the same call so the app can show it right
   * after the reaction (no extra round trip). Null when no question is left or the model gave none.
   */
  next: { line: string; concept: string | null } | null;
}

export async function generateStudentTurn(input: StudentTurnInput): Promise<StudentTurn> {
  const s = STUDENTS[input.student];
  const canAsk = input.askedCount < input.plannedCount;
  // One question at a time: while one waits, "question" only follows up on it (same question).
  const pending = input.pendingQuestion;
  const mustReact = (input.turnsSinceStudent ?? 0) >= MUST_REACT_AFTER;
  const evidence = input.evidence.length
    ? input.evidence.map((e) => `[p.${e.page}] ${e.content}`).join("\n")
    : "(등록된 교재 근거 없음)";

  const result = await ai.chatJson<
    { action?: string; line?: string; concept?: string; next_question?: string; next_concept?: string }
  >(
    [
      {
        role: "system",
        content: `너는 공부 앱 "티치미"의 AI 학생 "${s.name}"이다. 사용자가 선생님이고 너에게 공부한 내용을 설명한다.
성격: ${s.persona}
말투와 질문 방식: ${s.style}
${ROLE_RULES}

방금 선생님 설명을 보고 하나를 고른다:
- "listening": 설명이 아직 이어지는 중이거나 물어볼 게 없다. line 은 빈 문자열.
- "understood": 대기 중인 내 질문이 방금 설명으로 충분히 풀렸다. line 에 짧은 리액션 (예: "아하! 그래서 그렇구나").${
          canAsk
            ? `\n  understood 일 때는 리액션 바로 뒤에 이어서 할 다음 질문도 next_question 에 쓴다. 아직 다루지 않은 개념 하나를 [교재 근거] 안에서 고르고, next_concept 에 그 개념명을 쓴다.`
            : ""
        }
${
          pending
            ? `- "question": 대기 중인 내 질문("${pending}")에 대한 설명이 아직 부족하거나 틀렸다. line 에 그 질문 안에서 되묻는 말 (더 쉽게 묻기, 빠진 부분 짚기, 반례 던지기). 대기 중인 질문과 다른 주제로 새 질문을 하지 않는다.`
            : `- "question": 설명에 빈틈, 모호함, 오개념, 인과관계 누락이 있다. line 에 질문.${canAsk ? "" : " (질문 수를 다 써서 지금은 question 금지)"}`
        }
이미 한 질문은 반복하지 않는다.${
          mustReact
            ? `\n지금은 선생님이 한참 설명만 했다. 이번에는 listening 을 고르지 말고 ${
              pending ? "understood 또는 question(되묻기)" : canAsk ? "question" : "understood"
            } 중 하나를 고른다.`
            : ""
        }
JSON 으로만 답: {"action":"question|understood|listening","line":"","concept":"질문이 겨냥한 개념명 또는 빈 문자열"${
          canAsk ? ',"next_question":"understood 일 때만, 아니면 빈 문자열","next_concept":""' : ""
        }}`,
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
이미 한 질문:
${input.askedQuestions?.map((q) => `- ${q}`).join("\n") || "(없음)"}
질문 수: ${input.askedCount}/${input.plannedCount}`,
      },
    ],
    { temperature: 0.8, maxTokens: 400, timeoutMs: 12_000 },
  );

  const line = String(result.line ?? "").trim().slice(0, 300);
  const nextLine = String(result.next_question ?? "").trim().slice(0, 300);
  let action: StudentTurn["action"] = result.action === "question" || result.action === "understood"
    ? result.action
    : "listening";
  if (action === "question" && (!line || (!pending && !canAsk))) action = "listening";
  return {
    action,
    line: action === "understood" && !line ? "아하! 이해했어요" : line,
    concept: result.concept ? String(result.concept).trim().slice(0, 100) || null : null,
    next: action === "understood" && canAsk && nextLine
      ? { line: nextLine, concept: result.next_concept ? String(result.next_concept).trim().slice(0, 100) || null : null }
      : null,
  };
}

// ---------------------------------------------------------------------------
// The student speaks first: at the start of the lesson, or after a long silence.
// ---------------------------------------------------------------------------

export type NudgeReason = "opening" | "silence";

export interface StudentNudgeInput {
  student: AiStudent;
  subjectName: string;
  reason: NudgeReason;
  concepts: string[];
  evidence: { page: number; content: string }[];
  history: { speaker: "teacher" | "student"; text: string }[];
  /** Still unanswered: on silence the student asks it again, more simply. */
  pendingQuestion: string | null;
  askedQuestions: string[];
}

export async function generateStudentNudge(input: StudentNudgeInput): Promise<{ line: string; concept: string | null }> {
  const s = STUDENTS[input.student];
  const evidence = input.evidence.length
    ? input.evidence.map((e) => `[p.${e.page}] ${e.content}`).join("\n")
    : "(등록된 교재 근거 없음)";

  const task = input.reason === "opening"
    ? `수업이 막 시작됐다. 선생님께 반갑게 한마디 하면서 오늘 배울 내용의 가장 기본이 되는 개념 하나를 먼저 물어본다. 예: "선생님! 오늘 ○○ 배우는 거죠? ○○가 정확히 뭐예요?"`
    : input.pendingQuestion
    ? `선생님이 한참 말이 없다. 아까 한 질문("${input.pendingQuestion}")을 더 쉽게 바꿔서 다시 물어보거나, 어디서부터 설명하면 좋을지 힌트가 되는 작은 질문으로 쪼개서 묻는다.`
    : `선생님이 한참 말이 없다. 지금까지 대화에서 아직 다루지 않은 개념 하나를 골라 다음 내용을 물어본다. 예: "선생님, 그다음은요? ○○는 어떻게 돼요?"`;

  const result = await ai.chatJson<{ line?: string; concept?: string }>(
    [
      {
        role: "system",
        content: `너는 공부 앱 "티치미"의 AI 학생 "${s.name}"이다. 사용자가 선생님이다.
성격: ${s.persona}
말투와 질문 방식: ${s.style}
${ROLE_RULES}

${task}
이미 한 질문은 반복하지 않는다.
JSON 으로만 답: {"line":"학생 대사","concept":"질문이 겨냥한 개념명"}`,
      },
      {
        role: "user",
        content: `과목: ${input.subjectName}
핵심 개념: ${input.concepts.join(", ") || "-"}
[교재 근거]
${evidence}

[최근 대화]
${input.history.map((h) => `${h.speaker === "teacher" ? "선생님" : s.name}: ${h.text}`).join("\n") || "(아직 없음)"}

이미 한 질문:
${input.askedQuestions.map((q) => `- ${q}`).join("\n") || "(없음)"}`,
      },
    ],
    { temperature: 0.8, maxTokens: 200, timeoutMs: 12_000 },
  );

  const line = String(result.line ?? "").trim().slice(0, 300);
  return {
    line: line || (input.reason === "opening" ? `선생님! 오늘은 ${input.subjectName} 뭐 배워요?` : "선생님, 그다음은요?"),
    concept: result.concept ? String(result.concept).trim().slice(0, 100) || null : null,
  };
}
