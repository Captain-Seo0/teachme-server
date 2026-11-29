// deno test supabase/functions/_shared/prompts/prompts_test.ts
// Model output is stubbed: these tests check how answers are validated, not the AI itself.
import { deepStrictEqual as assertEquals } from "node:assert";

import { ai } from "../ai.ts";
import { normalizeReport, understandingFrom } from "./report.ts";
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

Deno.test("understanding is computed from concept statuses", () => {
  assertEquals(understandingFrom(["correct", "vague", "missing", "misconception"]), 38);
  assertEquals(understandingFrom(["correct", "correct"]), 100);
  assertEquals(understandingFrom([]), null);
});

Deno.test("normalizeReport drops invalid items and fills every question", () => {
  const r = normalizeReport(
    {
      unit_title: " III. 항상성과 몸의 조절 ",
      understanding: 999,
      concept_results: [
        { concept: "항상성", status: "correct", reason: "ok", evidence_page: 2, evidence_quote: "인용" },
        { concept: "ADH", status: "wrong-status" },
        { concept: "음성 피드백", status: "vague" },
      ],
      questions: [{ seq: 1, result: "solved", my_answer: "답" }, { seq: 9, result: "solved" }],
      weak_concepts: [
        { concept: "a", feedback: "f1" },
        { concept: "b", feedback: "f2", needs_review: false },
        { concept: "c", feedback: "f3" },
        { concept: "", feedback: "x" },
      ],
    },
    [1, 2],
  );
  assertEquals(r.unitTitle, "III. 항상성과 몸의 조절");
  assertEquals(r.conceptResults.map((c) => c.concept), ["항상성", "음성 피드백"]);
  assertEquals(r.conceptResults[0].evidence, { page: 2, quote: "인용" });
  assertEquals(r.understanding, 75); // computed (1 + 0.5) / 2, not the model's 999
  assertEquals(r.questions, [
    { seq: 1, result: "solved", myAnswer: "답" },
    { seq: 2, result: "blocked", myAnswer: "" },
  ]);
  assertEquals(r.weakConcepts.map((w) => [w.concept, w.needsReview]), [["a", true], ["b", false]]);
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
