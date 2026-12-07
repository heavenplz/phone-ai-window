"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { formatForSpeech, buildInstantAck, parseWakeTranscript, scoreVoiceprint } = require("../voice-runtime");

test("scoreVoiceprint distinguishes owner embeddings from stranger embeddings", () => {
  const samples = [
    { embedding: [0.9, 0.4, 0.1, 0.1] },
    { embedding: [0.88, 0.45, 0.12, 0.08] }
  ];
  const owner = scoreVoiceprint([0.89, 0.42, 0.11, 0.09], samples);
  const stranger = scoreVoiceprint([0.1, 0.2, 0.9, 0.4], samples);
  assert.ok(owner.score > 0.95);
  assert.ok(stranger.score < 0.45);
});

test("parseWakeTranscript matches 大白大白 and extracts one-breath commands without false positives", () => {
  assert.deepEqual(parseWakeTranscript("大白大白"), { matched: true, command: "", raw: "大白大白" });
  assert.deepEqual(parseWakeTranscript("大白大白，帮我看看闲鱼"), { matched: true, command: "帮我看看闲鱼", raw: "大白大白，帮我看看闲鱼" });
  assert.deepEqual(parseWakeTranscript("大白，打开微信"), { matched: true, command: "打开微信", raw: "大白，打开微信" });
  assert.equal(parseWakeTranscript("大白菜多少钱一斤").matched, false);
  assert.equal(parseWakeTranscript("今天天气真不错").matched, false);
  assert.equal(parseWakeTranscript("你好请问这个还在吗").matched, false);
});

test("formatForSpeech strips markdown, links, code blocks and detects follow-up questions", () => {
  const raw = [
    "### 已帮你检查完闲鱼",
    "- 详情见 [notes.md](file:///Users/quanquan/notes.md) 和 https://example.com/abc",
    "```bash\nadb devices\n```",
    "有 2 位买家询价我都按规则回复了，还有 1 位砍价太低，要不要帮你回绝？"
  ].join("\n");

  const res = formatForSpeech(raw);
  assert.ok(!res.spokenText.includes("https://"));
  assert.ok(!res.spokenText.includes("file://"));
  assert.ok(!res.spokenText.includes("adb devices"));
  assert.ok(res.spokenText.includes("已帮你检查完闲鱼"));
  assert.equal(res.expectFollowUp, true);
});

test("formatForSpeech truncates long outputs cleanly at sentence boundaries", () => {
  const longText = "第一句话已经完成了任务。".repeat(25);
  const res = formatForSpeech(longText, { maxChars: 60 });
  assert.ok(res.spokenText.length <= 75);
  assert.ok(res.spokenText.endsWith("详细内容看屏幕。"));
  assert.equal(res.expectFollowUp, false);
});

test("buildInstantAck picks natural short spoken acknowledgements", () => {
  assert.match(buildInstantAck("帮我看看闲鱼消息"), /闲鱼/);
  assert.match(buildInstantAck("停一下", { isStop: true }), /停/);
  assert.match(buildInstantAck("打开黑屏", { isScreen: "blackscreen_on" }), /黑屏/);
  assert.match(buildInstantAck("今天天气怎么样"), /收到/);
});
