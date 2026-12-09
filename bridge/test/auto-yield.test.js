const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const {
  parseUserTouchEvent,
  parsePhoneScreenLockOutput,
  startPhoneLockWaiter
} = require("../phone-estop");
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
