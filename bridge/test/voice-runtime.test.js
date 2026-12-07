"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { formatForSpeech, buildInstantAck, parseWakeTranscript } = require("../voice-runtime");

test("parseWakeTranscript matches Hi Gemini across accents and extracts one-breath commands", () => {
  assert.deepEqual(parseWakeTranscript("Hi Gemini"), { matched: true, command: "", raw: "Hi Gemini" });
  assert.deepEqual(parseWakeTranscript("HI JEMMY"), { matched: true, command: "", raw: "HI JEMMY" });
  assert.deepEqual(parseWakeTranscript("嗨 JM"), { matched: true, command: "", raw: "嗨 JM" });
  assert.deepEqual(parseWakeTranscript("嗨 Gemini，帮我看看闲鱼"), { matched: true, command: "帮我看看闲鱼", raw: "嗨 Gemini，帮我看看闲鱼" });
  assert.deepEqual(parseWakeTranscript("海杰米奈，打开微信"), { matched: true, command: "打开微信", raw: "海杰米奈，打开微信" });
  assert.equal(parseWakeTranscript("Hey Gemini check my messages").matched, true);
  assert.equal(parseWakeTranscript("今天天气真不错").matched, false);
  assert.equal(parseWakeTranscript("你好请问这个还在吗").matched, false);
  assert.equal(parseWakeTranscript("Gemini is a model by Google").matched, false);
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
