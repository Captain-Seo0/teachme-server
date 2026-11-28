// AI analysis report: concept gaps (REQ-42), question results (REQ-46), weak concepts (REQ-48).
import { ai } from "../ai.ts";
import { type AiStudent, STUDENTS } from "./student.ts";

export type ConceptStatus = "correct" | "vague" | "missing" | "misconception";

export interface ReportInput {
  student: AiStudent;
  subjectName: string;
  concepts: { name: string; definition: string; page: number | null }[];
  material: { page: number; content: string }[];
  questions: { seq: number; text: string; askedAtSec: number; myAnswer: string | null; hintUsed: boolean }[];
  explanation: { startSec: number; text: string }[];
}

export interface ReportResult {
  unitTitle: string | null;
  understanding: number;
  conceptResults: {
    concept: string;
    status: ConceptStatus;
    reason: string;
    evidence: { page: number; quote: string | null } | null;
  }[];
  questions: { seq: number; result: "solved" | "blocked"; myAnswer: string }[];
  weakConcepts: {
    concept: string;
    feedback: string;
    needsReview: boolean;
    evidence: { page: number; quote: string | null } | null;
  }[];
  summary: string | null;
}

/** correct 1, vague 0.5, missing/misconception 0 → average × 100. Same input → same number (REQ-44). */
export const STATUS_WEIGHT: Record<ConceptStatus, number> = {
  correct: 1,
  vague: 0.5,
  missing: 0,
  misconception: 0,
};

export function understandingFrom(statuses: ConceptStatus[]): number | null {
  if (statuses.length === 0) return null;
  return Math.round((statuses.reduce((n, s) => n + STATUS_WEIGHT[s], 0) / statuses.length) * 100);
}

type Raw = {
  unit_title?: string;
  understanding?: number;
  concept_results?: { concept?: string; status?: string; reason?: string; evidence_page?: number; evidence_quote?: string }[];
  questions?: { seq?: number; result?: string; my_answer?: string }[];
  weak_concepts?: { concept?: string; feedback?: string; needs_review?: boolean; evidence_page?: number; evidence_quote?: string }[];
  summary?: string;
};

export async function generateReport(input: ReportInput): Promise<ReportResult> {
  const s = STUDENTS[input.student];
  const raw = await ai.chatJson<Raw>(
    [
      {
        role: "system",
        content: `너는 학습 분석가다. 사용자가 AI 학생 "${s.name}"에게 수업한 기록을 교재와 비교해 평가한다.
규칙:
- 반드시 교재 내용을 기준으로 판단한다. 교재에 없는 내용으로 감점하지 않는다. 교재가 없으면 일반적인 교과 내용을 기준으로 한다.
- concept_results: 핵심 개념마다 status 를 correct(정확) / vague(모호) / missing(누락) / misconception(오개념) 중 하나로. reason 은 한 문장. 핵심 개념 목록이 없으면 수업에서 다룬 개념을 최대 8개 직접 뽑는다.
- questions: 각 질문(seq)마다 사용자의 답이 질문을 해결했으면 solved, 못 했거나 틀렸으면 blocked. my_answer 는 사용자 답 요약 1~2문장.
- weak_concepts: vague/missing/misconception 중 중요한 것 최대 2개. feedback 은 무엇을 어떻게 잘못 설명했는지와 다시 정리할 인과관계를 구체적으로 2~3문장, 개념명은 ‘작은따옴표’로, "~해 보세요!"로 끝낸다.
  예: "‘삼투압과 혈장 농도 조절’ 과정에서 호르몬의 작용 순서를 반대로 설명했어요. ADH(항이뇨 호르몬)가 분비될 때 콩팥에서 수분 재흡수가 어떻게 변하는지 인과관계를 다시 정리해 보세요!"
- evidence_page, evidence_quote: 교재 근거 쪽과 짧은 인용 (없으면 null).
- unit_title: 교재로 추정한 단원명 (예: "III. 항상성과 몸의 조절"), 모르면 null.
- understanding: 0~100 정수. summary: 한 문장 총평.
JSON 으로만 답:
{"unit_title":null,"concept_results":[{"concept":"","status":"correct","reason":"","evidence_page":1,"evidence_quote":""}],"questions":[{"seq":1,"result":"solved","my_answer":""}],"weak_concepts":[{"concept":"","feedback":"","needs_review":true,"evidence_page":1,"evidence_quote":""}],"understanding":0,"summary":""}`,
      },
      {
        role: "user",
        content: `과목: ${input.subjectName}
[핵심 개념]
${input.concepts.map((c) => `- ${c.name}: ${c.definition}${c.page ? ` (p.${c.page})` : ""}`).join("\n") || "(없음)"}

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
  return normalizeReport(raw, input.questions.map((q) => q.seq));
}

const STATUSES: ConceptStatus[] = ["correct", "vague", "missing", "misconception"];

/** Validates the model output so the DB never gets malformed values. Exported for tests. */
export function normalizeReport(raw: Raw, questionSeqs: number[]): ReportResult {
  const evidence = (page?: number, quote?: string) =>
    Number.isInteger(Number(page)) && Number(page) > 0
      ? { page: Number(page), quote: quote ? String(quote).slice(0, 300) : null }
      : null;

  const conceptResults = (raw.concept_results ?? [])
    .filter((c) => c?.concept && STATUSES.includes(c.status as ConceptStatus))
    .slice(0, 20)
    .map((c) => ({
      concept: String(c.concept).slice(0, 100),
      status: c.status as ConceptStatus,
      reason: String(c.reason ?? "").slice(0, 500),
      evidence: evidence(c.evidence_page, c.evidence_quote),
    }));

  const bySeq = new Map((raw.questions ?? []).map((q) => [Number(q.seq), q]));
  const questions = questionSeqs.map((seq) => {
    const q = bySeq.get(seq);
    return {
      seq,
      result: q?.result === "solved" ? "solved" as const : "blocked" as const,
      myAnswer: String(q?.my_answer ?? "").slice(0, 1000),
    };
  });

  const weakConcepts = (raw.weak_concepts ?? [])
    .filter((w) => w?.concept && w?.feedback)
    .slice(0, 2)
    .map((w) => ({
      concept: String(w.concept).slice(0, 100),
      feedback: String(w.feedback).slice(0, 1000),
      needsReview: w.needs_review !== false,
      evidence: evidence(w.evidence_page, w.evidence_quote),
    }));

  const computed = understandingFrom(conceptResults.map((c) => c.status));
  const fallback = Math.round(Number(raw.understanding));
  const understanding = computed ?? (Number.isFinite(fallback) ? Math.min(100, Math.max(0, fallback)) : 0);

  return {
    unitTitle: raw.unit_title ? String(raw.unit_title).trim().slice(0, 100) || null : null,
    understanding,
    conceptResults,
    questions,
    weakConcepts,
    summary: raw.summary ? String(raw.summary).slice(0, 500) : null,
  };
}
