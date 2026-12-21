const { spawn, execFile } = require("node:child_process");
const { createInterface } = require("node:readline");
const { killProcessTree } = require("./process-tree");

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
  if (/\bEV_ABS\s+ABS_MT_POSITION_[XY]\s+[0-9a-fA-F]+\b/.test(text)) {
    return "ABS_MT_POSITION";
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
  return parseAdbDevicesDetailed(stdout).map((item) => item.serial);
}

function parseAdbDevicesDetailed(stdout) {
  const devices = [];
  for (const rawLine of String(stdout || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("List of devices")) continue;
    const parts = line.split(/\s+/);
    if (parts.length >= 2 && parts[1] === "device") {
      const serial = parts[0];
      const transportMatch = line.match(/\btransport_id:(\S+)/);
      devices.push({
        serial,
        transportId: transportMatch ? transportMatch[1] : "",
        isWireless: serial.includes(":")
      });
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

function pickMonitorSerial(devicesOrEntries, preferredSerial = "") {
  if (!Array.isArray(devicesOrEntries) || devicesOrEntries.length === 0) return "";
  const serials = devicesOrEntries
    .map((item) => (typeof item === "string" ? item : item?.serial || ""))
    .filter(Boolean);
  if (serials.length === 0) return "";
  const preferred = String(preferredSerial || "").trim();
  if (preferred && serials.includes(preferred)) return preferred;
  // 监听事件流优先选择稳定的 USB 连接（零断连/低延迟），无 USB 时自动用无线 ADB
  const usb = serials.find((s) => !s.includes(":"));
  return usb || serials[0];
}

const deviceHwSerialCache = new Map();
const DEVICE_HW_SERIAL_TTL_MS = 30000;

async function getDeviceHardwareSerial(adbBin, serial) {
  const s = String(serial || "").trim();
  if (!s) return "";
  if (!s.includes(":")) return s;
  const cached = deviceHwSerialCache.get(s);
  if (cached && Date.now() - cached.ts < DEVICE_HW_SERIAL_TTL_MS) {
    return cached.hwSerial;
  }
  const res = await execAdb(adbBin, ["-s", s, "shell", "getprop", "ro.serialno"], 2500);
  const hwSerial = res.ok ? res.stdout.trim().split(/\r?\n/)[0].trim() : "";
  if (hwSerial) {
    deviceHwSerialCache.set(s, { hwSerial, ts: Date.now() });
  }
  return hwSerial;
}

async function filterAllowedDevices(adbBin, devicesOrEntries, allowedDeviceSerial = "") {
  const allowed = String(allowedDeviceSerial || "").trim();
  if (!allowed || !Array.isArray(devicesOrEntries) || devicesOrEntries.length === 0) {
    return Array.isArray(devicesOrEntries) ? devicesOrEntries : [];
  }
  const out = [];
  for (const item of devicesOrEntries) {
    const serial = typeof item === "string" ? item : item?.serial || "";
    if (!serial) continue;
    if (!serial.includes(":")) {
      if (serial === allowed) out.push(item);
      continue;
    }
    const hw = await getDeviceHardwareSerial(adbBin, serial);
    if (hw === allowed) {
      out.push(item);
    }
  }
  return out;
}

function listAdbDevicesDetailed(adbBin, allowedDeviceSerial = "") {
  return new Promise((resolve) => {
    execFile(adbBin, ["devices", "-l"], { timeout: 2500 }, async (error, stdout) => {
      if (error) {
        resolve([]);
        return;
      }
      const parsed = parseAdbDevicesDetailed(stdout);
      resolve(await filterAllowedDevices(adbBin, parsed, allowedDeviceSerial));
    });
  });
}

function resolveTargetSerial(adbBin, preferredSerial, allowedDeviceSerial = "") {
  return new Promise((resolve) => {
    execFile(adbBin, ["devices"], { timeout: 2500 }, async (error, stdout) => {
      if (error) {
        resolve("");
        return;
      }
      const devices = await filterAllowedDevices(adbBin, parseAdbDevices(stdout), allowedDeviceSerial);
      resolve(pickAdbSerial(devices, preferredSerial));
    });
  });
}

async function resolveMonitorDevice(adbBin, preferredSerial = "", allowedDeviceSerial = "") {
  const entries = await listAdbDevicesDetailed(adbBin, allowedDeviceSerial);
  const serial = pickMonitorSerial(entries, preferredSerial);
  if (!serial) return null;
  return entries.find((item) => item.serial === serial) || { serial, transportId: "", isWireless: serial.includes(":") };
}

function killChildQuietly(child) {
  if (!child) return;
  killProcessTree(child, 200);
}

function createResilientGetEventStream({
  adbBin = "adb",
  serial = "",
  allowedDeviceSerial = "",
  reconnectDelayMs = 800,
  offlineRetryMs = 1200,
  watchdogIntervalMs = 4000,
  onLine = () => {},
  onAttach = () => {},
  onDisconnect = () => {}
} = {}) {
  let stopped = false;
  let child = null;
  let rl = null;
  let activeSerial = "";
  let activeTransportId = "";
  let retryTimer = null;
  let watchdogTimer = null;
  let attaching = false;
  let watchdogInFlight = false;
  let attempt = 0;

  const clearRetry = () => {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const detachChild = () => {
    if (rl) {
      try { rl.close(); } catch {}
      rl = null;
    }
    if (child) {
      const prev = child;
      child = null;
      killChildQuietly(prev);
    }
    activeSerial = "";
    activeTransportId = "";
  };

  const scheduleAttach = (delayMs) => {
    if (stopped || retryTimer) return;
    const wait = Math.max(50, Number.isFinite(delayMs) ? delayMs : 800);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      attach();
    }, wait);
    retryTimer.unref();
  };

  const attach = async () => {
    if (stopped || attaching || child) return;
    attaching = true;
    try {
      const dev = await resolveMonitorDevice(adbBin, serial, allowedDeviceSerial);
      if (stopped) return;
      if (!dev || !dev.serial) {
        scheduleAttach(offlineRetryMs);
        return;
      }

      const targetSerial = dev.serial;
      const targetTransportId = dev.transportId || "";
      attempt += 1;

      const spawned = spawn(adbBin, ["-s", targetSerial, "shell", "getevent", "-l"], {
        stdio: ["ignore", "pipe", "ignore"],
        detached: process.platform !== "win32"
      });
      child = spawned;
      activeSerial = targetSerial;
      activeTransportId = targetTransportId;

      try {
        onAttach({ serial: targetSerial, transportId: targetTransportId, attempt });
      } catch {}

      let handledEnd = false;
      const handleStreamEnd = (reason) => {
        if (handledEnd) return;
        handledEnd = true;
        if (child === spawned) {
          if (rl) {
            try { rl.close(); } catch {}
            rl = null;
          }
          child = null;
          activeSerial = "";
          activeTransportId = "";
          if (!stopped) {
            try {
              onDisconnect({ serial: targetSerial, transportId: targetTransportId, reason });
            } catch {}
            scheduleAttach(reconnectDelayMs);
          }
        }
      };

      spawned.on("error", () => handleStreamEnd("error"));
      spawned.on("close", () => handleStreamEnd("close"));

      rl = createInterface({ input: spawned.stdout, crlfDelay: Infinity });
      rl.on("line", (line) => {
        if (stopped || child !== spawned) return;
        onLine(line, targetSerial);
      });
    } catch {
      if (!stopped) scheduleAttach(offlineRetryMs);
    } finally {
      attaching = false;
    }
  };

  const runWatchdog = async () => {
    if (stopped || watchdogInFlight) return;
    watchdogInFlight = true;
    try {
      const entries = await listAdbDevicesDetailed(adbBin, allowedDeviceSerial);
      if (stopped) return;

      if (!child) {
        if (!attaching && !retryTimer && entries.length > 0) {
          attach();
        }
        return;
      }

      const current = entries.find((item) => item.serial === activeSerial);
      const preferred = String(serial || "").trim();
      const betterSerial = !preferred ? pickMonitorSerial(entries, "") : "";
      const shouldUpgradeToUsb = Boolean(
        activeSerial &&
        activeSerial.includes(":") &&
        betterSerial &&
        !betterSerial.includes(":")
      );
      const transportChanged = Boolean(
        current &&
        activeTransportId &&
        current.transportId &&
        current.transportId !== activeTransportId
      );

      if (!current || transportChanged || shouldUpgradeToUsb) {
        const prevSerial = activeSerial;
        const reason = !current
          ? "device_lost"
          : transportChanged
            ? "transport_changed"
            : "upgrade_usb";
        detachChild();
        try {
          onDisconnect({ serial: prevSerial, reason });
        } catch {}
        if (entries.length > 0) {
          attach();
        } else {
          scheduleAttach(offlineRetryMs);
        }
      }
    } catch {
    } finally {
      watchdogInFlight = false;
    }
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearRetry();
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
    detachChild();
  };

  attach();
  if (Number.isFinite(watchdogIntervalMs) && watchdogIntervalMs > 0) {
    watchdogTimer = setInterval(runWatchdog, Math.max(200, watchdogIntervalMs));
    watchdogTimer.unref();
  }

  return { stop };
}

function startPhoneEmergencyStop({
  enabled = false,
  adbBin = "adb",
  serial = "",
  allowedDeviceSerial = "",
  threshold = 3,
  windowMs = 2500,
  onTrigger = () => {},
  detectUserTouch = false,
  userTouchGraceMs = 900,
  isBlackScreenActive = () => false,
  onUserOperate = () => {},
  reconnectDelayMs = 800,
  offlineRetryMs = 1200,
  watchdogIntervalMs = 4000,
  onAttach = () => {},
  onDisconnect = () => {}
} = {}) {
  const isTouchDetectEnabled = typeof detectUserTouch === "function"
    ? () => {
        try { return Boolean(detectUserTouch()); } catch { return false; }
      }
    : () => Boolean(detectUserTouch);

  if (!enabled && typeof detectUserTouch !== "function" && !detectUserTouch) {
    return { stop() {} };
  }

  let stopped = false;
  let triggered = false;
  const startedAt = Date.now();
  const grace = Math.max(0, Number.isFinite(userTouchGraceMs) ? userTouchGraceMs : 900);
  const detectBurst = createBurstDetector({ threshold, windowMs });
  let stream = null;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (stream) {
      try { stream.stop(); } catch {}
      stream = null;
    }
  };

  const fireUserOperate = (targetSerial, kind, reason) => {
    if (stopped || triggered) return;
    triggered = true;
    stop();
    onUserOperate({ serial: targetSerial, kind, reason });
  };

  stream = createResilientGetEventStream({
    adbBin,
    serial,
    allowedDeviceSerial,
    reconnectDelayMs,
    offlineRetryMs,
    watchdogIntervalMs,
    onAttach,
    onDisconnect,
    onLine: (line, targetSerial) => {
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

      // 2. 用户操作手机自动避让（单进程共享同一条 getevent -l，断线自动秒级重连，支持运行中实时开关）
      if (isTouchDetectEnabled() && Date.now() - startedAt >= grace) {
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
    }
  });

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

async function reconnectPhoneAdb({
  adbBin = "adb",
  knownEndpoints = [],
  extraAddress = "",
  forceDisconnectAll = false,
  disableMdns = false,
  allowedDeviceSerial = ""
} = {}) {
  const allowed = String(allowedDeviceSerial || "").trim();
  const candidates = [];
  const addCandidate = (addr) => {
    const normalized = String(addr || "").trim();
    if (!normalized) return;
    const withPort = normalized.includes(":") ? normalized : `${normalized}:5555`;
    if (!candidates.includes(withPort)) candidates.push(withPort);
  };

  // 先清理处于 offline（或反向隧道失败需要强制重连）的无线 ADB 连接，避免 adb connect 卡死在 already connected；
  // 若已绑定硬件序列号 (allowedDeviceSerial)，顺手踢掉混入的其他手机无线连接，避免串机。
  const initialRes = await execAdb(adbBin, ["devices"], 3000);
  if (initialRes.ok) {
    for (const rawLine of initialRes.stdout.split(/\r?\n/)) {
      const parts = rawLine.trim().split(/\s+/);
      if (parts.length < 2 || !parts[0].includes(":")) continue;
      const addr = parts[0];
      const status = parts[1];
      if (allowed && status === "device") {
        const hw = await getDeviceHardwareSerial(adbBin, addr);
        if (hw && hw !== allowed) {
          deviceHwSerialCache.delete(addr);
          await execAdb(adbBin, ["disconnect", addr], 2000);
          continue;
        }
      }
      if (forceDisconnectAll || status !== "device") {
        deviceHwSerialCache.delete(addr);
        await execAdb(adbBin, ["disconnect", addr], 2000);
        if (!allowed || (knownEndpoints || []).some((k) => String(k || "").trim() === addr || `${String(k || "").trim()}:5555` === addr)) {
          addCandidate(addr);
        }
      }
    }
  }

  if (extraAddress) addCandidate(extraAddress);

  if (!disableMdns) {
    const mdns = await execAdb(adbBin, ["mdns", "services"], 3000);
    if (mdns.ok) {
      for (const item of parseMdnsEndpoints(mdns.stdout)) {
        addCandidate(item.address);
      }
    }
  }

  for (const addr of knownEndpoints || []) {
    addCandidate(addr);
  }

  const attempts = [];
  for (const addr of candidates) {
    const res = await execAdb(adbBin, ["connect", addr], 4000);
    const msg = `${res.stdout} ${res.stderr}`.trim();
    let ok = res.ok && /connected to|already connected/i.test(msg);
    if (ok && allowed) {
      deviceHwSerialCache.delete(addr);
      const hw = await getDeviceHardwareSerial(adbBin, addr);
      if (hw && hw !== allowed) {
        await execAdb(adbBin, ["disconnect", addr], 2000);
        deviceHwSerialCache.delete(addr);
        ok = false;
        attempts.push({ address: addr, ok: false, message: `serial_mismatch:${hw}` });
        continue;
      }
    }
    attempts.push({ address: addr, ok, message: msg || res.error });
  }

  const devRes = await execAdb(adbBin, ["devices"], 3000);
  const rawDevices = devRes.ok ? parseAdbDevices(devRes.stdout) : [];
  const devices = await filterAllowedDevices(adbBin, rawDevices, allowed);
  return { devices, attempts };
}

async function getPhoneAdbStatus({ adbBin = "adb", preferredSerial = "", allowedDeviceSerial = "" } = {}) {
  const devRes = await execAdb(adbBin, ["devices"], 3000);
  if (!devRes.ok) {
    return { devices: [], activeSerial: "", error: devRes.error || devRes.stderr.trim() };
  }
  const devices = await filterAllowedDevices(adbBin, parseAdbDevices(devRes.stdout), allowedDeviceSerial);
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
  allowedDeviceSerial = "",
  onExit = () => {}
} = {}) {
  const targetSerial = await resolveTargetSerial(adbBin, preferredSerial, allowedDeviceSerial);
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
  const startedAt = Date.now();
  let stream = null;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (stream) {
      try { stream.stop(); } catch {}
      stream = null;
    }
  };

  stream = createResilientGetEventStream({
    adbBin,
    serial,
    onLine: (line, targetSerial) => {
      if (stopped) return;
      if (Date.now() - startedAt < 2000) return;
      if (/\bEV_KEY\s+KEY_POWER\s+UP\b/.test(line)) {
        // 用户按下物理电源键后延迟检测屏幕是否已点亮
        const t = setTimeout(async () => {
          if (stopped) return;
          const isOn = await getPhoneDisplayOn({ adbBin, serial: targetSerial }).catch(() => null);
          if (!stopped && isOn === true) {
            stop();
            onPowerWake({ serial: targetSerial, reason: "power_key_wake" });
          }
        }, 450);
        t.unref();
      }
    }
  });

  return { stop };
}

async function getPhoneScreenLockState({ adbBin = "adb", serial = "", preferredSerial = "", allowedDeviceSerial = "" } = {}) {
  const probeCmd =
    "dumpsys power 2>/dev/null | grep -m1 mWakefulness=; dumpsys display 2>/dev/null | grep -m1 -E 'mScreenState=|Display Power: state='; dumpsys window policy 2>/dev/null | grep -m1 -E 'showing=|mIsShowing='";
  let targetSerial = serial || (await resolveMonitorDevice(adbBin, preferredSerial, allowedDeviceSerial))?.serial || "";
  if (!targetSerial) {
    return { ok: false, serial: "", awake: null, displayOn: null, keyguardShowing: null, locked: null };
  }
  let res = await execAdb(adbBin, ["-s", targetSerial, "shell", probeCmd], 3000);
  if (!res.ok && serial) {
    // 无线/USB 切换导致原 serial 失效时自动回退到当前在线设备
    const fallback = (await resolveMonitorDevice(adbBin, preferredSerial, allowedDeviceSerial))?.serial || "";
    if (fallback && fallback !== targetSerial) {
      targetSerial = fallback;
      res = await execAdb(adbBin, ["-s", targetSerial, "shell", probeCmd], 3000);
    }
  }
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
  onUserOperate = () => {},
  reconnectDelayMs = 800,
  offlineRetryMs = 1200,
  watchdogIntervalMs = 4000,
  onAttach = () => {},
  onDisconnect = () => {}
} = {}) {
  if (!enabled) {
    return { stop() {} };
  }

  let stopped = false;
  let triggered = false;
  const startedAt = Date.now();
  const grace = Math.max(0, Number.isFinite(graceMs) ? graceMs : 900);
  let stream = null;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (stream) {
      try { stream.stop(); } catch {}
      stream = null;
    }
  };

  const fire = (targetSerial, kind, reason) => {
    if (stopped || triggered) return;
    triggered = true;
    stop();
    onUserOperate({ serial: targetSerial, kind, reason });
  };

  stream = createResilientGetEventStream({
    adbBin,
    serial,
    allowedDeviceSerial,
    reconnectDelayMs,
    offlineRetryMs,
    watchdogIntervalMs,
    onAttach,
    onDisconnect,
    onLine: (line, targetSerial) => {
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
    }
  });

  return { stop };
}

function startPhoneLockWaiter({
  adbBin = "adb",
  serial = "",
  preferredSerial = "",
  allowedDeviceSerial = "",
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
      : () => getPhoneScreenLockState({ adbBin, serial, preferredSerial, allowedDeviceSerial });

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

async function wakePhoneScreen({ adbBin = "adb", serial = "", preferredSerial = "", allowedDeviceSerial = "" } = {}) {
  const targetSerial = serial || (await resolveTargetSerial(adbBin, preferredSerial, allowedDeviceSerial));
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

async function capturePhoneIme({ adbBin = "adb", serial = "", preferredSerial = "", allowedDeviceSerial = "" } = {}) {
  const targetSerial = serial || (await resolveTargetSerial(adbBin, preferredSerial, allowedDeviceSerial));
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
  allowedDeviceSerial = "",
  preferredIme = "",
  previousIme = ""
} = {}) {
  const targetSerial = serial || (await resolveTargetSerial(adbBin, preferredSerial, allowedDeviceSerial));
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

  const adbImes = available.filter((ime) => isAdbIme(ime));

  // 当前不是 ADB 输入法时不需要切回，但顺手隐藏残留启用的 ADB 输入法
  if (!isAdbIme(currentIme)) {
    let disabledAny = false;
    if (available.some((ime) => !isAdbIme(ime))) {
      for (const adbIme of adbImes) {
        const dis = await execAdb(adbBin, ["-s", targetSerial, "shell", "ime", "disable", adbIme], 3000);
        if (dis.ok) disabledAny = true;
      }
    }
    return { ok: true, changed: disabledAny, serial: targetSerial, ime: currentIme };
  }

  const targetIme = pickPreferredUserIme(available, { preferredIme, previousIme });
  if (!targetIme) {
    return { ok: false, changed: false, serial: targetSerial, ime: currentIme };
  }

  const setRes = await execAdb(adbBin, ["-s", targetSerial, "shell", "ime", "set", targetIme], 3000);
  if (setRes.ok) {
    for (const adbIme of adbImes) {
      await execAdb(adbBin, ["-s", targetSerial, "shell", "ime", "disable", adbIme], 3000);
    }
  }
  return { ok: setRes.ok, changed: setRes.ok, serial: targetSerial, ime: targetIme };
}

const usbTcpipCheckedAt = new Map();

async function ensurePhoneReverseTunnel({
  adbBin = "adb",
  preferredSerial = "",
  allowedDeviceSerial = "",
  port = 4370,
  remotePort = 0,
  autoEnableTcpip = false
} = {}) {
  const devRes = await execAdb(adbBin, ["devices"], 3000);
  if (!devRes.ok) return { ok: false, serial: "", serials: [], error: devRes.error || "adb_failed" };
  const rawDevices = parseAdbDevices(devRes.stdout);
  const devices = await filterAllowedDevices(adbBin, rawDevices, allowedDeviceSerial);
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

  // 给所有本机绑定且在线的设备（USB + 无线）建立反向隧道；绝不越权改写其他手机的端口
  const p = Number(port) || 4370;
  const rp = Number(remotePort) > 0 ? Number(remotePort) : p;
  const succeeded = [];
  let lastError = "";
  for (const serial of devices) {
    const res = await execAdb(adbBin, ["-s", serial, "reverse", `tcp:${rp}`, `tcp:${p}`], 6000);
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
    remotePort: rp,
    error: succeeded.length > 0 ? "" : (lastError || "reverse_failed")
  };
}

module.exports = {
  parseKeyDownEvent,
  parseUserTouchEvent,
  parsePhoneScreenLockOutput,
  createBurstDetector,
  parseAdbDevices,
  parseAdbDevicesDetailed,
  parseMdnsEndpoints,
  pickAdbSerial,
  pickMonitorSerial,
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
  getDeviceHardwareSerial,
  filterAllowedDevices,
  ensurePhoneReverseTunnel,
  startPhoneEmergencyStop
};
