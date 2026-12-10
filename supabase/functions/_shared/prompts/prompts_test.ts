// deno test supabase/functions/_shared/prompts/prompts_test.ts
// Model output is stubbed: these tests check how answers are validated, not the AI itself.
import { deepStrictEqual as assertEquals } from "node:assert";

import { ai } from "../ai.ts";
import { normalizeConcepts } from "./concepts.ts";
import {
  buildConceptResults,
  type ConceptCard,
  conceptStatus,
  judgeElements,
  normalizeReport,
  understandingFrom,
  validateJudgements,
  type Verdict,
} from "./report.ts";
import { generateStudentNudge, generateStudentTurn, type StudentTurnInput } from "./student.ts";

const base: StudentTurnInput = {
  student: "kkanjogi",
  subjectName: "생명과학I",
  concepts: ["항상성"],
  evidence: [],
  history: [{ speaker: "teacher", text: "항상성은 몸 안 환경을 일정하게 유지하는 거야" }],
  pendingQuestion: null,
  askedCount: 0,
  plannedCount: 12,
};

function stubChat(answer: unknown) {
  ai.chatJson = <T>() => Promise.resolve(answer as T);
}

Deno.test("student turn: a question without a line becomes listening", async () => {
  stubChat({ action: "question", line: "  " });
  assertEquals((await generateStudentTurn(base)).action, "listening");
});

Deno.test("student turn: no more questions after the planned count", async () => {
  stubChat({ action: "question", line: "그럼 반례는요?" });
  assertEquals((await generateStudentTurn({ ...base, askedCount: 12 })).action, "listening");
  assertEquals((await generateStudentTurn(base)).line, "그럼 반례는요?");
});

Deno.test("student turn: unknown action and empty understood line get safe values", async () => {
  stubChat({ action: "dance" });
  assertEquals((await generateStudentTurn(base)).action, "listening");
  stubChat({ action: "understood", line: "" });
  assertEquals((await generateStudentTurn(base)).line, "아하! 이해했어요");
});

Deno.test("concept status follows the rule, not the model", () => {
  assertEquals(conceptStatus(["correct", "wrong", "absent"]), "misconception");
  assertEquals(conceptStatus(["correct", "correct"]), "correct");
  assertEquals(conceptStatus(["correct", "absent"]), "vague");
  assertEquals(conceptStatus(["absent", "absent"]), "missing");
});

Deno.test("understanding is the share of correct elements", () => {
  const v = (s: string): Verdict[] => s.split("").map((c) => (c === "c" ? "correct" : c === "w" ? "wrong" : "absent"));
  assertEquals(understandingFrom(v("ccccwaa")), 57); // 4 of 7
  assertEquals(understandingFrom(v("cc")), 100);
  assertEquals(understandingFrom([]), null);
});

const cards: ConceptCard[] = [
  {
    id: "c1",
    name: "항상성",
    definition: "몸 안 환경을 일정하게 유지하는 것",
    page: 1,
    elements: [
      { id: "A", text: "내부 환경을 일정하게 유지한다", source_text: "일정하게 유지", page: 1 },
      { id: "B", text: "음성 피드백으로 조절한다", source_text: "음성 피드백", page: 2 },
    ],
  },
];

Deno.test("a verdict without a matching quote is forced to absent", () => {
  const talk = "항상성은 몸 안   환경을 일정하게 유지하는 거야";
  const { judgements, demoted } = validateJudgements(
    [
      { concept_id: "c1", element_id: "A", verdict: "correct", quote: "몸 안 환경을 일정하게 유지하는 거야" }, // spaces differ only
      { concept_id: "c1", element_id: "B", verdict: "wrong", quote: "양성 피드백으로 조절해" }, // never said
    ],
    cards,
    talk,
  );
  assertEquals(judgements.map((j) => j.verdict), ["correct", "absent"]);
  assertEquals(demoted, 1);
  // empty quote and omitted elements are absent too
  const empty = validateJudgements([{ concept_id: "c1", element_id: "A", verdict: "correct", quote: "" }], cards, talk);
  assertEquals(empty.judgements.map((j) => j.verdict), ["absent", "absent"]);
  assertEquals(empty.demoted, 1);
});

Deno.test("judgeElements applies the quote check to the model's answer", async () => {
  stubChat({
    judgements: [
      { concept_id: "c1", element_id: "A", verdict: "correct", quote: "일정하게 유지하는 거야" },
      { concept_id: "c1", element_id: "B", verdict: "correct", quote: "지어낸 말" },
    ],
  });
  const r = await judgeElements(cards, "항상성은 몸 안 환경을 일정하게 유지하는 거야");
  assertEquals(r.judgements.map((j) => j.verdict), ["correct", "absent"]);
  assertEquals(r.demoted, 1);
});

Deno.test("concept results keep the old fields and add elements", () => {
  const { conceptResults, understanding } = buildConceptResults(cards, [
    { concept_id: "c1", element_id: "A", verdict: "correct", quote: "일정하게 유지" },
    { concept_id: "c1", element_id: "B", verdict: "absent", quote: "" },
  ]);
  assertEquals(conceptResults[0].status, "vague");
  assertEquals(conceptResults[0].evidence, { page: 2, quote: "음성 피드백" });
  assertEquals(conceptResults[0].elements[0], { id: "A", text: "내부 환경을 일정하게 유지한다", verdict: "correct", quote: "일정하게 유지" });
  assertEquals(understanding, 50);
});

Deno.test("an old concept without cards is judged by its definition as one element", async () => {
  const old: ConceptCard[] = [{ id: "o1", name: "삼투", definition: "물이 농도 낮은 쪽에서 높은 쪽으로 이동", page: 3, elements: [] }];
  stubChat({ judgements: [{ concept_id: "o1", element_id: "A", verdict: "correct", quote: "농도 낮은 쪽에서 높은 쪽" }] });
  const r = await judgeElements(old, "물은 농도 낮은 쪽에서 높은 쪽으로 가");
  assertEquals(r.judgements, [{ concept_id: "o1", element_id: "A", verdict: "correct", quote: "농도 낮은 쪽에서 높은 쪽" }]);
  const built = buildConceptResults(old, r.judgements);
  assertEquals(built.conceptResults[0].status, "correct");
  assertEquals(built.understanding, 100);
});

Deno.test("concept cards: source sentences match despite line breaks, marks and quotes", () => {
  const material = "[p.1]\n항상성은 **내부 환경**을\n일정하게 유지하는 것이다.\n- 음성 피드백이 \"작동\"한다";
  const out = normalizeConcepts(
    [{
      name: "항상성",
      definition: "정의",
      elements: [
        { text: "a", source_text: "항상성은 내부 환경을 일정하게 유지하는 것이다", page: 1 },
        { text: "b", source_text: "음성 피드백이 ‘작동’한다.", page: 1 },
      ],
    }],
    material,
  );
  assertEquals(out[0].elements.map((e) => e.id), ["A", "B"]);
  assertEquals(out[0].elements[1].source_text, "음성 피드백이 ‘작동’한다."); // stored as the model wrote it
});

Deno.test("concept cards: a concept with one or zero valid elements is kept, valid ones first", () => {
  const material = "[p.1]\n항상성은 내부 환경을 일정하게 유지하는 것이다. 음성 피드백이 작동한다.";
  const stats = { received: 0, kept: 0, droppedElements: 0, withoutElements: 0 };
  const out = normalizeConcepts(
    [
      { name: "없음", definition: "d0", elements: [{ text: "x", source_text: "교재에 없는 문장" }] },
      {
        name: "하나",
        definition: "d1",
        elements: [{ text: "a", source_text: "음성 피드백이 작동한다" }, { text: "b", source_text: "교재에 없는 문장" }],
      },
      { name: "둘", definition: "d2", elements: [{ text: "a", source_text: "내부 환경을 일정하게" }, { text: "b", source_text: "음성 피드백이 작동한다" }] },
      { name: "", definition: "이름 없음" },
    ],
    material,
    stats,
  );
  assertEquals(out.map((c) => [c.name, c.elements.length]), [["하나", 1], ["둘", 2], ["없음", 0]]);
  assertEquals(out[0].elements[0].id, "A");
  assertEquals(stats, { received: 4, kept: 3, droppedElements: 2, withoutElements: 1 });
});

Deno.test("normalizeReport keeps code-computed results and only lets non-correct concepts be weak", () => {
  const conceptResults = buildConceptResults(cards, [
    { concept_id: "c1", element_id: "A", verdict: "wrong", quote: "x" },
    { concept_id: "c1", element_id: "B", verdict: "absent", quote: "" },
  ]).conceptResults;
  const r = normalizeReport(
    {
      unit_title: " III. 항상성과 몸의 조절 ",
      understanding: 999,
      questions: [{ seq: 1, result: "solved", my_answer: "답" }, { seq: 9, result: "solved" }],
      weak_concepts: [
        { concept: "항상성", feedback: "f1" },
        { concept: "없는 개념", feedback: "f2" },
        { concept: "항상성", feedback: "" },
      ],
    },
    [1, 2],
    conceptResults,
    0,
  );
  assertEquals(r.unitTitle, "III. 항상성과 몸의 조절");
  assertEquals(r.understanding, 0); // computed, not the model's 999
  assertEquals(r.questions, [
    { seq: 1, result: "solved", myAnswer: "답" },
    { seq: 2, result: "blocked", myAnswer: "" },
  ]);
  assertEquals(r.weakConcepts.map((w) => w.concept), ["항상성"]);
});

Deno.test("normalizeReport clamps the model's understanding when there are no concepts", () => {
  assertEquals(normalizeReport({ understanding: 140 }, []).understanding, 100);
  assertEquals(normalizeReport({}, []).understanding, 0);
});

Deno.test("student turn: the prompt forbids listening after a long explanation", async () => {
  let system = "";
  ai.chatJson = <T>(messages: { content: unknown }[]) => {
    system = String(messages[0].content);
    return Promise.resolve({ action: "question", line: "왜요?" } as T);
  };
  await generateStudentTurn({ ...base, turnsSinceStudent: 1 });
  assertEquals(system.includes("listening 을 고르지 말고"), false);
  await generateStudentTurn({ ...base, turnsSinceStudent: 2 });
  assertEquals(system.includes("listening 을 고르지 말고"), true);
});

Deno.test("student nudge: falls back to a fixed line and picks the task by reason", async () => {
  let system = "";
  ai.chatJson = <T>(messages: { content: unknown }[]) => {
    system = String(messages[0].content);
    return Promise.resolve({ line: "" } as T);
  };
  const input = { student: "kkanjogi" as const, subjectName: "생명과학I", concepts: [], evidence: [], history: [], askedQuestions: [] };
  const opening = await generateStudentNudge({ ...input, reason: "opening", pendingQuestion: null });
  assertEquals(opening.line, "선생님! 오늘은 생명과학I 뭐 배워요?");
  assertEquals(system.includes("수업이 막 시작됐다"), true);
  await generateStudentNudge({ ...input, reason: "silence", pendingQuestion: "반례는요?" });
  assertEquals(system.includes("반례는요?"), true);
  const silence = await generateStudentNudge({ ...input, reason: "silence", pendingQuestion: null });
  assertEquals(silence.line, "선생님, 그다음은요?");
});
