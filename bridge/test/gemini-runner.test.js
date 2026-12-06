const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { runGeminiPrompt, parseGeminiUsageOutput } = require("../gemini-runner");

async function fakeCli(t, body) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "feishu-agy-test-"));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const bin = path.join(cwd, "agy");
  await fs.writeFile(bin, "#!" + process.execPath + "\n" + body, { mode: 0o700 });
  return { cwd, bin, timeoutMs: 5000 };
}

test("the bridge sends an isolated stdin prompt and returns only the successful result", async (t) => {
  const prompt = '测试换行\n/gemini \"quoted\"';
  const options = await fakeCli(t, `
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", chunk => { data += chunk; });
    process.stdin.on("end", () => {
      require("node:fs").writeFileSync("invocation", JSON.stringify({
        stdin: JSON.parse(data), args: process.argv.slice(2), proxy: process.env.HTTPS_PROXY,
        hasHome: !!process.env.HOME, containsSecret: !!process.env.FEISHU_RUNNER_TEST_SECRET
      }));
      console.error("diagnostic");
      console.log(JSON.stringify({ event: "step_update", step_update: { text: "internal" } }));
      console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "回答\\n" } }));
    });
  `);
  process.env.FEISHU_RUNNER_TEST_SECRET = "synthetic-test-value";
  t.after(() => { delete process.env.FEISHU_RUNNER_TEST_SECRET; });
  const result = await runGeminiPrompt(prompt, { ...options, httpsProxy: "http://localhost:7897", model: "example" });
  assert.deepEqual(result, { ok: true, output: "回答" });
  const invocation = JSON.parse(await fs.readFile(path.join(options.cwd, "invocation"), "utf8"));
  assert.deepEqual(invocation.stdin, { event: "user", message: { content: prompt } });
  assert.deepEqual(invocation.args, ["--disable-slash-commands", "--input-format", "stream-json",
    "--output-format", "stream-json", "--print-timeout", "5000ms", "--model", "example"]);
  assert.equal(invocation.proxy, "http://localhost:7897");
  assert.equal(invocation.hasHome, true);
  assert.equal(invocation.containsSecret, false);
});

test("failed turns and unexpected protocol output cannot surface partial answers or diagnostics", async (t) => {
  for (const [body, expected] of [
    ['console.log(JSON.stringify({event:"result",result:{status:"ERROR",response:"private",error:"quota exceeded: private"}}));', /额度/],
    ['console.error("private"); console.log("private");', /未返回完整答复/],
    ['console.log(JSON.stringify({event:"result",result:{status:"SUCCESS",response:"private"}})); process.exitCode = 1;', /退出码 1/]
  ]) {
    const result = await runGeminiPrompt("hello", await fakeCli(t, body));
    assert.equal(result.ok, false);
    assert.match(result.output, expected);
    assert.doesNotMatch(result.output, /private/);
  }
});

test("a stalled CLI times out and a missing CLI returns a short diagnostic", async (t) => {
  const options = await fakeCli(t, 'setInterval(() => {}, 10000);');
  const timeout = await runGeminiPrompt("hello", { ...options, timeoutMs: 150 });
  assert.equal(timeout.ok, false);
  assert.match(timeout.output, /超时/);
  const missing = await runGeminiPrompt("hello", { ...options, bin: path.join(options.cwd, "missing") });
  assert.equal(missing.ok, false);
  assert.match(missing.output, /无法启动/);
});

test("timeoutMs=0 disables timeout and passes --print-timeout 0s", async (t) => {
  const options = await fakeCli(t, `
    process.stdin.resume();
    process.stdin.on("end", () => {
      require("node:fs").writeFileSync("args.json", JSON.stringify(process.argv.slice(2)));
      setTimeout(() => {
        console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "无超时成功" } }));
      }, 120);
    });
  `);
  const result = await runGeminiPrompt("hello", { ...options, timeoutMs: 0 });
  assert.deepEqual(result, { ok: true, output: "无超时成功" });
  const args = JSON.parse(await fs.readFile(path.join(options.cwd, "args.json"), "utf8"));
  assert.deepEqual(args, ["--disable-slash-commands", "--input-format", "stream-json",
    "--output-format", "stream-json", "--print-timeout", "0s"]);
});

test("parseGeminiUsageOutput extracts 5-hour and weekly remaining quota", () => {
  const sample = [
    "Gemini Models\tWeekly Limit Remaining\t89%\t2026-12-13T02:47:06Z",
    "Gemini Models\tFive Hour Limit Remaining\t83%\t2026-12-06T12:47:06Z",
    "Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z"
  ].join("\n");
  const parsed = parseGeminiUsageOutput(sample);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.fiveHourRemaining, 83);
  assert.equal(parsed.fiveHourResetAt, "2026-12-06T12:47:06Z");
  assert.equal(parsed.weeklyRemaining, 89);
  assert.equal(parsed.weeklyResetAt, "2026-12-13T02:47:06Z");
});
