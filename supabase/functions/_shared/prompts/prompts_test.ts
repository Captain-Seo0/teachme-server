// deno test supabase/functions/_shared/prompts/prompts_test.ts
// Model output is stubbed: these tests check how answers are validated, not the AI itself.
import { deepStrictEqual as assertEquals } from "node:assert";

import { ai } from "../ai.ts";
import { normalizeConcepts } from "./concepts.ts";
import {
  buildConceptResults,
  coveredOnly,
  coverageOf,
  isAskedConcept,
  scoredElements,
  isFiller,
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

const v = (str: string): Verdict[] => str.split("").map((c) => (c === "c" ? "correct" : c === "w" ? "wrong" : "absent"));

Deno.test("understanding counts only the concepts the teacher covered", () => {
  // 3 covered concepts (6 elements, 3 correct) + 1 concept never mentioned
  assertEquals(understandingFrom([v("cw"), v("ca"), v("ac"), v("aaa")]), 50);
  assertEquals(understandingFrom([v("cc")]), 100);
  assertEquals(understandingFrom([v("aa"), v("aaa")]), 0); // nothing covered
  assertEquals(understandingFrom([]), null); // no concepts at all
});

Deno.test("filler-only utterances are recognised", () => {
  assertEquals(["어...", "음", "어어, 음.", "  "].map(isFiller), [true, true, true, true]);
  assertEquals(["어 항상성은", "음성 피드백"].map(isFiller), [false, false]);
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

Deno.test("a quote must sit inside one teacher utterance, else the verdict is forced to absent", () => {
  const talk = ["항상성은 몸 안   환경을 일정하게 유지하는 거야.", "그리고 음성 피드백으로 조절해"];
  const { judgements, demoted } = validateJudgements(
    [
      { concept_id: "c1", element_id: "A", verdict: "correct", quote: "몸 안 환경을 일정하게 유지하는 거야" }, // spacing/punctuation differ only
      { concept_id: "c1", element_id: "B", verdict: "wrong", quote: "양성 피드백으로 조절해" }, // never said
    ],
    cards,
    talk,
  );
  assertEquals(judgements.map((j) => j.verdict), ["correct", "absent"]);
  assertEquals(demoted, 1);
  // a quote glued from two utterances does not count
  const glued = validateJudgements(
    [{ concept_id: "c1", element_id: "A", verdict: "correct", quote: "일정하게 유지하는 거야 그리고 음성 피드백으로" }],
    cards,
    talk,
  );
  assertEquals(glued.judgements[0].verdict, "absent");
  assertEquals(glued.demoted, 1);
  // empty quote and omitted elements are absent too
  const empty = validateJudgements([{ concept_id: "c1", element_id: "A", verdict: "correct", quote: "" }], cards, talk);
  assertEquals(empty.judgements.map((j) => j.verdict), ["absent", "absent"]);
  assertEquals(empty.demoted, 1);
});

Deno.test("judgeElements: student lines are context only and fillers are left out", async () => {
  let user = "";
  ai.chatJson = <T>(messages: { content: unknown }[]) => {
    user = String(messages[1].content);
    return Promise.resolve({
      judgements: [
        { concept_id: "c1", element_id: "A", verdict: "correct", quote: "일정하게 유지하는 거야" },
        { concept_id: "c1", element_id: "B", verdict: "correct", quote: "음성 피드백이 뭐예요" }, // the student's words
      ],
    } as T);
  };
  const r = await judgeElements(cards, [
    { speaker: "teacher", text: "어..." },
    { speaker: "teacher", text: "항상성은 몸 안 환경을 일정하게 유지하는 거야" },
    { speaker: "student", text: "음성 피드백이 뭐예요?" },
  ]);
  assertEquals(r.judgements.map((j) => j.verdict), ["correct", "absent"]);
  assertEquals(r.demoted, 1);
  assertEquals(user.includes("[교사#1] 항상성은"), true);
  assertEquals(user.includes("[학생] 음성 피드백이 뭐예요?"), true);
  assertEquals(user.includes("어..."), false);
});

Deno.test("concept results keep the old fields and add elements", () => {
  const { conceptResults, understanding } = buildConceptResults(cards, [
    { concept_id: "c1", element_id: "A", verdict: "correct", quote: "일정하게 유지" },
    { concept_id: "c1", element_id: "B", verdict: "absent", quote: "" },
  ]);
  assertEquals(conceptResults[0].status, "vague");
  assertEquals(conceptResults[0].evidence, { page: 2, quote: "음성 피드백" });
  assertEquals(conceptResults[0].elements[0], { id: "A", text: "내부 환경을 일정하게 유지한다", verdict: "correct", quote: "일정하게 유지" , scored: true });
  assertEquals(understanding, 50);
});

Deno.test("an old concept without cards is judged by its definition as one element", async () => {
  const old: ConceptCard[] = [{ id: "o1", name: "삼투", definition: "물이 농도 낮은 쪽에서 높은 쪽으로 이동", page: 3, elements: [] }];
  stubChat({ judgements: [{ concept_id: "o1", element_id: "A", verdict: "correct", quote: "농도 낮은 쪽에서 높은 쪽" }] });
  const r = await judgeElements(old, [{ speaker: "teacher", text: "물은 농도 낮은 쪽에서 높은 쪽으로 가" }]);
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
  const stats = { received: 0, kept: 0, droppedElements: 0, withoutElements: 0, elementCounts: {}, misconceptions: 0 };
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
  assertEquals(stats, {
    received: 4,
    kept: 3,
    droppedElements: 2,
    withoutElements: 1,
    elementCounts: { 0: 1, 1: 1, 2: 1, 3: 0, 4: 0 },
    misconceptions: 0,
  });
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

Deno.test("a concept the teacher never mentioned is missing but never weak; coverage counts the rest", () => {
  const two: ConceptCard[] = [
    cards[0],
    { id: "c2", name: "삼투", definition: "d", page: 3, elements: [{ id: "A", text: "t", source_text: "s", page: 3 }] },
  ];
  const { conceptResults, understanding } = buildConceptResults(two, [
    { concept_id: "c1", element_id: "A", verdict: "correct", quote: "일정하게 유지" },
    { concept_id: "c1", element_id: "B", verdict: "absent", quote: "" },
    { concept_id: "c2", element_id: "A", verdict: "absent", quote: "" },
  ]);
  assertEquals(conceptResults.map((c) => c.status), ["vague", "missing"]); // both stay in concept_results
  assertEquals(understanding, 50); // only c1 counts: 1 of 2
  const r = normalizeReport(
    { weak_concepts: [{ concept: "삼투", feedback: "f" }, { concept: "항상성", feedback: "g" }] },
    [],
    conceptResults,
    understanding,
  );
  assertEquals(r.weakConcepts.map((w) => w.concept), ["항상성"]);
  assertEquals(coverageOf(conceptResults), { covered_concepts: 1, total_concepts: 2 });
});

Deno.test("nothing covered: score 0 and the fixed summary, whatever the model says", () => {
  const { conceptResults, understanding } = buildConceptResults(cards, []);
  assertEquals(understanding, 0);
  const r = normalizeReport({ summary: "잘했어요", understanding: 90 }, [], conceptResults, understanding);
  assertEquals([r.understanding, r.summary], [0, "교재와 맞닿은 설명이 없어요."]);
  assertEquals(coverageOf(conceptResults), { covered_concepts: 0, total_concepts: 1 });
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

Deno.test("score: unasked concepts count only what the user said; asked concepts count every element", () => {
  const v = (s: string) => [...s].map((c) => ({ c: "correct", w: "wrong", a: "absent" })[c] as Verdict);
  // 큐 (asked): correct, absent → 1/2. 스택 (not asked): correct, absent, absent → 1/1. Not covered: ignored.
  assertEquals(understandingFrom([v("ca"), v("caa"), v("aa")], [true, false, true]), 67);
  assertEquals(understandingFrom([v("ca"), v("caa")], [false, false]), 100);
  assertEquals(understandingFrom([v("ca")]), 50); // default: asked
  assertEquals(scoredElements(v("cwa"), false), [true, true, false]);
  assertEquals(scoredElements(v("aa"), true), [false, false]);
});

Deno.test("asked concept matching ignores spacing and accepts either containing the other", () => {
  assertEquals(isAskedConcept("원형 큐", ["원형큐의 장점"]), true);
  assertEquals(isAskedConcept("큐", [null, "스택"]), false);
  assertEquals(isAskedConcept("선형 큐", ["큐"]), true);
});

Deno.test("report response lists only covered concepts", () => {
  const list = [
    { concept: "A", status: "missing", elements: [{ verdict: "absent" }] },
    { concept: "B", status: "vague", elements: [{ verdict: "correct" }, { verdict: "absent" }] },
    { concept: "C", status: "missing" },
  ];
  assertEquals(coveredOnly(list).map((c) => c.concept), ["B"]);
});

Deno.test("score: a blocked question's concept counts even if the user never explained it", () => {
  const v = (s: string) => [...s].map((c) => ({ c: "correct", w: "wrong", a: "absent" })[c] as Verdict);
  // 큐: all correct (2/2). 스택: asked and blocked, nothing said (0/2) → 2/4 = 50, not 100.
  assertEquals(understandingFrom([v("cc"), v("aa")], [true, true], [false, true]), 50);
  assertEquals(understandingFrom([v("cc"), v("aa")], [true, true]), 100);
  assertEquals(scoredElements(v("aa"), true, true), [true, true]);
});

Deno.test("report list keeps blocked concepts that count in the score", () => {
  const list = [
    { concept: "A", status: "missing", elements: [{ verdict: "absent", scored: true }] },
    { concept: "B", status: "missing", elements: [{ verdict: "absent", scored: false }] },
  ];
  assertEquals(coveredOnly(list).map((c) => c.concept), ["A"]);
});

Deno.test("judge prompt: quotes stay verbatim and meaning-flipping corrections are forbidden", async () => {
  let system = "";
  ai.chatJson = <T>(messages: { content: unknown }[]) => {
    system = String(messages[0].content);
    return Promise.resolve({ judgements: [] } as T);
  };
  await judgeElements(cards, [{ speaker: "teacher", text: "틀리는 선형 자료구조야" }]);
  assertEquals(system.includes("선형↔비선형"), true);
  assertEquals(system.includes("보정하지 않은 원래 글자 그대로"), true);
});

Deno.test("a verdict quoting a corrected sentence is still dropped (no fuzzy pass for 선형→비선형)", () => {
  const r = validateJudgements(
    [{ concept_id: "c1", element_id: "A", verdict: "correct", quote: "트리는 비선형 자료구조야" }],
    cards,
    ["틀리는 선형 자료구조야"],
  );
  assertEquals(r.judgements[0].verdict, "absent");
  assertEquals(r.demoted, 1);
});

Deno.test("student turn: understood carries the next question only while questions are left", async () => {
  stubChat({ action: "understood", line: "아하!", next_question: " 그럼 음성 피드백은요? ", next_concept: "음성 피드백" });
  assertEquals((await generateStudentTurn(base)).next, { line: "그럼 음성 피드백은요?", concept: "음성 피드백" });
  assertEquals((await generateStudentTurn({ ...base, askedCount: 12 })).next, null);
  stubChat({ action: "question", line: "왜요?", next_question: "무시돼야 함" });
  assertEquals((await generateStudentTurn(base)).next, null);
  stubChat({ action: "understood", line: "아하!" });
  assertEquals((await generateStudentTurn(base)).next, null);
});

Deno.test("student turn: with a waiting question, question is a follow-up, never a new topic", async () => {
  let system = "";
  ai.chatJson = <T>(messages: { content: unknown }[]) => {
    system = String(messages[0].content);
    return Promise.resolve({ action: "question", line: "그럼 꽉 차면요?" } as T);
  };
  const r = await generateStudentTurn({ ...base, pendingQuestion: "원형 큐는 왜 써요?", askedCount: 12 });
  assertEquals(r.action, "question"); // follow-up is allowed even with no questions left
  assertEquals(system.includes("다른 주제로 새 질문을 하지 않는다"), true);
});
