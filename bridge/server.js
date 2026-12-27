const http = require("http");
const fs = require("fs/promises");
const fsSync = require("fs");
const path = require("path");
const os = require("os");
const crypto = require("crypto");
const { spawn, spawnSync } = require("child_process");
const Lark = require("@larksuiteoapi/node-sdk");
const { trimHistoryForPrompt: boundedHistory, codexExecutionResult } = require("./bridge-runtime");
const {
  DEFAULT_GEMINI_TIER_MODELS,
  resolveGeminiRouting,
  runGeminiPrompt,
  createGeminiWorkerPool,
  fetchGeminiQuota
} = require("./gemini-runner");
const { createConsoleHub } = require("./console-hub");
const { createVoiceRuntime } = require("./voice-runtime");
const { killProcessTree } = require("./process-tree");
const {
  startPhoneEmergencyStop,
  startPhoneUserActivityMonitor,
  startPhoneLockWaiter,
  reconnectPhoneAdb,
  getPhoneAdbStatus,
  startPhoneBlackScreen,
  startPowerKeyMonitor,
  wakePhoneScreen,
  ensurePhoneReverseTunnel,
  capturePhoneIme,
  restorePhoneIme
} = require("./phone-estop");

loadDotEnv(path.join(__dirname, ".env"));

const PORT = Number(process.env.PORT || 4370);
const HOST = process.env.HOST || "127.0.0.1";
const OPEN_API_BASE = process.env.FEISHU_OPEN_API_BASE || "https://open.feishu.cn";
const DATA_DIR = path.join(__dirname, "data");
const ATTACHMENTS_DIR = path.join(DATA_DIR, "attachments");
const CONVERSATIONS_DIR = path.join(DATA_DIR, "conversations");
const WEBHOOK_LOG_FILE = path.join(DATA_DIR, "webhook-events.jsonl");
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const DEFAULT_WORKDIR = path.resolve(__dirname, "..");
const DEFAULT_CLAUDE_BIN = path.join(DEFAULT_WORKDIR, "tools", "claude-deepseek");
const CAFFEINATE_BIN = "/usr/bin/caffeinate";

const DEFAULT_EXEC_TIMEOUT_MS = 600000;
const codexTimeoutMs = parseTimeoutMs(process.env.CODEX_TIMEOUT_MS, DEFAULT_EXEC_TIMEOUT_MS);

const config = {
  eventMode: normalizeEventMode(process.env.FEISHU_EVENT_MODE || "websocket"),
  appId: process.env.FEISHU_APP_ID || "",
  appSecret: process.env.FEISHU_APP_SECRET || "",
  verificationToken: process.env.FEISHU_VERIFICATION_TOKEN || "",
  encryptKey: process.env.FEISHU_ENCRYPT_KEY || "",
  allowedOpenIds: parseList(process.env.FEISHU_ALLOWED_OPEN_IDS),
  allowedUserIds: parseList(process.env.FEISHU_ALLOWED_USER_IDS),
  allowedChatIds: parseList(process.env.FEISHU_ALLOWED_CHAT_IDS),
  codexBin: process.env.CODEX_BIN || "codex",
  codexWorkdir: process.env.CODEX_WORKDIR || DEFAULT_WORKDIR,
  codexSandbox: process.env.CODEX_SANDBOX || "workspace-write",
  codexApproval: process.env.CODEX_APPROVAL || "never",
  codexDangerouslyBypassApprovalsAndSandbox: parseBool(process.env.CODEX_DANGEROUSLY_BYPASS_APPROVALS_AND_SANDBOX),
  codexTimeoutMs,
  codexModel: process.env.CODEX_MODEL || "",
  codexProfile: process.env.CODEX_PROFILE || "",
  geminiBin: process.env.GEMINI_CLI_BIN || path.join(os.homedir(), ".local", "bin", "agy"),
  geminiTimeoutMs: parseTimeoutMs(process.env.GEMINI_CLI_TIMEOUT_MS || process.env.GEMINI_TIMEOUT_MS, codexTimeoutMs),
  geminiHttpsProxy: process.env.GEMINI_CLI_HTTPS_PROXY || "",
  geminiModel: process.env.GEMINI_CLI_MODEL !== undefined ? process.env.GEMINI_CLI_MODEL : DEFAULT_GEMINI_TIER_MODELS.low,
  geminiTierModels: {
    low: process.env.GEMINI_MODEL_LOW || DEFAULT_GEMINI_TIER_MODELS.low,
    mid: process.env.GEMINI_MODEL_MID || DEFAULT_GEMINI_TIER_MODELS.mid,
    high: process.env.GEMINI_MODEL_HIGH || DEFAULT_GEMINI_TIER_MODELS.high
  },
  geminiAutoRouting: parseBool(process.env.GEMINI_AUTO_ROUTING ?? "1"),
  geminiEffort: process.env.GEMINI_CLI_EFFORT || "",
  geminiWarmPool: parseBool(process.env.GEMINI_WARM_POOL ?? "1"),
  claudePrefix: process.env.CLAUDE_CODE_PREFIX || "CC",
  claudeBin: process.env.CLAUDE_CODE_BIN || DEFAULT_CLAUDE_BIN,
  claudeWorkdir: process.env.CLAUDE_CODE_WORKDIR || process.env.CODEX_WORKDIR || DEFAULT_WORKDIR,
  claudeTimeoutMs: parseTimeoutMs(process.env.CLAUDE_CODE_TIMEOUT_MS, codexTimeoutMs),
  claudeModel: process.env.CLAUDE_CODE_MODEL || "",
  claudePermissionMode: process.env.CLAUDE_CODE_PERMISSION_MODE || "",
  claudeDangerouslySkipPermissions: parseBool(process.env.CLAUDE_CODE_DANGEROUSLY_SKIP_PERMISSIONS ?? "1"),
  ackText: process.env.BRIDGE_ACK_TEXT ?? "",
  maxOutputChars: Number(process.env.BRIDGE_MAX_OUTPUT_CHARS || 12000),
  replyChunkChars: Number(process.env.FEISHU_REPLY_CHUNK_CHARS || 3200),
  maxImageBytes: Number(process.env.FEISHU_MAX_IMAGE_BYTES || 25 * 1024 * 1024),
  contextMessages: Number(process.env.FEISHU_CONTEXT_MESSAGES || 12),
  contextChars: Number(process.env.FEISHU_CONTEXT_CHARS || 8000),
  storedMessages: Number(process.env.FEISHU_STORED_MESSAGES || 80),
  keepAwakeDefaultMinutes: Number(process.env.BRIDGE_KEEP_AWAKE_DEFAULT_MINUTES || 60),
  keepAwakeMaxMinutes: Number(process.env.BRIDGE_KEEP_AWAKE_MAX_MINUTES || 240),
  phoneEstopEnabled: parseBool(process.env.PHONE_ESTOP_ENABLED),
  phoneEstopAdbBin: process.env.PHONE_ESTOP_ADB_BIN || "adb",
  phoneEstopSerial: process.env.PHONE_ESTOP_SERIAL || "",
  phoneDeviceSerial: process.env.PHONE_DEVICE_SERIAL || "",
  phoneAdbDisableMdns: parseBool(process.env.PHONE_ADB_DISABLE_MDNS),
  phoneReverseRemotePort: Number(process.env.PHONE_REVERSE_REMOTE_PORT || 0),
  phoneEstopPressCount: Number(process.env.PHONE_ESTOP_PRESS_COUNT || 3),
  phoneEstopWindowMs: Number(process.env.PHONE_ESTOP_WINDOW_MS || 2500),
  phoneScrcpyBin: process.env.PHONE_SCRCPY_BIN || "scrcpy",
  phoneAdbEndpoints: parseList(process.env.PHONE_ADB_ENDPOINTS),
  phoneDefaultIme: process.env.PHONE_DEFAULT_IME || "",
  consoleToken: process.env.CONSOLE_TOKEN || "",
  consoleTailscale: parseBool(process.env.CONSOLE_TAILSCALE ?? "0"),
  consoleBindHost: process.env.CONSOLE_BIND_HOST || ""
};

const BLACKSCREEN_PREF_FILE = path.join(DATA_DIR, "phone-blackscreen.json");
const AUTOYIELD_PREF_FILE = path.join(DATA_DIR, "phone-autoyield.json");
const PHONE_CONTROL_STATE_FILE = path.join(DATA_DIR, "phone-control-state.json");
const DEFAULT_AUTOYIELD_RESUME_DELAY_MS = 3000;

function readPhoneControlState() {
  try {
    const raw = fsSync.readFileSync(PHONE_CONTROL_STATE_FILE, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      return {
        blocked: Boolean(parsed.blocked),
        persistent: Boolean(parsed.persistent),
        source: String(parsed.source || ""),
        reason: String(parsed.reason || ""),
        blockedAt: Number(parsed.blockedAt || 0),
        updatedAt: String(parsed.updatedAt || "")
      };
    }
  } catch {}
  return {
    blocked: false,
    persistent: false,
    source: "",
    reason: "",
    blockedAt: 0,
    updatedAt: ""
  };
}

function isManualPhoneControlLocked() {
  const st = readPhoneControlState();
  return Boolean(st.blocked && st.persistent);
}

function getPhoneControlLockStatus() {
  const st = readPhoneControlState();
  const locked = Boolean(st.blocked && st.persistent);
  return {
    locked,
    reason: locked ? (st.reason || "手机端已开启「禁止电脑操控」") : "",
    lockedAt: locked ? Number(st.blockedAt || 0) : 0,
    updatedAt: st.updatedAt || ""
  };
}

function writePhoneControlState({ blocked = false, reason = "", persistent = false, source = "", force = false } = {}) {
  try {
    // 持久手动禁控锁开启期间，普通任务起止不得自动清锁（仅允许 force=true 显式解锁）
    if (!blocked && !force && isManualPhoneControlLocked()) {
      return;
    }
    fsSync.mkdirSync(DATA_DIR, { recursive: true });
    const nextPersistent = Boolean(blocked && persistent);
    const payload = {
      blocked: Boolean(blocked),
      persistent: nextPersistent,
      source: blocked ? String(source || (nextPersistent ? "manual_lock" : "task")) : "",
      reason: blocked ? String(reason || "") : "",
      blockedAt: blocked ? Date.now() : 0,
      updatedAt: new Date().toISOString()
    };
    fsSync.writeFileSync(PHONE_CONTROL_STATE_FILE, `${JSON.stringify(payload)}\n`, { mode: 0o600 });
  } catch {}
}

function terminateExternalPhoneControllers() {
  const killedPids = [];
  try {
    const res = spawnSync("ps", ["-axo", "pid=,ppid=,command="], {
      encoding: "utf8",
      timeout: 3000
    });
    if (res.status !== 0 || !res.stdout) {
      return { killedCount: 0, killedPids };
    }
    const selfPid = process.pid;
    const parentPid = process.ppid;
    const safeSkipRe = /(?:server\.js|voice-worker\.py|fork-server|\badb\b.*\b(?:reverse|devices|start-server|kill-server|getevent)\b|\bps\s+-axo\b)/i;
    const targetRe = /(?:fast-phone\.py|phone_base\.py|x40_unlock\.py|phone_ctl\.py|audit_(?:xianyu|ui_only|s50)|(?:\s|^|\/)scrcpy(?:\s|$)|\badb\b.*\bshell\b.*\b(?:input|uiautomator|screencap|monkey|am\s+start)\b)/i;
    for (const rawLine of res.stdout.split(/\r?\n/)) {
      const m = rawLine.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
      if (!m) continue;
      const pid = Number(m[1]);
      const ppid = Number(m[2]);
      const cmd = m[3];
      if (!Number.isFinite(pid) || pid <= 1 || pid === selfPid || pid === parentPid || ppid === selfPid) continue;
      if (safeSkipRe.test(cmd)) continue;
      if (!targetRe.test(cmd)) continue;
      try {
        process.kill(pid, "SIGTERM");
        killedPids.push(pid);
      } catch {}
    }
  } catch {}
  return { killedCount: killedPids.length, killedPids };
}

async function setPhoneControlLock({ locked = false, reason = "" } = {}) {
  const nextLocked = Boolean(locked);
  if (nextLocked) {
    const lockReason = String(reason || "手机端已开启「禁止电脑操控」").trim();
    writePhoneControlState({
      blocked: true,
      persistent: true,
      source: "manual_lock",
      reason: lockReason,
      force: true
    });
    cancelAutoYield();
    stopBlackScreenSession();
    if (activeTask && !activeTask.controller.signal.aborted) {
      activeTask.interruptedBy = "console";
      activeTask.stopMode = "stop";
      activeTask.controller.abort(lockReason);
    }
    const termRes = terminateExternalPhoneControllers();
    return {
      ...getPhoneControlLockStatus(),
      killedCount: termRes.killedCount,
      killedPids: termRes.killedPids
    };
  }
  writePhoneControlState({
    blocked: false,
    persistent: false,
    source: "",
    reason: "",
    force: true
  });
  return {
    ...getPhoneControlLockStatus(),
    killedCount: 0,
    killedPids: []
  };
}
let tokenCache = { token: "", expiresAt: 0 };
let botInfoCache = { value: null, expiresAt: 0 };
const seenMessageIds = new Set();
let workQueue = Promise.resolve();
let activeTask = null;
const chatGenerations = new Map();
let blackScreenState = {
  active: false,
  serial: "",
  startedAt: "",
  handle: null,
  powerMonitor: null
};
let autoYieldState = {
  active: false,
  kind: "",
  sessionId: "",
  chatKey: "",
  event: null,
  displayName: "",
  serial: "",
  reason: "",
  pausedAt: "",
  resumeDelayMs: DEFAULT_AUTOYIELD_RESUME_DELAY_MS,
  waiter: null
};
let wsClient = null;
let keepAwakeState = {
  child: null,
  startedAt: "",
  expiresAt: 0,
  requestedByHash: ""
};
let wsLifecycle = {
  state: "disabled",
  lastReadyAt: "",
  lastError: "",
  lastErrorAt: "",
  lastReconnectingAt: "",
  lastReconnectedAt: ""
};

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

async function main() {
  await fs.mkdir(DATA_DIR, { recursive: true });

  startHealthServer();
  startPhoneReverseTunnelLoop();
  if (config.geminiWarmPool && config.eventMode !== "webhook") {
    const warmTimer = setTimeout(() => {
      geminiPool.prewarm();
    }, 1200);
    warmTimer.unref();
  }
  if (voiceRuntime.isAvailable()) {
    const voiceWarmTimer = setTimeout(() => {
      voiceRuntime.warm().catch(() => {});
    }, 2600);
    voiceWarmTimer.unref();
  }

  if (config.eventMode === "websocket" || config.eventMode === "both") {
    startWebSocketEventClient();
  }
}

let lastReverseSerial = "";
function startPhoneReverseTunnelLoop() {
  if (!PORT || PORT <= 0) return;
  let inFlight = false;
  let lastAutoReconnectAt = 0;
  let consecutiveReverseFailures = 0;
  const syncReverse = async () => {
    if (inFlight) return;
    inFlight = true;
    try {
      const remotePort = config.phoneReverseRemotePort > 0 ? config.phoneReverseRemotePort : PORT;
      let res = await ensurePhoneReverseTunnel({
        adbBin: config.phoneEstopAdbBin,
        preferredSerial: config.phoneEstopSerial,
        allowedDeviceSerial: config.phoneDeviceSerial,
        port: PORT,
        remotePort,
        autoEnableTcpip: !activeTask
      });
      if (res.enabledTcpipSerial) {
        console.log(`Auto-enabled wireless ADB tcpip:5555 on USB device (${res.enabledTcpipSerial})`);
      }
      if (!res.ok) {
        consecutiveReverseFailures += 1;
        const isNoDevice = res.error === "no_device";
        const forceThreshold = activeTask ? 3 : 2;
        const shouldReconnect = isNoDevice || consecutiveReverseFailures >= forceThreshold;
        if (shouldReconnect && Date.now() - lastAutoReconnectAt >= 10000) {
          lastAutoReconnectAt = Date.now();
          const reconn = await reconnectPhoneAdb({
            adbBin: config.phoneEstopAdbBin,
            knownEndpoints: config.phoneAdbEndpoints,
            forceDisconnectAll: !isNoDevice,
            disableMdns: config.phoneAdbDisableMdns,
            allowedDeviceSerial: config.phoneDeviceSerial
          });
          if (reconn.devices.length > 0) {
            res = await ensurePhoneReverseTunnel({
              adbBin: config.phoneEstopAdbBin,
              preferredSerial: config.phoneEstopSerial,
              allowedDeviceSerial: config.phoneDeviceSerial,
              port: PORT,
              remotePort
            });
          }
        }
      }
      if (!res.ok) {
        lastReverseSerial = "";
      } else {
        consecutiveReverseFailures = 0;
        const key = (res.serials && res.serials.length ? res.serials.join(",") : res.serial);
        if (key !== lastReverseSerial) {
          lastReverseSerial = key;
          console.log(`Phone ADB reverse tunnel ready: phone 127.0.0.1:${remotePort} -> Mac 127.0.0.1:${PORT} (${key})`);
        }
      }
    } catch {
    } finally {
      inFlight = false;
    }
  };
  syncReverse();
  const timer = setInterval(syncReverse, 5000);
  timer.unref();
}

function detectTailscaleIpv4() {
  const ifaces = os.networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    for (const entry of entries || []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      const parts = entry.address.split(".").map(Number);
      if (parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) {
        return entry.address;
      }
    }
  }
  return "";
}

function createBridgeHttpServer() {
  return http.createServer(async (req, res) => {
    try {
      await route(req, res);
    } catch (error) {
      console.error(error);
      sendJson(res, error.status || 500, { error: error.message || "internal error" });
    }
  });
}

function startHealthServer() {
  const server = createBridgeHttpServer();

  server.listen(PORT, HOST, () => {
    console.log(`Feishu Codex Bridge is running at http://${HOST}:${PORT}`);
    console.log(`Event mode: ${config.eventMode}`);
    console.log(`Webhook fallback path: http://${HOST}:${PORT}/webhook/event`);
    console.log(`Console UI: http://${HOST}:${PORT}/console`);
    if (!hasAllowlist()) {
      console.warn("No Feishu allowlist is configured. Any user in the bot scope can trigger Codex.");
    }
  });

  // 可选同时监听 Tailscale 私网网卡，供手机悬浮窗直连（不暴露公网/局域网 Wi-Fi）
  const extraHost = config.consoleBindHost || (config.consoleTailscale ? detectTailscaleIpv4() : "");
  if (extraHost && extraHost !== HOST && HOST !== "0.0.0.0" && PORT > 0) {
    const extraServer = createBridgeHttpServer();
    extraServer.on("error", (err) => {
      console.warn(`Console Tailscale listener (${extraHost}:${PORT}) failed:`, err.message);
    });
    extraServer.listen(PORT, extraHost, () => {
      console.log(`Console Tailscale endpoint listening at http://${extraHost}:${PORT}/console`);
    });
  }
}

function startWebSocketEventClient() {
  if (!config.appId || !config.appSecret) {
    throw new Error("FEISHU_APP_ID 或 FEISHU_APP_SECRET 未配置，无法启动飞书长连接。");
  }

  const updateLifecycle = (patch) => {
    wsLifecycle = { ...wsLifecycle, ...patch };
  };

  const eventDispatcher = new Lark.EventDispatcher({
    loggerLevel: Lark.LoggerLevel.warn
  }).register({
    "im.message.receive_v1": async (data) => {
      await handleWebSocketMessageEvent(data);
    }
  });

  wsClient = new Lark.WSClient({
    appId: config.appId,
    appSecret: config.appSecret,
    domain: larkDomainFromOpenApiBase(OPEN_API_BASE),
    loggerLevel: Lark.LoggerLevel.info,
    autoReconnect: true,
    source: "feishu-codex-bridge",
    handshakeTimeoutMs: 15000,
    wsConfig: { pingTimeout: 60 },
    onReady: () => {
      updateLifecycle({ state: "connected", lastReadyAt: new Date().toISOString(), lastError: "" });
      console.log("Feishu WebSocket event client connected.");
      logEventDelivery({
        source: "websocket",
        status: 200,
        action: "connected",
        payloadAppIdHash: hashShort(config.appId)
      }).catch((error) => console.error("failed to log websocket ready", error));
    },
    onReconnecting: () => {
      updateLifecycle({ state: "reconnecting", lastReconnectingAt: new Date().toISOString() });
      console.warn("Feishu WebSocket event client reconnecting.");
    },
    onReconnected: () => {
      updateLifecycle({ state: "connected", lastReconnectedAt: new Date().toISOString(), lastError: "" });
      console.log("Feishu WebSocket event client reconnected.");
    },
    onError: (error) => {
      updateLifecycle({
        state: "failed",
        lastError: error?.message || String(error),
        lastErrorAt: new Date().toISOString()
      });
      console.error("Feishu WebSocket event client failed", error);
      logEventDelivery({
        source: "websocket",
        status: 500,
        action: "connection_error",
        error: error?.message || String(error),
        payloadAppIdHash: hashShort(config.appId)
      }).catch((logError) => console.error("failed to log websocket error", logError));
    }
  });

  wsLifecycle = { ...wsLifecycle, state: "connecting" };
  wsClient.start({ eventDispatcher }).catch((error) => {
    wsLifecycle = {
      ...wsLifecycle,
      state: "failed",
      lastError: error?.message || String(error),
      lastErrorAt: new Date().toISOString()
    };
    console.error("Failed to start Feishu WebSocket event client", error);
  });
}

async function handleWebSocketMessageEvent(data) {
  const payload = {
    header: {
      event_type: "im.message.receive_v1",
      event_id: data.event_id || data.uuid || "",
      app_id: data.app_id || config.appId
    },
    event: {
      sender: data.sender || {},
      message: data.message || {}
    }
  };
  const event = normalizeMessageEvent(payload);
  const logBase = {
    source: "websocket",
    status: 200,
    payloadType: data.type || "",
    eventType: data.event_type || "im.message.receive_v1",
    payloadAppIdHash: hashShort(data.app_id || config.appId),
    eventIdHash: hashShort(data.event_id || data.uuid || "")
  };

  if (!event) {
    await logEventDelivery({ ...logBase, action: "ignored" });
    return;
  }

  if (seenMessageIds.has(event.messageId)) {
    await logEventDelivery({
      ...logBase,
      action: "duplicate",
      ...describeEvent(event)
    });
    return;
  }

  rememberMessage(event.messageId);
  await logEventDelivery({
    ...logBase,
    action: "enqueue",
    ...describeEvent(event)
  });
  enqueueMessage(event);
}

async function route(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);

  if (req.method === "GET" && url.pathname === "/health") {
    const wsStatus = getWebSocketStatus();
    sendJson(res, 200, {
      ok: true,
      time: new Date().toISOString(),
      bridge: {
        host: os.hostname(),
        wakeWord: voiceRuntime.wakeWord,
        deviceSerial: config.phoneDeviceSerial || ""
      },
      eventMode: config.eventMode,
      websocket: wsStatus,
      codexWorkdir: config.codexWorkdir,
      claudeWorkdir: config.claudeWorkdir,
      claudePrefix: config.claudePrefix,
      keepAwake: getKeepAwakeStatus(),
      activeTask: getActiveTaskStatus(),
      timeouts: {
        codexMs: config.codexTimeoutMs,
        geminiMs: config.geminiTimeoutMs,
        claudeMs: config.claudeTimeoutMs
      },
      gemini: { ...geminiPool.getStats(), tiers: config.geminiTierModels },
      phoneEstopEnabled: config.phoneEstopEnabled,
      phoneBlackScreen: getBlackScreenStatus(),
      appIdHash: hashShort(config.appId),
      allowlistEnabled: hasAllowlist()
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/debug/webhook-log") {
    sendJson(res, 200, { items: await readRecentWebhookLogs() });
    return;
  }

  if (req.method === "GET" && url.pathname === "/") {
    sendText(res, 200, `Feishu Codex Bridge is running.\nEvent mode: ${config.eventMode}\nWebhook fallback: /webhook/event\n`);
    return;
  }

  if (req.method === "POST" && url.pathname === "/webhook/event") {
    const rawBody = await readBody(req);
    const envelope = describePayloadEnvelope(rawBody);
    let payload;
    try {
      payload = parseIncomingPayload(req, rawBody);
    } catch (error) {
      await logWebhook(req, {
        status: error.status || 500,
        error: error.message || "internal error",
        ...error.logFields,
        ...envelope
      });
      throw error;
    }

    if (isUrlVerification(payload)) {
      try {
        verifyToken(payload);
      } catch (error) {
        await logWebhook(req, {
          status: error.status || 500,
          error: error.message || "internal error",
          ...error.logFields,
          ...envelope,
          ...describePayload(payload)
        });
        throw error;
      }
      await logWebhook(req, {
        status: 200,
        action: "url_verification",
        ...envelope,
        ...describePayload(payload)
      });
      sendJson(res, 200, { challenge: payload.challenge });
      return;
    }

    try {
      verifyToken(payload);
    } catch (error) {
      await logWebhook(req, {
        status: error.status || 500,
        error: error.message || "internal error",
        ...error.logFields,
        ...envelope,
        ...describePayload(payload)
      });
      throw error;
    }
    const event = normalizeMessageEvent(payload);
    if (!event) {
      await logWebhook(req, {
        status: 200,
        action: "ignored",
        ...envelope,
        ...describePayload(payload)
      });
      sendJson(res, 200, { code: 0, msg: "ignored" });
      return;
    }

    if (seenMessageIds.has(event.messageId)) {
      await logWebhook(req, {
        status: 200,
        action: "duplicate",
        ...envelope,
        ...describePayload(payload),
        ...describeEvent(event)
      });
      sendJson(res, 200, { code: 0, msg: "duplicate" });
      return;
    }
    rememberMessage(event.messageId);

    await logWebhook(req, {
      status: 200,
      action: "enqueue",
      ...envelope,
      ...describePayload(payload),
      ...describeEvent(event)
    });
    sendJson(res, 200, { code: 0, msg: "ok" });
    enqueueMessage(event);
    return;
  }

  if (await consoleHub.handleRoute(req, res, url)) {
    return;
  }

  sendJson(res, 404, { error: "not found" });
}

function chatKeyForEvent(event) {
  return event.chatId || event.senderOpenId || event.senderUserId || "default";
}

function getChatGeneration(chatKey) {
  return chatGenerations.get(chatKey) || 0;
}

function bumpChatGeneration(chatKey) {
  const next = getChatGeneration(chatKey) + 1;
  chatGenerations.set(chatKey, next);
  return next;
}

function getActiveTaskStatus() {
  if (!activeTask) return { active: false };
  return {
    active: true,
    engine: activeTask.engineName,
    displayName: activeTask.displayName,
    startedAt: new Date(activeTask.startedAt).toISOString(),
    elapsedSeconds: Math.max(0, Math.floor((Date.now() - activeTask.startedAt) / 1000))
  };
}

function parseInterruptCommand(text) {
  const value = compactWhitespace(text);
  if (!value) return null;

  if (/^(?:\/stop\s+all|全部停止|全局停止)[!！。.\s]*$/i.test(value)) {
    return { type: "stop", mode: "stop", all: true, nextText: "" };
  }

  if (/^(?:暂停|先暂停|停一下|先停一下|\/pause)[!！。.\s]*$/i.test(value)) {
    return { type: "stop", mode: "pause", all: false, nextText: "" };
  }

  if (/^(?:停|停止|停下|停手|别点了|别动|中止|取消|急停|\/stop|\/cancel|\/abort)[!！。.\s]*$/i.test(value)) {
    return { type: "stop", mode: "stop", all: false, nextText: "" };
  }

  const redirectMatch = value.match(/^(停|停止|停下|停手|别点了|暂停|\/stop|\/pause)[\s,，:：!！;；-]+(.+)$/is);
  if (redirectMatch) {
    const keyword = redirectMatch[1].toLowerCase();
    const nextText = redirectMatch[2].trim();
    if (!nextText) return null;
    const mode = keyword === "暂停" || keyword === "/pause" ? "pause" : "stop";
    return { type: "stop", mode, all: false, nextText };
  }

  return null;
}

function enqueueStandardMessage(event) {
  if (!event.fromAutoYield && cancelAutoYield()) {
    consoleHub.notifyExternalStateChange();
  }
  const chatKey = chatKeyForEvent(event);
  const queuedEvent = { ...event, generation: getChatGeneration(chatKey) };
  workQueue = workQueue
    .then(() => handleMessageEvent(queuedEvent))
    .catch((error) => {
      console.error("message handling failed", error);
    });
}

function getBlackScreenStatus() {
  return {
    active: Boolean(blackScreenState.active && blackScreenState.handle),
    serial: blackScreenState.serial || "",
    startedAt: blackScreenState.startedAt || "",
    auto: readAutoBlackScreenPref()
  };
}

function readAutoBlackScreenPref() {
  try {
    const raw = JSON.parse(fsSync.readFileSync(BLACKSCREEN_PREF_FILE, "utf8"));
    return Boolean(raw?.auto);
  } catch {
    return false;
  }
}

async function writeAutoBlackScreenPref(enabled) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(
    BLACKSCREEN_PREF_FILE,
    `${JSON.stringify({ auto: Boolean(enabled), updatedAt: new Date().toISOString() }, null, 2)}\n`,
    { mode: 0o600 }
  );
}

function readAutoYieldPref() {
  try {
    const raw = JSON.parse(fsSync.readFileSync(AUTOYIELD_PREF_FILE, "utf8"));
    const enabled = raw && typeof raw.enabled === "boolean" ? raw.enabled : true;
    const delay = Number(raw && raw.resumeDelayMs);
    return {
      enabled,
      resumeDelayMs: Number.isFinite(delay) && delay >= 500 ? Math.floor(delay) : DEFAULT_AUTOYIELD_RESUME_DELAY_MS
    };
  } catch {
    return { enabled: true, resumeDelayMs: DEFAULT_AUTOYIELD_RESUME_DELAY_MS };
  }
}

async function writeAutoYieldPref({ enabled, resumeDelayMs } = {}) {
  const prev = readAutoYieldPref();
  const next = {
    enabled: typeof enabled === "boolean" ? enabled : prev.enabled,
    resumeDelayMs:
      Number.isFinite(Number(resumeDelayMs)) && Number(resumeDelayMs) >= 500
        ? Math.floor(Number(resumeDelayMs))
        : prev.resumeDelayMs,
    updatedAt: new Date().toISOString()
  };
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(AUTOYIELD_PREF_FILE, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  if (!next.enabled) {
    cancelAutoYield();
  }
  return next;
}

function getAutoYieldStatus() {
  const pref = readAutoYieldPref();
  return {
    enabled: pref.enabled,
    resumeDelayMs: pref.resumeDelayMs,
    waitingForLock: Boolean(autoYieldState.active),
    kind: autoYieldState.kind || "",
    sessionId: autoYieldState.sessionId || "",
    displayName: autoYieldState.displayName || "",
    reason: autoYieldState.reason || "",
    pausedAt: autoYieldState.pausedAt || ""
  };
}

function cancelAutoYield() {
  const wasActive = Boolean(autoYieldState.active);
  if (autoYieldState.waiter) {
    try { autoYieldState.waiter.stop(); } catch {}
  }
  autoYieldState = {
    active: false,
    kind: "",
    sessionId: "",
    chatKey: "",
    event: null,
    displayName: "",
    serial: "",
    reason: "",
    pausedAt: "",
    resumeDelayMs: readAutoYieldPref().resumeDelayMs,
    waiter: null
  };
  return wasActive;
}

function triggerAutoYieldPause(task, info = {}) {
  if (!task || activeTask !== task || task.controller.signal.aborted) {
    return false;
  }
  const pref = readAutoYieldPref();
  if (!pref.enabled) {
    return false;
  }

  // 若处于黑屏模式，立刻退出黑屏让出正常屏幕
  if (blackScreenState.active) {
    stopBlackScreenSession();
  }

  const reason = info.reason || "检测到你在操作手机";
  console.log(`[AutoYield] triggered (${info.kind || "touch"}) on ${info.serial || "unknown"}: ${reason}`);
  writePhoneControlState({ blocked: true, reason });
  task.interruptedBy = "user_yield";
  task.stopMode = "pause";
  task.controller.abort(reason);

  cancelAutoYield();
  const isConsole = Boolean(task.consoleSessionId);
  const serial = info.serial || config.phoneEstopSerial || "";
  const resumeDelayMs = pref.resumeDelayMs;

  const waiter = startPhoneLockWaiter({
    adbBin: config.phoneEstopAdbBin,
    serial,
    preferredSerial: config.phoneEstopSerial,
    allowedDeviceSerial: config.phoneDeviceSerial,
    stableLockMs: resumeDelayMs,
    pollIntervalMs: 700,
    onLockedStable: () => {
      if (!autoYieldState.active || autoYieldState.waiter !== waiter) return;
      if (!readAutoYieldPref().enabled) {
        cancelAutoYield();
        consoleHub.notifyExternalStateChange();
        return;
      }
      const saved = { ...autoYieldState };
      cancelAutoYield();
      consoleHub.notifyExternalStateChange();
      if (activeTask && !activeTask.controller.signal.aborted) {
        return;
      }
      const secText = Math.round((saved.resumeDelayMs || DEFAULT_AUTOYIELD_RESUME_DELAY_MS) / 1000);
      if (saved.kind === "console") {
        consoleHub
          .handleResume(saved.sessionId || "main", {
            autoResume: true,
            reason: `锁屏 ${secText} 秒后自动继续`
          })
          .catch((err) => {
            console.error("auto-yield console resume failed", err);
          });
      } else if (saved.kind === "feishu" && saved.event) {
        enqueueStandardMessage({
          ...saved.event,
          fromAutoYield: true,
          text: `请根据上面的上下文继续执行刚才因用户操作手机而自动暂停的任务（已锁屏 ${secText} 秒自动续跑）。`
        });
      }
    }
  });

  autoYieldState = {
    active: true,
    kind: isConsole ? "console" : "feishu",
    sessionId: isConsole ? task.consoleSessionId : "",
    chatKey: task.chatKey || "",
    event: isConsole ? null : task.feishuEvent || null,
    displayName: task.displayName || "",
    serial,
    reason,
    pausedAt: new Date().toISOString(),
    resumeDelayMs,
    waiter
  };
  consoleHub.notifyExternalStateChange();
  return true;
}

function stopBlackScreenSession() {
  const prevSerial = blackScreenState.serial;
  const hadHandle = Boolean(blackScreenState.handle);
  if (blackScreenState.powerMonitor) {
    try { blackScreenState.powerMonitor.stop(); } catch {}
  }
  if (blackScreenState.handle) {
    try { blackScreenState.handle.stop(); } catch {}
  }
  blackScreenState = { active: false, serial: "", startedAt: "", handle: null, powerMonitor: null };
  return { stopped: hadHandle, serial: prevSerial };
}

async function ensurePhoneBlackScreen() {
  if (blackScreenState.active && blackScreenState.handle) {
    return { ok: true, alreadyActive: true, serial: blackScreenState.serial };
  }
  stopBlackScreenSession();
  const started = await startPhoneBlackScreen({
    adbBin: config.phoneEstopAdbBin,
    scrcpyBin: config.phoneScrcpyBin,
    preferredSerial: config.phoneEstopSerial,
    allowedDeviceSerial: config.phoneDeviceSerial,
    onExit: () => {
      if (blackScreenState.handle === started) {
        if (blackScreenState.powerMonitor) {
          try { blackScreenState.powerMonitor.stop(); } catch {}
        }
        blackScreenState = { active: false, serial: "", startedAt: "", handle: null, powerMonitor: null };
        consoleHub.notifyExternalStateChange();
      }
    }
  });
  if (!started.ok) {
    return started;
  }
  const powerMonitor = startPowerKeyMonitor({
    adbBin: config.phoneEstopAdbBin,
    serial: started.serial,
    onPowerWake: () => {
      if (blackScreenState.handle === started) {
        stopBlackScreenSession();
        if (activeTask && !activeTask.controller.signal.aborted && readAutoYieldPref().enabled) {
          triggerAutoYieldPause(activeTask, {
            serial: started.serial,
            kind: "power_wake",
            reason: "检测到你按下电源键点亮了屏幕"
          });
        }
        consoleHub.notifyExternalStateChange();
      }
    }
  });
  blackScreenState = {
    active: true,
    serial: started.serial,
    startedAt: new Date().toISOString(),
    handle: started,
    powerMonitor
  };
  return { ok: true, alreadyActive: false, serial: started.serial };
}

function parseInstantPhoneScreenCommand(text) {
  const value = compactWhitespace(text);
  if (!value) return null;
  if (/^(?:黑屏模式|防误触|防误触模式|口袋模式|开启黑屏|手机黑屏|熄屏运行|熄屏模式)$/.test(value)) {
    return { type: "blackscreen_on" };
  }
  if (/^(?:关闭黑屏|退出黑屏|亮屏|恢复亮屏|关闭防误触|退出防误触|退出口袋模式|关闭熄屏)$/.test(value)) {
    return { type: "blackscreen_off" };
  }
  if (/^(?:自动黑屏开|开启自动黑屏|打开自动黑屏|自动防误触开|开启自动防误触)$/.test(value)) {
    return { type: "blackscreen_auto", enabled: true };
  }
  if (/^(?:自动黑屏关|关闭自动黑屏|自动防误触关|关闭自动防误触)$/.test(value)) {
    return { type: "blackscreen_auto", enabled: false };
  }
  if (/^(?:自动避让开|开启自动避让|打开自动避让|避让模式开|碰手机暂停开|自动续跑开)$/.test(value)) {
    return { type: "autoyield_auto", enabled: true };
  }
  if (/^(?:自动避让关|关闭自动避让|避让模式关|碰手机暂停关|自动续跑关)$/.test(value)) {
    return { type: "autoyield_auto", enabled: false };
  }
  return null;
}

async function handleInstantPhoneScreenCommand(event, command) {
  if (!isAllowed(event)) return;

  if (command.type === "blackscreen_on") {
    const res = await ensurePhoneBlackScreen();
    if (!res.ok) {
      await replyText(event.messageId, `开启手机黑屏防误触失败：${res.error}`);
      return;
    }
    await replyText(
      event.messageId,
      [
        res.alreadyActive
          ? `手机黑屏防误触模式已在运行中（设备：${res.serial}）。`
          : `已开启手机黑屏防误触模式（设备：${res.serial}）。`,
        "物理屏幕与触摸屏已关闭，放兜里不会误触，AI 仍可正常操控。",
        config.phoneEstopEnabled
          ? "急停仍可用（连按 3 次音量下键）；需要看屏幕时按手机电源键或发“亮屏”即可。"
          : "需要看屏幕时按手机电源键或发“亮屏”即可。"
      ].join("\n")
    );
    return;
  }

  if (command.type === "blackscreen_off") {
    const { stopped, serial } = stopBlackScreenSession();
    const wake = await wakePhoneScreen({
      adbBin: config.phoneEstopAdbBin,
      serial,
      preferredSerial: config.phoneEstopSerial,
      allowedDeviceSerial: config.phoneDeviceSerial
    });
    if (stopped || wake.ok) {
      await replyText(event.messageId, "已退出黑屏防误触模式并尝试唤醒屏幕（如仍黑屏，轻按一下手机电源键即可）。");
    } else {
      await replyText(event.messageId, "当前没有运行黑屏防误触模式，且未检测到在线手机。");
    }
    return;
  }

  if (command.type === "blackscreen_auto") {
    await writeAutoBlackScreenPref(command.enabled);
    await replyText(
      event.messageId,
      command.enabled
        ? "已开启「自动黑屏防误触」：以后每次通过飞书执行任务时，会自动先把手机置为黑屏防误触模式（发送“自动黑屏关”可关闭）。"
        : "已关闭「自动黑屏防误触」：需要时可随时发送“黑屏模式”手动开启。"
    );
    return;
  }

  if (command.type === "autoyield_auto") {
    const pref = await writeAutoYieldPref({ enabled: command.enabled });
    consoleHub.notifyExternalStateChange();
    const sec = Math.round(pref.resumeDelayMs / 1000);
    await replyText(
      event.messageId,
      pref.enabled
        ? `已开启「操作手机自动避让」：任意任务执行中只要你触碰手机或亮屏就立刻暂停，锁屏 ${sec} 秒后自动继续。`
        : "已关闭「操作手机自动避让」。"
    );
  }
}

function enqueueMessage(event) {
  const interrupt = parseInterruptCommand(event.text);
  if (interrupt) {
    handleInterruptCommand(event, interrupt).catch((error) => {
      console.error("interrupt handling failed", error);
    });
    return;
  }
  const screenCommand = parseInstantPhoneScreenCommand(event.text);
  if (screenCommand) {
    handleInstantPhoneScreenCommand(event, screenCommand).catch((error) => {
      console.error("blackscreen command failed", error);
    });
    return;
  }
  enqueueStandardMessage(event);
}

async function handleInterruptCommand(event, command) {
  if (!isAllowed(event)) {
    console.warn("Rejected interrupt outside allowlist", {
      messageId: event.messageId,
      chatId: event.chatId,
      openId: event.senderOpenId,
      userId: event.senderUserId
    });
    return;
  }

  const chatKey = chatKeyForEvent(event);
  bumpChatGeneration(chatKey);
  if (cancelAutoYield()) {
    consoleHub.notifyExternalStateChange();
  }

  const canAbortActive = Boolean(
    activeTask &&
    !activeTask.controller.signal.aborted &&
    (command.all || activeTask.chatKey === chatKey)
  );

  if (canAbortActive) {
    if (command.all && activeTask.chatKey !== chatKey) {
      bumpChatGeneration(activeTask.chatKey);
    }
    const targetDisplay = activeTask.displayName;
    activeTask.interruptedBy = "feishu";
    activeTask.stopMode = command.mode;
    const reason = command.nextText
      ? "用户发来新指令，已中止当前操作"
      : command.mode === "pause"
        ? "用户暂停当前操作"
        : "用户主动停止当前操作";
    writePhoneControlState({ blocked: true, reason });
    activeTask.controller.abort(reason);

    if (command.nextText) {
      await replyText(event.messageId, `已停止当前操作（${targetDisplay}），马上按新指令继续…`);
      enqueueStandardMessage({ ...event, text: command.nextText });
      return;
    }

    if (command.mode === "pause") {
      await replyText(event.messageId, `已暂停当前操作（${targetDisplay}），已保留上下文。直接发新指令即可纠偏或继续。`);
    } else {
      await replyText(event.messageId, `已立即停止当前操作（${targetDisplay}）。`);
    }
    return;
  }

  if (command.nextText) {
    enqueueStandardMessage({ ...event, text: command.nextText });
    return;
  }

  if (activeTask && !command.all) {
    await replyText(
      event.messageId,
      `当前聊天没有正在执行的任务（另一个聊天有 ${activeTask.displayName} 任务运行中；如需全部停止请发 /stop all）。`
    );
    return;
  }

  await replyText(event.messageId, "当前没有正在执行的任务。");
}

function getWebSocketStatus() {
  if (!wsClient) return wsLifecycle;
  try {
    return {
      ...wsLifecycle,
      ...wsClient.getConnectionStatus()
    };
  } catch (error) {
    return {
      ...wsLifecycle,
      state: "unknown",
      lastError: error?.message || String(error),
      lastErrorAt: new Date().toISOString()
    };
  }
}

async function handleMessageEvent(event) {
  const chatKey = chatKeyForEvent(event);
  if (event.generation !== undefined && event.generation !== getChatGeneration(chatKey)) {
    return;
  }

  if (!isAllowed(event)) {
    console.warn("Rejected message outside allowlist", {
      messageId: event.messageId,
      chatId: event.chatId,
      openId: event.senderOpenId,
      userId: event.senderUserId
    });
    return;
  }

  if (!event.text && event.imageKeys.length === 0) {
    await replyText(event.messageId, "目前只支持文字和图片消息。");
    return;
  }

  const bridgeCommand = parseBridgeCommand(event.text);
  if (bridgeCommand) {
    await handleBridgeCommand(event, bridgeCommand);
    return;
  }

  const newConversationRequest = parseNewConversationRequest(event.text);
  if (newConversationRequest) {
    try {
      await handleNewConversationCommand(event, newConversationRequest);
    } catch (error) {
      console.error("new conversation handling failed", error);
      await replyText(event.messageId, formatNewConversationError(error));
    }
    return;
  }

  if (config.ackText) {
    await replyText(event.messageId, config.ackText);
  }

  try {
    const executionTarget = await selectExecutionTarget(event);
    if (executionTarget.name === "claude" && !executionTarget.text && event.imageKeys.length === 0) {
      await replyText(event.messageId, `${config.claudePrefix} 后面请带上要给 Claude Code 执行的内容。`);
      return;
    }

    const routedEvent = { ...event, text: executionTarget.text, executionTarget: executionTarget.name };
    const preparedEvent = await prepareEventAttachments(routedEvent);
    preparedEvent.history = await loadChatHistory(preparedEvent);

    if (event.generation !== undefined && event.generation !== getChatGeneration(chatKey)) {
      return;
    }

    if (readAutoBlackScreenPref() && !blackScreenState.active) {
      await ensurePhoneBlackScreen().catch(() => {});
    }
    const savedImePromise = capturePhoneIme({
      adbBin: config.phoneEstopAdbBin,
      preferredSerial: config.phoneEstopSerial,
      allowedDeviceSerial: config.phoneDeviceSerial
    }).catch(() => ({ serial: "", ime: "" }));

    const controller = new AbortController();
    const task = {
      chatKey,
      chatId: event.chatId,
      messageId: event.messageId,
      feishuEvent: {
        chatId: event.chatId,
        messageId: event.messageId,
        senderOpenId: event.senderOpenId,
        senderUserId: event.senderUserId,
        chatType: event.chatType
      },
      controller,
      engineName: executionTarget.name,
      displayName: executionTarget.displayName,
      startedAt: Date.now(),
      interruptedBy: "",
      stopMode: ""
    };
    writePhoneControlState({ blocked: false });
    activeTask = task;
    consoleHub.notifyExternalStateChange();
    const estop = startPhoneEmergencyStop({
      enabled: config.phoneEstopEnabled,
      adbBin: config.phoneEstopAdbBin,
      serial: config.phoneEstopSerial,
      allowedDeviceSerial: config.phoneDeviceSerial,
      threshold: config.phoneEstopPressCount,
      windowMs: config.phoneEstopWindowMs,
      onAttach: (info) => {
        if (info.attempt > 1) {
          console.log(`[PhoneEstop] re-attached getevent on ${info.serial} (attempt=${info.attempt})`);
        }
      },
      onDisconnect: (info) => {
        console.log(`[PhoneEstop] getevent disconnected on ${info.serial || "unknown"} (${info.reason}), retrying...`);
      },
      onTrigger: (info) => {
        if (activeTask !== task || controller.signal.aborted) return;
        cancelAutoYield();
        writePhoneControlState({ blocked: true, reason: info.reason || "手机物理急停" });
        task.interruptedBy = "phone";
        task.stopMode = "pause";
        controller.abort(info.reason || "手机物理急停");
      },
      detectUserTouch: () => readAutoYieldPref().enabled,
      userTouchGraceMs: 900,
      isBlackScreenActive: () => Boolean(blackScreenState.active && blackScreenState.handle),
      onUserOperate: (info) => {
        triggerAutoYieldPause(task, info);
      }
    });

    let result;
    try {
      result = await executionTarget.run(preparedEvent, { signal: controller.signal });
    } finally {
      estop.stop();
      if (activeTask === task) activeTask = null;
      if (controller.signal.aborted) {
        await new Promise((r) => setTimeout(r, 220));
      } else {
        writePhoneControlState({ blocked: false });
      }
      const savedIme = await savedImePromise;
      await restorePhoneIme({
        adbBin: config.phoneEstopAdbBin,
        serial: savedIme.serial,
        preferredSerial: config.phoneEstopSerial,
        allowedDeviceSerial: config.phoneDeviceSerial,
        preferredIme: config.phoneDefaultIme,
        previousIme: savedIme.ime
      }).catch(() => {});
      consoleHub.notifyExternalStateChange();
    }

    if (result?.aborted || controller.signal.aborted) {
      const actionLabel = task.stopMode === "pause" ? "暂停" : "停止";
      const sourceLabel =
        task.interruptedBy === "user_yield"
          ? "用户操作手机自动避让"
          : task.interruptedBy === "phone"
            ? "手机物理急停"
            : "用户指令";
      await appendChatHistory(preparedEvent, `[上一轮操作已被中途${actionLabel}（${sourceLabel}）]`, { ok: true });
      if (task.interruptedBy === "user_yield") {
        const sec = Math.round(readAutoYieldPref().resumeDelayMs / 1000);
        await replyText(
          event.messageId,
          `👋 检测到你在操作手机，已自动避让暂停（${executionTarget.displayName}）。锁屏 ${sec} 秒后将自动继续。`
        );
      } else if (task.interruptedBy === "phone") {
        const reasonText = result?.abortReason ? `（${result.abortReason}）` : "";
        await replyText(
          event.messageId,
          `已触发手机物理急停${reasonText}，已立即暂停当前操作（${executionTarget.displayName}）。如需调整方向，请直接发新指令。`
        );
      }
      return;
    }

    const text = result.ok ? result.output : `${executionTarget.displayName} 执行失败：\n${result.output}`;
    await replyLongText(event.messageId, limitText(text, config.maxOutputChars));
    await appendChatHistory(preparedEvent, text, { ok: result.ok });
  } catch (error) {
    console.error(error);
    await replyText(event.messageId, `本机桥接服务出错：${error.message}`);
  }
}

function parseBridgeCommand(text) {
  const value = compactWhitespace(text);
  if (!value) return null;

  if (/^\/(gemini|codex)$/i.test(value)) {
    return { type: "switch_engine", engine: value.slice(1).toLowerCase() };
  }

  if (/^(?:桥接状态|飞书桥接状态|本机状态|锁屏状态|工作模式状态)$/.test(value)) {
    return { type: "status" };
  }

  if (/^(?:停止工作模式|关闭工作模式|停止保活|取消保活|关闭保活)$/.test(value)) {
    return { type: "stop_keep_awake" };
  }

  const keepAwakeMatch = value.match(/^(?:工作模式|保活|防锁屏|保持唤醒)(?:\s+(\d{1,4})(?:\s*(?:分钟|min|m))?)?$/i);
  if (keepAwakeMatch) {
    return {
      type: "keep_awake",
      minutes: keepAwakeMatch[1] ? Number(keepAwakeMatch[1]) : null
    };
  }

  if (/^(?:解锁|飞书解锁|远程解锁|解锁模式)$/.test(value)) {
    return { type: "unlock_denied" };
  }

  if (/^(?:手机状态|手机连接状态|ADB状态)$/i.test(value)) {
    return { type: "phone_status" };
  }

  const reconnectMatch = value.match(/^(?:重连手机|连接手机|无线重连)(?:\s+([0-9a-zA-Z.:-]+))?$/i);
  if (reconnectMatch) {
    return { type: "phone_reconnect", address: reconnectMatch[1] || "" };
  }

  return null;
}

async function handleBridgeCommand(event, command) {
  if (command.type === "switch_engine") {
    try {
      await setChatEngine(event, command.engine);
    } catch (error) {
      console.error("Could not save the chat engine", error);
      await replyText(event.messageId, "切换失败，未能保存这个聊天的设置，请重试。");
      return;
    }
    const name = command.engine === "gemini" ? "Gemini" : "Codex";
    await replyText(event.messageId, `已切换到 ${name}。在这个聊天里直接发消息即可。`);
    return;
  }

  if (command.type === "status") {
    const engine = await getChatEngine(event);
    const status = await buildBridgeStatusText();
    await replyText(event.messageId, `${status}\n当前聊天助手：${engine === "gemini" ? "Gemini" : "Codex"}`);
    return;
  }

  if (command.type === "keep_awake") {
    await handleKeepAwakeCommand(event, command);
    return;
  }

  if (command.type === "stop_keep_awake") {
    const stopped = stopKeepAwakeProcess();
    await replyText(event.messageId, stopped ? "已停止工作模式，系统会恢复原本的自动熄屏/锁屏策略。" : "当前没有正在运行的工作模式。");
    return;
  }

  if (command.type === "unlock_denied") {
    await replyText(
      event.messageId,
      [
        "不能通过飞书解锁 Mac，也不会保存或使用本机密码。",
        "可用替代方案：未锁屏时发送“工作模式 60”，我会临时阻止显示器熄灭 60 分钟；已经锁屏时，飞书仍可触发命令行/API任务，但不能操作 Chrome 或飞书开放平台页面。"
      ].join("\n")
    );
    return;
  }

  if (command.type === "phone_status") {
    const status = await getPhoneAdbStatus({
      adbBin: config.phoneEstopAdbBin,
      preferredSerial: config.phoneEstopSerial,
      allowedDeviceSerial: config.phoneDeviceSerial
    });
    if (status.error && !status.devices.length) {
      await replyText(event.messageId, `手机状态检测失败：${status.error}`);
      return;
    }
    if (!status.devices.length) {
      await replyText(
        event.messageId,
        "当前没有已连接的 ADB 手机。\n提示：在手机上打开「无线调试」开关后，发送“重连手机”即可自动发现并重连。"
      );
      return;
    }
    const bs = getBlackScreenStatus();
    const lines = [
      "手机连接状态：",
      `已连接设备：${status.devices.join("、")}`,
      `优先设备：${status.activeSerial}`,
      `物理急停：${config.phoneEstopEnabled ? `已开启（连按 ${config.phoneEstopPressCount} 次音量键）` : "已关闭"}`,
      `黑屏防误触：${bs.active ? "运行中" : "未开启"}（自动黑屏：${bs.auto ? "开" : "关"}）`
    ];
    if (status.details) lines.push(status.details);
    await replyText(event.messageId, lines.join("\n"));
    return;
  }

  if (command.type === "phone_reconnect") {
    const result = await reconnectPhoneAdb({
      adbBin: config.phoneEstopAdbBin,
      knownEndpoints: config.phoneAdbEndpoints,
      extraAddress: command.address,
      disableMdns: config.phoneAdbDisableMdns,
      allowedDeviceSerial: config.phoneDeviceSerial
    });
    const lines = [];
    if (result.devices.length) {
      lines.push(`手机已在线：${result.devices.join("、")}`);
    } else {
      lines.push("未能自动连上手机。请确认手机已开启「无线调试」并与 Mac 在同一网络（或已连 Tailscale），也可以发送“重连手机 IP:端口”。");
    }
    if (result.attempts.length) {
      lines.push(
        "尝试记录：",
        ...result.attempts.map((item) => `- ${item.address}: ${item.ok ? "成功" : "失败"} (${item.message || "无详情"})`)
      );
    }
    await replyText(event.messageId, lines.join("\n"));
  }
}

async function handleKeepAwakeCommand(event, command) {
  if (process.platform !== "darwin") {
    await replyText(event.messageId, "工作模式只支持 macOS，本机不是 macOS。");
    return;
  }

  if (!fsSync.existsSync(CAFFEINATE_BIN)) {
    await replyText(event.messageId, "工作模式启动失败：找不到 /usr/bin/caffeinate。");
    return;
  }

  const session = await getMacSessionState();
  if (session.locked === true) {
    await replyText(
      event.messageId,
      [
        "当前 Mac 已锁屏，不能通过飞书解锁。",
        "我没有启动工作模式。你本机解锁后发送“工作模式 60”，我会临时阻止显示器熄灭 60 分钟。",
        "锁屏期间仍能处理命令行/API任务，但不能操作 Chrome、飞书开放平台这类 GUI 页面。"
      ].join("\n")
    );
    return;
  }

  const defaultMinutes = Number.isFinite(config.keepAwakeDefaultMinutes) ? config.keepAwakeDefaultMinutes : 60;
  const maxMinutes = Math.max(1, Number.isFinite(config.keepAwakeMaxMinutes) ? config.keepAwakeMaxMinutes : 240);
  const requestedMinutes = command.minutes || defaultMinutes;
  const minutes = clampInteger(requestedMinutes, 1, maxMinutes);
  const seconds = minutes * 60;
  stopKeepAwakeProcess();

  const child = spawn(CAFFEINATE_BIN, ["-d", "-i", "-s", "-t", String(seconds)], {
    stdio: "ignore"
  });
  child.unref();

  const now = Date.now();
  keepAwakeState = {
    child,
    startedAt: new Date(now).toISOString(),
    expiresAt: now + seconds * 1000,
    requestedByHash: hashShort(event.senderOpenId || event.senderUserId || event.chatId)
  };

  child.once("error", (error) => {
    console.error("failed to start caffeinate", error);
    if (keepAwakeState.child === child) clearKeepAwakeState();
  });
  child.once("exit", () => {
    if (keepAwakeState.child === child) clearKeepAwakeState();
  });

  const lockedText = session.locked === false ? "未锁屏" : "未知";
  await replyText(
    event.messageId,
    [
      `已进入工作模式：接下来 ${minutes} 分钟阻止显示器熄灭，降低自动锁屏打断 GUI 操作的概率。`,
      "这不会修改系统锁屏设置；到期后会自动恢复，也可以发送“停止工作模式”。",
      `当前锁屏状态：${lockedText}。`
    ].join("\n")
  );
}

async function buildBridgeStatusText() {
  const session = await getMacSessionState();
  const keepAwake = getKeepAwakeStatus();
  const taskStatus = getActiveTaskStatus();
  const lines = [
    "本机桥接状态：",
    `锁屏：${formatLockedState(session.locked)}`,
    `当前用户：${session.user || "未知"}`,
    `工作模式：${formatKeepAwakeStatus(keepAwake)}`,
    `GUI 操作：${formatGuiAvailability(session.locked)}`,
    `当前任务：${taskStatus.active ? `运行中（${taskStatus.displayName}，已运行 ${taskStatus.elapsedSeconds} 秒）` : "空闲"}`,
    `执行超时：Codex ${formatTimeoutMs(config.codexTimeoutMs)} / Gemini ${formatTimeoutMs(config.geminiTimeoutMs)} / Claude ${formatTimeoutMs(config.claudeTimeoutMs)}`,
    `手机物理急停：${config.phoneEstopEnabled ? `已开启（${(config.phoneEstopWindowMs / 1000).toFixed(1)} 秒内连按 ${config.phoneEstopPressCount} 次音量键）` : "已关闭"}`,
    `手机黑屏防误触：${blackScreenState.active ? "运行中" : "未开启"}（自动黑屏：${readAutoBlackScreenPref() ? "开" : "关"}）`
  ];

  if (session.error) {
    lines.push(`状态检测异常：${limitCharacters(session.error, 180)}`);
  }
  if (session.locked === true) {
    lines.push("说明：飞书不能解锁 Mac；需要你本机解锁后，我才能继续点 Chrome/开放平台页面。");
  }
  return lines.join("\n");
}

async function getMacSessionState() {
  if (process.platform !== "darwin") {
    return { locked: null, user: "", error: "非 macOS，无法读取 macOS 锁屏状态。" };
  }

  try {
    const result = await spawnWithInput("ioreg", ["-n", "Root", "-d1"], "", {
      cwd: DEFAULT_WORKDIR,
      timeoutMs: 5000
    });
    const output = result.stdout || "";
    if (result.timedOut) return { locked: null, user: "", error: "ioreg 检测超时。" };

    const locked = output.includes('"CGSSessionScreenIsLocked"=Yes') || output.includes('"CGSSessionScreenIsLocked" = Yes');
    const unlocked = output.includes('"CGSSessionScreenIsLocked"=No') || output.includes('"CGSSessionScreenIsLocked" = No');
    const userMatch = output.match(/"kCGSessionLongUserNameKey"\s*=\s*"([^"]+)"/) || output.match(/"kCGSSessionUserNameKey"\s*=\s*"([^"]+)"/);
    return {
      locked: locked ? true : unlocked ? false : null,
      user: userMatch ? userMatch[1] : "",
      error: result.code === 0 ? "" : limitCharacters(result.stderr || `ioreg exited ${result.code}`, 180)
    };
  } catch (error) {
    return { locked: null, user: "", error: error.message || String(error) };
  }
}

function getKeepAwakeStatus() {
  const now = Date.now();
  const active = Boolean(keepAwakeState.child && keepAwakeState.expiresAt > now);
  return {
    active,
    startedAt: active ? keepAwakeState.startedAt : "",
    expiresAt: active ? new Date(keepAwakeState.expiresAt).toISOString() : "",
    remainingSeconds: active ? Math.max(0, Math.ceil((keepAwakeState.expiresAt - now) / 1000)) : 0,
    requestedByHash: active ? keepAwakeState.requestedByHash : ""
  };
}

function stopKeepAwakeProcess() {
  const child = keepAwakeState.child;
  clearKeepAwakeState();
  if (!child || child.killed) return false;
  try {
    child.kill("SIGTERM");
    return true;
  } catch (error) {
    console.warn("failed to stop caffeinate", error);
    return false;
  }
}

function clearKeepAwakeState() {
  keepAwakeState = {
    child: null,
    startedAt: "",
    expiresAt: 0,
    requestedByHash: ""
  };
}

function formatLockedState(locked) {
  if (locked === true) return "已锁屏";
  if (locked === false) return "未锁屏";
  return "未知";
}

function formatGuiAvailability(locked) {
  if (locked === true) return "不可用，锁屏会阻断浏览器和页面点击";
  if (locked === false) return "可尝试，仍取决于辅助功能/屏幕录制权限";
  return "未知";
}

function formatKeepAwakeStatus(status) {
  if (!status.active) return "未开启";
  const minutes = Math.ceil(status.remainingSeconds / 60);
  return `开启，剩余约 ${minutes} 分钟，到期 ${status.expiresAt}`;
}

async function prepareEventAttachments(event) {
  if (event.imageKeys.length === 0) return { ...event, images: [] };

  await fs.mkdir(ATTACHMENTS_DIR, { recursive: true });
  const images = [];
  for (let index = 0; index < event.imageKeys.length; index += 1) {
    images.push(await downloadMessageImage(event, event.imageKeys[index], index));
  }

  return { ...event, images };
}

function parseNewConversationRequest(text) {
  const value = String(text || "").trim();
  const match = value.match(/^新(?:对话|会话)(?:$|[\s:：,，.。;；-]+([\s\S]*))$/);
  if (!match) return null;

  return {
    title: compactWhitespace(match[1] || "")
  };
}

async function handleNewConversationCommand(event, request) {
  if (!request.title) {
    await replyText(event.messageId, "请在“新对话”或“新会话”后面写标题，例如：新对话 日本节点排查");
    return;
  }

  if (!event.senderOpenId) {
    await replyText(event.messageId, "创建新对话群失败：这条飞书事件里没有 sender open_id，无法把你设为群主。");
    return;
  }

  const created = await createConversationChat(event, request.title);
  let confirmationSent = true;
  try {
    await sendTextToChat(
      created.chatId,
      `新对话已创建：${created.title}\n后续可直接在这个群里发消息继续对话；这个群会使用独立上下文。`
    );
  } catch (error) {
    confirmationSent = false;
    console.error("failed to send new conversation confirmation", error);
  }

  const suffix = confirmationSent ? "我已经在新群里发了确认消息。" : "新群已创建，但群内确认消息发送失败，请直接在新群里发消息。";
  await replyText(event.messageId, `已创建新飞书群：${created.name}\nchat_id: ${created.chatId}\n${suffix}`);
}

function formatNewConversationError(error) {
  const message = error?.message || String(error);
  if (message.includes("im:chat") || message.includes("Access denied")) {
    return [
      "创建新会话群失败：飞书应用还没有开通建群权限。",
      "需要在飞书开放平台给当前机器人应用开通 im:chat:create（或 im:chat / im:chat:create_by_user），发布/生效后再发“新会话 标题”。"
    ].join("\n");
  }
  return `创建新会话群失败：${limitCharacters(message, 900)}`;
}

async function createConversationChat(event, title) {
  const botName = await getBotDisplayName();
  const normalizedTitle = normalizeConversationTitle(title);
  const chatName = buildConversationChatName(botName, normalizedTitle);
  const token = await getTenantAccessToken();
  const url = new URL(`${OPEN_API_BASE}/open-apis/im/v1/chats`);
  url.searchParams.set("user_id_type", "open_id");
  url.searchParams.set("set_bot_manager", "true");
  url.searchParams.set("uuid", `new-conv-${hashId(event.messageId)}`);

  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json; charset=utf-8"
    },
    body: JSON.stringify({
      name: chatName,
      description: limitCharacters(`由 ${botName} 创建的新对话：${normalizedTitle}`, 100),
      owner_id: event.senderOpenId,
      chat_mode: "group",
      chat_type: "private",
      group_message_type: "chat",
      join_message_visibility: "not_anyone",
      leave_message_visibility: "not_anyone"
    })
  });
  const body = await response.json().catch(() => ({}));
  const chatId = body.data?.chat_id || "";
  if (!response.ok || body.code !== 0 || !chatId) {
    throw new Error(`创建飞书群失败：HTTP ${response.status} ${JSON.stringify(body).slice(0, 500)}`);
  }

  return {
    chatId,
    name: body.data?.name || chatName,
    title: normalizedTitle,
    botName
  };
}

async function getBotDisplayName() {
  try {
    const bot = await getBotInfo();
    return compactWhitespace(bot.app_name || "") || "机器人";
  } catch (error) {
    console.warn("failed to get bot info", error);
    return "机器人";
  }
}

async function getBotInfo() {
  const now = Date.now();
  if (botInfoCache.value && botInfoCache.expiresAt > now + 60000) {
    return botInfoCache.value;
  }

  const token = await getTenantAccessToken();
  const response = await fetch(`${OPEN_API_BASE}/open-apis/bot/v3/info`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json; charset=utf-8"
    }
  });
  const body = await response.json().catch(() => ({}));
  const bot = body.bot || body.data?.bot;
  if (!response.ok || body.code !== 0 || !bot) {
    throw new Error(`获取机器人信息失败：HTTP ${response.status} ${JSON.stringify(body).slice(0, 500)}`);
  }

  botInfoCache = {
    value: bot,
    expiresAt: Date.now() + 60 * 60 * 1000
  };
  return bot;
}

function normalizeConversationTitle(title) {
  return limitCharacters(compactWhitespace(title) || "新对话", 48);
}

function buildConversationChatName(botName, title) {
  return limitCharacters(compactWhitespace(`${botName} ${title}`), 60);
}

async function downloadMessageImage(event, imageKey, index) {
  const token = await getTenantAccessToken();
  const response = await fetch(
    `${OPEN_API_BASE}/open-apis/im/v1/messages/${encodeURIComponent(event.messageId)}/resources/${encodeURIComponent(imageKey)}?type=image`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=utf-8"
      }
    }
  );

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`下载飞书图片失败：HTTP ${response.status} ${body.slice(0, 400)}`);
  }

  const contentType = response.headers.get("content-type") || "application/octet-stream";
  const declaredLength = Number(response.headers.get("content-length") || 0);
  if (declaredLength > config.maxImageBytes) {
    throw new Error(`飞书图片过大：${declaredLength} bytes，当前上限 ${config.maxImageBytes} bytes。`);
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > config.maxImageBytes) {
    throw new Error(`飞书图片过大：${buffer.length} bytes，当前上限 ${config.maxImageBytes} bytes。`);
  }

  const fileName = [
    new Date().toISOString().replace(/[:.]/g, "-"),
    safeId(event.messageId),
    String(index + 1).padStart(2, "0")
  ].join("-") + imageExtension(contentType);
  const filePath = path.join(ATTACHMENTS_DIR, fileName);
  await fs.writeFile(filePath, buffer);

  return {
    path: filePath,
    imageKeyHash: hashShort(imageKey),
    contentType,
    bytes: buffer.length
  };
}

async function loadChatHistory(event) {
  const file = conversationFile(event);
  try {
    const items = JSON.parse(await fs.readFile(file, "utf8"));
    if (!Array.isArray(items)) return [];
    return trimHistoryForPrompt(items.slice(-config.contextMessages));
  } catch {
    return [];
  }
}

async function appendChatHistory(event, assistantText, { ok = true } = {}) {
  await fs.mkdir(CONVERSATIONS_DIR, { recursive: true });
  const file = conversationFile(event);
  let items = [];
  try {
    const parsed = JSON.parse(await fs.readFile(file, "utf8"));
    if (Array.isArray(parsed)) items = parsed;
  } catch {
    items = [];
  }

  items.push({
    role: "user",
    time: new Date().toISOString(),
    messageIdHash: hashShort(event.messageId),
    text: event.text || (event.images?.length ? "[用户发送了图片]" : ""),
    images: (event.images || []).map((image) => ({
      path: path.relative(config.codexWorkdir, image.path),
      contentType: image.contentType,
      bytes: image.bytes
    }))
  });
  items.push({
    role: "assistant",
    time: new Date().toISOString(),
    messageIdHash: hashShort(event.messageId),
    text: limitText(String(assistantText || ""), config.maxOutputChars),
    ok
  });

  await fs.writeFile(file, `${JSON.stringify(items.slice(-config.storedMessages), null, 2)}\n`, "utf8");
}

function conversationPath(event, suffix) {
  const id = event.chatId || event.senderOpenId || event.senderUserId || "default";
  return path.join(CONVERSATIONS_DIR, `${hashId(id)}${suffix}`);
}

function conversationFile(event) {
  return conversationPath(event, event.executionTarget === "gemini" ? ".gemini.json" : ".json");
}

async function getChatEngine(event) {
  try {
    const name = (await fs.readFile(conversationPath(event, ".engine"), "utf8")).trim();
    if (name === "gemini" || name === "codex") return name;
    throw new Error("当前聊天的助手设置无法识别，请重新发送 /gemini 或 /codex。");
  } catch (error) {
    if (error.code === "ENOENT") return "codex";
    throw error;
  }
}

async function setChatEngine(event, engine) {
  const file = conversationPath(event, ".engine");
  await fs.mkdir(CONVERSATIONS_DIR, { recursive: true });
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(temp, `${engine}\n`, { mode: 0o600, flag: "wx" });
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

function trimHistoryForPrompt(items) {
  return boundedHistory(items, config.contextChars);
}

async function selectExecutionTarget(event) {
  const claudeRequest = extractPrefixedRequest(event.text, config.claudePrefix);
  if (claudeRequest) {
    return {
      name: "claude",
      displayName: "Claude Code",
      run: runClaudeCode,
      text: claudeRequest.text
    };
  }

  if (await getChatEngine(event) === "gemini") {
    return { name: "gemini", displayName: "Gemini", text: event.text, run: runGemini };
  }
  return {
    name: "codex",
    displayName: "Codex",
    run: runCodex,
    text: event.text
  };
}

function extractPrefixedRequest(text, prefix) {
  const normalizedPrefix = String(prefix || "").trim();
  if (!normalizedPrefix) return null;

  const value = String(text || "").trimStart();
  if (value.slice(0, normalizedPrefix.length).toLowerCase() !== normalizedPrefix.toLowerCase()) {
    return null;
  }

  const next = value.charAt(normalizedPrefix.length);
  if (next && /[a-zA-Z0-9_]/.test(next)) return null;

  return {
    text: value
      .slice(normalizedPrefix.length)
      .replace(/^[\s:：,，.。;；-]+/, "")
      .trim()
  };
}

function summarizeCodexJsonLine(line) {
  const item = parseJsonLoose(line);
  if (!item || typeof item !== "object") return null;
  if (item.type === "turn.started") {
    return { kind: "status", summary: "Codex 已开始处理…" };
  }
  if (item.type === "item.started" && item.item) {
    const it = item.item;
    if (it.type === "command_execution" && it.command) {
      return { kind: "tool", summary: `执行命令：${String(it.command).replace(/\s+/g, " ").slice(0, 80)}` };
    }
    if (it.type === "web_search") {
      return { kind: "tool", summary: "Codex 正在联网检索…" };
    }
    if (it.type === "reasoning") {
      return { kind: "thinking", summary: "Codex 正在思考…" };
    }
  }
  if (item.type === "item.completed" && item.item) {
    const it = item.item;
    if (it.type === "command_execution" && it.command) {
      return { kind: "tool", summary: `命令完成：${String(it.command).replace(/\s+/g, " ").slice(0, 72)}` };
    }
    if (it.type === "web_search") {
      return { kind: "tool", summary: "Codex 联网检索完成" };
    }
    if (it.type === "agent_message" && it.text) {
      return { kind: "delta", textDelta: String(it.text), summary: "正在输出回复…" };
    }
  }
  return null;
}

function resolveCodexTierConfig(tier) {
  const norm = String(tier || "").trim().toLowerCase();
  if (norm === "low") return { tier: "low", effort: "low", label: "Codex 低思考" };
  if (norm === "mid") return { tier: "mid", effort: "medium", label: "Codex 中思考" };
  if (norm === "high") return { tier: "high", effort: "high", label: "Codex 高思考" };
  return { tier: "", effort: "", label: config.codexModel || "Codex 默认" };
}

async function runCodex(event, runOptions = {}) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const outputFile = path.join(DATA_DIR, `codex-last-${Date.now()}-${safeId(event.messageId)}.txt`);
  const prompt = buildAgentPrompt(event, { agentName: "Codex", imagesAreCliAttachments: true });
  const codexTier = resolveCodexTierConfig(event.tier);

  const args = [];
  if (config.codexDangerouslyBypassApprovalsAndSandbox) {
    args.push("--dangerously-bypass-approvals-and-sandbox");
  } else {
    args.push("--ask-for-approval", config.codexApproval);
  }

  args.push(
    "exec",
    "--json",
    "--cd",
    config.codexWorkdir,
    "--color",
    "never",
    "--output-last-message",
    outputFile
  );

  if (!config.codexDangerouslyBypassApprovalsAndSandbox) {
    args.push("--sandbox", config.codexSandbox);
  }

  if (config.codexModel) args.push("--model", config.codexModel);
  if (codexTier.effort) args.push("--effort", codexTier.effort);
  if (config.codexProfile) args.push("--profile", config.codexProfile);
  for (const image of event.images || []) {
    args.push("--image", image.path);
  }
  args.push("-");

  const result = await spawnWithInput(config.codexBin, args, prompt, {
    cwd: config.codexWorkdir,
    timeoutMs: config.codexTimeoutMs,
    signal: runOptions.signal,
    onStdoutLine: typeof runOptions.onProgress === "function"
      ? (line) => {
          const update = summarizeCodexJsonLine(line);
          if (update) {
            try { runOptions.onProgress(update); } catch {}
          }
        }
      : undefined
  });

  if (result.aborted) {
    fs.unlink(outputFile).catch(() => {});
    return { ok: false, aborted: true, abortReason: result.abortReason, output: result.abortReason };
  }

  let finalOutput = "";
  try {
    finalOutput = (await fs.readFile(outputFile, "utf8")).trim();
  } catch {
    finalOutput = "";
  } finally {
    fs.unlink(outputFile).catch(() => {});
  }

  const execution = codexExecutionResult(result, finalOutput);
  if (event.channel === "console") {
    execution.resolvedTier = codexTier.tier;
    execution.resolvedModel = config.codexModel || "codex";
    execution.modelLabel = codexTier.label;
  }
  if (!execution.ok) {
    const diagnosticFile = outputFile.replace(/\.txt$/, ".diagnostic.json");
    await fs.writeFile(diagnosticFile, `${JSON.stringify({
      time: new Date().toISOString(),
      code: result.code,
      timedOut: result.timedOut,
      stdout: result.stdout,
      stderr: result.stderr
    }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    execution.output += `\n诊断日志：${path.relative(config.codexWorkdir, diagnosticFile)}`;
  }
  return execution;
}

async function runClaudeCode(event, runOptions = {}) {
  const prompt = buildAgentPrompt(event, { agentName: "Claude Code", imagesAreCliAttachments: false });
  const args = ["--print", "--output-format", "text"];

  if (config.claudeDangerouslySkipPermissions) {
    args.push("--dangerously-skip-permissions");
  } else if (config.claudePermissionMode) {
    args.push("--permission-mode", config.claudePermissionMode);
  }

  if (config.claudeModel) args.push("--model", config.claudeModel);

  const result = await spawnWithInput(config.claudeBin, args, prompt, {
    cwd: config.claudeWorkdir,
    timeoutMs: config.claudeTimeoutMs,
    signal: runOptions.signal
  });

  if (result.aborted) {
    return { ok: false, aborted: true, abortReason: result.abortReason, output: result.abortReason };
  }

  const output = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
  return {
    ok: result.code === 0 && !result.timedOut,
    output: output || (result.timedOut ? "Claude Code 执行超时。" : "Claude Code 没有返回内容。")
  };
}

const FAST_PHONE_HELPER = path.join(__dirname, "scripts", "fast-phone.py");

function resolveGeminiRouteForEvent(event) {
  const explicit = event?.tier !== undefined && String(event.tier).trim() !== ""
    ? String(event.tier).trim().toLowerCase()
    : (config.geminiAutoRouting ? "auto" : "low");
  return resolveGeminiRouting({
    tier: explicit,
    text: event?.text || "",
    images: event?.images || [],
    history: event?.history || [],
    previousTier: event?.previousTier || "",
    tierModels: config.geminiTierModels,
    fallbackModel: config.geminiModel
  });
}

async function runGemini(event, runOptions = {}) {
  const prompt = buildAgentPrompt(event, { agentName: "Gemini", imagesAreCliAttachments: false });
  const route = resolveGeminiRouteForEvent(event);
  console.log(
    `[GeminiRoute] channel=${event.channel || "feishu"} mode=${route.requestedTier} -> tier=${route.resolvedTier} model=${route.model} reason=${route.reason}`
  );
  if (typeof runOptions.onProgress === "function") {
    try {
      runOptions.onProgress({
        kind: "status",
        summary: route.isAuto
          ? `智能调度 → ${route.modelLabel}（${route.reason}）`
          : `模型：${route.modelLabel}`
      });
    } catch {}
  }
  const routeMeta = {
    resolvedTier: route.resolvedTier,
    resolvedModel: route.model,
    modelLabel: route.modelLabel,
    routeReason: route.reason
  };
  if (event.channel === "console" && config.geminiWarmPool) {
    const warmPrompt = buildWarmConsoleFollowUp(event);
    const res = await geminiPool.runTurn({
      sessionKey: event.chatId || "console:main",
      model: route.model,
      prompt,
      warmPrompt,
      timeoutMs: config.geminiTimeoutMs,
      signal: runOptions.signal,
      onProgress: runOptions.onProgress
    });
    return { ...res, ...routeMeta };
  }
  const res = await runGeminiPrompt(prompt, {
    bin: config.geminiBin,
    cwd: config.codexWorkdir,
    timeoutMs: config.geminiTimeoutMs,
    httpsProxy: config.geminiHttpsProxy,
    model: route.model,
    effort: config.geminiEffort,
    signal: runOptions.signal,
    onProgress: runOptions.onProgress
  });
  return { ...res, ...routeMeta };
}

function buildWarmConsoleFollowUp(event) {
  const lines = [];
  if (event.images?.length) {
    lines.push("本轮附带图片（已保存到本机）：");
    for (const [index, image] of event.images.entries()) {
      const rel = path.relative(config.codexWorkdir, image.path);
      const displayPath = rel && !rel.startsWith("..") ? rel : image.path;
      lines.push(`${index + 1}. ${displayPath} (${image.contentType}, ${image.bytes} bytes)`);
    }
    lines.push("");
  }
  lines.push(event.text || "[用户只发送了图片]");
  return lines.join("\n");
}

function buildAgentPrompt(event, options) {
  const agentName = options.agentName || "Codex";
  const isConsole = event.channel === "console";
  const imageInstruction = options.imagesAreCliAttachments
    ? `如果消息附带图片，请结合图片内容回答；图片也已作为 ${agentName} 图片附件传入。`
    : "如果消息附带图片，请结合图片内容回答；图片已下载到本机，路径在提示中列出。";

  const lines = isConsole
    ? [
        "你正在通过手机悬浮控制窗收到用户请求。直接完成任务并用中文精简回复：所有重点内容（包括全部核心结论、关键数字/价格/时间、执行结果、待确认事项、风险提醒与下一步行动）都必须用 ==红色重点== 标出（控制窗会渲染为红色醒目字体），不要遗漏重点；只讲重点结果，忽略冗余过程性描述。",
        `手机全链路拟人化操控铁律（全局最高原则·宁慢勿快·覆盖全部 APP）：安全与拟人化永远高于速度，即使慢一点也必须全链路拟人化；严禁安装或使用 ADBKeyboard；统一使用内置脚本 python3 "${FAST_PHONE_HELPER}"（默认开启全链路拟人化：随机坐标偏移、随机滑动耗时 320–620ms、动作间 0.55–1.35s 真人停顿、中文通过静默剪贴板分段原生粘贴且全程保持用户原输入法不变）：`,
        `- 拟人化节奏执行：用 do 编排动作时保留自然阅读与停顿，例如：python3 "${FAST_PHONE_HELPER}" do "tap 480 2160" "sleep 1.1" "type 好的" "sleep 0.9" "tap 960 2160" "sleep 1.4" "ui"（支持 tap/swipe/key/sleep/open/type/find-tap/ui/shot），严禁为了提速压缩停顿、绕过脚本高频裸跑 adb input、短时批量写操作或报错死循环重试。`,
        `- 快速看屏：优先用 ui 查看坐标和文字；仅在必须看图片/商品/非文字界面时用 shot /tmp/s.jpg（已自动压缩 540px 小图，禁止直接用全尺寸 screencap -p PNG 拖慢速度）。`,
        "- 常规操作跳过 update_steps、不写长脚本、不读无关文档；处理闲鱼多开时再参考 xianyu-phone-reply 技能。",
        imageInstruction,
        "不要要求用户复制或保存文件，因为用户与本机共享同一个工作区。",
        ""
      ]
    : [
        "你正在通过飞书收到用户请求。请直接处理用户请求，并用中文回复。",
        imageInstruction,
        "如果你修改了文件，请说明文件路径和验证结果。",
        "不要要求用户复制或保存文件，因为用户与本机共享同一个工作区。",
        ""
      ];
  if (agentName !== "Gemini" && !isConsole) {
    lines.push(`飞书 chat_id: ${event.chatId || "unknown"}`, `飞书 message_id: ${event.messageId}`, "");
  }

  if (event.images?.length) {
    lines.push("图片附件：");
    for (const [index, image] of event.images.entries()) {
      const rel = path.relative(config.codexWorkdir, image.path);
      const displayPath = rel && !rel.startsWith("..") ? rel : image.path;
      lines.push(`${index + 1}. ${displayPath} (${image.contentType}, ${image.bytes} bytes)`);
    }
    lines.push("");
  }

  if (event.history?.length) {
    lines.push(isConsole ? "当前会话的最近上下文：" : "同一飞书会话的最近上下文：");
    for (const item of event.history) {
      const role = item.role === "assistant" ? "助手" : "用户";
      const images = Array.isArray(item.images) && item.images.length ? ` [包含${item.images.length}张图片]` : "";
      lines.push(`${role}${images}: ${String(item.text || "").trim() || "[无文字]"}`);
    }
    lines.push("");
  }

  lines.push("用户消息：", event.text || "[用户只发送了图片]");
  return lines.join("\n");
}

async function replyLongText(messageId, text) {
  const chunks = splitText(text, config.replyChunkChars);
  for (const chunk of chunks) {
    await replyText(messageId, chunk);
  }
}

async function sendTextToChat(chatId, text) {
  if (!config.appId || !config.appSecret) {
    throw new Error("FEISHU_APP_ID 或 FEISHU_APP_SECRET 未配置，无法发送飞书消息。");
  }

  const token = await getTenantAccessToken();
  const response = await fetch(`${OPEN_API_BASE}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json; charset=utf-8"
    },
    body: JSON.stringify({
      receive_id: chatId,
      msg_type: "text",
      content: JSON.stringify({ text })
    })
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.code !== 0) {
    throw new Error(`飞书发消息失败：HTTP ${response.status} ${JSON.stringify(body).slice(0, 500)}`);
  }
  return body.data || {};
}

async function replyText(messageId, text) {
  if (!config.appId || !config.appSecret) {
    throw new Error("FEISHU_APP_ID 或 FEISHU_APP_SECRET 未配置，无法回复飞书消息。");
  }

  const token = await getTenantAccessToken();
  const response = await fetch(`${OPEN_API_BASE}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json; charset=utf-8"
    },
    body: JSON.stringify({
      msg_type: "text",
      content: JSON.stringify({ text })
    })
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.code !== 0) {
    throw new Error(`飞书回复失败：HTTP ${response.status} ${JSON.stringify(body)}`);
  }
}

async function getTenantAccessToken() {
  const now = Date.now();
  if (tokenCache.token && tokenCache.expiresAt > now + 60000) {
    return tokenCache.token;
  }

  const response = await fetch(`${OPEN_API_BASE}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      app_id: config.appId,
      app_secret: config.appSecret
    })
  });
  const body = await response.json().catch(() => ({}));
  const token = body.tenant_access_token || body.data?.tenant_access_token;
  const expire = Number(body.expire || body.data?.expire || 7200);
  if (!response.ok || body.code !== 0 || !token) {
    throw new Error(`获取 tenant_access_token 失败：HTTP ${response.status} ${JSON.stringify(body)}`);
  }

  tokenCache = {
    token,
    expiresAt: Date.now() + Math.max(60, expire - 120) * 1000
  };
  return token;
}

function parseIncomingPayload(req, rawBody) {
  let payload = parseJson(rawBody.toString("utf8"));

  if (payload.encrypt) {
    if (!config.encryptKey) {
      const error = new Error("收到加密事件，但 FEISHU_ENCRYPT_KEY 未配置。");
      error.status = 400;
      throw error;
    }
    verifySignature(req.headers, rawBody);
    payload = parseJson(decryptFeishuPayload(payload.encrypt));
  }

  return payload;
}

function verifySignature(headers, rawBody) {
  const signature = String(headers["x-lark-signature"] || "");
  const timestamp = String(headers["x-lark-request-timestamp"] || "");
  const nonce = String(headers["x-lark-request-nonce"] || "");
  if (!signature || !timestamp || !nonce) {
    const error = new Error("缺少飞书签名请求头。");
    error.status = 401;
    error.logFields = {
      hasSignature: Boolean(signature),
      hasTimestamp: Boolean(timestamp),
      hasNonce: Boolean(nonce)
    };
    throw error;
  }

  const prefix = Buffer.from(`${timestamp}${nonce}${config.encryptKey}`, "utf8");
  const expected = crypto.createHash("sha256").update(Buffer.concat([prefix, rawBody])).digest("hex");
  const signatureMatches =
    signature.length === expected.length && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
  if (!signatureMatches) {
    const error = new Error("飞书签名校验失败。");
    error.status = 401;
    error.logFields = {
      receivedSignatureHash: hashShort(signature),
      expectedSignatureHash: hashShort(expected),
      encryptKeyHash: hashShort(config.encryptKey)
    };
    throw error;
  }
}

function decryptFeishuPayload(encryptedText) {
  const encrypted = Buffer.from(encryptedText, "base64");
  if (encrypted.length <= 16) {
    const error = new Error("飞书加密内容格式不正确。");
    error.status = 400;
    throw error;
  }

  const key = crypto.createHash("sha256").update(config.encryptKey, "utf8").digest();
  const iv = encrypted.subarray(0, 16);
  const cipherText = encrypted.subarray(16);
  const decipher = crypto.createDecipheriv("aes-256-cbc", key, iv);
  return Buffer.concat([decipher.update(cipherText), decipher.final()]).toString("utf8");
}

function normalizeMessageEvent(payload) {
  const eventType = payload.header?.event_type || payload.event?.type || payload.type;
  if (eventType !== "im.message.receive_v1") return null;

  const message = payload.event?.message || {};
  const sender = payload.event?.sender || {};
  const senderId = sender.sender_id || {};
  const messageType = message.message_type || message.msg_type || "";
  const messageId = message.message_id || "";
  if (!messageId) return null;

  const content = typeof message.content === "string" ? parseJsonLoose(message.content) : message.content || {};
  let text = "";
  const imageKeys = [];
  if (messageType === "text") {
    text = cleanMessageText(content.text || "", message.mentions || []);
  } else if (messageType === "image") {
    if (content.image_key) imageKeys.push(String(content.image_key));
  } else if (messageType === "post") {
    const extracted = extractPostContent(content);
    text = cleanMessageText(extracted.text, message.mentions || []);
    imageKeys.push(...extracted.imageKeys);
  }

  return {
    eventId: payload.header?.event_id || payload.uuid || "",
    messageId,
    chatId: message.chat_id || "",
    chatType: message.chat_type || "",
    messageType,
    text,
    imageKeys,
    senderOpenId: senderId.open_id || "",
    senderUserId: senderId.user_id || "",
    senderUnionId: senderId.union_id || ""
  };
}

function extractPostContent(content) {
  const texts = [];
  const imageKeys = [];

  function visit(value) {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }

    if (value.tag === "text" || value.tag === "a") {
      if (value.text) texts.push(String(value.text));
    } else if (value.tag === "img" && value.image_key) {
      imageKeys.push(String(value.image_key));
    }

    if (value.content) visit(value.content);
  }

  if (content.title) texts.push(String(content.title));
  visit(content.content);
  return {
    text: texts.join("\n").trim(),
    imageKeys: [...new Set(imageKeys)]
  };
}

function describePayloadEnvelope(rawBody) {
  const base = { bodyBytes: rawBody.length };
  try {
    const payload = JSON.parse(rawBody.toString("utf8"));
    return {
      ...base,
      envelopeEncrypted: Boolean(payload.encrypt),
      envelopeType: payload.type || "",
      envelopeEventType: payload.header?.event_type || payload.event?.type || payload.type || "",
      envelopeHasToken: Boolean(payload.token || payload.header?.token)
    };
  } catch {
    return { ...base, envelopeInvalidJson: true };
  }
}

function describePayload(payload) {
  return {
    payloadType: payload?.type || "",
    eventType: payload?.header?.event_type || payload?.event?.type || payload?.type || "",
    schema: payload?.schema || "",
    payloadHasToken: Boolean(payload?.token || payload?.header?.token),
    payloadAppIdHash: hashShort(payload?.header?.app_id || payload?.app_id)
  };
}

function describeEvent(event) {
  return {
    messageIdHash: hashShort(event.messageId),
    chatIdHash: hashShort(event.chatId),
    senderOpenIdHash: hashShort(event.senderOpenId),
    senderUserIdHash: hashShort(event.senderUserId),
    chatType: event.chatType,
    messageType: event.messageType,
    textLength: event.text.length,
    imageCount: event.imageKeys.length
  };
}

function cleanMessageText(text, mentions) {
  let result = String(text || "");
  for (const mention of mentions) {
    if (mention.key) result = result.split(mention.key).join("");
    if (mention.name) result = result.replace(new RegExp(`@${escapeRegExp(mention.name)}`, "g"), "");
  }
  return result.replace(/\u200b/g, "").trim();
}

function verifyToken(payload) {
  if (!config.verificationToken) return;

  const token = payload.token || payload.header?.token;
  if (token !== config.verificationToken) {
    const error = new Error("Verification Token 校验失败。");
    error.status = 401;
    error.logFields = {
      receivedTokenHash: hashShort(token),
      expectedTokenHash: hashShort(config.verificationToken)
    };
    throw error;
  }
}

function isUrlVerification(payload) {
  return payload?.type === "url_verification" && typeof payload.challenge === "string";
}

function isAllowed(event) {
  if (!hasAllowlist()) return true;
  return (
    config.allowedChatIds.has(event.chatId) ||
    config.allowedOpenIds.has(event.senderOpenId) ||
    config.allowedUserIds.has(event.senderUserId)
  );
}

function hasAllowlist() {
  return config.allowedOpenIds.size > 0 || config.allowedUserIds.size > 0 || config.allowedChatIds.size > 0;
}

function rememberMessage(messageId) {
  seenMessageIds.add(messageId);
  if (seenMessageIds.size <= 1000) return;
  const first = seenMessageIds.values().next().value;
  seenMessageIds.delete(first);
}

function splitText(text, maxChars) {
  const value = String(text || "").trim() || "Codex 没有返回内容。";
  if (value.length <= maxChars) return [value];

  const chunks = [];
  let rest = value;
  while (rest.length > maxChars) {
    let cut = rest.lastIndexOf("\n", maxChars);
    if (cut < maxChars * 0.6) cut = rest.lastIndexOf("。", maxChars);
    if (cut < maxChars * 0.6) cut = maxChars;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

function limitText(text, maxChars) {
  const value = String(text || "");
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}\n\n[输出过长，已截断]`;
}

function compactWhitespace(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function limitCharacters(value, maxChars) {
  const chars = Array.from(String(value || ""));
  if (chars.length <= maxChars) return chars.join("");
  if (maxChars <= 3) return chars.slice(0, maxChars).join("");
  return `${chars.slice(0, maxChars - 3).join("")}...`;
}

function clampInteger(value, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return min;
  return Math.min(max, Math.max(min, Math.floor(number)));
}

function safeId(value) {
  return String(value || "message").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
}

function imageExtension(contentType) {
  const type = String(contentType || "").split(";")[0].trim().toLowerCase();
  const extensions = {
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "image/bmp": ".bmp",
    "image/tiff": ".tiff",
    "image/x-icon": ".ico",
    "application/octet-stream": ".img"
  };
  return extensions[type] || ".img";
}

function parseList(value) {
  return new Set(
    String(value || "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean)
  );
}

function parseBool(value) {
  return ["1", "true", "yes", "on"].includes(String(value || "").trim().toLowerCase());
}

function parseTimeoutMs(value, fallbackMs) {
  if (value === undefined || value === null || String(value).trim() === "") return fallbackMs;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return fallbackMs;
  return parsed === 0 ? 0 : Math.ceil(parsed);
}

function formatTimeoutMs(timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return "不超时";
  if (timeoutMs % 60000 === 0) return `${timeoutMs / 60000} 分钟`;
  if (timeoutMs % 1000 === 0) return `${timeoutMs / 1000} 秒`;
  return `${timeoutMs} 毫秒`;
}

function parseJson(value) {
  try {
    return JSON.parse(value);
  } catch (error) {
    error.status = 400;
    throw error;
  }
}

function parseJsonLoose(value) {
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        const error = new Error("request body too large");
        error.status = 413;
        reject(error);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function killChildProcessGroup(child, forceAfterMs = 200) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return null;
  return killProcessTree(child, forceAfterMs);
}

function spawnWithInput(command, args, input, options) {
  const signal = options.signal;
  if (signal?.aborted) {
    return Promise.resolve({
      code: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      aborted: true,
      abortReason: String(signal.reason || "用户主动停止")
    });
  }

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
      detached: process.platform !== "win32"
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let abortReason = "";
    let forceKillTimer = null;

    const hasTimeout = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0;
    const timer = hasTimeout
      ? setTimeout(() => {
          timedOut = true;
          forceKillTimer = killChildProcessGroup(child, 5000);
        }, Math.ceil(options.timeoutMs))
      : null;

    const onAbort = () => {
      if (aborted) return;
      aborted = true;
      abortReason = String(signal?.reason || "用户主动停止");
      forceKillTimer = killChildProcessGroup(child, 150);
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (forceKillTimer && !aborted && !timedOut) clearTimeout(forceKillTimer);
      if (signal) signal.removeEventListener("abort", onAbort);
    };

    let stdoutBuf = "";
    child.stdout.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      stdout += text;
      if (typeof options.onStdoutLine === "function") {
        stdoutBuf += text;
        let nl;
        while ((nl = stdoutBuf.indexOf("\n")) !== -1) {
          const line = stdoutBuf.slice(0, nl).trim();
          stdoutBuf = stdoutBuf.slice(nl + 1);
          if (line) {
            try { options.onStdoutLine(line); } catch {}
          }
        }
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.stdin.on("error", (error) => {
      if (error.code !== "EPIPE") console.error("child stdin error", error);
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ code, stdout, stderr, timedOut, aborted, abortReason });
    });

    child.stdin.end(input);
  });
}

function sendJson(res, status, body) {
  const payload = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": payload.length
  });
  res.end(payload);
}

function sendText(res, status, text) {
  const payload = Buffer.from(text);
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": payload.length
  });
  res.end(payload);
}

async function logWebhook(req, fields) {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  await logEventDelivery({
    time: new Date().toISOString(),
    source: "webhook",
    method: req.method,
    path: url.pathname,
    hasLarkSignature: Boolean(req.headers["x-lark-signature"]),
    hasLarkTimestamp: Boolean(req.headers["x-lark-request-timestamp"]),
    hasLarkNonce: Boolean(req.headers["x-lark-request-nonce"]),
    userAgent: String(req.headers["user-agent"] || "").slice(0, 160),
    ...fields
  });
}

async function logEventDelivery(fields) {
  const entry = {
    time: new Date().toISOString(),
    ...fields
  };
  await fs.appendFile(WEBHOOK_LOG_FILE, `${JSON.stringify(entry)}\n`, "utf8");
}

async function readRecentWebhookLogs(limit = 50) {
  try {
    const content = await fs.readFile(WEBHOOK_LOG_FILE, "utf8");
    return content
      .trim()
      .split(/\n/)
      .filter(Boolean)
      .slice(-limit)
      .map((line) => parseJsonLoose(line));
  } catch {
    return [];
  }
}

function hashShort(value) {
  if (!value) return "";
  return crypto.createHash("sha256").update(String(value), "utf8").digest("hex").slice(0, 12);
}

function hashId(value) {
  return crypto.createHash("sha256").update(String(value || "default"), "utf8").digest("hex").slice(0, 32);
}

function normalizeEventMode(value) {
  const mode = String(value || "").trim().toLowerCase();
  if (mode === "ws") return "websocket";
  if (mode === "none" || mode === "console" || mode === "off") return "none";
  if (mode === "websocket" || mode === "webhook" || mode === "both") return mode;
  return "websocket";
}

function larkDomainFromOpenApiBase(value) {
  const base = String(value || "").toLowerCase();
  if (base.includes("open.larksuite.com")) return Lark.Domain.Lark;
  if (base.includes("open.feishu.cn")) return Lark.Domain.Feishu;
  return value;
}

function loadDotEnv(file) {
  if (!fsSync.existsSync(file)) return;
  const content = fsSync.readFileSync(file, "utf8");
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const index = trimmed.indexOf("=");
    if (index === -1) continue;
    const key = trimmed.slice(0, index).trim();
    let value = trimmed.slice(index + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
}

function cleanupBackgroundHelpers() {
  cancelAutoYield();
  stopBlackScreenSession();
  stopKeepAwakeProcess();
  geminiPool.disposeAll();
  voiceRuntime.stop();
}

const voiceRuntime = createVoiceRuntime({
  bridgeDir: __dirname,
  dataDir: DATA_DIR
});

const geminiPool = createGeminiWorkerPool({
  bin: config.geminiBin,
  cwd: config.codexWorkdir,
  httpsProxy: config.geminiHttpsProxy,
  model: config.geminiTierModels.low,
  prewarmModels: [config.geminiTierModels.low, config.geminiTierModels.mid],
  effort: config.geminiEffort,
  prewarmStandby: config.geminiWarmPool
});

process.once("SIGTERM", () => {
  cleanupBackgroundHelpers();
  process.exit(0);
});
process.once("SIGINT", () => {
  cleanupBackgroundHelpers();
  process.exit(0);
});

const consoleHub = createConsoleHub({
  dataDir: DATA_DIR,
  htmlFile: path.join(__dirname, "console-web.html"),
  consoleToken: config.consoleToken,
  maxOutputChars: config.maxOutputChars,
  storedMessages: config.storedMessages,
  voiceRuntime,
  bridgeIdentity: {
    host: os.hostname(),
    wakeWord: voiceRuntime.wakeWord,
    deviceSerial: config.phoneDeviceSerial || ""
  },
  onSessionReset: (sessionId) => {
    geminiPool.resetSession(`console:${sessionId}`);
  },
  runTask: async ({ sessionId, engine, tier = "auto", previousTier = "", text, images = [], history, onProgress }) => {
    if (readAutoBlackScreenPref() && !blackScreenState.active) {
      await ensurePhoneBlackScreen().catch(() => {});
    }
    const savedImePromise = capturePhoneIme({
      adbBin: config.phoneEstopAdbBin,
      preferredSerial: config.phoneEstopSerial,
      allowedDeviceSerial: config.phoneDeviceSerial
    }).catch(() => ({ serial: "", ime: "" }));
    const event = {
      channel: "console",
      chatId: `console:${sessionId}`,
      messageId: `console_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`,
      tier,
      previousTier,
      text,
      history,
      images: Array.isArray(images) ? images : []
    };
    const runners = {
      gemini: { displayName: "Gemini", run: runGemini },
      codex: { displayName: "Codex", run: runCodex },
      claude: { displayName: "Claude Code", run: runClaudeCode }
    };
    const target = runners[engine] || runners.gemini;
    const controller = new AbortController();
    const task = {
      chatKey: event.chatId,
      chatId: event.chatId,
      consoleSessionId: sessionId,
      messageId: event.messageId,
      controller,
      engineName: engine,
      displayName: target.displayName,
      startedAt: Date.now(),
      interruptedBy: "",
      stopMode: ""
    };
    writePhoneControlState({ blocked: false });
    activeTask = task;
    consoleHub.notifyExternalStateChange();
    const estop = startPhoneEmergencyStop({
      enabled: config.phoneEstopEnabled,
      adbBin: config.phoneEstopAdbBin,
      serial: config.phoneEstopSerial,
      allowedDeviceSerial: config.phoneDeviceSerial,
      threshold: config.phoneEstopPressCount,
      windowMs: config.phoneEstopWindowMs,
      onAttach: (info) => {
        if (info.attempt > 1) {
          console.log(`[PhoneEstop] re-attached getevent on ${info.serial} (attempt=${info.attempt})`);
        }
      },
      onDisconnect: (info) => {
        console.log(`[PhoneEstop] getevent disconnected on ${info.serial || "unknown"} (${info.reason}), retrying...`);
      },
      onTrigger: (info) => {
        if (activeTask !== task || controller.signal.aborted) return;
        cancelAutoYield();
        writePhoneControlState({ blocked: true, reason: info.reason || "手机物理急停" });
        task.interruptedBy = "phone";
        task.stopMode = "pause";
        controller.abort(info.reason || "手机物理急停");
      },
      detectUserTouch: () => readAutoYieldPref().enabled,
      userTouchGraceMs: 900,
      isBlackScreenActive: () => Boolean(blackScreenState.active && blackScreenState.handle),
      onUserOperate: (info) => {
        triggerAutoYieldPause(task, info);
      }
    });
    try {
      const res = await target.run(event, { signal: controller.signal, onProgress });
      if (res?.aborted || controller.signal.aborted) {
        return {
          ok: false,
          aborted: true,
          abortReason: res?.abortReason || String(controller.signal.reason || ""),
          interruptedBy: task.interruptedBy,
          stopMode: task.stopMode || "stop"
        };
      }
      return res;
    } finally {
      estop.stop();
      if (activeTask === task) activeTask = null;
      if (controller.signal.aborted) {
        await new Promise((r) => setTimeout(r, 220));
      } else {
        writePhoneControlState({ blocked: false });
      }
      const savedIme = await savedImePromise;
      await restorePhoneIme({
        adbBin: config.phoneEstopAdbBin,
        serial: savedIme.serial,
        preferredSerial: config.phoneEstopSerial,
        allowedDeviceSerial: config.phoneDeviceSerial,
        preferredIme: config.phoneDefaultIme,
        previousIme: savedIme.ime
      }).catch(() => {});
      consoleHub.notifyExternalStateChange();
    }
  },
  abortActiveTask: ({ mode = "stop", reason = "用户主动停止", source = "console" } = {}) => {
    if (!activeTask || activeTask.controller.signal.aborted) {
      return { aborted: false, displayName: "" };
    }
    const displayName = activeTask.displayName;
    writePhoneControlState({ blocked: true, reason });
    activeTask.interruptedBy = source;
    activeTask.stopMode = mode;
    activeTask.controller.abort(reason);
    return { aborted: true, displayName };
  },
  getActiveTaskStatus,
  getBlackScreenStatus,
  ensurePhoneBlackScreen,
  stopBlackScreenAndWake: async () => {
    const { stopped, serial } = stopBlackScreenSession();
    const wake = await wakePhoneScreen({
      adbBin: config.phoneEstopAdbBin,
      serial,
      preferredSerial: config.phoneEstopSerial,
      allowedDeviceSerial: config.phoneDeviceSerial
    });
    return { ok: Boolean(stopped || wake.ok), stopped, wake };
  },
  setAutoBlackScreen: writeAutoBlackScreenPref,
  getAutoYieldStatus,
  setAutoYield: writeAutoYieldPref,
  cancelAutoYield,
  getPhoneControlLockStatus,
  setPhoneControlLock,
  getPhoneStatus: () => getPhoneAdbStatus({
    adbBin: config.phoneEstopAdbBin,
    preferredSerial: config.phoneEstopSerial,
    allowedDeviceSerial: config.phoneDeviceSerial
  }),
  getGeminiQuota: () => fetchGeminiQuota({
    bin: config.geminiBin,
    cwd: config.codexWorkdir,
    httpsProxy: config.geminiHttpsProxy
  }),
  reconnectPhone: async (address) => {
    const remotePort = config.phoneReverseRemotePort > 0 ? config.phoneReverseRemotePort : PORT;
    const res = await reconnectPhoneAdb({
      adbBin: config.phoneEstopAdbBin,
      knownEndpoints: config.phoneAdbEndpoints,
      extraAddress: address,
      disableMdns: config.phoneAdbDisableMdns,
      allowedDeviceSerial: config.phoneDeviceSerial
    });
    await ensurePhoneReverseTunnel({
      adbBin: config.phoneEstopAdbBin,
      preferredSerial: config.phoneEstopSerial,
      allowedDeviceSerial: config.phoneDeviceSerial,
      port: PORT,
      remotePort
    }).catch(() => {});
    return res;
  },
  parseInterruptCommand,
  parseInstantPhoneScreenCommand
});

module.exports = { runCodex, runGemini, loadChatHistory, buildAgentPrompt, parseInterruptCommand, parseTimeoutMs, consoleHub };
