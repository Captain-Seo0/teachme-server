// Key concept extraction from a lesson's materials (REQ-16).
import { ai } from "../ai.ts";

export interface ConceptElement {
  id: string;
  text: string;
  source_text: string;
  page: number | null;
}

export interface ExtractedConcept {
  name: string;
  definition: string;
  source_text: string | null;
  page: number | null;
  /** 2~4 required elements, each backed by a sentence that really is in the material. */
  elements: ConceptElement[];
  /** 1~2 mistakes students commonly make. */
  misconceptions: { text: string }[];
}

const MAX_CONCEPTS = 12;
const MAX_INPUT_CHARS = 24_000;
const MIN_ELEMENTS = 2; // asked of the model; fewer is tolerated
const MAX_ELEMENTS = 4;
const MAX_MISCONCEPTIONS = 2;
const ELEMENT_IDS = ["A", "B", "C", "D"];

type RawConcept = {
  name?: unknown;
  definition?: unknown;
  source_text?: unknown;
  page?: unknown;
  elements?: { text?: unknown; source_text?: unknown; page?: unknown }[];
  misconceptions?: { text?: unknown }[];
};

export async function extractConcepts(input: {
  subjectName: string;
  notes: string[];
  pages: { page: number; text: string }[];
}): Promise<ExtractedConcept[]> {
  const material = input.pages
    .map((p) => `[p.${p.page}]\n${p.text}`)
    .join("\n\n")
    .slice(0, MAX_INPUT_CHARS);
  if (!material.trim()) return [];

  const result = await ai.chatJson<{ concepts?: RawConcept[] }>(
    [
      {
        role: "system",
        content: `너는 고등학생 학습 자료에서 시험에 나올 핵심 개념을 뽑는 교사다.
규칙:
- 자료에 실제로 나온 개념만 뽑는다. 자료에 없는 내용은 절대 추가하지 않는다.
- 최대 ${MAX_CONCEPTS}개, 중요한 순서대로.
- name: 개념 이름 (짧게, 자료의 표현 그대로)
- definition: 자료 내용으로 1~2문장 정의. 원인과 결과가 있으면 포함.
- source_text: 근거가 되는 자료 문장을 그대로 짧게 인용 (80자 이내)
- page: 근거가 있는 쪽 번호 ([p.N] 표시 기준)
- elements: 이 개념을 제대로 설명하려면 반드시 말해야 하는 필수 요소. 반드시 ${MIN_ELEMENTS}~${MAX_ELEMENTS}개를 준다. 1개만 주지 않는다. 서로 겹치지 않게 나누고, 요소 하나에는 사실 하나만 담는다(여러 사실을 "~고 ~며"로 묶지 않는다).
  - text: 요소를 한 문장으로 요약
  - source_text: 그 요소의 근거가 되는 자료 문장을 한 글자도 바꾸지 말고 그대로 복사 (100자 이내, 요약·생략 표시(...) 금지)
  - page: 그 문장이 있는 쪽 번호
- misconceptions: 학생들이 이 개념에서 자주 하는 오개념을 반드시 1~${MAX_MISCONCEPTIONS}개 준다. 비워 두지 않는다. text 는 "~라고 잘못 설명한다" 꼴의 한 문장.
JSON 으로만 답: {"concepts":[{"name":"","definition":"","source_text":"","page":1,"elements":[{"text":"","source_text":"","page":1}],"misconceptions":[{"text":""}]}]}`,
      },
      {
        role: "user",
        content: `과목: ${input.subjectName}
사용자가 적은 범위 메모: ${input.notes.filter(Boolean).join(" / ") || "없음"}

[자료]
${material}`,
      },
    ],
    { temperature: 0, maxTokens: 6000, timeoutMs: 90_000 },
  );

  const stats: ConceptStats = { received: 0, kept: 0, droppedElements: 0, withoutElements: 0, elementCounts: {}, misconceptions: 0 };
  const concepts = normalizeConcepts(result.concepts ?? [], material, stats);
  console.log(`concepts: ${JSON.stringify(stats)}`);
  if (concepts.length === 0) console.warn("concepts: WARNING 0 concepts extracted; the report will have no concept cards");
  return concepts;
}

function squash(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function toPage(value: unknown): number | null {
  return Number.isInteger(Number(value)) && Number(value) > 0 ? Number(value) : null;
}

/** Whitespace, markdown marks, quotes and punctuation removed, so formatting never decides a match. */
export function loose(text: string): string {
  return text.replace(/[\s\p{P}\p{S}]/gu, "");
}

export interface ConceptStats {
  /** Concepts the model returned. */
  received: number;
  kept: number;
  /** Elements dropped because they were empty or their source_text is not in the material. */
  droppedElements: number;
  /** Kept concepts with no valid element (the report judges their definition as one element). */
  withoutElements: number;
  /** How many kept concepts have 0, 1, 2, 3 or 4 elements. */
  elementCounts: Record<number, number>;
  /** Misconceptions over all kept concepts. */
  misconceptions: number;
}

/**
 * Validates the model output. An element whose source_text is not in the material is dropped,
 * but the concept stays (even with no element left) as long as it has a name and a definition.
 * Concepts with elements come first. `stats` is filled in when given. Exported for tests.
 */
export function normalizeConcepts(raw: RawConcept[], material: string, stats?: ConceptStats): ExtractedConcept[] {
  const haystack = loose(material);
  const seen = new Set<string>();
  const found: ExtractedConcept[] = [];
  let droppedElements = 0;

  for (const c of raw) {
    const name = String(c?.name ?? "").trim().slice(0, 100);
    const definition = String(c?.definition ?? "").trim();
    if (!name || !definition || seen.has(name)) continue;

    const elements: ConceptElement[] = [];
    for (const e of c.elements ?? []) {
      const text = String(e?.text ?? "").trim();
      const quote = squash(String(e?.source_text ?? ""));
      const key = loose(quote);
      if (!text || !key || !haystack.includes(key)) {
        droppedElements++;
        continue;
      }
      if (elements.length >= MAX_ELEMENTS) break;
      elements.push({ id: ELEMENT_IDS[elements.length], text, source_text: quote.slice(0, 300), page: toPage(e.page) });
    }

    seen.add(name);
    found.push({
      name,
      definition,
      source_text: c.source_text ? String(c.source_text).trim().slice(0, 300) : null,
      page: toPage(c.page),
      elements,
      misconceptions: (c.misconceptions ?? [])
        .map((m) => ({ text: String(m?.text ?? "").trim().slice(0, 300) }))
        .filter((m) => m.text)
        .slice(0, MAX_MISCONCEPTIONS),
    });
  }

  // Stable: concepts with elements first, otherwise the model's order.
  const out = [...found.filter((c) => c.elements.length > 0), ...found.filter((c) => c.elements.length === 0)]
    .slice(0, MAX_CONCEPTS);
  if (stats) {
    stats.received = raw.length;
    stats.kept = out.length;
    stats.droppedElements = droppedElements;
    stats.withoutElements = out.filter((c) => c.elements.length === 0).length;
    stats.elementCounts = { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0 };
    for (const k of out) stats.elementCounts[k.elements.length]++;
    stats.misconceptions = out.reduce((n, k) => n + k.misconceptions.length, 0);
  }
  return out;
}
