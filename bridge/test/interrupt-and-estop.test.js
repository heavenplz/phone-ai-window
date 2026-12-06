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
const { parseInterruptCommand } = require("../server");
const {
  parseKeyDownEvent,
  createBurstDetector,
  parseAdbDevices,
  parseMdnsEndpoints,
  pickAdbSerial,
  isAdbIme,
  pickPreferredUserIme
} = require("../phone-estop");

async function listen(server) {
  server.listen(0, host);
  await once(server, "listening");
  return server.address().port;
}

async function waitFor(read, description, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  do {
    const value = await read();
    if (value) return value;
    await delay(20);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${description}`);
}

test("parseInterruptCommand recognizes stop, pause, redirect and leaves normal commands alone", () => {
  assert.deepEqual(parseInterruptCommand("停"), { type: "stop", mode: "stop", all: false, nextText: "" });
  assert.deepEqual(parseInterruptCommand("停！"), { type: "stop", mode: "stop", all: false, nextText: "" });
  assert.deepEqual(parseInterruptCommand("别点了"), { type: "stop", mode: "stop", all: false, nextText: "" });
  assert.deepEqual(parseInterruptCommand("/stop"), { type: "stop", mode: "stop", all: false, nextText: "" });
  assert.deepEqual(parseInterruptCommand("暂停"), { type: "stop", mode: "pause", all: false, nextText: "" });
  assert.deepEqual(parseInterruptCommand("停一下"), { type: "stop", mode: "pause", all: false, nextText: "" });
  assert.deepEqual(parseInterruptCommand("/stop all"), { type: "stop", mode: "stop", all: true, nextText: "" });
  assert.deepEqual(parseInterruptCommand("停 换一家评分高的店"), {
    type: "stop",
    mode: "stop",
    all: false,
    nextText: "换一家评分高的店"
  });
  assert.deepEqual(parseInterruptCommand("暂停，不要微辣"), {
    type: "stop",
    mode: "pause",
    all: false,
    nextText: "不要微辣"
  });
  assert.equal(parseInterruptCommand("停止工作模式"), null);
  assert.equal(parseInterruptCommand("停电了怎么办"), null);
  assert.equal(parseInterruptCommand("暂停一下音乐"), null);
});

test("phone-estop parses hardware key bursts and prefers wireless ADB device", () => {
  assert.equal(parseKeyDownEvent("/dev/input/event4: EV_KEY       KEY_VOLUMEDOWN       DOWN"), "KEY_VOLUMEDOWN");
  assert.equal(parseKeyDownEvent("/dev/input/event4: EV_KEY       KEY_VOLUMEDOWN       UP"), null);
  assert.equal(parseKeyDownEvent("/dev/input/event3: EV_KEY       KEY_POWER            DOWN"), null);

  const detect = createBurstDetector({ threshold: 3, windowMs: 1000 });
  assert.equal(detect("KEY_VOLUMEDOWN", 100), null);
  assert.equal(detect("KEY_VOLUMEDOWN", 500), null);
  assert.equal(detect("KEY_VOLUMEDOWN", 1600), null);
  assert.equal(detect("KEY_VOLUMEDOWN", 1900), null);
  const hit = detect("KEY_VOLUMEDOWN", 2200);
  assert.equal(hit.key, "KEY_VOLUMEDOWN");
  assert.equal(hit.count, 3);

  const devices = parseAdbDevices("List of devices attached\nTESTSERIAL1\tdevice\n192.168.2.53:5555\tdevice\n");
  assert.deepEqual(devices, ["TESTSERIAL1", "192.168.2.53:5555"]);
  assert.equal(pickAdbSerial(devices), "192.168.2.53:5555");
  assert.equal(pickAdbSerial(devices, "TESTSERIAL1"), "TESTSERIAL1");

  const mdns = parseMdnsEndpoints([
    "List of discovered mdns services",
    "adb-TESTSERIAL1\t_adb._tcp\t192.168.2.53:5555",
    "adb-TESTSERIAL1-abc\t_adb-tls-connect._tcp\t192.168.2.53:41235"
  ].join("\n"));
  assert.deepEqual(mdns, [
    { service: "_adb-tls-connect._tcp", address: "192.168.2.53:41235" },
    { service: "_adb._tcp", address: "192.168.2.53:5555" }
  ]);

  assert.equal(isAdbIme("com.android.adbkeyboard/.AdbIME"), true);
  assert.equal(isAdbIme("com.github.uiautomator/.AdbKeyboard"), true);
  assert.equal(isAdbIme("com.tencent.wetype/.plugin.hld.WxHldService"), false);
  // Prefers WeChat IME (wetype) when available
  assert.equal(
    pickPreferredUserIme(
      ["com.android.inputmethod.latin/.LatinIME", "com.tencent.wetype/.plugin.hld.WxHldService", "com.android.adbkeyboard/.AdbIME"],
      { previousIme: "com.bytedance.android.doubaoime/.ImeService" }
    ),
    "com.tencent.wetype/.plugin.hld.WxHldService"
  );
  // Falls back to previous IME when wetype is not installed
  assert.equal(
    pickPreferredUserIme(
      ["com.android.inputmethod.latin/.LatinIME", "com.bytedance.android.doubaoime/.ImeService", "com.android.adbkeyboard/.AdbIME"],
      { previousIme: "com.bytedance.android.doubaoime/.ImeService" }
    ),
    "com.bytedance.android.doubaoime/.ImeService"
  );
});

const fakeCli = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const name = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const stdin = fs.readFileSync(0, "utf8");
const prompt = name === "agy" ? JSON.parse(stdin).message.content : stdin;
fs.appendFileSync(path.join(__dirname, name + ".calls"), JSON.stringify(prompt) + "\\n");

const latestUserLine = prompt.split("用户消息：").at(-1) || "";
if (latestUserLine.includes("SLOW_TASK")) {
  fs.writeFileSync(path.join(__dirname, "started.flag"), name + ":" + process.pid);
  setInterval(() => {}, 10000);
  return;
}

const answer = "ok-from-" + name;
if (name === "codex") {
  fs.writeFileSync(args[args.indexOf("--output-last-message") + 1], answer);
} else if (name === "agy") {
  console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: answer } }));
} else {
  console.log(answer);
}
`;

const fakeAdb = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "devices") {
  console.log("List of devices attached");
  console.log("192.168.2.53:5555\\tdevice");
  process.exit(0);
}
if (args[0] === "mdns" && args[1] === "services") {
  console.log("List of discovered mdns services");
  console.log("adb-TESTSERIAL1-abc\\t_adb-tls-connect._tcp\\t192.168.2.53:41235");
  process.exit(0);
}
if (args[0] === "connect") {
  console.log("connected to " + args[1]);
  process.exit(0);
}
if (args.includes("shell") && args.some((a) => a.includes("ro.product.model"))) {
  console.log("model=XT2301-5");
  console.log("  level: 88");
  console.log("  mWakefulness=Awake");
  process.exit(0);
}
if (args.includes("getevent")) {
  const triggerFile = path.join(__dirname, "trigger-estop.flag");
  const timer = setInterval(() => {
    if (fs.existsSync(triggerFile)) {
      fs.unlinkSync(triggerFile);
      console.log("/dev/input/event4: EV_KEY       KEY_VOLUMEDOWN       DOWN");
      console.log("/dev/input/event4: EV_KEY       KEY_VOLUMEDOWN       DOWN");
      console.log("/dev/input/event4: EV_KEY       KEY_VOLUMEDOWN       DOWN");
    }
  }, 30);
  process.on("SIGTERM", () => {
    clearInterval(timer);
    process.exit(0);
  });
}
`;

const fakeScrcpy = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
fs.appendFileSync(path.join(__dirname, "scrcpy.calls"), JSON.stringify(process.argv.slice(2)) + "\\n");
console.log("[server] INFO: Device display turned off");
const timer = setInterval(() => {}, 10000);
process.on("SIGTERM", () => {
  clearInterval(timer);
  process.exit(0);
});
`;

test("Feishu bridge supports instant stop, redirect with preserved context, and phone physical e-stop", async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "feishu-estop-test-"));
  const replies = new Map();
  const feishu = http.createServer(async (req, res) => {
    let input = "";
    for await (const chunk of req) input += chunk;
    let response = { code: 0 };
    if (req.url === "/open-apis/auth/v3/tenant_access_token/internal") {
      response.tenant_access_token = "test-token";
    } else {
      const match = req.url.match(/^\/open-apis\/im\/v1\/messages\/([^/]+)\/reply$/);
      if (match) {
        const list = replies.get(match[1]) || [];
        list.push(JSON.parse(JSON.parse(input).content).text);
        replies.set(match[1], list);
      } else {
        res.statusCode = 404;
      }
    }
    res.end(JSON.stringify(response));
  });

  let child;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
    feishu.closeAllConnections();
    await new Promise((resolve) => feishu.close(resolve));
    await fs.rm(directory, { recursive: true, force: true });
  });

  for (const name of (await fs.readdir(project)).filter((name) => name.endsWith(".js"))) {
    await fs.copyFile(path.join(project, name), path.join(directory, name));
  }
  await fs.symlink(path.join(project, "node_modules"), path.join(directory, "node_modules"));
  for (const name of ["codex", "agy", "claude"]) {
    await fs.writeFile(path.join(directory, name), fakeCli, { mode: 0o700 });
  }
  await fs.writeFile(path.join(directory, "fake-adb"), fakeAdb, { mode: 0o700 });
  await fs.writeFile(path.join(directory, "fake-scrcpy"), fakeScrcpy, { mode: 0o700 });

  const feishuPort = await listen(feishu);
  const probe = http.createServer();
  const bridgePort = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  const bridgeUrl = `http://${host}:${bridgePort}`;

  child = spawn(process.execPath, ["server.js"], {
    cwd: directory,
    env: {
      HOME: directory,
      PATH: process.env.PATH,
      HOST: host,
      PORT: String(bridgePort),
      FEISHU_EVENT_MODE: "webhook",
      FEISHU_APP_ID: "fixture",
      FEISHU_APP_SECRET: "fixture",
      FEISHU_ALLOWED_OPEN_IDS: "allowed",
      FEISHU_OPEN_API_BASE: `http://${host}:${feishuPort}`,
      CODEX_WORKDIR: directory,
      CODEX_BIN: path.join(directory, "codex"),
      GEMINI_CLI_BIN: path.join(directory, "agy"),
      CLAUDE_CODE_BIN: path.join(directory, "claude"),
      PHONE_ESTOP_ENABLED: "1",
      PHONE_ESTOP_ADB_BIN: path.join(directory, "fake-adb"),
      PHONE_SCRCPY_BIN: path.join(directory, "fake-scrcpy")
    },
    stdio: ["ignore", "ignore", "pipe"]
  });
  let errors = "";
  child.stderr.on("data", (chunk) => { errors = (errors + chunk).slice(-2000); });
  await waitFor(async () => {
    if (child.exitCode !== null) throw new Error(`Bridge exited with code ${child.exitCode}: ${errors}`);
    return fetch(bridgeUrl + "/health").then((res) => res.ok, () => false);
  }, "bridge startup");

  let seq = 0;
  async function post(chat, text, sender = "allowed") {
    const id = `msg-${++seq}`;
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
    return id;
  }

  // 1. Switch to Gemini and test instant Feishu stop + unauthorized stop ignored + stale queued drop.
  const switchId = await post("chat1", "/gemini");
  await waitFor(() => replies.get(switchId)?.[0], "switch reply");

  const slow1 = await post("chat1", "SLOW_TASK 点黄焖鸡");
  const startedFlag = path.join(directory, "started.flag");
  await waitFor(() => fs.readFile(startedFlag, "utf8").catch(() => ""), "slow gemini start");
  await fs.rm(startedFlag, { force: true });

  // Unauthorized user cannot stop the active task.
  await post("chat1", "停", "outsider");
  await delay(80);
  const healthDuring = await (await fetch(bridgeUrl + "/health")).json();
  assert.equal(healthDuring.activeTask.active, true);

  // Queue a stale message behind slow1, then send stop — stale message should be dropped.
  const staleMsg = await post("chat1", "STALE_QUEUED_MESSAGE");
  const stopId = await post("chat1", "停！");
  const stopReply = await waitFor(() => replies.get(stopId)?.[0], "stop reply");
  assert.match(stopReply, /已立即停止当前操作（Gemini）/);

  await waitFor(async () => {
    const h = await (await fetch(bridgeUrl + "/health")).json();
    return h.activeTask.active === false;
  }, "activeTask cleared after stop");
  assert.equal(replies.get(slow1), undefined);
  assert.equal(replies.get(staleMsg), undefined);

  // 2. Test stop + redirect carries prior paused context into the redirected turn.
  const slow2 = await post("chat1", "SLOW_TASK 点原店");
  await waitFor(() => fs.readFile(startedFlag, "utf8").catch(() => ""), "second slow gemini start");
  await fs.rm(startedFlag, { force: true });

  const redirectId = await post("chat1", "停 换隔壁麦当劳");
  await waitFor(() => (replies.get(redirectId)?.length || 0) >= 2, "redirect ack and completion");
  assert.match(replies.get(redirectId)[0], /已停止当前操作/);
  assert.equal(replies.get(redirectId)[1], "ok-from-agy");

  const agyCalls = (await fs.readFile(path.join(directory, "agy.calls"), "utf8")).trim().split("\n");
  const latestPrompt = JSON.parse(agyCalls.at(-1));
  assert.match(latestPrompt, /SLOW_TASK 点原店/);
  assert.match(latestPrompt, /已被中途停止/);
  assert.match(latestPrompt, /换隔壁麦当劳/);
  assert.equal(replies.get(slow2), undefined);

  // 3. Test phone physical emergency stop (3x volume down via fake adb).
  const slow3 = await post("chat1", "SLOW_TASK 买奶茶");
  await waitFor(() => fs.readFile(startedFlag, "utf8").catch(() => ""), "third slow gemini start");
  await fs.rm(startedFlag, { force: true });
  await delay(100);
  await fs.writeFile(path.join(directory, "trigger-estop.flag"), "1");

  const estopReply = await waitFor(() => replies.get(slow3)?.[0], "physical estop reply");
  assert.match(estopReply, /已触发手机物理急停/);
  assert.match(estopReply, /音量下键/);
  await waitFor(async () => {
    const h = await (await fetch(bridgeUrl + "/health")).json();
    return h.activeTask.active === false;
  }, "activeTask cleared after physical estop");

  // 4. Switch to Codex and verify spawnWithInput abort + pause works cleanly.
  const codexSwitch = await post("chat1", "/codex");
  await waitFor(() => replies.get(codexSwitch)?.[0], "codex switch reply");
  const slowCodex = await post("chat1", "SLOW_TASK codex任务");
  await waitFor(() => fs.readFile(startedFlag, "utf8").catch(() => ""), "slow codex start");
  await fs.rm(startedFlag, { force: true });

  const pauseId = await post("chat1", "暂停");
  const pauseReply = await waitFor(() => replies.get(pauseId)?.[0], "codex pause reply");
  assert.match(pauseReply, /已暂停当前操作（Codex）/);
  await waitFor(async () => {
    const h = await (await fetch(bridgeUrl + "/health")).json();
    return h.activeTask.active === false;
  }, "activeTask cleared after codex pause");
  assert.equal(replies.get(slowCodex), undefined);

  // 5. Verify phone status and auto-reconnect commands.
  const statusId = await post("chat1", "手机状态");
  const statusReply = await waitFor(() => replies.get(statusId)?.[0], "phone status reply");
  assert.match(statusReply, /192\.168\.2\.53:5555/);
  assert.match(statusReply, /model=XT2301-5/);

  const reconnectId = await post("chat1", "重连手机");
  const reconnectReply = await waitFor(() => replies.get(reconnectId)?.[0], "phone reconnect reply");
  assert.match(reconnectReply, /192\.168\.2\.53:41235: 成功/);

  // 6. Verify pocket black-screen mode on/off and auto-blackscreen toggle.
  const bsOnId = await post("chat1", "黑屏模式");
  const bsOnReply = await waitFor(() => replies.get(bsOnId)?.[0], "blackscreen on reply");
  assert.match(bsOnReply, /已开启手机黑屏防误触模式/);
  const hBsOn = await (await fetch(bridgeUrl + "/health")).json();
  assert.equal(hBsOn.phoneBlackScreen.active, true);

  const bsOffId = await post("chat1", "亮屏");
  const bsOffReply = await waitFor(() => replies.get(bsOffId)?.[0], "blackscreen off reply");
  assert.match(bsOffReply, /已退出黑屏防误触模式/);
  const hBsOff = await (await fetch(bridgeUrl + "/health")).json();
  assert.equal(hBsOff.phoneBlackScreen.active, false);

  const autoOnId = await post("chat1", "自动黑屏开");
  const autoOnReply = await waitFor(() => replies.get(autoOnId)?.[0], "auto blackscreen on reply");
  assert.match(autoOnReply, /已开启「自动黑屏防误触」/);
  const normalId = await post("chat1", "普通任务触发自动黑屏");
  await waitFor(() => replies.get(normalId)?.[0], "normal task reply");
  const hAuto = await (await fetch(bridgeUrl + "/health")).json();
  assert.equal(hAuto.phoneBlackScreen.active, true);
  assert.equal(hAuto.phoneBlackScreen.auto, true);

  const autoOffId = await post("chat1", "自动黑屏关");
  await waitFor(() => replies.get(autoOffId)?.[0], "auto blackscreen off reply");
  await post("chat1", "关闭黑屏");
});
