const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const {
  parseUserTouchEvent,
  parsePhoneScreenLockOutput,
  parseAdbDevicesDetailed,
  pickMonitorSerial,
  startPhoneEmergencyStop,
  startPhoneLockWaiter
} = require("../phone-estop");
const { killProcessTree } = require("../process-tree");
const { createGeminiWorkerPool } = require("../gemini-runner");
const { createConsoleHub } = require("../console-hub");

test("parseUserTouchEvent detects real touch and ignores release or unrelated keys", () => {
  assert.equal(
    parseUserTouchEvent("/dev/input/event10: EV_KEY       BTN_TOUCH            DOWN"),
    "BTN_TOUCH"
  );
  assert.equal(
    parseUserTouchEvent("/dev/input/event10: EV_ABS       ABS_MT_TRACKING_ID   0000001a"),
    "ABS_MT_TRACKING_ID"
  );
  assert.equal(
    parseUserTouchEvent("/dev/input/event10: EV_ABS       ABS_MT_POSITION_X    00001c40"),
    "ABS_MT_POSITION"
  );
  assert.equal(
    parseUserTouchEvent("/dev/input/event10: EV_ABS       ABS_MT_POSITION_Y    00003a20"),
    "ABS_MT_POSITION"
  );
  assert.equal(
    parseUserTouchEvent("/dev/input/event10: EV_ABS       ABS_MT_TRACKING_ID   ffffffff"),
    null
  );
  assert.equal(
    parseUserTouchEvent("/dev/input/event10: EV_KEY       BTN_TOUCH            UP"),
    null
  );
  assert.equal(
    parseUserTouchEvent("/dev/input/event8: EV_KEY       KEY_VOLUMEDOWN       DOWN"),
    null
  );
});

test("parsePhoneScreenLockOutput distinguishes locked screen from scrcpy black-screen", () => {
  // 正常亮屏解锁使用中
  const active = parsePhoneScreenLockOutput("  mWakefulness=Awake\n  mScreenState=ON\n  showing=false\n");
  assert.equal(active.awake, true);
  assert.equal(active.keyguardShowing, false);
  assert.equal(active.locked, false);

  // scrcpy 黑屏模式：物理屏 OFF，但系统 Awake 且未锁屏 -> 不算锁屏
  const blackScreen = parsePhoneScreenLockOutput("  mWakefulness=Awake\n  mScreenState=OFF\n  showing=false\n");
  assert.equal(blackScreen.awake, true);
  assert.equal(blackScreen.displayOn, false);
  assert.equal(blackScreen.locked, false);

  // 息屏休眠
  const dozing = parsePhoneScreenLockOutput("  mWakefulness=Dozing\n  mScreenState=OFF\n  showing=true\n");
  assert.equal(dozing.locked, true);

  // 亮屏但仍在锁屏界面
  const keyguard = parsePhoneScreenLockOutput("  mWakefulness=Awake\n  mScreenState=ON\n  mIsShowing=true\n");
  assert.equal(keyguard.locked, true);
});

test("startPhoneLockWaiter resets when unlocked early and fires once after stable lock", async () => {
  let step = 0;
  // 前两次锁屏、第 3 次解锁打断计时、随后持续锁屏直到稳定触发
  const states = [
    { ok: true, serial: "dev1", locked: true },
    { ok: true, serial: "dev1", locked: false },
    { ok: true, serial: "dev1", locked: true },
    { ok: true, serial: "dev1", locked: true },
    { ok: true, serial: "dev1", locked: true },
    { ok: true, serial: "dev1", locked: true }
  ];
  let firedCount = 0;
  let firedPayload = null;

  await new Promise((resolve, reject) => {
    let guard;
    const waiter = startPhoneLockWaiter({
      serial: "dev1",
      stableLockMs: 500,
      pollIntervalMs: 200,
      probeLockState: async () => states[Math.min(step++, states.length - 1)],
      onLockedStable: (info) => {
        clearTimeout(guard);
        firedCount += 1;
        firedPayload = info;
        resolve();
      }
    });
    guard = setTimeout(() => {
      waiter.stop();
      reject(new Error("waiter did not fire in time"));
    }, 3500);
  });

  assert.equal(firedCount, 1);
  assert.equal(firedPayload.serial, "dev1");
  assert.ok(firedPayload.lockedDurationMs >= 500);
});

test("startPhoneLockWaiter stop() prevents callback", async () => {
  let fired = false;
  const waiter = startPhoneLockWaiter({
    serial: "dev1",
    stableLockMs: 500,
    pollIntervalMs: 200,
    probeLockState: async () => ({ ok: true, serial: "dev1", locked: true }),
    onLockedStable: () => {
      fired = true;
    }
  });
  await new Promise((r) => setTimeout(r, 150));
  waiter.stop();
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(fired, false);
});

test("console-hub handles user_yield pause, auto-resume, and manual pause cancels auto-yield", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "autoyield-hub-"));
  let runCount = 0;
  let cancelCount = 0;
  let yieldWaiting = false;
  let secondRunHistory = [];
  let resolveSecondRun;
  let secondGuard;
  const secondRunDone = new Promise((resolve, reject) => {
    resolveSecondRun = () => {
      clearTimeout(secondGuard);
      resolve();
    };
    secondGuard = setTimeout(() => reject(new Error("second run did not execute in time")), 3000);
  });

  const hub = createConsoleHub({
    dataDir: tmpDir,
    htmlFile: path.join(__dirname, "..", "console-web.html"),
    coalesceMs: 20,
    runTask: async ({ history, onProgress }) => {
      runCount += 1;
      if (runCount === 1) {
        onProgress({ kind: "step", summary: "正在打开闲鱼4" });
        yieldWaiting = true;
        return {
          ok: false,
          aborted: true,
          abortReason: "检测到你触摸了手机屏幕",
          interruptedBy: "user_yield",
          stopMode: "pause"
        };
      }
      secondRunHistory = history;
      resolveSecondRun();
      return { ok: true, output: "已续跑完成" };
    },
    abortActiveTask: () => ({ aborted: false, displayName: "" }),
    getActiveTaskStatus: () => ({ active: false }),
    getBlackScreenStatus: () => ({ active: false, auto: false }),
    ensurePhoneBlackScreen: async () => ({ ok: true }),
    stopBlackScreenAndWake: async () => ({ ok: true }),
    setAutoBlackScreen: async () => {},
    getAutoYieldStatus: () => ({ enabled: true, resumeDelayMs: 3000, waitingForLock: yieldWaiting }),
    setAutoYield: async (p) => p,
    cancelAutoYield: () => {
      cancelCount += 1;
      const prev = yieldWaiting;
      yieldWaiting = false;
      return prev;
    },
    getPhoneStatus: async () => ({ devices: [] }),
    reconnectPhone: async () => ({ devices: [] }),
    parseInterruptCommand: () => null,
    parseInstantPhoneScreenCommand: () => null
  });

  try {
    await hub.handleSend({ sessionId: "main", text: "帮我回复闲鱼" });
    // 等待第一轮触发 user_yield 暂停
    await new Promise((r) => setTimeout(r, 120));
    let snap = await hub.getInitialState("main");
    assert.equal(snap.paused, true);
    assert.equal(snap.autoYield.waitingForLock, true);
    assert.ok(snap.messages.some((m) => m.text.includes("自动避让暂停")));

    // 模拟锁屏 3 秒后自动续跑
    yieldWaiting = false;
    await hub.handleResume("main", { autoResume: true, reason: "锁屏 3 秒后自动继续" });
    await secondRunDone;
    assert.equal(runCount, 2);
    assert.ok(secondRunHistory.some((h) => h.text.includes("正在打开闲鱼4")));

    // 手动点暂停必须调用 cancelAutoYield，绝不擅自重启
    yieldWaiting = true;
    const prevCancel = cancelCount;
    await hub.handlePause("main");
    assert.ok(cancelCount > prevCancel);
    assert.equal(yieldWaiting, false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("parseAdbDevicesDetailed and pickMonitorSerial prefer stable USB over wireless", () => {
  const out = [
    "List of devices attached",
    "100.64.0.10:5555   device product:phone_a model:MODEL_A device:dev_a transport_id:351",
    "MOCK_SERIAL_A      device usb:1-1 product:phone_a model:MODEL_A device:dev_a transport_id:12",
    "192.168.1.50:5555  offline transport_id:99"
  ].join("\n");
  const detailed = parseAdbDevicesDetailed(out);
  assert.equal(detailed.length, 2);
  assert.equal(detailed[0].serial, "100.64.0.10:5555");
  assert.equal(detailed[0].transportId, "351");
  assert.equal(detailed[0].isWireless, true);
  assert.equal(detailed[1].serial, "MOCK_SERIAL_A");
  assert.equal(detailed[1].transportId, "12");
  assert.equal(detailed[1].isWireless, false);

  assert.equal(pickMonitorSerial(detailed), "MOCK_SERIAL_A");
  assert.equal(pickMonitorSerial(detailed, "100.64.0.10:5555"), "100.64.0.10:5555");
  assert.equal(pickMonitorSerial([detailed[0]]), "100.64.0.10:5555");
});

test("startPhoneEmergencyStop auto-recovers after ADB offline, disconnect, and transport_id zombie", async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "autoyield-reconnect-"));
  const stateFile = path.join(tmpDir, "state.json");
  const countFile = path.join(tmpDir, "attach-count.txt");
  const fakeAdb = path.join(tmpDir, "fake-adb");

  await fs.writeFile(stateFile, JSON.stringify({ online: false, transportId: "1", dropFirst: true, zombieSecond: true, emitTouchOn: 3 }));
  await fs.writeFile(
    fakeAdb,
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));
if (args[0] === "devices") {
  console.log("List of devices attached");
  if (state.online) {
    console.log("100.64.0.10:5555   device product:phone_a model:MODEL_A transport_id:" + state.transportId);
  }
  process.exit(0);
}
if (args.includes("getevent")) {
  let count = 0;
  try { count = Number(fs.readFileSync(${JSON.stringify(countFile)}, "utf8").trim()) || 0; } catch {}
  count += 1;
  fs.writeFileSync(${JSON.stringify(countFile)}, String(count));
  console.log("add device 1: /dev/input/event10");
  if (count === 1 && state.dropFirst) {
    // 模拟无线 ADB 闪断导致 getevent 退出
    setTimeout(() => process.exit(1), 60);
    return;
  }
  if (count === 2 && state.zombieSecond) {
    // 模拟半开 TCP 僵尸流：进程不退出但 transport_id 已变更，靠 watchdog 检测到并重连
    setTimeout(() => {
      const next = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));
      next.transportId = "2";
      fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(next));
    }, 60);
    const keep = setInterval(() => {}, 10000);
    process.on("SIGTERM", () => { clearInterval(keep); process.exit(0); });
    return;
  }
  // 第 3 次重连成功后，发出用户触摸事件
  setTimeout(() => {
    console.log("/dev/input/event10: EV_KEY       BTN_TOUCH            DOWN");
  }, 50);
  const keep = setInterval(() => {}, 10000);
  process.on("SIGTERM", () => { clearInterval(keep); process.exit(0); });
}
`,
    { mode: 0o700 }
  );

  let monitor = null;
  t.after(async () => {
    if (monitor) monitor.stop();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  // 初始离线 -> 120ms 后上线
  setTimeout(async () => {
    const st = JSON.parse(await fs.readFile(stateFile, "utf8"));
    st.online = true;
    await fs.writeFile(stateFile, JSON.stringify(st));
  }, 120);

  const attaches = [];
  const disconnects = [];
  const operated = await new Promise((resolve, reject) => {
    const guard = setTimeout(() => {
      reject(new Error(`onUserOperate did not fire after reconnects (attaches=${attaches.length}, disconnects=${disconnects.length})`));
    }, 5000);
    monitor = startPhoneEmergencyStop({
      enabled: true,
      adbBin: fakeAdb,
      detectUserTouch: true,
      userTouchGraceMs: 0,
      reconnectDelayMs: 60,
      offlineRetryMs: 60,
      watchdogIntervalMs: 200,
      onAttach: (info) => attaches.push(info),
      onDisconnect: (info) => disconnects.push(info),
      onUserOperate: (info) => {
        clearTimeout(guard);
        resolve(info);
      }
    });
  });

  assert.equal(operated.kind, "touch");
  assert.equal(operated.serial, "100.64.0.10:5555");
  assert.ok(attaches.length >= 3, `expected >= 3 attaches, got ${attaches.length}`);
  assert.ok(disconnects.some((d) => d.reason === "transport_changed"), "watchdog should detect transport_changed");
});

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("killProcessTree and Gemini worker abort terminate detached grandchildren in separate process groups", async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "proc-tree-kill-"));
  const grandchildPidFile = path.join(tmpDir, "grandchild.pid");
  const fakeAgy = path.join(tmpDir, "agy");

  // 模拟 agy 启动独立进程组(detached: true)的 zsh/python 子任务，且子任务忽略 SIGTERM
  const grandchildScript = path.join(tmpDir, "grandchild.js");
  await fs.writeFile(
    grandchildScript,
    `process.on("SIGTERM", () => {});
require("node:fs").writeFileSync(${JSON.stringify(grandchildPidFile)}, String(process.pid));
setInterval(() => {}, 10000);
`,
    { mode: 0o700 }
  );
  await fs.writeFile(
    fakeAgy,
    `#!${process.execPath}
const { spawn } = require("node:child_process");
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", () => {
  const grandchild = spawn(process.execPath, [${JSON.stringify(grandchildScript)}], {
    detached: true,
    stdio: "ignore"
  });
  grandchild.unref();
});
`,
    { mode: 0o700 }
  );

  const pool = createGeminiWorkerPool({
    bin: fakeAgy,
    cwd: tmpDir,
    idleTtlMs: 30000,
    prewarmStandby: false
  });

  t.after(async () => {
    pool.disposeAll();
    try {
      const pid = Number((await fs.readFile(grandchildPidFile, "utf8")).trim());
      if (pid > 1) killProcessTree(pid, 0);
    } catch {}
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const controller = new AbortController();
  const turnPromise = pool.runTurn({
    sessionKey: "console:killtest",
    prompt: "RUN_CHILD",
    timeoutMs: 10000,
    signal: controller.signal
  });

  // 等待独立进程组孙进程启动
  let grandchildPid = 0;
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    try {
      const txt = (await fs.readFile(grandchildPidFile, "utf8")).trim();
      if (txt) {
        grandchildPid = Number(txt);
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.ok(grandchildPid > 1 && isPidAlive(grandchildPid), "detached grandchild should be running");

  // 触发避让暂停 abort
  controller.abort("检测到你触摸了手机屏幕");
  const res = await turnPromise;
  assert.equal(res.aborted, true);

  // 等待 SIGKILL sweep (150ms) 后确认独立进程组孙进程已被彻底杀掉
  const killDeadline = Date.now() + 1500;
  while (Date.now() < killDeadline && isPidAlive(grandchildPid)) {
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(isPidAlive(grandchildPid), false, `detached grandchild pid ${grandchildPid} survived abort!`);
});

test("fast-phone.py aborts immediately when phone-control-state.json is blocked", async (t) => {
  const scriptPath = path.join(__dirname, "..", "scripts", "fast-phone.py");
  const stateFile = path.join(__dirname, "..", "data", "phone-control-state.json");
  let priorContent = null;
  try {
    priorContent = await fs.readFile(stateFile, "utf8");
  } catch {}
  t.after(async () => {
    if (priorContent !== null) {
      await fs.writeFile(stateFile, priorContent);
    } else {
      await fs.rm(stateFile, { force: true });
    }
  });

  await fs.mkdir(path.dirname(stateFile), { recursive: true });
  await fs.writeFile(
    stateFile,
    JSON.stringify({ blocked: true, reason: "测试避让锁", blockedAt: Date.now() })
  );

  const proc = await new Promise((resolve) => {
    const child = spawn("python3", [scriptPath, "do", "sleep 0.2"], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("close", (code) => resolve({ code, stderr }));
  });

  assert.equal(proc.code, 130);
  assert.match(proc.stderr, /ABORTED_BY_USER_YIELD/);

  // Persistent manual control lock must remain active even if blockedAt is hours old (>120s TTL)
  await fs.writeFile(
    stateFile,
    JSON.stringify({
      blocked: true,
      persistent: true,
      source: "manual_lock",
      reason: "手机端已开启「禁止电脑操控」",
      blockedAt: Date.now() - 3600_000
    })
  );

  const procPersistent = await new Promise((resolve) => {
    const child = spawn("python3", [scriptPath, "do", "sleep 0.2"], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("close", (code) => resolve({ code, stderr }));
  });

  assert.equal(procPersistent.code, 130);
  assert.match(procPersistent.stderr, /ABORTED_BY_MANUAL_LOCK/);
});

test("ensurePhoneReverseTunnel & reconnectPhoneAdb enforce allowedDeviceSerial, remotePort, and disableMdns", async (t) => {
  const { ensurePhoneReverseTunnel, reconnectPhoneAdb } = require("../phone-estop");
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "adb-iso-test-"));
  const logFile = path.join(tmpDir, "adb.log");
  const fakeAdb = path.join(tmpDir, "fake-adb.js");

  await fs.writeFile(
    fakeAdb,
    `#!/usr/bin/env node
const fs = require("fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, args.join(" ") + "\\n");
if (args[0] === "devices") {
  console.log("List of devices attached\\n100.64.0.10:5555\\tdevice\\n100.64.0.20:5555\\tdevice\\n");
  process.exit(0);
}
if (args[0] === "mdns") {
  console.log("adb-phone-b\\t_adb._tcp\\t192.168.1.99:5555");
  process.exit(0);
}
if (args[0] === "connect") {
  console.log("connected to " + args[1]);
  process.exit(0);
}
if (args[0] === "disconnect") {
  console.log("disconnected " + args[1]);
  process.exit(0);
}
if (args[0] === "-s" && args[2] === "shell" && args[3] === "getprop") {
  const map = {
    "100.64.0.10:5555": "MOCK_SERIAL_A",
    "100.64.0.20:5555": "MOCK_SERIAL_B",
    "192.168.1.99:5555": "MOCK_SERIAL_B"
  };
  console.log(map[args[1]] || "");
  process.exit(0);
}
if (args[0] === "-s" && args[2] === "reverse") {
  process.exit(0);
}
process.exit(0);
`,
    { mode: 0o755 }
  );
  t.after(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  const rev = await ensurePhoneReverseTunnel({
    adbBin: fakeAdb,
    allowedDeviceSerial: "MOCK_SERIAL_A",
    port: 4370,
    remotePort: 4372
  });
  assert.equal(rev.ok, true);
  assert.deepEqual(rev.serials, ["100.64.0.10:5555"]);
  assert.equal(rev.remotePort, 4372);

  const reconn = await reconnectPhoneAdb({
    adbBin: fakeAdb,
    knownEndpoints: ["100.64.0.10:5555", "192.168.1.99:5555"],
    disableMdns: true,
    allowedDeviceSerial: "MOCK_SERIAL_A"
  });
  assert.deepEqual(reconn.devices, ["100.64.0.10:5555"]);

  const calls = (await fs.readFile(logFile, "utf8")).trim().split("\n");
  assert.ok(calls.some((c) => c === "-s 100.64.0.10:5555 reverse tcp:4372 tcp:4370"));
  assert.ok(!calls.some((c) => c.includes("100.64.0.20:5555 reverse")));
  assert.ok(!calls.some((c) => c.startsWith("mdns ")));
  // 多设备共存保护：绝不主动 disconnect 未纳入本机 knownEndpoints 的其他已在线设备
  assert.ok(!calls.some((c) => c === "disconnect 100.64.0.20:5555"));
  // 若 knownEndpoints 中混入了其他序列号设备，connect 后校验不匹配时仍应断开
  assert.ok(calls.some((c) => c === "disconnect 192.168.1.99:5555"));
});
