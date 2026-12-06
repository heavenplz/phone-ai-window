const assert = require("node:assert/strict");
const test = require("node:test");
const { trimHistoryForPrompt, codexExecutionResult } = require("../bridge-runtime");
const event = (value) => JSON.stringify(value);

for (const budget of [0, 16, 32, 33, 100, 8000]) {
  test(`a single oversized history message respects the ${budget} character budget`, () => {
    const history = trimHistoryForPrompt([{ role: "assistant", text: "a".repeat(1_122_076), images: [{}] }], budget);
    const cost = history.reduce((n, item) => n + item.text.length + 32 + (item.images?.length ? "\n[包含图片]".length : 0), 0);
    assert.ok(cost <= budget);
  });
}

test("legacy failure transcripts and new failed replies do not reenter the prompt", () => {
  const input = [
    { role: "user", text: "你好" },
    { role: "assistant", text: "Codex 执行失败：\n" + "x".repeat(1_122_076) },
    { role: "assistant", text: "本机桥接服务出错：spawn ENOENT" },
    { role: "assistant", text: "a new concise error", ok: false },
    { role: "assistant", text: "正常回复", ok: true }
  ];
  assert.deepEqual(trimHistoryForPrompt(input).map((x) => x.text), ["你好", "正常回复"]);
  assert.equal(input[1].text.length > 1_000_000, true, "stored history is not mutated");
});

test("multiple large messages stay within the total budget in chronological order", () => {
  const input = Array.from({ length: 12 }, (_, i) => ({ role: "user", text: `${i}:` + "x".repeat(10000) }));
  const output = trimHistoryForPrompt(input, 8000);
  assert.ok(output.reduce((n, x) => n + x.text.length + 32, 0) <= 8000);
  assert.equal(output.at(-1).text.startsWith("11:"), true);
  assert.equal(output[0].text.startsWith("10:"), true);
});

test("a successful final answer takes precedence over diagnostic output", () => {
  assert.deepEqual(codexExecutionResult({ code: 0, stderr: "warning", stdout: "" }, "回答"), { ok: true, output: "回答" });
});

test("JSON agent messages recover the answer when the last-message file is empty", () => {
  assert.deepEqual(codexExecutionResult({ code: 0, stdout: event({ type: "item.completed", item: { type: "agent_message", text: "成功" } }) }), { ok: true, output: "成功" });
});

test("turn.failed exposes the real error without echoing prior prompt transcripts", () => {
  const reason = "Input exceeds the maximum length of 1048576 characters.";
  const stdout = ["user prompt:" + "x".repeat(1_122_076), event({ type: "error", message: "retrying" }), event({ type: "turn.failed", error: { message: reason } })].join("\n");
  assert.deepEqual(codexExecutionResult({ code: 1, stdout, stderr: "CLI banner" }), { ok: false, output: reason });
});

test("a failed turn remains a failure even when its process exits zero", () => {
  const stdout = [event({ type: "item.completed", item: { type: "agent_message", text: "partial" } }), event({ type: "turn.failed", error: { message: "unavailable" } })].join("\n");
  assert.deepEqual(codexExecutionResult({ code: 0, stdout }), { ok: false, output: "unavailable" });
});

test("empty successful exits and timeouts are not mistaken for completed answers", () => {
  assert.equal(codexExecutionResult({ code: 0, stdout: "banner" }).ok, false);
  assert.deepEqual(codexExecutionResult({ code: null, timedOut: true }, "partial"), { ok: false, output: "Codex 执行超时，已取消。" });
});

test("stderr errors are extracted and capped without returning an echoed prompt", () => {
  const result = codexExecutionResult({ code: 1, stdout: "private user prompt", stderr: "header\nError: " + "x".repeat(5000) });
  assert.equal(result.output.length, 1600);
  assert.ok(!result.output.includes("private user prompt"));
});
