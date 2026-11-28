// deno test supabase/functions/materials/text_test.ts
import { deepStrictEqual as assertEquals } from "node:assert";

import { chunkPages, CHUNK_MAX_CHARS, filterPages, parsePageRange } from "./text.ts";

Deno.test("parsePageRange reads common note formats", () => {
  assertEquals(parsePageRange("자료구조 PPT 105P ~ 118P"), { from: 105, to: 118 });
  assertEquals(parsePageRange("3~5쪽"), { from: 3, to: 5 });
  assertEquals(parsePageRange("p.10-20 위주"), { from: 10, to: 20 });
  assertEquals(parsePageRange("12페이지부터 15페이지"), { from: 12, to: 15 });
  assertEquals(parsePageRange("20-10"), { from: 10, to: 20 });
  assertEquals(parsePageRange("항상성 단원 전체"), null);
  assertEquals(parsePageRange(null), null);
});

Deno.test("filterPages keeps every page when the range matches nothing", () => {
  const pages = [1, 2, 3].map((page) => ({ page, text: `p${page}` }));
  assertEquals(filterPages(pages, { from: 2, to: 3 }).map((p) => p.page), [2, 3]);
  assertEquals(filterPages(pages, { from: 105, to: 118 }).map((p) => p.page), [1, 2, 3]);
});

Deno.test("chunkPages splits long text and never mixes pages", () => {
  const long = Array.from({ length: 40 }, (_, i) => `문장 ${i}번은 항상성에 대한 설명이다.`).join(" ");
  const chunks = chunkPages([
    { page: 1, text: "짧은 첫 페이지" },
    { page: 2, text: long + "\n\n" + long },
  ]);
  assertEquals(chunks[0], { page: 1, chunkIndex: 0, content: "짧은 첫 페이지" });
  for (const c of chunks) {
    if (c.content.length > CHUNK_MAX_CHARS) throw new Error(`chunk too long: ${c.content.length}`);
  }
  assertEquals(chunks.slice(1).every((c) => c.page === 2), true);
  assertEquals(chunks.map((c) => c.chunkIndex), chunks.map((_, i) => i));
});

Deno.test("chunkPages respects the per-material cap", () => {
  const pages = Array.from({ length: 50 }, (_, i) => ({ page: i + 1, text: "x".repeat(900) }));
  assertEquals(chunkPages(pages, 10).length, 10);
});
