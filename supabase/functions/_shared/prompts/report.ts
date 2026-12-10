// AI analysis report: concept gaps (REQ-42), question results (REQ-46), weak concepts (REQ-48).
import { ai } from "../ai.ts";
import { type AiStudent, STUDENTS } from "./student.ts";

export type ConceptStatus = "correct" | "vague" | "missing" | "misconception";
export type Verdict = "correct" | "wrong" | "absent";

export interface ElementCard {
  id: string;
  text: string;
  source_text: string | null;
  page: number | null;
}

/** A concept with its required elements. `elements` is empty for concepts made before concept cards existed. */
export interface ConceptCard {
  id: string;
  name: string;
  definition: string;
  page: number | null;
  source_text?: string | null;
  elements: ElementCard[];
}

export interface ElementJudgement {
  concept_id: string;
  element_id: string;
  verdict: Verdict;
  quote: string;
}

export interface ConceptResult {
  concept: string;
  status: ConceptStatus;
  reason: string;
  evidence: { page: number; quote: string | null } | null;
  elements: { id: string; text: string; verdict: Verdict; quote: string }[];
}

export interface ReportInput {
  student: AiStudent;
  subjectName: string;
  concepts: ConceptCard[];
  material: { page: number; content: string }[];
  questions: { seq: number; text: string; askedAtSec: number; myAnswer: string | null; hintUsed: boolean }[];
  explanation: { startSec: number; text: string }[];
}

export interface ReportResult {
  unitTitle: string | null;
  understanding: number;
  conceptResults: ConceptResult[];
  questions: { seq: number; result: "solved" | "blocked"; myAnswer: string }[];
  weakConcepts: {
    concept: string;
    feedback: string;
    needsReview: boolean;
    evidence: { page: number; quote: string | null } | null;
  }[];
  summary: string | null;
}

const VERDICTS: Verdict[] = ["correct", "wrong", "absent"];
const MAX_UTTERANCE_CHARS = 30_000;

/** Concepts without cards (older lessons) count their definition as a single element. */
export function withFallbackElements(cards: ConceptCard[]): ConceptCard[] {
  return cards.map((c) =>
    c.elements.length > 0
      ? c
      : { ...c, elements: [{ id: "A", text: c.definition, source_text: c.source_text ?? c.definition, page: c.page }] }
  );
}

function squash(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

type RawJudgement = { concept_id?: unknown; element_id?: unknown; verdict?: unknown; quote?: unknown };

/**
 * Checks the model's verdicts against the cards and the teacher's words.
 * A correct/wrong verdict whose quote is not in the utterance (whitespace-normalized) becomes "absent".
 * Elements the model left out are "absent" too. Returns one judgement per element, in card order.
 */
export function validateJudgements(
  raw: RawJudgement[],
  cards: ConceptCard[],
  utterance: string,
): { judgements: ElementJudgement[]; demoted: number } {
  const spoken = squash(utterance);
  const byKey = new Map<string, RawJudgement>();
  for (const r of raw) {
    const key = `${r?.concept_id}\u0000${r?.element_id}`;
    if (!byKey.has(key)) byKey.set(key, r);
  }

  let demoted = 0;
  const judgements: ElementJudgement[] = [];
  for (const card of cards) {
    for (const el of card.elements) {
      const r = byKey.get(`${card.id}\u0000${el.id}`);
      let verdict: Verdict = VERDICTS.includes(r?.verdict as Verdict) ? (r!.verdict as Verdict) : "absent";
      const quote = squash(String(r?.quote ?? ""));
      if (verdict !== "absent" && (!quote || !spoken.includes(quote))) {
        verdict = "absent";
        demoted++;
      }
      judgements.push({
        concept_id: card.id,
        element_id: el.id,
        verdict,
        quote: verdict === "absent" ? "" : quote.slice(0, 300),
      });
    }
  }
  if (demoted > 0) console.log(`report: ${demoted} verdict(s) demoted to absent (quote not in the utterance)`);
  return { judgements, demoted };
}

/** Rule, not the model: any wrong → misconception; all correct → correct; some correct → vague; else missing. */
export function conceptStatus(verdicts: Verdict[]): ConceptStatus {
  if (verdicts.includes("wrong")) return "misconception";
  const correct = verdicts.filter((v) => v === "correct").length;
  if (verdicts.length > 0 && correct === verdicts.length) return "correct";
  if (correct > 0) return "vague";
  return "missing";
}

/** Correct elements ÷ all elements × 100. Same input → same number (REQ-44). */
export function understandingFrom(verdicts: Verdict[]): number | null {
  if (verdicts.length === 0) return null;
  return Math.round((verdicts.filter((v) => v === "correct").length / verdicts.length) * 100);
}

/**
 * One model call: every element of every card gets correct / wrong / absent.
 * correct = same meaning as the textbook, wrong = opposite or contradicting, absent = not said.
 */
export async function judgeElements(
  cards: ConceptCard[],
  utterance: string,
): Promise<{ judgements: ElementJudgement[]; demoted: number }> {
  const withElements = withFallbackElements(cards);
  const spoken = utterance.slice(0, MAX_UTTERANCE_CHARS);
  if (withElements.length === 0) return { judgements: [], demoted: 0 };

  const raw = await ai.chatJson<{ judgements?: RawJudgement[] }>(
    [
      {
        role: "system",
        content: `너는 교사(사용자)의 설명을 교재 기준으로 채점하는 채점관이다.
개념 카드의 요소마다 교사가 한 말을 판정한다.
- correct: 교사가 이 요소를 교재와 같은 뜻으로 말했다. 표현이 달라도 뜻이 같으면 correct.
- wrong: 교사가 이 요소에 대해 교재와 반대이거나 모순되는 말을 했다.
- absent: 교사가 이 요소를 말하지 않았다. 확실하지 않으면 absent.
- quote: correct/wrong 의 근거가 되는, 교사가 실제로 한 말을 [교사 발화]에서 한 글자도 바꾸지 말고 그대로 복사한다. 요약·고쳐쓰기·생략 표시(...) 금지. absent 이면 "".
- 교재에 없는 내용으로 판단하지 않는다. 모든 요소에 대해 빠짐없이 하나씩 답한다.
JSON 으로만 답: {"judgements":[{"concept_id":"","element_id":"","verdict":"correct","quote":""}]}`,
      },
      {
        role: "user",
        content: `[개념 카드]
${
          withElements
            .map((c) =>
              `개념 ${c.id} (${c.name})
${c.elements.map((e) => `  - 요소 ${e.id}: ${e.text}${e.source_text ? ` / 교재: ${e.source_text}` : ""}`).join("\n")}`
            )
            .join("\n")
        }

[교사 발화]
${spoken}`,
      },
    ],
    { temperature: 0, maxTokens: 4000, timeoutMs: 90_000 },
  );

  return validateJudgements(Array.isArray(raw.judgements) ? raw.judgements : [], withElements, spoken);
}

/** Turns element judgements into concept_results (status by rule) and the overall understanding. */
export function buildConceptResults(
  cards: ConceptCard[],
  judgements: ElementJudgement[],
): { conceptResults: ConceptResult[]; understanding: number | null } {
  const byKey = new Map(judgements.map((j) => [`${j.concept_id}\u0000${j.element_id}`, j]));
  const all: Verdict[] = [];

  const conceptResults = withFallbackElements(cards).slice(0, 20).map((card) => {
    const elements = card.elements.map((el) => {
      const j = byKey.get(`${card.id}\u0000${el.id}`);
      return { id: el.id, text: el.text, verdict: j?.verdict ?? "absent" as Verdict, quote: j?.quote ?? "" };
    });
    const verdicts = elements.map((e) => e.verdict);
    all.push(...verdicts);
    const status = conceptStatus(verdicts);

    const listed = (v: Verdict) => card.elements.filter((_, i) => verdicts[i] === v).map((e) => e.text).join(" / ");
    const reason = {
      correct: "교재의 핵심 요소를 모두 정확히 설명했어요.",
      misconception: `교재와 다르게 설명한 부분이 있어요: ${listed("wrong")}`,
      vague: `일부만 설명했어요. 빠진 내용: ${listed("absent")}`,
      missing: "이 개념은 설명하지 않았어요.",
    }[status].slice(0, 500);

    const focus = card.elements.find((_, i) => verdicts[i] !== "correct") ?? card.elements[0];
    const page = focus?.page ?? card.page;
    return {
      concept: card.name.slice(0, 100),
      status,
      reason,
      evidence: page ? { page, quote: focus?.source_text ? focus.source_text.slice(0, 300) : null } : null,
      elements,
    };
  });

  return { conceptResults, understanding: understandingFrom(all) };
}

type Raw = {
  unit_title?: string;
  understanding?: number;
  questions?: { seq?: number; result?: string; my_answer?: string }[];
  weak_concepts?: { concept?: string; feedback?: string; needs_review?: boolean; evidence_page?: number; evidence_quote?: string }[];
  summary?: string;
};

export async function generateReport(input: ReportInput): Promise<ReportResult> {
  const s = STUDENTS[input.student];
  const utterance = input.explanation.map((u) => u.text).join("\n");
  const { judgements } = await judgeElements(input.concepts, utterance);
  const { conceptResults, understanding } = buildConceptResults(input.concepts, judgements);
  const notCorrect = conceptResults.filter((c) => c.status !== "correct");

  const raw = await ai.chatJson<Raw>(
    [
      {
        role: "system",
        content: `너는 학습 분석가다. 사용자가 AI 학생 "${s.name}"에게 수업한 기록을 교재와 비교해 평가한다.
규칙:
- 반드시 교재 내용을 기준으로 판단한다. 교재에 없는 내용으로 감점하지 않는다. 교재가 없으면 일반적인 교과 내용을 기준으로 한다.
- 개념별 판정(status)은 이미 정해져 있다. 바꾸지 않는다.
- questions: 각 질문(seq)마다 사용자의 답이 질문을 해결했으면 solved, 못 했거나 틀렸으면 blocked. my_answer 는 사용자 답 요약 1~2문장.
- weak_concepts: [개념별 판정]에서 correct 가 아닌 개념 중 중요한 것 최대 2개. 판정 목록이 없으면 수업에서 다룬 개념 중 부족한 것. feedback 은 무엇을 어떻게 잘못 설명했는지(또는 빠뜨렸는지)와 다시 정리할 인과관계를 구체적으로 2~3문장, 개념명은 ‘작은따옴표’로, "~해 보세요!"로 끝낸다.
  예: "‘삼투압과 혈장 농도 조절’ 과정에서 호르몬의 작용 순서를 반대로 설명했어요. ADH(항이뇨 호르몬)가 분비될 때 콩팥에서 수분 재흡수가 어떻게 변하는지 인과관계를 다시 정리해 보세요!"
- evidence_page, evidence_quote: 교재 근거 쪽과 짧은 인용 (없으면 null).
- unit_title: 교재로 추정한 단원명 (예: "III. 항상성과 몸의 조절"), 모르면 null.
- understanding: [개념별 판정]이 없을 때만 0~100 정수로 추정한다.
- summary: 한 문장 총평.
JSON 으로만 답:
{"unit_title":null,"questions":[{"seq":1,"result":"solved","my_answer":""}],"weak_concepts":[{"concept":"","feedback":"","needs_review":true,"evidence_page":1,"evidence_quote":""}],"understanding":0,"summary":""}`,
      },
      {
        role: "user",
        content: `과목: ${input.subjectName}
[개념별 판정]
${
          conceptResults
            .map((c) =>
              `- ${c.concept}: ${c.status}${c.elements.filter((e) => e.verdict !== "correct").map((e) => `\n    · ${e.verdict === "wrong" ? "틀림" : "빠짐"}: ${e.text}`).join("")}`
            )
            .join("\n") || "(없음)"
        }

[교재]
${input.material.map((c) => `[p.${c.page}] ${c.content}`).join("\n").slice(0, 14_000) || "(없음)"}

[AI 학생 질문과 사용자 답]
${
          input.questions
            .map((q) => `Q${q.seq} (${q.askedAtSec}초${q.hintUsed ? ", 힌트 사용" : ""}): ${q.text}\n  답: ${q.myAnswer ?? "(답 없음)"}`)
            .join("\n") || "(질문 없음)"
        }

[수업 전체 설명]
${input.explanation.map((u) => `(${u.startSec}초) ${u.text}`).join("\n").slice(0, 14_000)}`,
      },
    ],
    { temperature: 0.2, maxTokens: 2500, timeoutMs: 90_000 },
  );
  return normalizeReport(raw, input.questions.map((q) => q.seq), conceptResults, understanding);
}

/**
 * Validates the model output so the DB never gets malformed values.
 * concept_results and understanding come from the rules above, never from the model. Exported for tests.
 */
export function normalizeReport(
  raw: Raw,
  questionSeqs: number[],
  conceptResults: ConceptResult[] = [],
  understandingScore: number | null = null,
): ReportResult {
  const evidence = (page?: number, quote?: string) =>
    Number.isInteger(Number(page)) && Number(page) > 0
      ? { page: Number(page), quote: quote ? String(quote).slice(0, 300) : null }
      : null;

  const bySeq = new Map((raw.questions ?? []).map((q) => [Number(q.seq), q]));
  const questions = questionSeqs.map((seq) => {
    const q = bySeq.get(seq);
    return {
      seq,
      result: q?.result === "solved" ? "solved" as const : "blocked" as const,
      myAnswer: String(q?.my_answer ?? "").slice(0, 1000),
    };
  });

  // With concept results, weak concepts must be ones the code marked as not correct.
  const allowed = new Set(conceptResults.filter((c) => c.status !== "correct").map((c) => c.concept));
  const weakConcepts = (raw.weak_concepts ?? [])
    .filter((w) => w?.concept && w?.feedback)
    .filter((w) => conceptResults.length === 0 || allowed.has(String(w.concept).slice(0, 100)))
    .slice(0, 2)
    .map((w) => ({
      concept: String(w.concept).slice(0, 100),
      feedback: String(w.feedback).slice(0, 1000),
      needsReview: w.needs_review !== false,
      evidence: evidence(w.evidence_page, w.evidence_quote),
    }));

  const fallback = Math.round(Number(raw.understanding));
  const understanding = understandingScore ?? (Number.isFinite(fallback) ? Math.min(100, Math.max(0, fallback)) : 0);

  return {
    unitTitle: raw.unit_title ? String(raw.unit_title).trim().slice(0, 100) || null : null,
    understanding,
    conceptResults,
    questions,
    weakConcepts,
    summary: raw.summary ? String(raw.summary).slice(0, 500) : null,
  };
}
