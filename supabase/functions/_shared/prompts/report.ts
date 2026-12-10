// AI analysis report: concept gaps (REQ-42), question results (REQ-46), weak concepts (REQ-48).
import { ai } from "../ai.ts";
import { loose } from "./concepts.ts";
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
  /** The AI student asked a question about this concept (see understandingFrom). */
  asked: boolean;
  /** A question about this concept ended blocked (막힘) or unanswered: counted even if never explained. */
  blocked: boolean;
  /** `scored`: counted in the understanding score. */
  elements: { id: string; text: string; verdict: Verdict; quote: string; scored: boolean }[];
}

export interface ReportInput {
  student: AiStudent;
  subjectName: string;
  concepts: ConceptCard[];
  material: { page: number; content: string }[];
  questions: {
    seq: number;
    text: string;
    askedAtSec: number;
    myAnswer: string | null;
    hintUsed: boolean;
    /** Concept the question aimed at (lesson_questions.concept). */
    concept?: string | null;
    /** lesson_questions.result at the end of the lesson (pending = never answered). */
    result?: string | null;
  }[];
  /** The teacher's (user's) utterances only. */
  explanation: { startSec: number; text: string }[];
  /** Everything said, in time order, both speakers. Student lines are context only. */
  dialogue: DialogueLine[];
}

export interface DialogueLine {
  speaker: "teacher" | "student";
  text: string;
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

/** Only hesitation sounds ("어...", "음", "어어 음"): carries nothing to judge. */
export function isFiller(text: string): boolean {
  const core = loose(text);
  return core === "" || /^(?:어|음|으|아|에|그|저|뭐|엄|흠)+$/.test(core);
}

type RawJudgement = { concept_id?: unknown; element_id?: unknown; verdict?: unknown; quote?: unknown };

/**
 * Checks the model's verdicts against the cards and the teacher's words.
 * A correct/wrong verdict whose quote is not inside ONE teacher utterance (whitespace and punctuation ignored)
 * becomes "absent": a quote glued together from several utterances does not count.
 * Elements the model left out are "absent" too. Returns one judgement per element, in card order.
 */
export function validateJudgements(
  raw: RawJudgement[],
  cards: ConceptCard[],
  teacherUtterances: string[],
): { judgements: ElementJudgement[]; demoted: number } {
  const spoken = teacherUtterances.map(loose);
  const byKey = new Map<string, RawJudgement>();
  for (const r of raw) {
    const key = `${r?.concept_id}\u0000${r?.element_id}`;
    if (!byKey.has(key)) byKey.set(key, r);
  }

  let demoted = 0;
  /** Which verdicts were dropped, for the function log. Ids only: the quote is the user's speech. */
  const dropped: string[] = [];
  const judgements: ElementJudgement[] = [];
  for (const card of cards) {
    for (const el of card.elements) {
      const r = byKey.get(`${card.id}\u0000${el.id}`);
      let verdict: Verdict = VERDICTS.includes(r?.verdict as Verdict) ? (r!.verdict as Verdict) : "absent";
      const quote = squash(String(r?.quote ?? ""));
      const key = loose(quote);
      if (verdict !== "absent" && (!key || !spoken.some((u) => u.includes(key)))) {
        dropped.push(`${card.id}/${el.id}:${verdict}`);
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
  if (demoted > 0) {
    console.log(`report: ${demoted} verdict(s) demoted to absent (quote not inside one teacher utterance)`, dropped);
  }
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

/** A concept is "covered" when the teacher said something about at least one of its elements. */
export function isCovered(verdicts: Verdict[]): boolean {
  return verdicts.some((v) => v !== "absent");
}

/**
 * Which elements of a concept count in the score.
 * - The AI student asked about it and the question ended blocked or unanswered: all of its elements,
 *   even if the user never explained it. Otherwise "N개 막혔어요" could sit next to a 100% score.
 * - Not covered (the user said nothing about it): none. Shown only as "다루지 못한 개념 N개".
 * - Covered and the AI student asked about it: all of its elements. The student asked, so leaving
 *   an element out (e.g. 선형 큐 in a 큐 question) is a real gap.
 * - Covered but never asked: only the elements the user talked about (correct or wrong). Elements
 *   they did not bring up are not counted against them.
 */
export function scoredElements(verdicts: Verdict[], asked: boolean, blocked = false): boolean[] {
  if (blocked) return verdicts.map(() => true);
  if (!isCovered(verdicts)) return verdicts.map(() => false);
  return verdicts.map((v) => asked || v !== "absent");
}

/**
 * Score: correct ÷ scored elements × 100 (see scoredElements). `concepts` is one verdict list per concept,
 * `asked` whether the AI student asked about it (default: asked, i.e. every element of a covered concept counts).
 * null = no concepts at all; 0 = none covered.
 */
export function understandingFrom(
  concepts: Verdict[][],
  asked: boolean[] = [],
  blocked: boolean[] = [],
): number | null {
  if (concepts.length === 0) return null;
  let total = 0;
  let correct = 0;
  concepts.forEach((verdicts, i) => {
    const scored = scoredElements(verdicts, asked[i] ?? true, blocked[i] ?? false);
    verdicts.forEach((v, j) => {
      if (!scored[j]) return;
      total++;
      if (v === "correct") correct++;
    });
  });
  if (total === 0) return 0;
  return Math.round((correct / total) * 100);
}

/** True when a question's concept names this card (spacing/punctuation ignored, either contains the other). */
export function isAskedConcept(cardName: string, questionConcepts: (string | null | undefined)[]): boolean {
  const name = loose(cardName);
  if (!name) return false;
  return questionConcepts.some((q) => {
    const c = loose(q ?? "");
    return c.length > 0 && (c.includes(name) || name.includes(c));
  });
}

/** { covered_concepts, total_concepts } from stored concept_results (older reports without elements count as not covered). */
export function coverageOf(
  conceptResults: { status?: unknown; elements?: unknown }[] | null | undefined,
): { covered_concepts: number; total_concepts: number } {
  const list = Array.isArray(conceptResults) ? conceptResults : [];
  const covered = list.filter((c) =>
    Array.isArray(c.elements) ? (c.elements as { verdict?: unknown }[]).some((e) => e?.verdict !== "absent") : c.status !== "missing"
  );
  return { covered_concepts: covered.length, total_concepts: list.length };
}

/**
 * Stored concept_results for the report list: concepts the user talked about, plus concepts that count in
 * the score anyway (a blocked question). Concepts that are neither are left to the coverage count.
 */
export function coveredOnly<T extends { status?: unknown; elements?: unknown }>(conceptResults: T[] | null | undefined): T[] {
  const list = Array.isArray(conceptResults) ? conceptResults : [];
  return list.filter((c) =>
    Array.isArray(c.elements)
      ? (c.elements as { verdict?: unknown; scored?: unknown }[]).some((e) => e?.verdict !== "absent" || e?.scored === true)
      : c.status !== "missing"
  );
}

/**
 * One model call: every element of every card gets correct / wrong / absent, judged on the whole conversation.
 * correct = same meaning as the textbook, wrong = opposite or contradicting, absent = not said.
 */
export async function judgeElements(
  cards: ConceptCard[],
  dialogue: DialogueLine[],
): Promise<{ judgements: ElementJudgement[]; demoted: number }> {
  const withElements = withFallbackElements(cards);
  if (withElements.length === 0) return { judgements: [], demoted: 0 };

  const lines = dialogue.filter((l) => !isFiller(l.text));
  const teacher: string[] = [];
  let used = 0;
  const transcript = lines
    .map((l) => {
      if (l.speaker === "teacher") {
        teacher.push(l.text);
        return `[교사#${teacher.length}] ${l.text}`;
      }
      return `[학생] ${l.text}`;
    })
    .filter((line) => (used += line.length) <= MAX_UTTERANCE_CHARS)
    .join("\n");
  // Utterances cut off by the size cap are not quotable either.
  const quotable = teacher.filter((_, i) => transcript.includes(`[교사#${i + 1}] `));

  const raw = await ai.chatJson<{ judgements?: RawJudgement[] }>(
    [
      {
        role: "system",
        content: `너는 교사(사용자)의 설명을 교재 기준으로 채점하는 채점관이다.
[대화]는 교사와 AI 학생이 시간순으로 나눈 말이다. 개념 카드의 요소마다 교사가 한 말을 판정한다.
- correct: 교사가 이 요소를 교재와 같은 뜻으로 말했다. 표현이 달라도 뜻이 같으면 correct.
- wrong: 교사가 이 요소에 대해 교재와 반대이거나 모순되는 말을 했다.
- absent: 교사가 이 요소를 말하지 않았다. 확실하지 않으면 absent.
- [학생] 발화는 맥락을 이해하기 위한 것이다. 학생이 한 말을 교사가 한 말로 치지 않는다. 학생 질문에 교사가 "응", "맞아"로 답한 것은 그 내용을 교사가 말한 것으로 보지 않는다.
- 같은 요소를 여러 번 말했으면 마지막 설명을 기준으로 판정한다. 먼저 틀리게 말했어도 이후에 바로잡았다면 wrong 이 아니다. quote 도 마지막(최종) 설명에서 가져온다.
- 음성 인식 오류 보정: 교사가 이후에 같은 요소를 고쳐 말한 경우, 또는 발음이 비슷하고 문맥상 음성 인식 오류임이 분명한 경우에만 보정해서 판정한다. 그 밖에는 들린 그대로 판정한다.
- 보정은 판정할 때만 머릿속으로 한다. 뜻이 반대가 되는 보정은 절대 하지 않는다: 선형↔비선형, 있다↔없다, 같다↔다르다, 먼저↔나중, 가능↔불가능처럼 한 글자·한 단어로 뜻이 뒤집히는 말은 들린 그대로 판정한다. 앞에서 바르게 말했다가 뒤에서 반대로 말했으면 마지막 말(틀린 말) 기준으로 wrong 이다.
- quote: 근거가 되는 교사의 말을 [교사#N] 발화 하나 안에서 한 글자도 바꾸지 말고 그대로 복사한다. 음성 인식 오류가 있어도 보정하지 않은 원래 글자 그대로 복사한다(예: 발화가 "틀리는 선형 자료구조야"이면 quote 도 "틀리는 선형 자료구조야"). 여러 발화를 이어 붙이거나 요약·고쳐쓰기·생략 표시(...)를 하지 않는다. absent 이면 "".
- 교재에 없는 내용으로 판단하지 않는다. 모든 요소에 대해 빠짐없이 하나씩 답한다.
JSON 으로만 답: {"judgements":[{"concept_id":"","element_id":"","verdict":"correct","quote":""}]}`,
      },
      {
        role: "user",
        content: `[개념 카드]
${
          withElements
            .map((c) =>
              `개념 ${c.id} (${c.name})\n${c.elements.map((e) => `  - 요소 ${e.id}: ${e.text}${e.source_text ? ` / 교재: ${e.source_text}` : ""}`).join("\n")}`
            )
            .join("\n")
        }

[대화]
${transcript}`,
      },
    ],
    { temperature: 0, maxTokens: 4000, timeoutMs: 90_000 },
  );

  return validateJudgements(Array.isArray(raw.judgements) ? raw.judgements : [], withElements, quotable);
}

/** Turns element judgements into concept_results (status by rule, every concept included) and the score. */
export function buildConceptResults(
  cards: ConceptCard[],
  judgements: ElementJudgement[],
  /** Concepts the AI student's questions aimed at. Omitted = treat every concept as asked. */
  questionConcepts?: (string | null | undefined)[],
  /** Concepts of questions that ended blocked or unanswered. */
  blockedConcepts: (string | null | undefined)[] = [],
): { conceptResults: ConceptResult[]; understanding: number | null } {
  const byKey = new Map(judgements.map((j) => [`${j.concept_id}\u0000${j.element_id}`, j]));
  const perConcept: Verdict[][] = [];
  const perAsked: boolean[] = [];
  const perBlocked: boolean[] = [];

  const conceptResults = withFallbackElements(cards).slice(0, 20).map((card) => {
    const asked = questionConcepts === undefined || isAskedConcept(card.name, questionConcepts);
    const verdictsOf = card.elements.map((el) => byKey.get(`${card.id}\u0000${el.id}`)?.verdict ?? "absent" as Verdict);
    const blocked = isAskedConcept(card.name, blockedConcepts);
    const scored = scoredElements(verdictsOf, asked, blocked);
    const elements = card.elements.map((el, i) => {
      const j = byKey.get(`${card.id}\u0000${el.id}`);
      return { id: el.id, text: el.text, verdict: verdictsOf[i], quote: j?.quote ?? "", scored: scored[i] };
    });
    const verdicts = elements.map((e) => e.verdict);
    perConcept.push(verdicts);
    perAsked.push(asked);
    perBlocked.push(blocked);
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
      asked,
      blocked,
      elements,
    };
  });

  return { conceptResults, understanding: understandingFrom(perConcept, perAsked, perBlocked) };
}

type Raw = {
  unit_title?: string;
  understanding?: number;
  questions?: { seq?: number; result?: string; my_answer?: string }[];
  weak_concepts?: { concept?: string; feedback?: string; needs_review?: boolean; evidence_page?: number; evidence_quote?: string }[];
  summary?: string;
};

export const NOTHING_COVERED_SUMMARY = "교재와 맞닿은 설명이 없어요.";

const isCoveredResult = (c: ConceptResult) => isCovered(c.elements.map((e) => e.verdict));

export async function generateReport(input: ReportInput): Promise<ReportResult> {
  const s = STUDENTS[input.student];
  const { judgements } = await judgeElements(input.concepts, input.dialogue);
  const { conceptResults, understanding } = buildConceptResults(
    input.concepts,
    judgements,
    input.questions.map((q) => q.concept),
    input.questions.filter((q) => q.result === "blocked" || q.result === "pending").map((q) => q.concept),
  );

  const raw = await ai.chatJson<Raw>(
    [
      {
        role: "system",
        content: `너는 학습 분석가다. 사용자가 AI 학생 "${s.name}"에게 수업한 기록을 교재와 비교해 평가한다.
규칙:
- 반드시 교재 내용을 기준으로 판단한다. 교재에 없는 내용으로 감점하지 않는다. 교재가 없으면 일반적인 교과 내용을 기준으로 한다.
- 개념별 판정(status)은 이미 정해져 있다. 바꾸지 않는다.
- questions: 각 질문(seq)마다 사용자의 답이 질문을 해결했으면 solved, 못 했거나 틀렸으면 blocked. my_answer 는 사용자 답 요약 1~2문장.
- weak_concepts: [개념별 판정]에서 "다룸"으로 표시된 개념 중 correct 가 아닌 것만, 중요한 것 최대 2개. "안 말함" 개념은 약점으로 올리지 않는다. 판정 목록이 없으면 수업에서 다룬 개념 중 부족한 것. feedback 은 무엇을 어떻게 잘못 설명했는지(또는 빠뜨렸는지)와 다시 정리할 인과관계를 구체적으로 2~3문장, 개념명은 ‘작은따옴표’로, "~해 보세요!"로 끝낸다.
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
              `- ${c.concept}: ${c.status} (${isCoveredResult(c) ? "다룸" : "안 말함"})${c.elements.filter((e) => e.verdict !== "correct").map((e) => `\n    · ${e.verdict === "wrong" ? "틀림" : "빠짐"}: ${e.text}`).join("")}`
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

  // With concept results, weak concepts must be covered concepts the code marked as not correct.
  const allowed = new Set(conceptResults.filter((c) => c.status !== "correct" && isCoveredResult(c)).map((c) => c.concept));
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

  // No concept cards at all (older lessons): the model's estimate is the only number there is.
  // This is NOT the covered-concept score; it is the old fallback, kept so such lessons still get a report.
  const fallback = Math.round(Number(raw.understanding));
  const understanding = understandingScore ?? (Number.isFinite(fallback) ? Math.min(100, Math.max(0, fallback)) : 0);

  const nothingCovered = conceptResults.length > 0 && !conceptResults.some(isCoveredResult);
  return {
    unitTitle: raw.unit_title ? String(raw.unit_title).trim().slice(0, 100) || null : null,
    understanding,
    conceptResults,
    questions,
    weakConcepts,
    summary: nothingCovered ? NOTHING_COVERED_SUMMARY : raw.summary ? String(raw.summary).slice(0, 500) : null,
  };
}
