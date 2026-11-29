// Plain-Node check of the pure logic: node --experimental-strip-types timeline_check.mjs
import assert from "node:assert/strict";
import {
  AI_LABEL,
  ASSET_FILES,
  BUBBLE,
  bubbleTextFor,
  buildRenderRequest,
  lineBefore,
  pickWindows,
  toClips,
  totalDuration,
} from "./timeline.ts";

// 12 teacher utterances of 8s each (96s), one without a recording, one with a blank text.
const rows = Array.from({ length: 12 }, (_, i) => ({
  id: i + 1,
  text: `설명 ${i + 1}`,
  start_sec: i * 10,
  end_sec: i * 10 + 8,
  audio_path: `u/l/${i * 10}.m4a`,
}));
rows[3].audio_path = null; // no recording
rows[5].text = "   "; // blank
const clips = toClips(rows);
assert.equal(clips.length, 10);
// 8 s chunks cut at a pause: the 1 s quiet tail is dropped
assert.ok(clips.every((c) => c.durationSec === 7 && c.trimStartSec === 0));

// missing end_sec falls back to a length estimate
const est = toClips([{ id: 99, text: "가".repeat(40), start_sec: 0, end_sec: null, audio_path: "p" }]);
assert.equal(est[0].durationSec, 10);

// speech offsets win: 2.0~6.5 s of speech in a 9 s file → play 1.75~6.85 s
const timed = toClips([{ id: 1, text: "가", start_sec: 0, end_sec: 9, audio_path: "p", speech_start_ms: 2000, speech_end_ms: 6500 }]);
assert.equal(timed[0].trimStartSec, 1.75);
assert.equal(timed[0].durationSec, 5.1);
// a 25 s chunk was cut by the cap, not a pause: keep it whole
assert.equal(toClips([{ id: 1, text: "가", start_sec: 0, end_sec: 25, audio_path: "p" }])[0].durationSec, 25);

// windows land within target ± 5
const windows = pickWindows(clips, 45, []);
assert.ok(windows.length >= 1 && windows.length <= 3);
for (const w of windows) assert.ok(Math.abs(w.totalSec - 45) <= 5, `window ${w.totalSec}`);

// a solved question right after clip index 7 (start 80s) pulls the choice toward it
const biased = pickWindows(clips, 45, [90]);
assert.ok(biased[0].to >= 7 && biased[0].from <= 3, `expected window around the solved explanation, got ${biased[0].from}-${biased[0].to}`);

// too little audio → no highlight
assert.deepEqual(pickWindows(clips.slice(0, 1), 45, []), []);

// a short lesson still yields one window when it has at least 15s
const short = pickWindows(clips.slice(0, 3), 45, []);
assert.equal(short.length, 1);
assert.equal(short[0].totalSec, 21);

// render script: back-to-back audio and subtitles, AI label, student image
const req = buildRenderRequest({
  clips: [
    { text: "가", durationSec: 5, audioUrl: "https://a/1" },
    { text: "나", durationSec: 7.5, trimStartSec: 1.2, audioUrl: "https://a/2" },
  ],
  assetsBaseUrl: "https://x/storage/v1/object/public/shorts-assets",
  student: "kkanjogi",
  subjectName: "생명과학",
  webhookUrl: "https://x/functions/v1/creatomate-webhook?token=t",
  metadata: "sf-1",
});
assert.equal(req.source.duration, 12.5);
assert.equal(req.metadata, "sf-1");
const audios = req.source.elements.filter((e) => e.type === "audio");
assert.deepEqual(audios.map((a) => a.time), [0, 5]);
assert.deepEqual(audios.map((a) => a.duration), [5, 7.5]);
assert.deepEqual(audios.map((a) => [a.trim_start, a.trim_duration]), [[0, 5], [1.2, 7.5]]);
assert.ok(audios.every((a) => a.audio_fade_in > 0 && a.audio_fade_out > 0));
const texts = req.source.elements.filter((e) => e.type === "text");
assert.ok(texts.some((t) => t.text === AI_LABEL), "AI label missing");
assert.ok(req.source.elements.some((e) => e.source?.endsWith(ASSET_FILES.student("kkanjogi"))));
const bg = req.source.elements.filter((e) => e.type === "image" && e.source?.endsWith(ASSET_FILES.background));
assert.equal(bg.length, 1, "exactly one background image");
assert.equal(bg[0].width, "100%");
assert.equal(bg[0].height, "100%");
assert.equal(totalDuration([{ durationSec: 0.1 }, { durationSec: 0.2 }]), 0.3);

// student lines: the bubble shows the latest question before each teacher clip
const students = [{ id: 2, text: "q1" }, { id: 7, text: "q2" }];
assert.equal(lineBefore({ id: 1 }, students), null);
assert.equal(lineBefore({ id: 3 }, students).text, "q1");
assert.equal(lineBefore({ id: 9 }, students).text, "q2");
assert.equal(bubbleTextFor("  짧은   질문 "), "짧은 질문");
const long = bubbleTextFor("가나다 ".repeat(40));
assert.ok(long.length <= 71 && long.endsWith("…"), `bubble too long: ${long.length}`);

// the same question spans consecutive clips; a new question starts a new bubble
const withBubbles = buildRenderRequest({
  clips: [
    { text: "a", durationSec: 5, audioUrl: "u1", bubble: "q1" },
    { text: "b", durationSec: 6, audioUrl: "u2", bubble: "q1" },
    { text: "c", durationSec: 4, audioUrl: "u3", bubble: "q2" },
    { text: "d", durationSec: 3, audioUrl: "u4", bubble: null },
  ],
  assetsBaseUrl: "https://x/p",
  student: "dapdapi",
  subjectName: "수학",
  webhookUrl: "w",
  metadata: "m",
});
const bubbleEls = withBubbles.source.elements.filter((e) => e.type === "text" && e.x === BUBBLE.x);
assert.deepEqual(bubbleEls.map((b) => [b.text, b.time, b.duration]), [["q1", 0, 11], ["q2", 11, 4]]);

console.log("timeline: ok");
