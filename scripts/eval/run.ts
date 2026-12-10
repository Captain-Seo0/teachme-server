// Measures judgeElements against human labels.
//   OPENAI_API_KEY=... deno run --allow-env --allow-net --allow-read scripts/eval/run.ts [samples.json]
import { type ConceptCard, type DialogueLine, judgeElements, understandingFrom, type Verdict, withFallbackElements } from "../../supabase/functions/_shared/prompts/report.ts";

interface Sample {
  id: string;
  concept_cards: ConceptCard[];
  /** Whole conversation in time order. Either this or `utterance` (a single teacher utterance). */
  dialogue?: DialogueLine[];
  utterance?: string;
  human_labels: { concept_id: string; element_id: string; verdict: Verdict }[];
  human_score?: number;
}

const RUNS = 3;
const LABELS: Verdict[] = ["correct", "wrong", "absent"];

function kappa(pairs: [Verdict, Verdict][]): number {
  const n = pairs.length;
  if (n === 0) return NaN;
  const po = pairs.filter(([h, a]) => h === a).length / n;
  const pe = LABELS.reduce(
    (sum, l) => sum + (pairs.filter(([h]) => h === l).length / n) * (pairs.filter(([, a]) => a === l).length / n),
    0,
  );
  return pe === 1 ? NaN : (po - pe) / (1 - pe);
}

const pct = (x: number) => (Number.isFinite(x) ? `${(x * 100).toFixed(1)}%` : "n/a");

async function main() {
  const path = Deno.args[0] ?? "scripts/eval/samples.json";
  const samples = JSON.parse(await Deno.readTextFile(path)) as Sample[];

  const pairs: [Verdict, Verdict][] = []; // [human, ai], every run
  const scoreErrors: number[] = [];
  let stableElements = 0;
  let totalElements = 0;
  let demotedTotal = 0;
  let failedCalls = 0;

  for (const sample of samples) {
    const cards = withFallbackElements(sample.concept_cards);
    const runs: Map<string, Verdict>[] = [];
    const scores: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      try {
        const dialogue = sample.dialogue ?? [{ speaker: "teacher" as const, text: sample.utterance ?? "" }];
        const { judgements, demoted } = await judgeElements(sample.concept_cards, dialogue);
        demotedTotal += demoted;
        runs.push(new Map(judgements.map((j) => [`${j.concept_id}\u0000${j.element_id}`, j.verdict])));
        // Same score as the report: only concepts the teacher touched count.
        scores.push(
          understandingFrom(cards.map((c) => judgements.filter((j) => j.concept_id === c.id).map((j) => j.verdict))) ?? 0,
        );
      } catch (err) {
        failedCalls++;
        console.error(`${sample.id}: run ${i + 1} failed:`, err instanceof Error ? err.message : err);
      }
    }
    if (runs.length === 0) continue;

    for (const l of sample.human_labels) {
      const key = `${l.concept_id}\u0000${l.element_id}`;
      for (const r of runs) pairs.push([l.verdict, r.get(key) ?? "absent"]);
    }
    if (runs.length === RUNS) {
      for (const card of cards) {
        for (const el of card.elements) {
          const key = `${card.id}\u0000${el.id}`;
          totalElements++;
          if (new Set(runs.map((r) => r.get(key))).size === 1) stableElements++;
        }
      }
    }
    if (typeof sample.human_score === "number") {
      for (const s of scores) scoreErrors.push(Math.abs(s - sample.human_score));
    }
  }

  const agree = pairs.filter(([h, a]) => h === a).length;
  console.log(`samples: ${samples.length}, judged labels x runs: ${pairs.length}, failed calls: ${failedCalls}`);
  console.log(`element agreement: ${pct(agree / pairs.length)} (${agree}/${pairs.length})`);

  console.log("\nconfusion matrix (rows = human, cols = AI)");
  console.log(["".padEnd(9), ...LABELS.map((l) => l.padStart(9))].join(" "));
  for (const h of LABELS) {
    const row = LABELS.map((a) => String(pairs.filter(([ph, pa]) => ph === h && pa === a).length).padStart(9));
    console.log([h.padEnd(9), ...row].join(" "));
  }
  console.log("\nrecall per label");
  for (const l of LABELS) {
    const rows = pairs.filter(([h]) => h === l);
    const hit = rows.filter(([, a]) => a === l).length;
    console.log(`  ${l.padEnd(8)} ${pct(hit / rows.length)} (${hit}/${rows.length})${l === "wrong" ? "  <- key metric" : ""}`);
  }

  const k = kappa(pairs);
  console.log(`\nCohen's kappa: ${Number.isFinite(k) ? k.toFixed(3) : "n/a"}`);
  console.log(
    `score mean abs error vs human: ${
      scoreErrors.length ? (scoreErrors.reduce((a, b) => a + b, 0) / scoreErrors.length).toFixed(1) + " pts" : "n/a (no human_score)"
    }`,
  );
  console.log(`${RUNS}-run consistency (same verdict every run): ${pct(stableElements / totalElements)} (${stableElements}/${totalElements} elements)`);
  console.log(`verdicts demoted to absent by the quote check: ${demotedTotal}`);
}

if (import.meta.main) await main();
