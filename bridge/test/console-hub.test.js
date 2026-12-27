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
  const seenPrevTiers = [];
  let activeAbort = null;
  let blackScreen = { active: false, auto: false, serial: "" };

  const hub = createConsoleHub({
    dataDir: dir,
    htmlFile: path.resolve(__dirname, "..", "console-web.html"),
    consoleToken: "secret-tok-123",
    coalesceMs: 80,
    runTask: async ({ text, tier, previousTier, images, onProgress }) => {
      seenPrompts.push(text);
      seenTiers.push(tier);
      seenPrevTiers.push(previousTier || "");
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
      const resolvedTier = tier === "auto" ? (images?.length ? "mid" : "low") : tier;
      return {
        ok: true,
        output: `已处理：${text}`,
        resolvedTier,
        resolvedModel: resolvedTier === "high" ? "gemini-4-carbon-high" : resolvedTier === "mid" ? "gemini-4-neon-high" : "gemini-helium-high",
        modelLabel: resolvedTier === "high" ? "Carbon 高" : resolvedTier === "mid" ? "Neon 高" : "Helium 高",
        routeReason: tier === "auto" ? "自动路由" : "手动指定"
      };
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
    const [r1, r2] = await Promise.all([
      fetch(`${baseUrl}/api/console/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Console-Token": "secret-tok-123" },
        body: JSON.stringify({ sessionId: "main", text: "帮我打开微信" })
      }),
      fetch(`${baseUrl}/api/console/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Console-Token": "secret-tok-123" },
        body: JSON.stringify({ sessionId: "main", text: "顺便总结一下群聊" })
      })
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);

    await new Promise((r) => setTimeout(r, 280));
    assert.equal(seenPrompts.length, 1);
    assert.ok(seenPrompts[0].includes("帮我打开微信") && seenPrompts[0].includes("顺便总结一下群聊"));

    // 3. Pause holds queued messages until resume
    await fetch(`${baseUrl}/api/console/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: "main", text: "LONG_TASK" })
    });
    await new Promise((r) => setTimeout(r, 220));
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

    // 6. Default tier is "auto", resolvedTier/modelLabel persist, previousTier propagates, and switching works
    assert.equal(seenTiers[0], "auto");
    assert.equal(seenPrevTiers[seenPrevTiers.length - 1], "low");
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
    assert.equal(seenPrevTiers[seenPrevTiers.length - 1], "mid");
    const msgCheck = await (await fetch(`${baseUrl}/api/console/state?sessionId=main`, {
      headers: { "X-Console-Token": "secret-tok-123" }
    })).json();
    const lastAssistant = [...msgCheck.messages].reverse().find((m) => m.role === "assistant");
    assert.equal(lastAssistant.resolvedTier, "high");
    assert.equal(lastAssistant.modelLabel, "Carbon 高");
    const backAuto = await (await fetch(`${baseUrl}/api/console/tier`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Console-Token": "secret-tok-123" },
      body: JSON.stringify({ sessionId: "main", tier: "auto" })
    })).json();
    assert.equal(backAuto.session.tier, "auto");

    // 7. Sending a normal message while a task is actively running preempts (suspends) it, runs the new message immediately, and auto-resumes the suspended task; explicit interrupt=true redirects permanently without resuming old task
    await fetch(`${baseUrl}/api/console/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Console-Token": "secret-tok-123" },
      body: JSON.stringify({ sessionId: "main", text: "LONG_TASK_INTERVENE" })
    });
    await new Promise((r) => setTimeout(r, 150));
    const preemptRes = await (await fetch(`${baseUrl}/api/console/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Console-Token": "secret-tok-123" },
      body: JSON.stringify({ sessionId: "main", text: "插队先做这件事" })
    })).json();
    assert.equal(preemptRes.queued, true);
    assert.equal(preemptRes.preempted, true);
    assert.equal(preemptRes.suspendedCount, 1);
    await new Promise((r) => setTimeout(r, 140));
    // "插队先做这件事" finished and LONG_TASK_INTERVENE auto-resumed
    assert.ok(seenPrompts.includes("插队先做这件事"));
    assert.ok(seenPrompts[seenPrompts.length - 1].includes("自动续跑被插队暂挂的原任务"));
    assert.ok(seenPrompts[seenPrompts.length - 1].includes("LONG_TASK_INTERVENE"));

    // Explicit interrupt=true redirects immediately and discards suspended tasks
    const redirectRes = await (await fetch(`${baseUrl}/api/console/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Console-Token": "secret-tok-123" },
      body: JSON.stringify({ sessionId: "main", text: "改发微信给张三", interrupt: true })
    })).json();
    assert.equal(redirectRes.intervened, true);
    assert.equal(redirectRes.redirected, true);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(seenPrompts[seenPrompts.length - 1], "改发微信给张三");
    const afterRedirectState = await (await fetch(`${baseUrl}/api/console/state?messages=0`, {
      headers: { "X-Console-Token": "secret-tok-123" }
    })).json();
    assert.equal(afterRedirectState.queue.suspendedCount, 0);
  } finally {
    server.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("console-hub preempts running task on new input (A -> B -> C -> resume B -> resume A), fires start chime per input, and chimes finish once at the end", async () => {
  const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), "console-hub-preempt-"));
  const events = [];
  const seenHistoryByEvent = {};
  const seenPromptByEvent = {};
  let activeAbort = null;
  let simulatedActive = { active: false };
  const attemptCounts = { A: 0, B: 0, C: 0 };

  const hub = createConsoleHub({
    dataDir: dir,
    htmlFile: path.resolve(__dirname, "..", "console-web.html"),
    consoleToken: "tok",
    coalesceMs: 20,
    runTask: async ({ text, history, onProgress }) => {
      const label = text.includes("TASK_C") ? "C" : text.includes("TASK_B") ? "B" : "A";
      attemptCounts[label] += 1;
      const runKey = `${label}#${attemptCounts[label]}`;
      simulatedActive = { active: true, startedAt: new Date(Date.now() + 1000).toISOString(), elapsedSeconds: 0 };
      events.push(`start:${runKey}`);
      seenPromptByEvent[runKey] = text;
      seenHistoryByEvent[runKey] = history.map((h) => h.text);
      onProgress({ kind: "tool", summary: `执行${runKey}中` });

      // First attempts of A and B run long enough to be preempted; C and resumed runs complete quickly
      const durationMs = (label === "A" && attemptCounts.A === 1) || (label === "B" && attemptCounts.B === 1) ? 400 : 45;
      return await new Promise((resolve) => {
        const timer = setTimeout(() => {
          activeAbort = null;
          events.push(`done:${runKey}`);
          simulatedActive = { active: false };
          resolve({ ok: true, output: `done ${label}` });
        }, durationMs);
        activeAbort = (mode) => {
          clearTimeout(timer);
          activeAbort = null;
          events.push(`preempted:${runKey}:${mode}`);
          simulatedActive = { active: false };
          resolve({ ok: false, aborted: true, stopMode: mode, abortReason: "preempted" });
        };
      });
    },
    abortActiveTask: ({ mode }) => {
      if (!activeAbort) return { aborted: false, displayName: "" };
      const fn = activeAbort;
      fn(mode);
      return { aborted: true, displayName: "Gemini" };
    },
    getActiveTaskStatus: () => simulatedActive,
    getBlackScreenStatus: () => ({ active: false, auto: false }),
    ensurePhoneBlackScreen: async () => ({ ok: true }),
    stopBlackScreenAndWake: async () => ({ ok: true }),
    setAutoBlackScreen: async () => {},
    getPhoneStatus: async () => ({ devices: [], activeSerial: "" }),
    reconnectPhone: async () => ({ devices: [], attempts: [] }),
    parseInterruptCommand: () => null,
    parseInstantPhoneScreenCommand: () => null
  });

  const { server, baseUrl } = await startTestServer(hub);
  try {
    const observedFinAt = new Set();
    const observedStartAt = new Set();
    const poll = setInterval(async () => {
      try {
        const s = await (await fetch(`${baseUrl}/api/console/state?messages=0`, { headers: { "X-Console-Token": "tok" } })).json();
        if (s.lastFinishedAt) observedFinAt.add(s.lastFinishedAt);
        if (s.lastStartedAt) observedStartAt.add(s.lastStartedAt);
      } catch {}
    }, 25);

    const resA = await (await fetch(`${baseUrl}/api/console/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Console-Token": "tok" },
      body: JSON.stringify({ sessionId: "main", text: "TASK_A" })
    })).json();
    assert.ok(resA.state.lastStartedAt);
    observedStartAt.add(resA.state.lastStartedAt);

    // Wait for A#1 to be running, then preempt with B
    await new Promise((r) => setTimeout(r, 80));
    const resB = await (await fetch(`${baseUrl}/api/console/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Console-Token": "tok" },
      body: JSON.stringify({ sessionId: "main", text: "TASK_B" })
    })).json();
    assert.equal(resB.preempted, true);
    assert.equal(resB.suspendedCount, 1);
    assert.notEqual(resB.state.lastStartedAt, resA.state.lastStartedAt);
    observedStartAt.add(resB.state.lastStartedAt);

    // Wait for B#1 to be running, then preempt with C
    await new Promise((r) => setTimeout(r, 90));
    const resC = await (await fetch(`${baseUrl}/api/console/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Console-Token": "tok" },
      body: JSON.stringify({ sessionId: "main", text: "TASK_C" })
    })).json();
    assert.equal(resC.preempted, true);
    assert.equal(resC.suspendedCount, 2);
    assert.notEqual(resC.state.lastStartedAt, resB.state.lastStartedAt);
    observedStartAt.add(resC.state.lastStartedAt);

    // Wait for C -> resume B -> resume A to all complete
    await new Promise((r) => setTimeout(r, 500));
    clearInterval(poll);

    assert.deepEqual(events, [
      "start:A#1",
      "preempted:A#1:preempt",
      "start:B#1",
      "preempted:B#1:preempt",
      "start:C#1",
      "done:C#1",
      "start:B#2",
      "done:B#2",
      "start:A#2",
      "done:A#2"
    ]);
    // Preempting turn B#1 sees suspension note telling it not to answer A
    assert.ok(seenHistoryByEvent["B#1"].some((t) => t.includes("已被暂挂") && t.includes("只专注处理当前最新这条插队指令")));
    // Resumed B#2 and A#2 carry clean resume prompts with previous step hints
    assert.ok(seenPromptByEvent["B#2"].includes("自动续跑被插队暂挂的原任务"));
    assert.ok(seenPromptByEvent["B#2"].includes("执行B#1中"));
    assert.ok(seenPromptByEvent["B#2"].includes("TASK_B"));
    assert.ok(seenPromptByEvent["A#2"].includes("自动续跑被插队暂挂的原任务"));
    assert.ok(seenPromptByEvent["A#2"].includes("执行A#1中"));
    assert.ok(seenPromptByEvent["A#2"].includes("TASK_A"));

    const st = await (await fetch(`${baseUrl}/api/console/state?messages=0`, { headers: { "X-Console-Token": "tok" } })).json();
    assert.equal(st.queue.queuedCount, 0);
    assert.equal(st.queue.suspendedCount, 0);
    // Start chime (lastStartedAt) fires once per user input (A, B, C) and NEVER refires when B#2 / A#2 auto-resume
    assert.equal(observedStartAt.size, 3);
    assert.equal(st.lastStartedAt, resC.state.lastStartedAt);
    // Completion chime (lastFinishedAt) fires ONLY once after C, B, and A all finish
    assert.equal(observedFinAt.size, 1);
    assert.ok(st.lastFinishedAt && observedFinAt.has(st.lastFinishedAt));
  } finally {
    server.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("console-hub exposes bridge identity, clears stale lastVoiceReply on new task, guards barge-in via voiceprint, and filters other assistant", async () => {
  const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), "console-hub-voice-test-"));
  let sttReply = { ok: true, text: "大白大白", rawText: "大白大白", durationSec: 1.5, elapsedMs: 50, embedding: [0.1, 0.9] };
  let vpAllowed = false;

  const mockVoiceRuntime = {
    wakeWord: "大白大白",
    voiceName: "zh-CN-YunxiNeural",
    isAvailable: () => true,
    getVoiceprintStatus: () => ({ modelAvailable: true, enabled: true, threshold: 0.4, sampleCount: 3 }),
    transcribeAudioBuffer: async () => sttReply,
    extractEmbeddingBuffer: async () => ({ ok: true, embedding: sttReply.embedding }),
    verifyEmbedding: (_emb, opts = {}) => ({
      checked: true,
      allowed: vpAllowed,
      score: vpAllowed ? 0.72 : 0.14,
      threshold: opts.thresholdOverride || 0.4
    }),
    synthesizeSpeech: async (text) => ({
      ok: true,
      audioUrl: "/api/console/voice/audio/deadbeef1234",
      spokenText: text,
      engine: "mock"
    })
  };

  const hub = createConsoleHub({
    dataDir: dir,
    htmlFile: path.resolve(__dirname, "..", "console-web.html"),
    consoleToken: "tok",
    coalesceMs: 20,
    voiceRuntime: mockVoiceRuntime,
    bridgeIdentity: { host: "mock-mac-a", wakeWord: "大白大白", deviceSerial: "MOCK_SERIAL_A" },
    runTask: async ({ text }) => {
      await new Promise((r) => setTimeout(r, 40));
      return { ok: true, output: `完成：${text}` };
    },
    abortActiveTask: () => ({ aborted: false, displayName: "" }),
    getActiveTaskStatus: () => ({ active: false }),
    getBlackScreenStatus: () => ({ active: false, auto: false }),
    ensurePhoneBlackScreen: async () => ({ ok: true }),
    stopBlackScreenAndWake: async () => ({ ok: true }),
    setAutoBlackScreen: async () => {},
    getPhoneStatus: async () => ({ devices: [], activeSerial: "" }),
    reconnectPhone: async () => ({ devices: [], attempts: [] }),
    parseInterruptCommand: () => null,
    parseInstantPhoneScreenCommand: () => null
  });

  const { server, baseUrl } = await startTestServer(hub);
  try {
    // 1. State exposes bridge identity
    const st0 = await (await fetch(`${baseUrl}/api/console/state?messages=0`, { headers: { "X-Console-Token": "tok" } })).json();
    assert.equal(st0.bridge.wakeWord, "大白大白");
    assert.equal(st0.bridge.deviceSerial, "MOCK_SERIAL_A");

    // 2. Barge-in rejects TTS voiceprint silently (wake=false) and allows owner voiceprint (wake=true)
    vpAllowed = false;
    sttReply = { ok: true, text: "已开启大白大白唤醒", rawText: "已开启大白大白唤醒", durationSec: 2.0, elapsedMs: 60, embedding: [0.1, 0.9] };
    const bargeReject = await (await fetch(`${baseUrl}/api/console/voice/wake-check?bargeIn=1`, {
      method: "POST",
      headers: { "Content-Type": "audio/wav", "X-Console-Token": "tok" },
      body: Buffer.alloc(600)
    })).json();
    assert.equal(bargeReject.wake, false);
    assert.equal(bargeReject.bargeInRejected, true);

    vpAllowed = true;
    sttReply = { ok: true, text: "明天开始大白大白", rawText: "明天开始大白大白", durationSec: 1.8, elapsedMs: 60, embedding: [0.9, 0.1] };
    const bargeAllow = await (await fetch(`${baseUrl}/api/console/voice/wake-check?bargeIn=1`, {
      method: "POST",
      headers: { "Content-Type": "audio/wav", "X-Console-Token": "tok" },
      body: Buffer.alloc(600)
    })).json();
    assert.equal(bargeAllow.wake, true);
    assert.equal(bargeAllow.command, "");

    // 3. Follow-up voiceprint mismatch returns silent empty instead of loud reject speech
    vpAllowed = false;
    sttReply = { ok: true, text: "电视背景杂音", rawText: "电视背景杂音", durationSec: 2.5, elapsedMs: 60, embedding: [0.2, 0.8] };
    const followReject = await (await fetch(`${baseUrl}/api/console/voice/command?followUp=1`, {
      method: "POST",
      headers: { "Content-Type": "audio/wav", "X-Console-Token": "tok" },
      body: Buffer.alloc(600)
    })).json();
    assert.equal(followReject.empty, true);
    assert.equal(followReject.silentReject, true);

    // 4. Command addressing 小白小白 is ignored on 大白 bridge
    vpAllowed = true;
    sttReply = { ok: true, text: "小白小白", rawText: "小白小白", durationSec: 1.5, elapsedMs: 50, embedding: [0.9, 0.1] };
    const otherAddr = await (await fetch(`${baseUrl}/api/console/voice/command`, {
      method: "POST",
      headers: { "Content-Type": "audio/wav", "X-Console-Token": "tok" },
      body: Buffer.alloc(600)
    })).json();
    assert.equal(otherAddr.empty, true);
    assert.equal(otherAddr.ignoredOtherAssistant, true);

    // 5. lastVoiceReply includes createdAtMs and is cleared when a new turn starts
    await fetch(`${baseUrl}/api/console/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Console-Token": "tok" },
      body: JSON.stringify({ sessionId: "main", text: "第一轮", voiceReply: true })
    });
    await new Promise((r) => setTimeout(r, 150));
    const st1 = await (await fetch(`${baseUrl}/api/console/state?messages=0`, { headers: { "X-Console-Token": "tok" } })).json();
    assert.ok(st1.lastVoiceReply && st1.lastVoiceReply.id && st1.lastVoiceReply.createdAtMs > 0);
    assert.equal(st1.lastVoiceReply.bridge.wakeWord, "大白大白");

    await fetch(`${baseUrl}/api/console/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Console-Token": "tok" },
      body: JSON.stringify({ sessionId: "main", text: "第二轮", voiceReply: false })
    });
    await new Promise((r) => setTimeout(r, 150));
    const st2 = await (await fetch(`${baseUrl}/api/console/state?messages=0`, { headers: { "X-Console-Token": "tok" } })).json();
    assert.equal(st2.lastVoiceReply, null);
  } finally {
    server.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("extractAssistantImages attaches allowed local images referenced in assistant reply", async () => {
  const os = require("node:os");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "console-img-"));
  const hub = createConsoleHub({
    dataDir: dir,
    htmlFile: path.resolve(__dirname, "..", "console-web.html"),
    consoleToken: "tok",
    coalesceMs: 20,
    runTask: async ({ text }) => {
      const target = text.match(/IMG=([^\s]+)/)?.[1] || "";
      return {
        ok: true,
        output: `标注好了：[预览图](file://${target}) 以及非法路径 [x](file:///etc/hosts.png)`
      };
    },
    abortActiveTask: () => ({ aborted: false, displayName: "" }),
    getActiveTaskStatus: () => ({ active: false }),
    getBlackScreenStatus: () => ({ active: false, auto: false }),
    ensurePhoneBlackScreen: async () => ({ ok: true }),
    stopBlackScreenAndWake: async () => ({ ok: true }),
    setAutoBlackScreen: async () => {},
    getPhoneStatus: async () => ({ devices: [], activeSerial: "" }),
    reconnectPhone: async () => ({ devices: [], attempts: [] }),
    parseInterruptCommand: () => null,
    parseInstantPhoneScreenCommand: () => null
  });
  const { server, baseUrl } = await startTestServer(hub);
  try {
    const imgDir = path.join(dir, "sub dir");
    await fs.mkdir(imgDir, { recursive: true });
    const imgPath = path.join(imgDir, "demo.png");
    const pngBytes = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
    await fs.writeFile(imgPath, pngBytes);
    const encoded = encodeURI(imgPath);

    await fetch(`${baseUrl}/api/console/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Console-Token": "tok" },
      body: JSON.stringify({ sessionId: "main", text: `IMG=${encoded}` })
    });
    await new Promise((r) => setTimeout(r, 250));

    const st = await (await fetch(`${baseUrl}/api/console/state?messages=10`, { headers: { "X-Console-Token": "tok" } })).json();
    const assistantMsg = st.messages.filter((m) => m.role === "assistant").pop();
    assert.ok(assistantMsg, "expected assistant message");
    assert.equal(assistantMsg.images.length, 1);
    assert.equal(assistantMsg.images[0].contentType, "image/png");
    assert.ok(assistantMsg.images[0].url.startsWith("/api/console/attachments/console_out_"));

    const imgRes = await fetch(`${baseUrl}${assistantMsg.images[0].url}?token=tok`);
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get("content-type"), "image/png");
  } finally {
    server.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("POST /api/console/control-lock toggles persistent phone control lock even while idle", async () => {
  const os = require("node:os");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "console-lock-"));
  let lockState = { locked: false, reason: "", lockedAt: 0, updatedAt: "" };
  let abortCalls = 0;
  const hub = createConsoleHub({
    dataDir: dir,
    htmlFile: path.resolve(__dirname, "..", "console-web.html"),
    consoleToken: "tok",
    coalesceMs: 20,
    runTask: async () => ({ ok: true, output: "ok" }),
    abortActiveTask: () => {
      abortCalls += 1;
      return { aborted: false, displayName: "" };
    },
    getActiveTaskStatus: () => ({ active: false }),
    getBlackScreenStatus: () => ({ active: false, auto: false }),
    ensurePhoneBlackScreen: async () => ({ ok: true }),
    stopBlackScreenAndWake: async () => ({ ok: true }),
    setAutoBlackScreen: async () => {},
    getPhoneControlLockStatus: () => ({ ...lockState }),
    setPhoneControlLock: async ({ locked, reason }) => {
      lockState = {
        locked: Boolean(locked),
        reason: locked ? String(reason || "手机端已开启「禁止电脑操控」") : "",
        lockedAt: locked ? Date.now() : 0,
        updatedAt: new Date().toISOString()
      };
      return { ...lockState, killedCount: locked ? 2 : 0 };
    },
    getPhoneStatus: async () => ({ devices: [], activeSerial: "" }),
    reconnectPhone: async () => ({ devices: [], attempts: [] }),
    parseInterruptCommand: () => null,
    parseInstantPhoneScreenCommand: () => null
  });
  const { server, baseUrl } = await startTestServer(hub);
  try {
    const st0 = await (await fetch(`${baseUrl}/api/console/state?messages=0`, { headers: { "X-Console-Token": "tok" } })).json();
    assert.equal(st0.controlLock.locked, false);

    const resOn = await (await fetch(`${baseUrl}/api/console/control-lock`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Console-Token": "tok" },
      body: JSON.stringify({ locked: true, sessionId: "main" })
    })).json();
    assert.equal(resOn.controlLock.locked, true);
    assert.equal(resOn.killedCount, 2);
    assert.equal(resOn.state.controlLock.locked, true);
    assert.equal(abortCalls, 1);

    const resOff = await (await fetch(`${baseUrl}/api/console/control-lock`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Console-Token": "tok" },
      body: JSON.stringify({ locked: false, sessionId: "main" })
    })).json();
    assert.equal(resOff.controlLock.locked, false);
    assert.equal(resOff.state.controlLock.locked, false);
  } finally {
    server.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("Console engine defaults to Gemini, switches to Codex via API/text, and renders toggle button", async () => {
  const os = require("node:os");
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "console-engine-"));
  const ran = [];
  const hub = createConsoleHub({
    dataDir: dir,
    htmlFile: path.resolve(__dirname, "..", "console-web.html"),
    consoleToken: "tok",
    coalesceMs: 15,
    runTask: async (opts) => {
      ran.push({ engine: opts.engine, tier: opts.tier, text: opts.text });
      return { ok: true, output: `ran:${opts.engine}:${opts.text}` };
    },
    abortActiveTask: () => ({ aborted: false, displayName: "" }),
    getActiveTaskStatus: () => ({ active: false }),
    getBlackScreenStatus: () => ({ active: false, auto: false }),
    ensurePhoneBlackScreen: async () => ({ ok: true }),
    stopBlackScreenAndWake: async () => ({ ok: true }),
    setAutoBlackScreen: async () => {},
    getPhoneStatus: async () => ({ devices: [], activeSerial: "" }),
    reconnectPhone: async () => ({ devices: [], attempts: [] }),
    parseInterruptCommand: () => null,
    parseInstantPhoneScreenCommand: () => null
  });
  const { server, baseUrl } = await startTestServer(hub);
  try {
    const html = await (await fetch(`${baseUrl}/console?token=tok`)).text();
    assert.match(html, /id="btnEngine"/);
    assert.match(html, /onclick="toggleEngine\(\)"/);

    const st0 = await (await fetch(`${baseUrl}/api/console/state?messages=0`, { headers: { "X-Console-Token": "tok" } })).json();
    assert.equal(st0.session.engine, "gemini");

    const sw1 = await (await fetch(`${baseUrl}/api/console/engine`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Console-Token": "tok" },
      body: JSON.stringify({ sessionId: "main", engine: "codex" })
    })).json();
    assert.equal(sw1.session.engine, "codex");

    // Normal sentence containing "codex" is executed by Codex, not swallowed as a switch command
    await fetch(`${baseUrl}/api/console/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Console-Token": "tok" },
      body: JSON.stringify({ sessionId: "main", text: "用codex帮我看看项目结构" })
    });
    const deadline = Date.now() + 2000;
    while (ran.length === 0 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 25));
    }
    assert.equal(ran.length, 1);
    assert.equal(ran[0].engine, "codex");
    assert.equal(ran[0].text, "用codex帮我看看项目结构");

    // Pure Chinese switch-back command switches cleanly to Gemini
    const sw2 = await (await fetch(`${baseUrl}/api/console/send`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Console-Token": "tok" },
      body: JSON.stringify({ sessionId: "main", text: "切回gemini" })
    })).json();
    assert.equal(sw2.instant, true);
    assert.equal(sw2.state.session.engine, "gemini");
  } finally {
    server.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
