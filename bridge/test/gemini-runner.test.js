const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {
  DEFAULT_GEMINI_TIER_MODELS,
  formatGeminiModelLabel,
  classifyGeminiTaskTier,
  resolveGeminiRouting,
  runGeminiPrompt,
  createGeminiWorkerPool,
  parseGeminiUsageOutput
} = require("../gemini-runner");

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

test("createGeminiWorkerPool prewarms, reuses one agy process across turns, and resets cleanly", async (t) => {
  const options = await fakeCli(t, `
    const fs = require("node:fs");
    const rl = require("node:readline").createInterface({ input: process.stdin });
    fs.appendFileSync("spawns.log", process.pid + "\\n");
    let turn = 0;
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      turn += 1;
      console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "T" + turn + ":" + msg.message.content } }));
    });
  `);
  const pool = createGeminiWorkerPool({
    bin: options.bin,
    cwd: options.cwd,
    model: "gemini-4-hydrogen-medium",
    idleTtlMs: 30000,
    prewarmStandby: true
  });
  t.after(() => pool.disposeAll());

  assert.equal(pool.prewarm(), true);
  await new Promise((r) => setTimeout(r, 80));

  const r1 = await pool.runTurn({ sessionKey: "console:main", prompt: "FULL_1", warmPrompt: "WARM_1", timeoutMs: 5000 });
  assert.equal(r1.ok, true);
  assert.equal(r1.output, "T1:FULL_1");
  assert.equal(r1.reusedStandby, true);

  const r2 = await pool.runTurn({ sessionKey: "console:main", prompt: "FULL_2", warmPrompt: "WARM_2", timeoutMs: 5000 });
  assert.equal(r2.ok, true);
  assert.equal(r2.output, "T2:WARM_2");
  assert.equal(r2.reusedSession, true);

  const spawns = (await fs.readFile(path.join(options.cwd, "spawns.log"), "utf8")).trim().split(/\r?\n/);
  assert.equal(spawns.length, 1);

  pool.resetSession("console:main");
  const r3 = await pool.runTurn({ sessionKey: "console:main", prompt: "FULL_3", warmPrompt: "WARM_3", timeoutMs: 5000 });
  assert.equal(r3.ok, true);
  assert.equal(r3.output, "T1:FULL_3");

  // Switching model mid-session spawns a new worker with the requested model and sends full prompt (preserving history)
  const r4 = await pool.runTurn({ sessionKey: "console:main", model: "gemini-4-neon-xhigh", prompt: "FULL_HIGH", warmPrompt: "WARM_HIGH", timeoutMs: 5000 });
  assert.equal(r4.ok, true);
  assert.equal(r4.output, "T1:FULL_HIGH");
  assert.equal(r4.reusedSession, false);
});

test("classifyGeminiTaskTier & resolveGeminiRouting route by complexity, images, overrides, and continuation", () => {
  assert.equal(formatGeminiModelLabel("gemini-helium-high"), "Helium 高");
  assert.equal(formatGeminiModelLabel("gemini-4-neon-high"), "Neon 高");
  assert.equal(formatGeminiModelLabel("gemini-4-carbon-high"), "Carbon 高");
  assert.equal(formatGeminiModelLabel("gemini-pro-orchestrator-neon"), "协同(Neon)");

  // Lightweight everyday commands -> low (Helium High)
  for (const text of ["查一下明天厦门的天气", "回复闲鱼", "海海高速是从哪里到哪", "开始播放一点二五速度", "把地址发给老婆"]) {
    const r = resolveGeminiRouting({ tier: "auto", text });
    assert.equal(r.resolvedTier, "low", `expected low for: ${text}`);
    assert.equal(r.model, DEFAULT_GEMINI_TIER_MODELS.low);
    assert.equal(r.modelLabel, "Helium 高");
  }

  // Medium analytical / comparison / coding / images -> mid (Neon High)
  for (const text of [
    "对比一下 Neon 和 Carbon 还有新出的 Helium",
    "把厦门前三十景点排个序",
    "帮我找淘宝和拼多多好评多的沙茶酱",
    "帮我改代码加上智能调度",
    "对比一下高档和低档的区别"
  ]) {
    const r = resolveGeminiRouting({ tier: "auto", text });
    assert.equal(r.resolvedTier, "mid", `expected mid for: ${text}`);
    assert.equal(r.model, DEFAULT_GEMINI_TIER_MODELS.mid);
    assert.equal(r.modelLabel, "Neon 高");
  }

  // Images -> at least mid
  const imgRoute = resolveGeminiRouting({ tier: "auto", text: "", images: [{ path: "/tmp/a.png" }] });
  assert.equal(imgRoute.resolvedTier, "mid");
  assert.equal(imgRoute.reason, "图文分析");

  // Heavy deep reasoning -> high (Carbon High)
  for (const text of [
    "深度分析一下我的期权策略和资产配置底层风险结构",
    "彻底重构一下系统架构并排查死锁根因",
    "请帮我做一次完整的安全审计和代码审查"
  ]) {
    const r = resolveGeminiRouting({ tier: "auto", text });
    assert.equal(r.resolvedTier, "high", `expected high for: ${text}`);
    assert.equal(r.model, DEFAULT_GEMINI_TIER_MODELS.high);
    assert.equal(r.modelLabel, "Carbon 高");
  }

  // Short continuation inherits previousTier
  const contMid = resolveGeminiRouting({ tier: "auto", text: "1", previousTier: "mid" });
  assert.equal(contMid.resolvedTier, "mid");
  assert.equal(contMid.reason, "承接上轮");
  const contHigh = resolveGeminiRouting({ tier: "auto", text: "继续吧", previousTier: "high" });
  assert.equal(contHigh.resolvedTier, "high");

  // Explicit overrides
  assert.equal(classifyGeminiTaskTier({ text: "用高档帮我查一下" }).tier, "high");
  assert.equal(classifyGeminiTaskTier({ text: "用低档帮我总结一下" }).tier, "low");
  assert.equal(classifyGeminiTaskTier({ text: "切中档处理" }).tier, "mid");

  // Manual tier bypasses classifier
  const manual = resolveGeminiRouting({ tier: "low", text: "彻底重构一下系统架构" });
  assert.equal(manual.isAuto, false);
  assert.equal(manual.resolvedTier, "low");
  assert.equal(manual.model, DEFAULT_GEMINI_TIER_MODELS.low);
});

test("createGeminiWorkerPool keeps multi-model hot standbys for zero-cold-start switching", async (t) => {
  const options = await fakeCli(t, `
    const fs = require("node:fs");
    const rl = require("node:readline").createInterface({ input: process.stdin });
    const mIdx = process.argv.indexOf("--model");
    const mdl = mIdx !== -1 ? process.argv[mIdx + 1] : "default";
    fs.appendFileSync("spawns.log", mdl + "\\n");
    let turn = 0;
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      turn += 1;
      console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: mdl + "#" + turn + ":" + msg.message.content } }));
    });
  `);
  const pool = createGeminiWorkerPool({
    bin: options.bin,
    cwd: options.cwd,
    model: "gemini-helium-high",
    prewarmModels: ["gemini-helium-high", "gemini-4-neon-high"],
    idleTtlMs: 30000,
    prewarmStandby: true
  });
  t.after(() => pool.disposeAll());

  assert.equal(pool.prewarm(), true);
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(pool.getStats().standbyModels.sort(), ["gemini-4-neon-high", "gemini-helium-high"]);

  // Turn 1: Helium grabs prewarmed standby
  const r1 = await pool.runTurn({ sessionKey: "console:main", model: "gemini-helium-high", prompt: "FULL_1", warmPrompt: "WARM_1", timeoutMs: 5000 });
  assert.equal(r1.ok, true);
  assert.equal(r1.reusedStandby, true);
  assert.equal(r1.output, "gemini-helium-high#1:FULL_1");

  // Turn 2: Switch to Neon grabs prewarmed Neon standby (0 cold start) and receives full history prompt
  const r2 = await pool.runTurn({ sessionKey: "console:main", model: "gemini-4-neon-high", prompt: "FULL_2", warmPrompt: "WARM_2", timeoutMs: 5000 });
  assert.equal(r2.ok, true);
  assert.equal(r2.reusedStandby, true);
  assert.equal(r2.reusedSession, false);
  assert.equal(r2.output, "gemini-4-neon-high#1:FULL_2");

  // Wait for background replenishment of Helium standby
  await new Promise((r) => setTimeout(r, 800));
  assert.ok(pool.getStats().standbyModels.includes("gemini-helium-high"));

  // Turn 3: Switch back to Helium grabs replenished standby (0 cold start) and receives full prompt (no stale context)
  const r3 = await pool.runTurn({ sessionKey: "console:main", model: "gemini-helium-high", prompt: "FULL_3", warmPrompt: "WARM_3", timeoutMs: 5000 });
  assert.equal(r3.ok, true);
  assert.equal(r3.reusedStandby, true);
  assert.equal(r3.output, "gemini-helium-high#1:FULL_3");
});
