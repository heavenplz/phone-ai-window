const assert = require("node:assert/strict");
const test = require("node:test");
const http = require("node:http");
const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createConsoleHub } = require("../console-hub");

function startTestServer(hub) {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (await hub.handleRoute(req, res, url)) return;
      res.writeHead(404);
      res.end("not found");
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test("console-hub coalesces rapid follow-ups, streams live progress, and supports pause/resume/stop", async () => {
  const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), "console-hub-test-"));
  const seenPrompts = [];
  const seenImages = [];
  const seenTiers = [];
  let activeAbort = null;
  let blackScreen = { active: false, auto: false, serial: "" };

  const hub = createConsoleHub({
    dataDir: dir,
    htmlFile: path.resolve(__dirname, "..", "console-web.html"),
    consoleToken: "secret-tok-123",
    coalesceMs: 60,
    runTask: async ({ text, tier, images, onProgress }) => {
      seenPrompts.push(text);
      seenTiers.push(tier);
      seenImages.push(images || []);
      onProgress({ kind: "tool", summary: "正在打开微信" });
      onProgress({ kind: "delta", textDelta: "收到：", summary: "正在生成回复…" });
      if (text.includes("LONG_TASK")) {
        return await new Promise((resolve) => {
          const timer = setTimeout(() => resolve({ ok: true, output: "done" }), 5000);
          activeAbort = (mode) => {
            clearTimeout(timer);
            resolve({ ok: false, aborted: true, stopMode: mode, abortReason: "aborted" });
          };
        });
      }
      await new Promise((r) => setTimeout(r, 40));
      return { ok: true, output: `已处理：${text}` };
    },
    abortActiveTask: ({ mode }) => {
      if (!activeAbort) return { aborted: false, displayName: "" };
      const fn = activeAbort;
      activeAbort = null;
      fn(mode);
      return { aborted: true, displayName: "Gemini" };
    },
    getActiveTaskStatus: () => ({ active: false }),
    getBlackScreenStatus: () => blackScreen,
    ensurePhoneBlackScreen: async () => {
      blackScreen = { ...blackScreen, active: true, serial: "127.0.0.1:5555" };
      return { ok: true, serial: "127.0.0.1:5555" };
    },
    stopBlackScreenAndWake: async () => {
      blackScreen = { ...blackScreen, active: false };
      return { ok: true };
    },
    setAutoBlackScreen: async (enabled) => {
      blackScreen = { ...blackScreen, auto: Boolean(enabled) };
    },
    getPhoneStatus: async () => ({ devices: ["127.0.0.1:5555"], activeSerial: "127.0.0.1:5555" }),
    reconnectPhone: async () => ({ devices: ["127.0.0.1:5555"], attempts: [] }),
    parseInterruptCommand: () => null,
    parseInstantPhoneScreenCommand: () => null
  });

  const { server, baseUrl } = await startTestServer(hub);
  try {
    // 1. HTML loads
    const htmlRes = await fetch(`${baseUrl}/console?token=secret-tok-123`);
    assert.equal(htmlRes.status, 200);
    assert.ok((await htmlRes.text()).includes("手机 AI 控制窗"));

    // 2. Rapid burst of 2 sentences coalesces into 1 turn
    const r1 = await fetch(`${baseUrl}/api/console/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Console-Token": "secret-tok-123" },
      body: JSON.stringify({ sessionId: "main", text: "帮我打开微信" })
    });
    const r2 = await fetch(`${baseUrl}/api/console/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Console-Token": "secret-tok-123" },
      body: JSON.stringify({ sessionId: "main", text: "顺便总结一下群聊" })
    });
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);

    await new Promise((r) => setTimeout(r, 260));
    assert.equal(seenPrompts.length, 1);
    assert.equal(seenPrompts[0], "帮我打开微信\n顺便总结一下群聊");

    // 3. Pause holds queued messages until resume
    await fetch(`${baseUrl}/api/console/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: "main", text: "LONG_TASK" })
    });
    await new Promise((r) => setTimeout(r, 120));
    const pauseRes = await (await fetch(`${baseUrl}/api/console/pause`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: "main" })
    })).json();
    assert.equal(pauseRes.paused, true);

    await fetch(`${baseUrl}/api/console/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: "main", text: "恢复后再执行这句" })
    });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(seenPrompts.length, 2); // held while paused

    await fetch(`${baseUrl}/api/console/resume`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: "main" })
    });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(seenPrompts.length, 3);
    assert.equal(seenPrompts[2], "恢复后再执行这句");

    // 4. Black screen toggle
    const bsOn = await (await fetch(`${baseUrl}/api/console/screen/black`, { method: "POST", body: "{}" })).json();
    assert.equal(bsOn.blackScreen.active, true);
    const bsOff = await (await fetch(`${baseUrl}/api/console/screen/wake`, { method: "POST", body: "{}" })).json();
    assert.equal(bsOff.blackScreen.active, false);

    // 5. Image attachment upload, serving, and forwarding to runTask
    const tinyPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+8r8AAAAASUVORK5CYII=";
    const imgSend = await (await fetch(`${baseUrl}/api/console/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Console-Token": "secret-tok-123" },
      body: JSON.stringify({ sessionId: "main", text: "看下这张图", images: [{ name: "t.png", dataUrl: tinyPng }] })
    })).json();
    assert.equal(imgSend.ok, true);
    assert.equal(imgSend.userMessage.images.length, 1);
    const attUrl = imgSend.userMessage.images[0].url;
    const attRes = await fetch(`${baseUrl}${attUrl}`, { headers: { "X-Console-Token": "secret-tok-123" } });
    assert.equal(attRes.status, 200);
    assert.equal(attRes.headers.get("content-type"), "image/png");
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(seenImages[seenImages.length - 1].length, 1);
    assert.ok(fsSync.existsSync(seenImages[seenImages.length - 1][0].path));

    // 6. Tier switching (low -> mid -> high) persists and forwards tier to runTask
    assert.equal(seenTiers[0], "low");
    const tierRes = await (await fetch(`${baseUrl}/api/console/tier`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Console-Token": "secret-tok-123" },
      body: JSON.stringify({ sessionId: "main", tier: "high" })
    })).json();
    assert.equal(tierRes.session.tier, "high");
    await fetch(`${baseUrl}/api/console/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Console-Token": "secret-tok-123" },
      body: JSON.stringify({ sessionId: "main", text: "高难度任务" })
    });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(seenTiers[seenTiers.length - 1], "high");

    // 7. Sending a normal message while a task is actively running immediately intervenes (aborts old task & runs new message)
    await fetch(`${baseUrl}/api/console/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Console-Token": "secret-tok-123" },
      body: JSON.stringify({ sessionId: "main", text: "LONG_TASK_INTERVENE" })
    });
    await new Promise((r) => setTimeout(r, 120));
    const interveneRes = await (await fetch(`${baseUrl}/api/console/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Console-Token": "secret-tok-123" },
      body: JSON.stringify({ sessionId: "main", text: "改发微信给张三" })
    })).json();
    assert.equal(interveneRes.intervened, true);
    await new Promise((r) => setTimeout(r, 220));
    assert.equal(seenPrompts[seenPrompts.length - 1], "改发微信给张三");
  } finally {
    server.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
