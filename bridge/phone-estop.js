const { spawn, execFile } = require("node:child_process");
const { createInterface } = require("node:readline");

const ESTOP_KEYS = new Set(["KEY_VOLUMEDOWN", "KEY_VOLUMEUP"]);

function parseKeyDownEvent(line) {
  const match = String(line || "").match(/\bEV_KEY\s+(KEY_VOLUMEDOWN|KEY_VOLUMEUP)\s+DOWN\b/);
  return match ? match[1] : null;
}

function parseUserTouchEvent(line) {
  const text = String(line || "");
  if (/\bEV_KEY\s+BTN_TOUCH\s+DOWN\b/.test(text)) {
    return "BTN_TOUCH";
  }
  const mtMatch = text.match(/\bEV_ABS\s+ABS_MT_TRACKING_ID\s+([0-9a-fA-F]+)\b/);
  if (mtMatch && mtMatch[1].toLowerCase() !== "ffffffff") {
    return "ABS_MT_TRACKING_ID";
  }
  return null;
}

function parsePhoneScreenLockOutput(stdout) {
  const text = String(stdout || "");
  const wakeMatch = text.match(/\bmWakefulness=(\w+)/);
  const screenMatch = text.match(/\b(?:mScreenState=|Display Power:\s*state=)(\w+)/);
  const showingMatch = text.match(/\b(?:showing|mIsShowing)=(true|false)\b/);

  const awake = wakeMatch ? wakeMatch[1] === "Awake" : null;
  const displayOn = screenMatch
    ? screenMatch[1] === "ON"
      ? true
      : /^(OFF|DOZE|SUSPEND)$/i.test(screenMatch[1])
        ? false
        : null
    : null;
  const keyguardShowing = showingMatch ? showingMatch[1] === "true" : null;

  // 注意：scrcpy 黑屏模式下 displayOn=false，但 awake=true 且 keyguardShowing=false，不算锁屏。
  // 只有真正息屏休眠 (awake=false) 或锁屏界面出现 (keyguardShowing=true) 才算锁屏。
  let locked = null;
  if (awake === false || keyguardShowing === true) {
    locked = true;
  } else if (awake === true && keyguardShowing === false) {
    locked = false;
  } else if (awake === true && keyguardShowing === null && displayOn === true) {
    locked = false;
  }

  return { awake, displayOn, keyguardShowing, locked };
}

function createBurstDetector({ threshold = 3, windowMs = 2500 } = {}) {
  const countNeeded = Math.max(2, Number.isFinite(threshold) ? Math.floor(threshold) : 3);
  const windowLimit = Math.max(500, Number.isFinite(windowMs) ? Math.floor(windowMs) : 2500);
  const timestampsByKey = new Map();

  return function push(key, now = Date.now()) {
    if (!ESTOP_KEYS.has(key)) return null;
    const prev = timestampsByKey.get(key) || [];
    const recent = prev.filter((ts) => now - ts <= windowLimit);
    recent.push(now);
    timestampsByKey.set(key, recent);
    if (recent.length >= countNeeded) {
      timestampsByKey.delete(key);
      return {
        key,
        count: recent.length,
        label: key === "KEY_VOLUMEDOWN" ? "音量下键" : "音量上键"
      };
    }
    return null;
  };
}

function parseAdbDevices(stdout) {
  const devices = [];
  for (const rawLine of String(stdout || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("List of devices")) continue;
    const parts = line.split(/\s+/);
    if (parts.length >= 2 && parts[1] === "device") {
      devices.push(parts[0]);
    }
  }
  return devices;
}

function pickAdbSerial(devices, preferredSerial = "") {
  if (!Array.isArray(devices) || devices.length === 0) return "";
  const preferred = String(preferredSerial || "").trim();
  if (preferred && devices.includes(preferred)) return preferred;
  const wireless = devices.find((serial) => serial.includes(":"));
  return wireless || devices[0];
}

function resolveTargetSerial(adbBin, preferredSerial) {
  return new Promise((resolve) => {
    execFile(adbBin, ["devices"], { timeout: 2500 }, (error, stdout) => {
      if (error) {
        resolve("");
        return;
      }
      resolve(pickAdbSerial(parseAdbDevices(stdout), preferredSerial));
    });
  });
}

function killChildQuietly(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform !== "win32" && child.pid) {
      process.kill(-child.pid, "SIGTERM");
    } else {
      child.kill("SIGTERM");
    }
  } catch {
    try { child.kill("SIGTERM"); } catch {}
  }
  const killTimer = setTimeout(() => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      if (process.platform !== "win32" && child.pid) {
        process.kill(-child.pid, "SIGKILL");
      } else {
        child.kill("SIGKILL");
      }
    } catch {
      try { child.kill("SIGKILL"); } catch {}
    }
  }, 300);
  killTimer.unref();
}

function startPhoneEmergencyStop({
  enabled = false,
  adbBin = "adb",
  serial = "",
  threshold = 3,
  windowMs = 2500,
  onTrigger = () => {},
  detectUserTouch = false,
  userTouchGraceMs = 900,
  isBlackScreenActive = () => false,
  onUserOperate = () => {}
} = {}) {
  if (!enabled && !detectUserTouch) {
    return { stop() {} };
  }

  let stopped = false;
  let triggered = false;
  let child = null;
  let rl = null;
  const startedAt = Date.now();
  const grace = Math.max(0, Number.isFinite(userTouchGraceMs) ? userTouchGraceMs : 900);
  const detectBurst = createBurstDetector({ threshold, windowMs });

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (rl) {
      try { rl.close(); } catch {}
      rl = null;
    }
    if (child) {
      killChildQuietly(child);
      child = null;
    }
  };

  const fireUserOperate = (targetSerial, kind, reason) => {
    if (stopped || triggered) return;
    triggered = true;
    stop();
    onUserOperate({ serial: targetSerial, kind, reason });
  };

  resolveTargetSerial(adbBin, serial)
    .then((targetSerial) => {
      if (stopped || !targetSerial) return;
      const args = ["-s", targetSerial, "shell", "getevent", "-l"];
      const spawned = spawn(adbBin, args, {
        stdio: ["ignore", "pipe", "ignore"],
        detached: process.platform !== "win32"
      });
      child = spawned;

      spawned.on("error", () => {
        if (child === spawned) child = null;
      });
      spawned.on("close", () => {
        if (child === spawned) child = null;
      });

      rl = createInterface({ input: spawned.stdout, crlfDelay: Infinity });
      rl.on("line", (line) => {
        if (stopped || triggered) return;

        // 1. 物理音量键连按急停（优先级最高）
        if (enabled) {
          const key = parseKeyDownEvent(line);
          if (key) {
            const burst = detectBurst(key);
            if (burst) {
              triggered = true;
              stop();
              onTrigger({
                key: burst.key,
                count: burst.count,
                serial: targetSerial,
                reason: `手机连按 ${burst.count} 次${burst.label}`
              });
            }
            return;
          }
        }

        // 2. 用户操作手机自动避让（单进程共享同一条 getevent -l，零额外开销）
        if (detectUserTouch && Date.now() - startedAt >= grace) {
          const touch = parseUserTouchEvent(line);
          if (touch) {
            if (!isBlackScreenActive()) {
              fireUserOperate(targetSerial, "touch", "检测到你触摸了手机屏幕");
            }
            return;
          }
          if (/\bEV_KEY\s+KEY_POWER\s+UP\b/.test(line) && isBlackScreenActive()) {
            const t = setTimeout(async () => {
              if (stopped || triggered) return;
              const isOn = await getPhoneDisplayOn({ adbBin, serial: targetSerial }).catch(() => null);
              if (!stopped && !triggered && isOn === true) {
                fireUserOperate(targetSerial, "power_wake", "检测到你按下电源键点亮了屏幕");
              }
            }, 400);
            t.unref();
          }
        }
      });
    })
    .catch(() => {});

  return { stop };
}

function parseMdnsEndpoints(stdout) {
  const endpoints = [];
  for (const rawLine of String(stdout || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("List of")) continue;
    const match = line.match(/(_adb-tls-connect\._tcp|_adb\._tcp)\s+([0-9a-fA-F:.]+:\d+)/);
    if (match) {
      endpoints.push({ service: match[1], address: match[2] });
    }
  }
  endpoints.sort((a, b) => {
    const aTls = a.service === "_adb-tls-connect._tcp" ? 0 : 1;
    const bTls = b.service === "_adb-tls-connect._tcp" ? 0 : 1;
    return aTls - bTls;
  });
  return endpoints;
}

function execAdb(adbBin, args, timeout = 5000) {
  return new Promise((resolve) => {
    execFile(adbBin, args, { timeout }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        stdout: String(stdout || ""),
        stderr: String(stderr || ""),
        error: error ? error.message : ""
      });
    });
  });
}

async function reconnectPhoneAdb({ adbBin = "adb", knownEndpoints = [], extraAddress = "", forceDisconnectAll = false } = {}) {
  const candidates = [];
  const addCandidate = (addr) => {
    const normalized = String(addr || "").trim();
    if (!normalized) return;
    const withPort = normalized.includes(":") ? normalized : `${normalized}:5555`;
    if (!candidates.includes(withPort)) candidates.push(withPort);
  };

  // 先清理处于 offline（或反向隧道失败需要强制重连）的无线 ADB 连接，避免 adb connect 卡死在 already connected
  const initialRes = await execAdb(adbBin, ["devices"], 3000);
  if (initialRes.ok) {
    for (const rawLine of initialRes.stdout.split(/\r?\n/)) {
      const parts = rawLine.trim().split(/\s+/);
      if (parts.length >= 2 && parts[0].includes(":") && (forceDisconnectAll || parts[1] !== "device")) {
        await execAdb(adbBin, ["disconnect", parts[0]], 2000);
        addCandidate(parts[0]);
      }
    }
  }

  if (extraAddress) addCandidate(extraAddress);

  const mdns = await execAdb(adbBin, ["mdns", "services"], 3000);
  if (mdns.ok) {
    for (const item of parseMdnsEndpoints(mdns.stdout)) {
      addCandidate(item.address);
    }
  }

  for (const addr of knownEndpoints || []) {
    addCandidate(addr);
  }

  const attempts = [];
  for (const addr of candidates) {
    const res = await execAdb(adbBin, ["connect", addr], 4000);
    const msg = `${res.stdout} ${res.stderr}`.trim();
    const ok = res.ok && /connected to|already connected/i.test(msg);
    attempts.push({ address: addr, ok, message: msg || res.error });
  }

  const devRes = await execAdb(adbBin, ["devices"], 3000);
  const devices = devRes.ok ? parseAdbDevices(devRes.stdout) : [];
  return { devices, attempts };
}

async function getPhoneAdbStatus({ adbBin = "adb", preferredSerial = "" } = {}) {
  const devRes = await execAdb(adbBin, ["devices"], 3000);
  if (!devRes.ok) {
    return { devices: [], activeSerial: "", error: devRes.error || devRes.stderr.trim() };
  }
  const devices = parseAdbDevices(devRes.stdout);
  const activeSerial = pickAdbSerial(devices, preferredSerial);
  if (!activeSerial) {
    return { devices, activeSerial: "", error: "" };
  }
  const infoRes = await execAdb(
    adbBin,
    ["-s", activeSerial, "shell", "echo model=$(getprop ro.product.model); dumpsys battery | grep -m1 level:; dumpsys power | grep -m1 mWakefulness="],
    4000
  );
  return {
    devices,
    activeSerial,
    details: infoRes.ok ? infoRes.stdout.trim() : "",
    error: infoRes.ok ? "" : infoRes.error
  };
}

async function startPhoneBlackScreen({
  adbBin = "adb",
  scrcpyBin = "scrcpy",
  preferredSerial = "",
  onExit = () => {}
} = {}) {
  const targetSerial = await resolveTargetSerial(adbBin, preferredSerial);
  if (!targetSerial) {
    return {
      ok: false,
      serial: "",
      error: "未检测到在线的 ADB 手机。请先确认手机已连接或发送“重连手机”。"
    };
  }

  return new Promise((resolve) => {
    const args = [
      "-s",
      targetSerial,
      "--no-video",
      "--no-audio",
      "--no-window",
      "--turn-screen-off",
      "--stay-awake"
    ];
    let settled = false;
    let output = "";
    let child;
    try {
      child = spawn(scrcpyBin, args, {
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32"
      });
    } catch (error) {
      resolve({ ok: false, serial: targetSerial, error: error.message || "无法启动 scrcpy" });
      return;
    }

    const finishSuccess = () => {
      if (settled) return;
      settled = true;
      clearTimeout(readyTimer);
      resolve({
        ok: true,
        serial: targetSerial,
        child,
        stop: () => killChildQuietly(child)
      });
    };

    const finishError = (message) => {
      if (settled) return;
      settled = true;
      clearTimeout(readyTimer);
      killChildQuietly(child);
      resolve({ ok: false, serial: targetSerial, error: message });
    };

    const onChunk = (chunk) => {
      output = (output + chunk.toString("utf8")).slice(-2000);
      if (/Device display turned off/i.test(output)) {
        finishSuccess();
      }
    };

    child.stdout.on("data", onChunk);
    child.stderr.on("data", onChunk);

    child.on("error", (error) => {
      if (!settled) {
        finishError(error.code === "ENOENT" ? `找不到 ${scrcpyBin}，请先安装 scrcpy。` : error.message);
      }
      onExit({ serial: targetSerial, error: error.message });
    });

    child.on("close", (code, signal) => {
      if (!settled) {
        finishError(output.trim() || `scrcpy 启动失败（退出码 ${code ?? signal ?? "unknown"}）。`);
      }
      onExit({ serial: targetSerial, code, signal });
    });

    const readyTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        finishSuccess();
      } else {
        finishError(output.trim() || "scrcpy 未能保持黑屏状态。");
      }
    }, 3500);
    readyTimer.unref();
  });
}

async function getPhoneDisplayOn({ adbBin = "adb", serial = "", preferredSerial = "" } = {}) {
  const targetSerial = serial || (await resolveTargetSerial(adbBin, preferredSerial));
  if (!targetSerial) return null;
  const res = await execAdb(
    adbBin,
    ["-s", targetSerial, "shell", "dumpsys display | grep -m1 -E 'mScreenState=|Display Power: state='"],
    2500
  );
  if (!res.ok) return null;
  const out = res.stdout.trim();
  if (/\bON\b/.test(out)) return true;
  if (/\b(OFF|DOZE|SUSPEND)\b/.test(out)) return false;
  return null;
}

function startPowerKeyMonitor({ adbBin = "adb", serial = "", onPowerWake = () => {} } = {}) {
  if (!serial) return { stop() {} };
  let stopped = false;
  let child = null;
  let rl = null;
  const startedAt = Date.now();

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (rl) {
      try { rl.close(); } catch {}
      rl = null;
    }
    if (child) {
      killChildQuietly(child);
      child = null;
    }
  };

  try {
    child = spawn(adbBin, ["-s", serial, "shell", "getevent", "-l"], {
      stdio: ["ignore", "pipe", "ignore"],
      detached: process.platform !== "win32"
    });
    child.on("error", () => { child = null; });
    child.on("close", () => { child = null; });
    rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (stopped) return;
      if (Date.now() - startedAt < 2000) return;
      if (/\bEV_KEY\s+KEY_POWER\s+UP\b/.test(line)) {
        // 用户按下物理电源键后延迟检测屏幕是否已点亮
        const t = setTimeout(async () => {
          if (stopped) return;
          const isOn = await getPhoneDisplayOn({ adbBin, serial }).catch(() => null);
          if (!stopped && isOn === true) {
            stop();
            onPowerWake({ serial, reason: "power_key_wake" });
          }
        }, 450);
        t.unref();
      }
    });
  } catch {}

  return { stop };
}

async function getPhoneScreenLockState({ adbBin = "adb", serial = "", preferredSerial = "" } = {}) {
  const targetSerial = serial || (await resolveTargetSerial(adbBin, preferredSerial));
  if (!targetSerial) {
    return { ok: false, serial: "", awake: null, displayOn: null, keyguardShowing: null, locked: null };
  }
  const res = await execAdb(
    adbBin,
    [
      "-s",
      targetSerial,
      "shell",
      "dumpsys power 2>/dev/null | grep -m1 mWakefulness=; dumpsys display 2>/dev/null | grep -m1 -E 'mScreenState=|Display Power: state='; dumpsys window policy 2>/dev/null | grep -m1 -E 'showing=|mIsShowing='"
    ],
    3000
  );
  if (!res.ok) {
    return { ok: false, serial: targetSerial, awake: null, displayOn: null, keyguardShowing: null, locked: null };
  }
  return { ok: true, serial: targetSerial, ...parsePhoneScreenLockOutput(res.stdout) };
}

function startPhoneUserActivityMonitor({
  enabled = true,
  adbBin = "adb",
  serial = "",
  graceMs = 900,
  isBlackScreenActive = () => false,
  onUserOperate = () => {}
} = {}) {
  if (!enabled) {
    return { stop() {} };
  }

  let stopped = false;
  let triggered = false;
  let child = null;
  let rl = null;
  const startedAt = Date.now();
  const grace = Math.max(0, Number.isFinite(graceMs) ? graceMs : 900);

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (rl) {
      try { rl.close(); } catch {}
      rl = null;
    }
    if (child) {
      killChildQuietly(child);
      child = null;
    }
  };

  const fire = (targetSerial, kind, reason) => {
    if (stopped || triggered) return;
    triggered = true;
    stop();
    onUserOperate({ serial: targetSerial, kind, reason });
  };

  resolveTargetSerial(adbBin, serial)
    .then((targetSerial) => {
      if (stopped || !targetSerial) return;
      const spawned = spawn(adbBin, ["-s", targetSerial, "shell", "getevent", "-l"], {
        stdio: ["ignore", "pipe", "ignore"],
        detached: process.platform !== "win32"
      });
      child = spawned;
      spawned.on("error", () => {
        if (child === spawned) child = null;
      });
      spawned.on("close", () => {
        if (child === spawned) child = null;
      });

      rl = createInterface({ input: spawned.stdout, crlfDelay: Infinity });
      rl.on("line", (line) => {
        if (stopped || triggered) return;
        if (Date.now() - startedAt < grace) return;

        // 1. 物理触摸屏事件（仅真人手指触发，ADB/uiautomator/scrcpy 注入绝不会触发）
        const touch = parseUserTouchEvent(line);
        if (touch) {
          if (!isBlackScreenActive()) {
            fire(targetSerial, "touch", "检测到你触摸了手机屏幕");
          }
          return;
        }

        // 2. 物理电源键抬起：若在黑屏模式下被用户按下点亮屏幕，也视为用户接管手机
        if (/\bEV_KEY\s+KEY_POWER\s+UP\b/.test(line) && isBlackScreenActive()) {
          const t = setTimeout(async () => {
            if (stopped || triggered) return;
            const isOn = await getPhoneDisplayOn({ adbBin, serial: targetSerial }).catch(() => null);
            if (!stopped && !triggered && isOn === true) {
              fire(targetSerial, "power_wake", "检测到你按下电源键点亮了屏幕");
            }
          }, 400);
          t.unref();
        }
      });
    })
    .catch(() => {});

  return { stop };
}

function startPhoneLockWaiter({
  adbBin = "adb",
  serial = "",
  preferredSerial = "",
  stableLockMs = 3000,
  pollIntervalMs = 700,
  probeLockState = null,
  onLockedStable = () => {}
} = {}) {
  let stopped = false;
  let fired = false;
  let timer = null;
  let lockedSince = null;
  const requiredMs = Math.max(500, Number.isFinite(stableLockMs) ? stableLockMs : 3000);
  const intervalMs = Math.max(200, Number.isFinite(pollIntervalMs) ? pollIntervalMs : 700);
  const doProbe =
    typeof probeLockState === "function"
      ? probeLockState
      : () => getPhoneScreenLockState({ adbBin, serial, preferredSerial });

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const scheduleNext = (ms) => {
    if (stopped || fired) return;
    timer = setTimeout(tick, ms);
    timer.unref();
  };

  const tick = async () => {
    if (stopped || fired) return;
    try {
      const st = await doProbe();
      if (stopped || fired) return;
      if (st && st.ok) {
        if (st.locked === true) {
          const now = Date.now();
          if (lockedSince === null) {
            lockedSince = now;
          }
          const elapsed = now - lockedSince;
          if (elapsed >= requiredMs) {
            fired = true;
            stop();
            onLockedStable({ serial: st.serial || serial || "", lockedDurationMs: elapsed });
            return;
          }
          // 临近阈值时缩短轮询间隔，保证 3 秒精准触发
          const remain = Math.max(150, requiredMs - elapsed);
          scheduleNext(Math.min(intervalMs, remain));
          return;
        }
        if (st.locked === false) {
          lockedSince = null;
        }
      }
    } catch {}
    scheduleNext(intervalMs);
  };

  // 先延迟一小会再开始检测，避免暂停瞬间的状态抖动
  scheduleNext(Math.min(intervalMs, 500));

  return { stop };
}

async function wakePhoneScreen({ adbBin = "adb", serial = "", preferredSerial = "" } = {}) {
  const targetSerial = serial || (await resolveTargetSerial(adbBin, preferredSerial));
  if (!targetSerial) return { ok: false, serial: "" };
  const res = await execAdb(adbBin, ["-s", targetSerial, "shell", "input", "keyevent", "KEYCODE_WAKEUP"], 3000);
  return { ok: res.ok, serial: targetSerial };
}

function isAdbIme(ime) {
  return /adbkeyboard|adbime/i.test(String(ime || ""));
}

function pickPreferredUserIme(availableImes, { preferredIme = "", previousIme = "" } = {}) {
  const list = (Array.isArray(availableImes) ? availableImes : [])
    .map((s) => String(s || "").trim())
    .filter(Boolean);
  const nonAdb = list.filter((ime) => !isAdbIme(ime));

  const pref = String(preferredIme || "").trim();
  if (pref && !isAdbIme(pref) && (list.length === 0 || list.includes(pref))) {
    return pref;
  }

  // 优先微信输入法（WeType）
  const wetype = nonAdb.find((ime) => /wetype/i.test(ime));
  if (wetype) return wetype;

  // 其次恢复任务开始前的原输入法
  const prev = String(previousIme || "").trim();
  if (prev && !isAdbIme(prev) && (list.length === 0 || list.includes(prev))) {
    return prev;
  }

  // 常见中文输入法兜底，避免停留在 ADB 输入法
  for (const pattern of [/doubaoime/i, /sogou/i, /baidu/i, /iflytek/i]) {
    const match = nonAdb.find((ime) => pattern.test(ime));
    if (match) return match;
  }
  return nonAdb[0] || "";
}

async function capturePhoneIme({ adbBin = "adb", serial = "", preferredSerial = "" } = {}) {
  const targetSerial = serial || (await resolveTargetSerial(adbBin, preferredSerial));
  if (!targetSerial) return { serial: "", ime: "" };
  const res = await execAdb(
    adbBin,
    ["-s", targetSerial, "shell", "settings get secure default_input_method"],
    3000
  );
  const current = res.ok ? res.stdout.trim().split(/\r?\n/)[0].trim() : "";
  return { serial: targetSerial, ime: current && !isAdbIme(current) ? current : "" };
}

async function restorePhoneIme({
  adbBin = "adb",
  serial = "",
  preferredSerial = "",
  preferredIme = "",
  previousIme = ""
} = {}) {
  const targetSerial = serial || (await resolveTargetSerial(adbBin, preferredSerial));
  if (!targetSerial) return { ok: false, changed: false, serial: "", ime: "" };

  const probe = await execAdb(
    adbBin,
    [
      "-s",
      targetSerial,
      "shell",
      "cur=$(settings get secure default_input_method); echo CUR=$cur; ime list -s"
    ],
    4000
  );
  if (!probe.ok) return { ok: false, changed: false, serial: targetSerial, ime: "" };

  let currentIme = "";
  const available = [];
  for (const raw of probe.stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("CUR=")) {
      currentIme = line.slice(4).trim();
    } else if (line.includes("/")) {
      available.push(line);
    }
  }

  // 当前不是 ADB 输入法时不需要强行改动
  if (!isAdbIme(currentIme)) {
    return { ok: true, changed: false, serial: targetSerial, ime: currentIme };
  }

  const targetIme = pickPreferredUserIme(available, { preferredIme, previousIme });
  if (!targetIme) {
    return { ok: false, changed: false, serial: targetSerial, ime: currentIme };
  }

  const setRes = await execAdb(adbBin, ["-s", targetSerial, "shell", "ime", "set", targetIme], 3000);
  return { ok: setRes.ok, changed: setRes.ok, serial: targetSerial, ime: targetIme };
}

const usbTcpipCheckedAt = new Map();

async function ensurePhoneReverseTunnel({ adbBin = "adb", preferredSerial = "", port = 4370, autoEnableTcpip = false } = {}) {
  const devRes = await execAdb(adbBin, ["devices"], 3000);
  if (!devRes.ok) return { ok: false, serial: "", serials: [], error: devRes.error || "adb_failed" };
  const devices = parseAdbDevices(devRes.stdout);
  if (devices.length === 0) return { ok: false, serial: "", serials: [], error: "no_device" };

  // 若 USB 设备重启后 5555 无线端口被清空，自动开启 adb tcpip 5555（拔线后可直接 4G/Tailscale 无线连，无需 WLAN）
  let enabledTcpipSerial = "";
  if (autoEnableTcpip) {
    const now = Date.now();
    for (const serial of devices) {
      if (serial.includes(":")) continue;
      if (now - (usbTcpipCheckedAt.get(serial) || 0) < 30000) continue;
      usbTcpipCheckedAt.set(serial, now);
      const prop = await execAdb(adbBin, ["-s", serial, "shell", "getprop", "service.adb.tcp.port"], 2500);
      if (prop.ok && prop.stdout.trim() !== "5555") {
        const tc = await execAdb(adbBin, ["-s", serial, "tcpip", "5555"], 5000);
        if (tc.ok) {
          enabledTcpipSerial = serial;
          await new Promise((r) => setTimeout(r, 2200));
        }
      }
    }
  }

  // 给所有在线设备（USB + 无线）同时建立反向隧道，避免插上 USB 时只给失效无线设备建隧道
  const p = Number(port) || 4370;
  const succeeded = [];
  let lastError = "";
  for (const serial of devices) {
    const res = await execAdb(adbBin, ["-s", serial, "reverse", `tcp:${p}`, `tcp:${p}`], 3500);
    if (res.ok) {
      succeeded.push(serial);
    } else {
      lastError = (res.stderr || res.error).trim();
    }
  }
  const primary = pickAdbSerial(succeeded, preferredSerial) || succeeded[0] || "";
  return {
    ok: succeeded.length > 0,
    serial: primary,
    serials: succeeded,
    enabledTcpipSerial,
    port: p,
    error: succeeded.length > 0 ? "" : (lastError || "reverse_failed")
  };
}

module.exports = {
  parseKeyDownEvent,
  parseUserTouchEvent,
  parsePhoneScreenLockOutput,
  createBurstDetector,
  parseAdbDevices,
  parseMdnsEndpoints,
  pickAdbSerial,
  isAdbIme,
  pickPreferredUserIme,
  capturePhoneIme,
  restorePhoneIme,
  reconnectPhoneAdb,
  getPhoneAdbStatus,
  startPhoneBlackScreen,
  getPhoneDisplayOn,
  getPhoneScreenLockState,
  startPowerKeyMonitor,
  startPhoneUserActivityMonitor,
  startPhoneLockWaiter,
  wakePhoneScreen,
  ensurePhoneReverseTunnel,
  startPhoneEmergencyStop
};
