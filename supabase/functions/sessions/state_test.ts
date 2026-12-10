// deno test supabase/functions/sessions/state_test.ts
import { deepStrictEqual as assertEquals } from "node:assert";

import { PLANNED_QUESTIONS, stateOf } from "./context.ts";

const q = (result: string) => ({ result });

Deno.test("lesson state: a pending question means asking", () => {
  assertEquals(stateOf([q("solved"), q("pending")]).phase, "asking");
});

Deno.test("lesson state: listening until every planned question is answered", () => {
  assertEquals(stateOf([]), { phase: "listening", asked: 0, planned: PLANNED_QUESTIONS });
  assertEquals(stateOf([q("solved")]).phase, "listening");
  const all = Array.from({ length: PLANNED_QUESTIONS }, () => q("solved"));
  assertEquals(stateOf(all).phase, "finished");
  assertEquals(stateOf([...all.slice(1), q("pending")]).phase, "asking");
});
