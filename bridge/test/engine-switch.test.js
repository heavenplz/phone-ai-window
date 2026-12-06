const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs/promises");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

const project = path.resolve(__dirname, "..");
const host = "127.0.0.1";

async function listen(server) {
  server.listen(0, host);
  await once(server, "listening");
  return server.address().port;
}

async function waitFor(read, description) {
  const deadline = Date.now() + 5000;
  do {
    const value = await read();
    if (value) return value;
    await delay(20);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${description}`);
}

// Record the prompt privately in the fixture so the test can inspect exactly
// what each provider received, independently of what Feishu displays.
const fakeCli = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const name = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const stdin = fs.readFileSync(0, "utf8");
const prompt = name === "agy" ? JSON.parse(stdin).message.content : stdin;
fs.appendFileSync(path.join(__dirname, name + ".calls"), JSON.stringify(prompt) + "\\n");
const answer = "reply-from-" + name;
if (name === "codex") {
  fs.writeFileSync(args[args.indexOf("--output-last-message") + 1], answer);
} else if (name === "agy") {
  if (args[args.indexOf("--output-format") + 1] !== "stream-json") process.exit(2);
  if (args[args.indexOf("--input-format") + 1] !== "stream-json") process.exit(2);
  if (JSON.parse(stdin).event !== "user" || process.env.FEISHU_APP_SECRET) process.exit(2);
  console.log(JSON.stringify({event: "result", result: {status: "SUCCESS", response: answer}}));
} else {
  console.log(answer);
}
`;

test("Feishu switches engines per chat, restores each history and remembers the choice across restarts", async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "feishu-engine-switch-"));
  const replies = new Map();
  const feishu = http.createServer(async (req, res) => {
    let input = "";
    for await (const chunk of req) input += chunk;
    let response = { code: 0 };
    if (req.url === "/open-apis/auth/v3/tenant_access_token/internal") {
      response.tenant_access_token = "test-token";
    } else {
      const match = req.url.match(/^\/open-apis\/im\/v1\/messages\/([^/]+)\/reply$/);
      if (match) replies.set(match[1], JSON.parse(JSON.parse(input).content).text);
      else res.statusCode = 404;
    }
    res.end(JSON.stringify(response));
  });

  let child;
  async function stopBridge() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill();
    await exited;
  }
  t.after(async () => {
    await stopBridge();
    feishu.closeAllConnections();
    await new Promise(resolve => feishu.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  });

  for (const name of (await fs.readdir(project)).filter(name => name.endsWith(".js"))) {
    await fs.copyFile(path.join(project, name), path.join(directory, name));
  }
  await fs.symlink(path.join(project, "node_modules"), path.join(directory, "node_modules"));
  for (const name of ["codex", "agy", "claude"]) {
    await fs.writeFile(path.join(directory, name), fakeCli, { mode: 0o700 });
  }
  const feishuPort = await listen(feishu);
  const probe = http.createServer();
  const bridgePort = await listen(probe);
  await new Promise(resolve => probe.close(resolve));
  const bridgeUrl = `http://${host}:${bridgePort}`;
  async function startBridge() {
    child = spawn(process.execPath, ["server.js"], {
      cwd: directory,
      env: {
        HOME: directory, PATH: process.env.PATH, HOST: host, PORT: String(bridgePort),
        FEISHU_EVENT_MODE: "webhook", FEISHU_APP_ID: "fixture", FEISHU_APP_SECRET: "fixture",
        FEISHU_ALLOWED_OPEN_IDS: "allowed", FEISHU_OPEN_API_BASE: `http://${host}:${feishuPort}`,
        CODEX_WORKDIR: directory, CODEX_BIN: path.join(directory, "codex"),
        GEMINI_CLI_BIN: path.join(directory, "agy"), CLAUDE_CODE_BIN: path.join(directory, "claude")
      },
      stdio: ["ignore", "ignore", "pipe"]
    });
    let errors = "";
    child.stderr.on("data", chunk => { errors = (errors + chunk).slice(-2000); });
    await waitFor(async () => {
      if (child.exitCode !== null) throw new Error(`Bridge exited with code ${child.exitCode}: ${errors}`);
      return fetch(bridgeUrl + "/health").then(res => res.ok, () => false);
    }, "bridge startup");
  }

  let sequence = 0;
  async function send(chat, text, sender = "allowed") {
    const id = `message-${++sequence}`;
    const res = await fetch(bridgeUrl + "/webhook/event", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        header: { event_type: "im.message.receive_v1" },
        event: {
          sender: { sender_id: { open_id: sender } },
          message: { message_id: id, chat_id: chat, message_type: "text", content: JSON.stringify({ text }) }
        }
      })
    });
    assert.equal(res.status, 200);
    if (sender !== "allowed") return id;
    return waitFor(() => replies.get(id), `reply to "${text}"`);
  }
  async function latestPrompt(engine) {
    const calls = await fs.readFile(path.join(directory, engine + ".calls"), "utf8");
    return JSON.parse(calls.trim().split("\n").at(-1));
  }

  await startBridge();
  assert.equal(await send("alpha", "codex-only marker"), "reply-from-codex");
  assert.equal(await send("alpha", "/gemini-extra"), "reply-from-codex");
  assert.match(await send("alpha", "/gemini"), /Gemini/i);
  assert.equal(await send("alpha", "gemini-only marker"), "reply-from-agy");
  assert.doesNotMatch(await latestPrompt("agy"), /codex-only marker/);
  assert.equal(await send("beta", "unrelated chat"), "reply-from-codex");
  assert.doesNotMatch(await latestPrompt("codex"), /codex-only marker/);
  assert.equal(await send("alpha", "CC one-off"), "reply-from-claude");
  assert.equal(await send("alpha", "after CC"), "reply-from-agy");

  // A following command is also a queue barrier for the preceding chat turn.
  assert.match(await send("alpha", "/gemini"), /Gemini/i);
  await stopBridge();
  await startBridge();
  const unauthorized = await send("alpha", "/codex", "outsider");
  assert.equal(await send("alpha", "continue Gemini"), "reply-from-agy");
  assert.match(await latestPrompt("agy"), /gemini-only marker/);
  assert.ok(!replies.has(unauthorized));
  assert.match(await send("alpha", "/codex"), /Codex/i);
  assert.equal(await send("alpha", "continue Codex"), "reply-from-codex");
  const resumed = await latestPrompt("codex");
  assert.match(resumed, /codex-only marker/);
  assert.doesNotMatch(resumed, /gemini-only marker/);
});
