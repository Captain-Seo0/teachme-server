// Key concept extraction from a lesson's materials (REQ-16).
import { ai } from "../ai.ts";

export interface ExtractedConcept {
  name: string;
  definition: string;
  source_text: string | null;
  page: number | null;
}

const MAX_CONCEPTS = 12;
const MAX_INPUT_CHARS = 24_000;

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

  const result = await ai.chatJson<{ concepts?: Partial<ExtractedConcept>[] }>(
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
JSON 으로만 답: {"concepts":[{"name":"","definition":"","source_text":"","page":1}]}`,
      },
      {
        role: "user",
        content: `과목: ${input.subjectName}
사용자가 적은 범위 메모: ${input.notes.filter(Boolean).join(" / ") || "없음"}

[자료]
${material}`,
      },
    ],
    { temperature: 0.2, maxTokens: 2500, timeoutMs: 60_000 },
  );

  const seen = new Set<string>();
  return (result.concepts ?? [])
    .map((c) => ({
      name: String(c.name ?? "").trim().slice(0, 100),
      definition: String(c.definition ?? "").trim(),
      source_text: c.source_text ? String(c.source_text).trim().slice(0, 300) : null,
      page: Number.isInteger(Number(c.page)) && Number(c.page) > 0 ? Number(c.page) : null,
    }))
    .filter((c) => {
      if (!c.name || !c.definition || seen.has(c.name)) return false;
      seen.add(c.name);
      return true;
    })
    .slice(0, MAX_CONCEPTS);
}
