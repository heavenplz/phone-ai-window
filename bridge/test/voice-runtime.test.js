"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { formatForSpeech, buildInstantAck, parseWakeTranscript, isOtherAssistantAddress, scoreVoiceprint } = require("../voice-runtime");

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
  assert.deepEqual(parseWakeTranscript("大杯大白"), { matched: true, command: "", raw: "大杯大白" });
  assert.deepEqual(parseWakeTranscript("大杯大杯"), { matched: true, command: "", raw: "大杯大杯" });
  assert.deepEqual(parseWakeTranscript("大来大来"), { matched: true, command: "", raw: "大来大来" });
  assert.deepEqual(parseWakeTranscript("大别大白"), { matched: true, command: "", raw: "大别大白" });
  assert.deepEqual(parseWakeTranscript("打啤搭饼"), { matched: true, command: "", raw: "打啤搭饼" });
  assert.deepEqual(parseWakeTranscript("打拜了拜"), { matched: true, command: "", raw: "打拜了拜" });
  assert.deepEqual(parseWakeTranscript("白大白"), { matched: true, command: "", raw: "白大白" });
  assert.deepEqual(parseWakeTranscript("大白大白，帮我看看闲鱼"), { matched: true, command: "帮我看看闲鱼", raw: "大白大白，帮我看看闲鱼" });
  assert.deepEqual(parseWakeTranscript("大白，打开微信"), { matched: true, command: "打开微信", raw: "大白，打开微信" });
  assert.equal(parseWakeTranscript("大白菜多少钱一斤").matched, false);
  assert.equal(parseWakeTranscript("今天天气真不错").matched, false);
  assert.equal(parseWakeTranscript("你好请问这个还在吗").matched, false);
});

test("formatForSpeech keeps key details and drops intermediate progress lines", () => {
  const xianyuRaw = [
    "已回复 **`闲鱼 4`** 的 **`x***5`**，正在巡检其余闲鱼分身，稍候片刻。",
    "正在检查剩余分身并打开 **`闲鱼 3`** 的未读会话，稍等片刻。",
    "手机已重新解锁，正在巡检 **`闲鱼` / `闲鱼 2`**，马上查看未读消息。",
    "已巡检全部 **6 个闲鱼分身**，完成 ==2 条== 买家回复并核验发出成功，已恢复默认 **豆包输入法**：",
    "- **已回复**：1. 闲鱼 4 买家问焦老师，已回复298一个月；2. 闲鱼 3 已回复139一个月。"
  ].join("\n");
  const r1 = formatForSpeech(xianyuRaw);
  assert.ok(!r1.spokenText.includes("稍候片刻"));
  assert.ok(!r1.spokenText.includes("正在检查"));
  assert.ok(!r1.spokenText.includes("豆包输入法"));
  assert.ok(!r1.spokenText.includes("=="));
  assert.ok(r1.spokenText.includes("已巡检全部 6 个闲鱼分身"));
  assert.ok(r1.spokenText.includes("298一个月"));
  assert.ok(r1.spokenText.includes("139一个月"));
  assert.ok(r1.spokenText.length <= 425);

  const meituanRaw = [
    "正在打开 **美团外卖** 查看附近水饺与常点店铺，请稍候。",
    "已在 **美团外卖**（当前定位：**壹品蓝天**，历史订单无水饺记录）为您筛选出附近热门水饺店：",
    "1. ==喜家德虾仁水饺== — 4.7 分",
    "2. **添福来·海味饺子** — 4.5 分",
    "请确认 **选哪家店 + 什么馅/份数**，以及收货地址是否仍为 **壹品蓝天**，我马上帮您领券加购。"
  ].join("\n");
  const r2 = formatForSpeech(meituanRaw);
  assert.ok(!r2.spokenText.includes("请稍候"));
  assert.ok(!r2.spokenText.includes("=="));
  assert.ok(r2.spokenText.includes("筛选出附近热门水饺店"));
  assert.ok(r2.spokenText.includes("喜家德虾仁水饺"));
  assert.ok(r2.spokenText.includes("添福来"));
  assert.equal(r2.expectFollowUp, true);
  assert.ok(r2.spokenText.length <= 425);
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
  assert.ok(res.spokenText.length <= 64);
  assert.equal(res.expectFollowUp, false);
});

test("buildInstantAck picks natural short spoken acknowledgements", () => {
  assert.match(buildInstantAck("帮我看看闲鱼消息"), /闲鱼/);
  assert.match(buildInstantAck("停一下", { isStop: true }), /停/);
  assert.match(buildInstantAck("打开黑屏", { isScreen: "blackscreen_on" }), /黑屏/);
  assert.match(buildInstantAck("今天天气怎么样"), /收到/);
});

test("parseWakeTranscript supports barge-in embedded wake word and ignores other assistant address", () => {
  assert.deepEqual(parseWakeTranscript("确认收货后大白大白", { bargeIn: true }), {
    matched: true,
    command: "",
    raw: "确认收货后大白大白"
  });
  assert.deepEqual(parseWakeTranscript("明天开始大白大白停一下", { bargeIn: true }), {
    matched: true,
    command: "停一下",
    raw: "明天开始大白大白停一下"
  });
  assert.equal(parseWakeTranscript("小白小白", { bargeIn: true }).matched, false);
  assert.equal(isOtherAssistantAddress("小白小白", "大白大白"), true);
  assert.equal(isOtherAssistantAddress("小白", "大白大白"), true);
  assert.equal(isOtherAssistantAddress("帮我回复闲鱼", "大白大白"), false);
  assert.equal(isOtherAssistantAddress("小白小白", "小白小白"), false);
  assert.equal(isOtherAssistantAddress("大白大白", "小白小白"), true);
  assert.equal(isOtherAssistantAddress("大白", "小白小白"), true);

  assert.deepEqual(parseWakeTranscript("小白小白，帮我回复闲鱼", { wakeWord: "小白小白" }), {
    matched: true,
    command: "帮我回复闲鱼",
    raw: "小白小白，帮我回复闲鱼"
  });
  assert.deepEqual(parseWakeTranscript("播报中插一句小白小白停一下", { bargeIn: true, wakeWord: "小白小白" }), {
    matched: true,
    command: "停一下",
    raw: "播报中插一句小白小白停一下"
  });
  assert.equal(parseWakeTranscript("大白大白", { bargeIn: true, wakeWord: "小白小白" }).matched, false);
  assert.equal(parseWakeTranscript("买一把小白菜", { wakeWord: "小白小白" }).matched, false);
});
