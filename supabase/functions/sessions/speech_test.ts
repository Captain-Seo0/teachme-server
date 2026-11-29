// deno test --allow-env supabase/functions/sessions/speech_test.ts
// Pure functions only: no network, no Supabase.
import { deepStrictEqual as assertEquals } from "node:assert";

import { tokenSegment, whisperSegments } from "../_shared/ai.ts";
import {
  buildSttPrompt,
  cleanTranscript,
  isPromptEcho,
  segmentDropReason,
  shouldSkipAudio,
} from "./speech.ts";

// The real case: 6 of 10 teacher lines were the old prompt, word for word.
const LONG_PROMPT = "과학, 먹이사슬, 먹이그물, 생태피라미드, 에너지 이동과 감소, 생물량, 생태계 평형,";
const PROMPT = buildSttPrompt("과학", ["먹이사슬", "먹이그물", "생태피라미드", "에너지 이동과 감소", "생물량", "생태계 평형"]);

const seg = (text: string, noSpeechProb: number | null, avgLogprob: number | null, compressionRatio: number | null = null) => ({
  text,
  noSpeechProb,
  avgLogprob,
  compressionRatio,
});

Deno.test("prompt: subject plus at most 4 concepts", () => {
  assertEquals(PROMPT, "과학, 먹이사슬, 먹이그물, 생태피라미드, 에너지 이동과 감소");
  assertEquals(buildSttPrompt("수학", []), "수학");
  assertEquals(buildSttPrompt("  ", ["항상성"]), "항상성");
});

Deno.test("echo: the whole prompt or a piece of it, whatever prompt was sent", () => {
  assertEquals(isPromptEcho(PROMPT, PROMPT), true);
  assertEquals(isPromptEcho("과학, 먹이사슬, 먹이그물, 생태피라미드", PROMPT), true);
  // The old long list: an echo of the prompt that used to be sent (the filter compares with the prompt it sent).
  assertEquals(isPromptEcho(LONG_PROMPT, LONG_PROMPT), true);
  assertEquals(isPromptEcho("과학, 먹이사슬, 먹이그물, 생태피라미드, 에너지", LONG_PROMPT), true);
  assertEquals(isPromptEcho("먹이사슬 먹이그물 생태피라미드", PROMPT), true);
  assertEquals(isPromptEcho("먹이그물", PROMPT), true); // one or two words that are all prompt words
});

Deno.test("echo: real explanations are kept", () => {
  assertEquals(isPromptEcho("먹이사슬은 생산자에서 소비자로 에너지가 이동하는 관계야", PROMPT), false);
  assertEquals(isPromptEcho("에너지는 한 단계 올라갈 때마다 줄어들어서 생태피라미드가 위로 갈수록 좁아져", PROMPT), false);
  assertEquals(isPromptEcho("오늘은 과학 시간에 먹이사슬을 배웠어", PROMPT), false);
  assertEquals(isPromptEcho("", PROMPT), false);
  assertEquals(isPromptEcho("안녕하세요", ""), false);
});

Deno.test("segments: whisper rule needs both high no_speech_prob and low avg_logprob", () => {
  assertEquals(segmentDropReason(seg("가나다", 0.9, -1.5)), "no_speech");
  assertEquals(segmentDropReason(seg("가나다", 0.9, -0.3)), null); // confident: keep
  assertEquals(segmentDropReason(seg("가나다", 0.2, -1.5)), null); // likely speech: keep
  assertEquals(segmentDropReason(seg("가나다", 0.6, -1.0)), null); // thresholds are exclusive
  assertEquals(segmentDropReason(seg("가나다", 0.1, -0.2, 3.0)), "repetition");
  assertEquals(segmentDropReason(seg("  ", 0.1, -0.2)), "empty");
});

Deno.test("segments: without no_speech_prob (gpt-4o) only the mean logprob counts", () => {
  assertEquals(segmentDropReason(seg("가나다", null, -1.4)), "low_confidence");
  assertEquals(segmentDropReason(seg("가나다", null, -0.2)), null);
  assertEquals(segmentDropReason(seg("가나다", null, null)), null);
});

Deno.test("clean: bad segments are dropped, good ones kept in order", () => {
  const out = cleanTranscript(
    {
      text: "x",
      segments: [
        seg("항상성은 몸 안 환경을 일정하게 유지하는 거야", 0.05, -0.2),
        seg("시청해 주셔서 감사합니다", 0.95, -1.8),
        seg("체온이 오르면 땀이 나", 0.1, -0.3),
      ],
    },
    PROMPT,
  );
  assertEquals(out, { text: "항상성은 몸 안 환경을 일정하게 유지하는 거야 체온이 오르면 땀이 나", dropped: null });
});

Deno.test("clean: silence that came back as the prompt is discarded", () => {
  assertEquals(cleanTranscript({ text: PROMPT, segments: [seg(PROMPT, null, -0.1)] }, PROMPT), {
    text: "",
    dropped: "prompt_echo",
  });
  assertEquals(cleanTranscript({ text: LONG_PROMPT, segments: [seg(LONG_PROMPT, 0.1, -0.2)] }, LONG_PROMPT), {
    text: "",
    dropped: "prompt_echo",
  });
});

Deno.test("clean: every segment dropped, empty text, missing segments", () => {
  assertEquals(cleanTranscript({ text: "음", segments: [seg("음", 0.9, -2)] }, PROMPT), { text: "", dropped: "no_speech" });
  assertEquals(cleanTranscript({ text: "", segments: [] }, PROMPT), { text: "", dropped: "empty" });
  // No quality data: plain text is still checked for prompt echo, and kept otherwise.
  assertEquals(cleanTranscript({ text: PROMPT, segments: [] }, PROMPT).dropped, "prompt_echo");
  assertEquals(cleanTranscript({ text: "열 전달은 전도와 대류와 복사가 있어", segments: [] }, PROMPT), {
    text: "열 전달은 전도와 대류와 복사가 있어",
    dropped: null,
  });
});

Deno.test("skip: tiny or sub-second audio never reaches STT", () => {
  assertEquals(shouldSkipAudio({ sizeBytes: 1_500, startSec: 10, endSec: 14 }), true);
  assertEquals(shouldSkipAudio({ sizeBytes: 60_000, startSec: 10, endSec: 10 }), true);
  assertEquals(shouldSkipAudio({ sizeBytes: 60_000, startSec: 10, endSec: 13 }), false);
});

Deno.test("provider parsing: whisper segments and mean token logprob", () => {
  assertEquals(
    whisperSegments({ segments: [{ text: " 안녕 ", no_speech_prob: 0.1, avg_logprob: -0.3, compression_ratio: 1.2 }] }),
    [seg("안녕", 0.1, -0.3, 1.2)],
  );
  assertEquals(whisperSegments({}), []);
  assertEquals(tokenSegment("안녕", [{ logprob: -0.2 }, { logprob: -0.4 }]).avgLogprob !== null, true);
  assertEquals(Math.round((tokenSegment("안녕", [{ logprob: -0.2 }, { logprob: -0.4 }]).avgLogprob ?? 0) * 100), -30);
  assertEquals(tokenSegment("안녕", undefined), seg("안녕", null, null));
});
