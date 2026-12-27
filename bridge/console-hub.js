const fs = require("node:fs/promises");
const fsSync = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const ENGINE_LABELS = {
  gemini: "Gemini (agy)",
  codex: "Codex",
  claude: "Claude Code"
};

const VALID_TIERS = new Set(["auto", "low", "mid", "high"]);
const DEFAULT_TIER = "auto";

function normalizeTier(value) {
  const v = String(value || "").trim().toLowerCase();
  return VALID_TIERS.has(v) ? v : DEFAULT_TIER;
}

function safeSessionId(value) {
  return String(value || "main").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64) || "main";
}

function isLocalAddress(remoteAddress) {
  const addr = String(remoteAddress || "");
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

function parseCookies(cookieHeader) {
  const out = {};
  for (const part of String(cookieHeader || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

function tokensEqual(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

const { buildInstantAck, formatForSpeech, parseWakeTranscript, isOtherAssistantAddress } = require("./voice-runtime");

function createConsoleHub(deps) {
  const {
    dataDir,
    htmlFile,
    consoleToken = "",
    coalesceMs = 250,
    maxOutputChars = 12000,
    storedMessages = 100,
    voiceRuntime = null,
    bridgeIdentity = null,
    runTask,
    onSessionReset,
    abortActiveTask,
    getActiveTaskStatus,
    getBlackScreenStatus,
    ensurePhoneBlackScreen,
    stopBlackScreenAndWake,
    setAutoBlackScreen,
    getAutoYieldStatus = () => ({ enabled: true, resumeDelayMs: 3000, waitingForLock: false }),
    setAutoYield = async ({ enabled = true, resumeDelayMs = 3000 } = {}) => ({ enabled, resumeDelayMs }),
    cancelAutoYield = () => false,
    getPhoneControlLockStatus = () => ({ locked: false, reason: "", lockedAt: 0, updatedAt: "" }),
    setPhoneControlLock = async ({ locked = false, reason = "" } = {}) => ({
      locked: Boolean(locked),
      reason: locked ? String(reason || "手机端已开启「禁止电脑操控」") : "",
      lockedAt: locked ? Date.now() : 0,
      updatedAt: new Date().toISOString(),
      killedCount: 0
    }),
    getPhoneStatus,
    reconnectPhone,
    getGeminiQuota,
    parseInterruptCommand,
    parseInstantPhoneScreenCommand
  } = deps;

  const sessionsFile = path.join(dataDir, "console-sessions.json");
  const messagesDir = path.join(dataDir, "console-messages");
  const attachmentsDir = path.join(dataDir, "attachments");
  const sseClients = new Set();

  const resolvedBridge = {
    host: String(bridgeIdentity?.host || "").trim(),
    wakeWord: String(bridgeIdentity?.wakeWord || voiceRuntime?.wakeWord || "大白大白").trim(),
    deviceSerial: String(bridgeIdentity?.deviceSerial || "").trim()
  };

  let sessions = [];
  let initialized = false;
  let paused = false;
  let pausedSessionId = "";
  let runningConsole = false;
  let activeConsoleTurn = null;
  let lastStartedAt = "";
  let lastFinishedAt = "";
  function bumpLastStartedAt() {
    const prevMs = lastStartedAt ? Date.parse(lastStartedAt) : 0;
    const nextMs = Math.max(Date.now(), Number.isFinite(prevMs) && prevMs > 0 ? prevMs + 1 : 0);
    lastStartedAt = new Date(nextMs).toISOString();
    return lastStartedAt;
  }
  let lastVoiceReply = null;
  let coalesceTimer = null;
  let quotaCache = null;
  let quotaInflight = null;
  const sessionQueues = new Map(); // sessionId -> Array<{ msgId, text, createdAt, enqueuedAtMs }>
  const suspendedTasks = new Map(); // sessionId -> Array<{ msgIds, originalText, images, voiceReply, createdAt, enqueuedAtMs, interruptedSteps, preemptedAt }>
  const interruptedNotes = new Map(); // sessionId -> string (recent steps from an interrupted turn)
  const pendingVoiceReplySessions = new Set(); // sessionId paused during a voice-originated turn

  let liveProgress = {
    running: false,
    sessionId: "main",
    engine: "gemini",
    displayName: ENGINE_LABELS.gemini,
    startedAt: 0,
    currentStep: "待机中",
    liveSteps: [],
    streamingText: ""
  };
  let deltaFlushTimer = null;

  async function ensureInit() {
    if (initialized) return;
    initialized = true;
    await fs.mkdir(messagesDir, { recursive: true });
    try {
      const raw = JSON.parse(await fs.readFile(sessionsFile, "utf8"));
      if (Array.isArray(raw) && raw.length > 0) {
        sessions = raw;
      }
    } catch {
      sessions = [];
    }
    if (!sessions.some((s) => s.id === "main")) {
      const now = new Date().toISOString();
      sessions.unshift({
        id: "main",
        title: "主控制窗",
        engine: "gemini",
        tier: DEFAULT_TIER,
        createdAt: now,
        updatedAt: now
      });
      await saveSessions();
    }
    for (const s of sessions) {
      if (!VALID_TIERS.has(s.tier)) s.tier = DEFAULT_TIER;
    }
  }

  async function saveSessions() {
    await fs.mkdir(dataDir, { recursive: true });
    await fs.writeFile(sessionsFile, `${JSON.stringify(sessions, null, 2)}\n`, { mode: 0o600 });
  }

  function getSession(sessionId) {
    const id = safeSessionId(sessionId || "main");
    return sessions.find((s) => s.id === id) || sessions[0];
  }

  function messageFilePath(sessionId) {
    return path.join(messagesDir, `${safeSessionId(sessionId)}.json`);
  }

  async function loadMessages(sessionId) {
    await ensureInit();
    try {
      const parsed = JSON.parse(await fs.readFile(messageFilePath(sessionId), "utf8"));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  async function saveMessages(sessionId, list) {
    await fs.mkdir(messagesDir, { recursive: true });
    const bounded = list.slice(-Math.max(20, storedMessages));
    await fs.writeFile(messageFilePath(sessionId), `${JSON.stringify(bounded, null, 2)}\n`, { mode: 0o600 });
    return bounded;
  }

  async function appendMessage(sessionId, entry) {
    await ensureInit();
    const sid = safeSessionId(sessionId);
    const list = await loadMessages(sid);
    const msg = {
      id: entry.id || `m_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`,
      sessionId: sid,
      role: entry.role || "system",
      text: String(entry.text || ""),
      engine: entry.engine || "",
      tier: entry.tier || "",
      resolvedTier: entry.resolvedTier || undefined,
      resolvedModel: entry.resolvedModel || undefined,
      modelLabel: entry.modelLabel || undefined,
      routeReason: entry.routeReason || undefined,
      status: entry.status || "ok",
      images: Array.isArray(entry.images) && entry.images.length > 0 ? entry.images : undefined,
      steps: Array.isArray(entry.steps) ? entry.steps : undefined,
      createdAt: entry.createdAt || new Date().toISOString()
    };
    list.push(msg);
    await saveMessages(sid, list);
    const s = getSession(sid);
    if (s) {
      s.updatedAt = msg.createdAt;
      await saveSessions();
    }
    broadcast("chat_message", msg);
    return msg;
  }

  function getQueue(sessionId) {
    const sid = safeSessionId(sessionId);
    if (!sessionQueues.has(sid)) sessionQueues.set(sid, []);
    return sessionQueues.get(sid);
  }

  function getSuspendedStack(sessionId) {
    const sid = safeSessionId(sessionId);
    if (!suspendedTasks.has(sid)) suspendedTasks.set(sid, []);
    return suspendedTasks.get(sid);
  }

  function totalQueuedCount() {
    let n = 0;
    for (const q of sessionQueues.values()) n += q.length;
    return n;
  }

  function totalSuspendedCount() {
    let n = 0;
    for (const s of suspendedTasks.values()) n += s.length;
    return n;
  }

  function queueSummary(sessionId) {
    const q = getQueue(sessionId);
    const s = getSuspendedStack(sessionId);
    return {
      sessionId: safeSessionId(sessionId),
      queuedCount: q.length,
      suspendedCount: s.length,
      totalQueued: totalQueuedCount(),
      totalSuspended: totalSuspendedCount(),
      items: q.map((i) => ({ msgId: i.msgId, text: i.text, createdAt: i.createdAt })),
      suspendedItems: s.map((i) => ({ text: i.originalText, preemptedAt: i.preemptedAt }))
    };
  }

  function broadcast(type, payload) {
    if (sseClients.size === 0) return;
    const frame = `data: ${JSON.stringify({ type, payload, ts: Date.now() })}\n\n`;
    for (const res of Array.from(sseClients)) {
      try {
        res.write(frame);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  async function refreshGeminiQuota(force = false) {
    if (typeof getGeminiQuota !== "function") return null;
    if (!force && quotaCache && Date.now() - quotaCache._ts < 60000) {
      return quotaCache.data;
    }
    if (quotaInflight) return quotaInflight;
    quotaInflight = Promise.resolve()
      .then(() => getGeminiQuota())
      .then((data) => {
        if (data && data.ok) {
          quotaCache = { _ts: Date.now(), data };
          broadcast("quota_updated", data);
        }
        return data;
      })
      .catch(() => quotaCache?.data || null)
      .finally(() => {
        quotaInflight = null;
      });
    return quotaInflight;
  }

  function buildStateSnapshot(sessionId = "main") {
    const sess = getSession(sessionId) || { id: "main", title: "主控制窗", engine: "gemini" };
    const active = getActiveTaskStatus();
    const isRunning = Boolean(liveProgress.running || active.active);
    const elapsedSeconds = liveProgress.running && liveProgress.startedAt
      ? Math.max(0, Math.floor((Date.now() - liveProgress.startedAt) / 1000))
      : active.elapsedSeconds || 0;

    const activeStartedIso = active.active && active.startedAt ? String(active.startedAt) : "";
    // 仅在非控制窗发起的外部任务（如飞书）启动时同步 lastStartedAt，避免排队续跑时误触发开始提示音
    if (!runningConsole && !liveProgress.running && activeStartedIso && (!lastStartedAt || activeStartedIso > lastStartedAt)) {
      lastStartedAt = activeStartedIso;
    }

    const autoYield = getAutoYieldStatus();
    const controlLock = getPhoneControlLockStatus();
    const idleStep = controlLock.locked
      ? "已禁止电脑操控（点「已禁控」恢复）"
      : autoYield.waitingForLock
        ? `避让暂停（锁屏 ${Math.round((autoYield.resumeDelayMs || 3000) / 1000)} 秒后自动继续）`
        : paused
          ? "已暂停（保留上下文）"
          : "待机中";

    return {
      status: isRunning ? "running" : paused ? "paused" : "idle",
      paused,
      pausedSessionId,
      lastStartedAt,
      lastFinishedAt,
      bridge: resolvedBridge,
      voiceAvailable: Boolean(voiceRuntime && voiceRuntime.isAvailable()),
      lastVoiceReply,
      quota: quotaCache?.data || null,
      activeTask: isRunning
        ? {
            active: true,
            sessionId: liveProgress.running ? liveProgress.sessionId : (active.chatKey || ""),
            engine: liveProgress.running ? liveProgress.engine : (active.engine || ""),
            displayName: liveProgress.running ? liveProgress.displayName : (active.displayName || ""),
            startedAt: liveProgress.running && liveProgress.startedAt
              ? new Date(liveProgress.startedAt).toISOString()
              : activeStartedIso,
            elapsedSeconds,
            currentStep: liveProgress.running ? liveProgress.currentStep : `正在运行 ${active.displayName || "AI"}…`,
            liveSteps: liveProgress.running ? liveProgress.liveSteps.slice(-30) : [],
            streamingText: liveProgress.running ? liveProgress.streamingText : ""
          }
        : { active: false, currentStep: idleStep, liveSteps: [], streamingText: "" },
      session: sess,
      sessions,
      queue: queueSummary(sess.id),
      blackScreen: getBlackScreenStatus(),
      autoYield,
      controlLock
    };
  }

  function broadcastState(sessionId = "main") {
    broadcast("state_changed", buildStateSnapshot(sessionId));
  }

  function pushLiveProgress(update) {
    if (!liveProgress.running) return;
    const now = new Date().toISOString();
    if (update.kind === "delta" && update.textDelta) {
      liveProgress.streamingText = (liveProgress.streamingText + update.textDelta).slice(-maxOutputChars);
      liveProgress.currentStep = update.summary || "正在生成回复…";
      if (!deltaFlushTimer) {
        deltaFlushTimer = setTimeout(() => {
          deltaFlushTimer = null;
          if (!liveProgress.running) return;
          broadcast("task_progress", {
            sessionId: liveProgress.sessionId,
            currentStep: liveProgress.currentStep,
            streamingText: liveProgress.streamingText,
            liveSteps: liveProgress.liveSteps.slice(-30),
            elapsedSeconds: Math.max(0, Math.floor((Date.now() - liveProgress.startedAt) / 1000))
          });
        }, 120);
        deltaFlushTimer.unref();
      }
      return;
    }

    const summary = String(update.summary || "").trim();
    if (!summary) return;
    liveProgress.currentStep = summary;
    const last = liveProgress.liveSteps[liveProgress.liveSteps.length - 1];
    if (!last || last.text !== summary) {
      liveProgress.liveSteps.push({ ts: now, kind: update.kind || "status", text: summary });
      if (liveProgress.liveSteps.length > 40) {
        liveProgress.liveSteps = liveProgress.liveSteps.slice(-40);
      }
    }
    broadcast("task_progress", {
      sessionId: liveProgress.sessionId,
      currentStep: liveProgress.currentStep,
      streamingText: liveProgress.streamingText,
      liveSteps: liveProgress.liveSteps.slice(-30),
      elapsedSeconds: Math.max(0, Math.floor((Date.now() - liveProgress.startedAt) / 1000))
    });
  }

  function scheduleDrain(sessionId, delayMs = coalesceMs) {
    if (paused || runningConsole) return;
    if (coalesceTimer) clearTimeout(coalesceTimer);
    coalesceTimer = setTimeout(() => {
      coalesceTimer = null;
      drainNext(sessionId).catch((err) => console.error("console drain failed", err));
    }, Math.max(0, delayMs));
    coalesceTimer.unref();
  }

  function findNextTaskTarget(preferredSessionId) {
    const pref = safeSessionId(preferredSessionId || "main");
    if (getQueue(pref).length > 0) return { sid: pref, source: "queue" };
    for (const [sid, q] of sessionQueues.entries()) {
      if (q.length > 0) return { sid, source: "queue" };
    }
    if (getSuspendedStack(pref).length > 0) return { sid: pref, source: "suspended" };
    for (const [sid, s] of suspendedTasks.entries()) {
      if (s.length > 0) return { sid, source: "suspended" };
    }
    return null;
  }

  function findNextQueuedSession(preferredSessionId) {
    const target = findNextTaskTarget(preferredSessionId);
    return target ? target.sid : "";
  }

  async function extractAssistantImages(text) {
    const raw = String(text || "");
    if (!raw) return [];
    const candidates = [];
    const seen = new Set();
    const re = /!?\[[^\]]*\]\(((?:file:\/\/)?\/[^)\s]+)\)/gi;
    let m;
    while ((m = re.exec(raw)) !== null && candidates.length < 6) {
      let target = m[1].replace(/^file:\/\//i, "");
      try { target = decodeURIComponent(target); } catch {}
      const ext = path.extname(target).toLowerCase();
      if (![".jpg", ".jpeg", ".png", ".webp", ".gif"].includes(ext)) continue;
      if (seen.has(target)) continue;
      seen.add(target);
      candidates.push({ target, ext });
    }
    if (candidates.length === 0) return [];

    const allowedRoots = [
      path.resolve(__dirname, ".."),
      path.resolve(dataDir),
      path.join(os.homedir(), ".gemini", "antigravity-cli", "brain"),
      os.tmpdir(),
      "/tmp",
      "/private/tmp"
    ].map((p) => {
      try { return fsSync.realpathSync(p); } catch { return path.resolve(p); }
    });

    await fs.mkdir(attachmentsDir, { recursive: true });
    const saved = [];
    for (const item of candidates) {
      let realPath;
      try { realPath = fsSync.realpathSync(item.target); } catch { continue; }
      const allowed = allowedRoots.some((root) => realPath === root || realPath.startsWith(root + path.sep));
      if (!allowed) continue;
      let buf;
      try { buf = await fs.readFile(realPath); } catch { continue; }
      if (buf.length === 0 || buf.length > 12 * 1024 * 1024) continue;
      const ext = item.ext === ".jpeg" ? "jpg" : item.ext.slice(1);
      const contentType = ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : ext === "gif" ? "image/gif" : "image/jpeg";
      const filename = `console_out_${Date.now()}_${crypto.randomBytes(4).toString("hex")}.${ext}`;
      const fullPath = path.join(attachmentsDir, filename);
      await fs.writeFile(fullPath, buf, { mode: 0o600 });
      saved.push({
        filename,
        contentType,
        bytes: buf.length,
        url: `/api/console/attachments/${filename}`
      });
    }
    return saved;
  }

  async function saveDataUrlImages(rawImages) {
    if (!Array.isArray(rawImages) || rawImages.length === 0) return [];
    await fs.mkdir(attachmentsDir, { recursive: true });
    const saved = [];
    for (const item of rawImages.slice(0, 6)) {
      const dataUrl = typeof item === "string" ? item : String(item?.dataUrl || "");
      const m = dataUrl.match(/^data:(image\/(?:jpeg|jpg|png|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i);
      if (!m) continue;
      const rawType = m[1].toLowerCase();
      const contentType = rawType === "image/jpg" ? "image/jpeg" : rawType;
      const ext = contentType === "image/png" ? "png" : contentType === "image/webp" ? "webp" : contentType === "image/gif" ? "gif" : "jpg";
      const buf = Buffer.from(m[2].replace(/\s+/g, ""), "base64");
      if (buf.length === 0 || buf.length > 12 * 1024 * 1024) continue;
      const filename = `console_${Date.now()}_${crypto.randomBytes(4).toString("hex")}.${ext}`;
      const fullPath = path.join(attachmentsDir, filename);
      await fs.writeFile(fullPath, buf, { mode: 0o600 });
      saved.push({
        filename,
        path: fullPath,
        contentType,
        bytes: buf.length,
        url: `/api/console/attachments/${filename}`
      });
    }
    return saved;
  }

  async function drainNext(preferredSessionId) {
    await ensureInit();
    if (paused || runningConsole || getActiveTaskStatus().active) return;
    const target = findNextTaskTarget(preferredSessionId);
    if (!target) return;

    const sid = target.sid;
    const isResumed = target.source === "suspended";
    const q = getQueue(sid);
    const suspendedStack = getSuspendedStack(sid);

    let batchMsgIds = [];
    let originalText = "";
    let combinedText = "";
    let combinedImages = [];
    let wantsVoiceReply = false;
    let batchCreatedAt = new Date().toISOString();
    let batchEnqueuedAtMs = Date.now();

    if (isResumed) {
      const resumedItem = suspendedStack.shift();
      if (!resumedItem) return;
      batchMsgIds = Array.isArray(resumedItem.msgIds) ? resumedItem.msgIds : [];
      originalText = String(resumedItem.originalText || "");
      const resumePrefix = resumedItem.interruptedSteps
        ? `[自动续跑被插队暂挂的原任务] 你刚才执行到「${resumedItem.interruptedSteps}」时因用户插队新指令而暂挂；插队指令现已处理完毕，请接着完成下面这条原任务（不要重复已完成的操作）：`
        : "[自动续跑被插队暂挂的原任务] 插队指令现已处理完毕，请接着完成下面这条原任务（不要重复已完成的操作）：";
      combinedText = originalText
        ? `${resumePrefix}\n${originalText}`
        : `${resumePrefix}\n请继续处理原任务附带的图片。`;
      combinedImages = Array.isArray(resumedItem.images) ? resumedItem.images : [];
      wantsVoiceReply = Boolean(resumedItem.voiceReply) || pendingVoiceReplySessions.has(sid);
      pendingVoiceReplySessions.delete(sid);
      batchCreatedAt = resumedItem.createdAt || batchCreatedAt;
      batchEnqueuedAtMs = resumedItem.enqueuedAtMs || batchEnqueuedAtMs;
    } else {
      if (q.length === 0) return;
      // 合并 coalesceMs 窗口内瞬间连发的多句；运行中收到新消息时会自动抢占插队，完成后再续跑原任务
      const burstWindowMs = Math.max(coalesceMs, 50);
      const batch = [q.shift()];
      while (q.length > 0) {
        const prev = batch[batch.length - 1];
        const next = q[0];
        const prevMs = Number(prev.enqueuedAtMs || 0);
        const nextMs = Number(next.enqueuedAtMs || 0);
        if (prevMs > 0 && nextMs > 0 && nextMs - prevMs <= burstWindowMs) {
          batch.push(q.shift());
        } else {
          break;
        }
      }
      batchMsgIds = batch.map((b) => b.msgId);
      originalText = batch.map((b) => b.text).filter(Boolean).join("\n");
      combinedText = originalText;
      wantsVoiceReply = batch.some((b) => Boolean(b.voiceReply)) || pendingVoiceReplySessions.has(sid);
      pendingVoiceReplySessions.delete(sid);
      for (const b of batch) {
        if (Array.isArray(b.images)) combinedImages.push(...b.images);
      }
      batchCreatedAt = batch[0].createdAt || batchCreatedAt;
      batchEnqueuedAtMs = batch[0].enqueuedAtMs || batchEnqueuedAtMs;
    }
    broadcast("queue_updated", queueSummary(sid));

    const sess = getSession(sid);
    const engine = sess?.engine || "gemini";
    const tier = normalizeTier(sess?.tier);
    const displayName = ENGINE_LABELS[engine] || engine;

    const existingMessages = await loadMessages(sid);
    // 排除本批次消息（非续跑）以及仍在队列中待执行的后续消息，避免未来待执行任务提前混入当前历史
    const excludedIds = new Set([
      ...(!isResumed ? batchMsgIds : []),
      ...q.map((item) => item.msgId)
    ]);
    const history = existingMessages
      .filter((m) => !excludedIds.has(m.id) && (m.role === "user" || m.role === "assistant") && m.status !== "error")
      .map((m) => ({ role: m.role, text: m.text, images: m.images }));
    let previousTier = "";
    for (let i = existingMessages.length - 1; i >= 0; i -= 1) {
      const m = existingMessages[i];
      if (!excludedIds.has(m.id) && m.role === "assistant" && m.status !== "error") {
        const candidate = String(m.resolvedTier || m.tier || "").trim().toLowerCase();
        if (candidate === "low" || candidate === "mid" || candidate === "high") {
          previousTier = candidate;
          break;
        }
      }
    }
    const prevInterrupted = interruptedNotes.get(sid);
    if (prevInterrupted) {
      interruptedNotes.delete(sid);
      history.push({ role: "assistant", text: prevInterrupted });
    }
    if (!isResumed && suspendedStack.length > 0) {
      const topSuspended = suspendedStack[0];
      const briefText = String(topSuspended.originalText || "").slice(0, 120);
      const stepHint = topSuspended.interruptedSteps ? `（已执行到：${topSuspended.interruptedSteps}）` : "";
      const countHint = suspendedStack.length > 1 ? `（共 ${suspendedStack.length} 条原任务暂挂等待自动续跑）` : "";
      history.push({
        role: "assistant",
        text: `[系统状态：用户的上一条任务「${briefText}」${stepHint}已被暂挂${countHint}，待你完成当前这条插队新指令后系统会自动续跑原任务。请本轮只专注处理当前最新这条插队指令，不要提前替原任务执行或收尾。]`
      });
    }

    // 开始新一轮任务时立即清空上一轮的 lastVoiceReply，防止断线重连/轮询误重播旧语音
    lastVoiceReply = null;
    runningConsole = true;
    const currentTurn = {
      sessionId: sid,
      msgIds: batchMsgIds,
      originalText,
      images: combinedImages,
      voiceReply: wantsVoiceReply,
      createdAt: batchCreatedAt,
      enqueuedAtMs: batchEnqueuedAtMs,
      preemptRequested: false
    };
    activeConsoleTurn = currentTurn;
    const startedAtMs = Date.now();
    const startedAtIso = new Date(startedAtMs).toISOString();
    const startStepLabel = isResumed
      ? `正在自动续跑原任务（${displayName}）…`
      : `正在启动 ${displayName}…`;
    // 开始提示音（lastStartedAt）在收到每条用户输入/恢复指令时立即更新，
    // 插队切换或自动续跑原任务时不再重复更新
    liveProgress = {
      running: true,
      sessionId: sid,
      engine,
      displayName,
      startedAt: startedAtMs,
      currentStep: startStepLabel,
      liveSteps: [{ ts: startedAtIso, kind: "status", text: startStepLabel }],
      streamingText: ""
    };
    broadcastState(sid);

    let result;
    try {
      result = await runTask({
        sessionId: sid,
        engine,
        tier,
        previousTier,
        text: combinedText,
        images: combinedImages,
        history,
        onProgress: pushLiveProgress
      });
    } catch (error) {
      result = { ok: false, output: `执行出错：${error.message}` };
    } finally {
      if (deltaFlushTimer) {
        clearTimeout(deltaFlushTimer);
        deltaFlushTimer = null;
      }
      const finishedSteps = liveProgress.liveSteps.slice(-20);
      liveProgress = {
        running: false,
        sessionId: sid,
        engine,
        displayName,
        startedAt: 0,
        currentStep: paused ? "已暂停" : "待机中",
        liveSteps: [],
        streamingText: ""
      };
      if (activeConsoleTurn === currentTurn) {
        activeConsoleTurn = null;
      }
      runningConsole = false;

      if (result?.aborted) {
        const label = result.stopMode === "pause"
          ? "暂停"
          : result.stopMode === "redirect"
            ? "介入切换"
            : result.stopMode === "preempt"
              ? "插队暂挂"
              : "停止";
        const wasPreempted = Boolean(
          result.stopMode === "preempt" ||
          (currentTurn.preemptRequested &&
            result.stopMode !== "stop" &&
            result.stopMode !== "pause" &&
            result.stopMode !== "redirect")
        );
        if (result.interruptedBy === "user_yield") {
          paused = true;
          pausedSessionId = sid;
          if (wantsVoiceReply) {
            pendingVoiceReplySessions.add(sid);
          }
          const tailSteps = finishedSteps.slice(-4).map((s) => s.text).filter(Boolean).join(" → ");
          interruptedNotes.set(
            sid,
            tailSteps
              ? `[上一轮任务在执行到「${tailSteps}」时因用户操作手机自动避让暂停，请从中断处接着完成剩余步骤，不要重复已完成的操作]`
              : "[上一轮任务因用户操作手机自动避让暂停，请接着完成剩余步骤，不要重复已完成的操作]"
          );
          const sec = Math.round((getAutoYieldStatus().resumeDelayMs || 3000) / 1000);
          await appendMessage(sid, {
            role: "system",
            status: "aborted",
            text: `👋 ${result.abortReason || "检测到你在操作手机"}，已自动避让暂停并恢复输入法。锁屏 ${sec} 秒后自动继续。`
          });
        } else if (result.interruptedBy === "phone") {
          paused = true;
          pausedSessionId = sid;
          await appendMessage(sid, {
            role: "system",
            status: "aborted",
            text: `🛑 已触发手机物理急停（${result.abortReason || "连按音量键"}），已暂停当前任务。`
          });
        } else if (wasPreempted) {
          // 抢占插队模式：暂挂当前任务压入待续跑栈，待插队新指令完成后自动续跑
          const tailSteps = finishedSteps.slice(-4).map((s) => s.text).filter(Boolean).join(" → ");
          getSuspendedStack(sid).unshift({
            msgIds: currentTurn.msgIds,
            originalText: currentTurn.originalText,
            images: currentTurn.images,
            voiceReply: currentTurn.voiceReply,
            createdAt: currentTurn.createdAt,
            enqueuedAtMs: currentTurn.enqueuedAtMs,
            interruptedSteps: tailSteps,
            preemptedAt: new Date().toISOString()
          });
          broadcast("queue_updated", queueSummary(sid));
        } else if (result.stopMode === "redirect") {
          // 用户显式打断切新指令：不续跑旧任务，仅把已执行到的步骤留作下轮上下文
          const tailSteps = finishedSteps.slice(-4).map((s) => s.text).filter(Boolean).join(" → ");
          interruptedNotes.set(
            sid,
            tailSteps
              ? `[上一轮任务在执行到「${tailSteps}」时被用户新消息直接介入中止，请立即按用户最新消息处理]`
              : "[上一轮任务已被用户新消息直接介入中止，请立即按用户最新消息处理]"
          );
        } else {
          await appendMessage(sid, {
            role: "assistant",
            engine,
            status: "aborted",
            steps: finishedSteps,
            text: `[本轮任务已中途${label}，上下文已保留]`
          });
        }
      } else {
        const finalText = result?.ok
          ? String(result.output || "").slice(0, maxOutputChars)
          : `${displayName} 执行失败：\n${String(result?.output || "未知错误").slice(0, maxOutputChars)}`;
        const replyImages = result?.ok ? await extractAssistantImages(finalText) : [];
        await appendMessage(sid, {
          role: "assistant",
          engine,
          tier,
          resolvedTier: result?.resolvedTier || "",
          resolvedModel: result?.resolvedModel || "",
          modelLabel: result?.modelLabel || "",
          routeReason: result?.routeReason || "",
          status: result?.ok ? "ok" : "error",
          images: replyImages,
          steps: finishedSteps,
          text: finalText
        });
        // 多任务插队/续跑时，仅在全部待执行与待续跑任务都完成后才更新 lastFinishedAt（触发手机完成提示音）
        const hasMorePending = !paused && Boolean(findNextTaskTarget(sid));
        if (!hasMorePending) {
          lastFinishedAt = new Date().toISOString();
        }
        if (wantsVoiceReply) {
          const replyId = `vr_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
          const formatted = formatForSpeech(finalText);
          const synthPromise =
            voiceRuntime && voiceRuntime.isAvailable()
              ? voiceRuntime.synthesizeSpeech(formatted.spokenText, { format: false }).catch(() => ({ ok: false }))
              : Promise.resolve({ ok: false });
          synthPromise
            .then((ttsRes) => {
              const nowMs = Date.now();
              lastVoiceReply = {
                id: replyId,
                sessionId: sid,
                spokenText: formatted.spokenText,
                audioUrl: ttsRes && ttsRes.ok ? ttsRes.audioUrl : "",
                expectFollowUp: formatted.expectFollowUp,
                createdAt: new Date(nowMs).toISOString(),
                createdAtMs: nowMs,
                bridge: resolvedBridge
              };
              console.log(
                `[VoiceReply] id=${replyId} sid=${sid} chars=${formatted.spokenText.length} audio=${Boolean(lastVoiceReply.audioUrl)} engine=${ttsRes?.engine || "local-fallback"} followUp=${formatted.expectFollowUp}`
              );
              broadcast("voice_reply", lastVoiceReply);
              broadcastState(sid);
            })
            .catch(() => {});
        }
      }

      broadcastState(sid);
      if (engine === "gemini") {
        refreshGeminiQuota(true).catch(() => {});
      }
    }

    // 当前任务完成或插队暂挂后，优先执行新插队指令，其次自动续跑先前暂挂的旧任务
    const nextTarget = !paused ? findNextTaskTarget(sid) : null;
    if (nextTarget) {
      scheduleDrain(nextTarget.sid, 20);
    }
  }

  async function handlePause(sessionId = "main") {
    await ensureInit();
    const sid = safeSessionId(sessionId);
    // 手动暂停优先级高于自动避让：取消锁屏自动续跑，绝不擅自重启
    cancelAutoYield();
    paused = true;
    pausedSessionId = sid;
    if (coalesceTimer) {
      clearTimeout(coalesceTimer);
      coalesceTimer = null;
    }
    const aborted = abortActiveTask({ mode: "pause", reason: "用户点击暂停", source: "console" });
    await appendMessage(sid, {
      role: "system",
      status: "ok",
      text: aborted.aborted
        ? `⏸ 已暂停当前操作（${aborted.displayName}），上下文已保留。可继续发消息纠偏，或点「▶ 继续」。`
        : "⏸ 已进入暂停状态，新发送的消息将先排队等待，点「▶ 继续」后执行。"
    });
    broadcastState(sid);
    return buildStateSnapshot(sid);
  }

  async function handleResume(sessionId = "main", { forceContinue = false, autoResume = false, reason = "" } = {}) {
    await ensureInit();
    const sid = safeSessionId(sessionId || pausedSessionId || "main");
    const wasPaused = paused;
    if (!autoResume) {
      cancelAutoYield();
    }
    paused = false;
    pausedSessionId = "";

    const q = getQueue(sid);
    const s = getSuspendedStack(sid);
    if (q.length > 0 || s.length > 0) {
      const pendingCount = q.length + s.length;
      await appendMessage(sid, {
        role: "system",
        status: "ok",
        text: autoResume
          ? `🔒 ${reason || "已锁屏 3 秒"}，自动开始执行待处理的 ${pendingCount} 条任务…`
          : `▶ 开始执行待处理的 ${pendingCount} 条任务…`
      });
      broadcastState(sid);
      scheduleDrain(sid, 0);
      return buildStateSnapshot(sid);
    }

    if ((wasPaused || forceContinue || autoResume) && !runningConsole) {
      const carryVoice = pendingVoiceReplySessions.has(sid);
      if (autoResume) {
        const sysMsg = await appendMessage(sid, {
          role: "system",
          status: "ok",
          text: `🔒 ${reason || "检测到已锁屏 3 秒"}，正在自动继续刚才的任务…`
        });
        q.push({
          msgId: sysMsg.id,
          text: "请根据上面的上下文继续执行刚才因用户操作手机而暂停的任务。",
          voiceReply: carryVoice,
          createdAt: sysMsg.createdAt,
          enqueuedAtMs: Date.now()
        });
      } else {
        const msg = await appendMessage(sid, { role: "user", status: "sent", text: "继续" });
        q.push({
          msgId: msg.id,
          text: "请根据上面的上下文继续执行任务。",
          voiceReply: carryVoice,
          createdAt: msg.createdAt,
          enqueuedAtMs: Date.now()
        });
      }
      bumpLastStartedAt();
      broadcastState(sid);
      scheduleDrain(sid, 0);
      return buildStateSnapshot(sid);
    }

    broadcastState(sid);
    return buildStateSnapshot(sid);
  }

  async function handleStop(sessionId = "main") {
    await ensureInit();
    const sid = safeSessionId(sessionId);
    cancelAutoYield();
    paused = false;
    pausedSessionId = "";
    if (coalesceTimer) {
      clearTimeout(coalesceTimer);
      coalesceTimer = null;
    }
    let cleared = 0;
    for (const [k, q] of sessionQueues.entries()) {
      cleared += q.length;
      q.length = 0;
      const s = getSuspendedStack(k);
      cleared += s.length;
      s.length = 0;
      broadcast("queue_updated", queueSummary(k));
    }
    for (const [k, s] of suspendedTasks.entries()) {
      if (s.length > 0) {
        cleared += s.length;
        s.length = 0;
        broadcast("queue_updated", queueSummary(k));
      }
    }
    const aborted = abortActiveTask({ mode: "stop", reason: "用户点击停止", source: "console" });
    interruptedNotes.delete(sid);
    pendingVoiceReplySessions.delete(sid);
    await appendMessage(sid, {
      role: "system",
      status: "ok",
      text: aborted.aborted
        ? `⏹ 已立即停止当前操作（${aborted.displayName}）。`
        : "⏹ 当前处于待机状态。"
    });
    broadcastState(sid);
    return buildStateSnapshot(sid);
  }

  async function handleSend({ sessionId = "main", text = "", images = [], interrupt = false, voiceReply = false }) {
    await ensureInit();
    const sid = safeSessionId(sessionId);
    const trimmed = String(text || "").trim();
    const savedImages = await saveDataUrlImages(images);
    if (!trimmed && savedImages.length === 0) {
      const err = new Error("消息和图片不能同时为空");
      err.status = 400;
      throw err;
    }

    if (savedImages.length === 0) {
      // 快捷引擎切换（支持 /codex、codex、切到codex、切回gemini 等纯切换指令）
      const engineMatch = trimmed.match(/^(?:\/?(gemini|codex|claude|cc)|(?:切换(?:到|回|为)?|切到|切回|切为|改用|换用|换成|用)\s*(gemini|codex))[!！。.\s]*$/i);
      if (engineMatch) {
        const picked = (engineMatch[1] || engineMatch[2] || "").toLowerCase();
        const target = picked === "cc" ? "claude" : picked;
        await switchEngine(sid, target);
        return { ok: true, instant: true, state: buildStateSnapshot(sid) };
      }

      // 快捷恢复指令
      if (/^(?:继续|恢复|\/resume)[!！。.\s]*$/i.test(trimmed)) {
        const st = await handleResume(sid);
        return { ok: true, instant: true, state: st };
      }

      // 快捷黑屏/亮屏指令
      const screenCmd = parseInstantPhoneScreenCommand(trimmed);
      if (screenCmd) {
        await appendMessage(sid, { role: "user", status: "sent", text: trimmed });
        if (screenCmd.type === "blackscreen_on") {
          const res = await ensurePhoneBlackScreen();
          await appendMessage(sid, {
            role: "system",
            status: res.ok ? "ok" : "error",
            text: res.ok
              ? `🌙 已开启物理黑屏防误触模式（${res.serial}），放兜里不误触，AI 照常操控。`
              : `开启黑屏失败：${res.error}`
          });
        } else if (screenCmd.type === "blackscreen_off") {
          await stopBlackScreenAndWake();
          await appendMessage(sid, { role: "system", status: "ok", text: "☀️ 已退出黑屏模式并点亮手机屏幕。" });
        } else if (screenCmd.type === "blackscreen_auto") {
          await setAutoBlackScreen(screenCmd.enabled);
          await appendMessage(sid, {
            role: "system",
            status: "ok",
            text: screenCmd.enabled ? "已开启「执行任务自动黑屏防误触」。" : "已关闭「执行任务自动黑屏防误触」。"
          });
        } else if (screenCmd.type === "autoyield_auto") {
          const pref = await setAutoYield({ enabled: screenCmd.enabled });
          const sec = Math.round((pref.resumeDelayMs || 3000) / 1000);
          await appendMessage(sid, {
            role: "system",
            status: "ok",
            text: pref.enabled
              ? `🤝 已开启「操作手机自动避让」：操作手机立即暂停，锁屏 ${sec} 秒后自动继续。`
              : "已关闭「操作手机自动避让」。"
          });
        }
        broadcastState(sid);
        return { ok: true, instant: true, state: buildStateSnapshot(sid) };
      }

      // 快捷停止/暂停/重定向指令
      const interruptCmd = parseInterruptCommand(trimmed);
      if (interruptCmd) {
        if (!interruptCmd.nextText) {
          const st = interruptCmd.mode === "pause" ? await handlePause(sid) : await handleStop(sid);
          return { ok: true, instant: true, state: st };
        }
        // "停 <新指令>"：立即中止并按新指令执行（清空原暂挂与队列，不续跑旧任务）
        cancelAutoYield();
        const userMsg = await appendMessage(sid, { role: "user", status: "sent", text: trimmed });
        paused = false;
        pausedSessionId = "";
        abortActiveTask({ mode: "redirect", reason: "用户发来新指令纠偏", source: "console" });
        const q = getQueue(sid);
        q.length = 0;
        getSuspendedStack(sid).length = 0;
        q.push({ msgId: userMsg.id, text: interruptCmd.nextText, images: [], voiceReply, createdAt: userMsg.createdAt, enqueuedAtMs: Date.now() });
        bumpLastStartedAt();
        broadcast("queue_updated", queueSummary(sid));
        broadcastState(sid);
        scheduleDrain(sid, 120);
        return { ok: true, queued: true, redirected: true, userMessage: userMsg, state: buildStateSnapshot(sid) };
      }
    }

    // 普通对话消息（支持图文；抢占插队模式：运行中收到新指令时暂挂当前任务、立即执行新指令，完成后自动续跑原任务）
    const hadYield = cancelAutoYield();
    const msgImages = savedImages.map(({ filename, url, contentType, bytes }) => ({ filename, url, contentType, bytes }));
    const userMsg = await appendMessage(sid, { role: "user", status: "sent", text: trimmed, images: msgImages });
    const q = getQueue(sid);
    const hasActiveTask = Boolean(runningConsole || getActiveTaskStatus().active);

    if (interrupt) {
      paused = false;
      pausedSessionId = "";
      if (hasActiveTask) {
        abortActiveTask({ mode: "redirect", reason: "用户主动打断并切换指令", source: "console" });
      }
      q.length = 0;
      getSuspendedStack(sid).length = 0;
      q.push({ msgId: userMsg.id, text: trimmed, images: savedImages, voiceReply, createdAt: userMsg.createdAt, enqueuedAtMs: Date.now() });
      bumpLastStartedAt();
      broadcast("queue_updated", queueSummary(sid));
      broadcastState(sid);
      scheduleDrain(sid, 30);
      return {
        ok: true,
        intervened: true,
        redirected: hasActiveTask,
        userMessage: userMsg,
        state: buildStateSnapshot(sid)
      };
    }

    if (hadYield && !hasActiveTask) {
      paused = false;
      pausedSessionId = "";
    }

    const canPreemptConsole = Boolean(!paused && runningConsole && activeConsoleTurn);
    if (canPreemptConsole) {
      const targetTurn = activeConsoleTurn;
      targetTurn.preemptRequested = true;
      q.push({ msgId: userMsg.id, text: trimmed, images: savedImages, voiceReply, createdAt: userMsg.createdAt, enqueuedAtMs: Date.now() });
      const abortRes = abortActiveTask({ mode: "preempt", reason: "用户发来新指令插队", source: "console" });
      if (!abortRes?.aborted) {
        targetTurn.preemptRequested = false;
      }
      bumpLastStartedAt();
      broadcast("queue_updated", queueSummary(sid));
      broadcastState(sid);
      return {
        ok: true,
        queued: true,
        preempted: Boolean(abortRes?.aborted),
        queuedCount: q.length,
        suspendedCount: getSuspendedStack(sid).length + (abortRes?.aborted ? 1 : 0),
        userMessage: userMsg,
        state: buildStateSnapshot(sid)
      };
    }

    q.push({ msgId: userMsg.id, text: trimmed, images: savedImages, voiceReply, createdAt: userMsg.createdAt, enqueuedAtMs: Date.now() });
    bumpLastStartedAt();
    broadcast("queue_updated", queueSummary(sid));
    broadcastState(sid);
    if (!paused && !hasActiveTask) {
      scheduleDrain(sid, coalesceMs);
    }
    return { ok: true, queued: true, queuedCount: q.length, userMessage: userMsg, state: buildStateSnapshot(sid) };
  }

  async function switchEngine(sessionId, engine) {
    await ensureInit();
    const norm = String(engine || "").toLowerCase();
    if (!["gemini", "codex", "claude"].includes(norm)) {
      const err = new Error("engine 必须是 gemini / codex / claude");
      err.status = 400;
      throw err;
    }
    const sess = getSession(sessionId);
    sess.engine = norm;
    sess.updatedAt = new Date().toISOString();
    await saveSessions();
    await appendMessage(sess.id, { role: "system", status: "ok", text: `已切换 AI 引擎为：${ENGINE_LABELS[norm]}` });
    broadcastState(sess.id);
    return sess;
  }

  async function switchTier(sessionId, tier) {
    await ensureInit();
    const norm = String(tier || "").trim().toLowerCase();
    if (!VALID_TIERS.has(norm)) {
      const err = new Error("tier 必须是 auto / low / mid / high");
      err.status = 400;
      throw err;
    }
    const sess = getSession(sessionId);
    sess.tier = norm;
    sess.updatedAt = new Date().toISOString();
    await saveSessions();
    broadcastState(sess.id);
    return sess;
  }

  async function createSession({ title = "", engine = "gemini", tier = DEFAULT_TIER } = {}) {
    await ensureInit();
    const normEngine = ["gemini", "codex", "claude"].includes(String(engine).toLowerCase())
      ? String(engine).toLowerCase()
      : "gemini";
    const now = new Date().toISOString();
    const sess = {
      id: `s_${Date.now().toString(36)}_${crypto.randomBytes(2).toString("hex")}`,
      title: String(title || "").trim().slice(0, 30) || `新对话 ${sessions.length}`,
      engine: normEngine,
      tier: normalizeTier(tier),
      createdAt: now,
      updatedAt: now
    };
    sessions.push(sess);
    await saveSessions();
    broadcastState(sess.id);
    return sess;
  }

  async function renameSession(sessionId, title) {
    await ensureInit();
    const sid = safeSessionId(sessionId);
    const target = sessions.find((s) => s.id === sid);
    if (!target) {
      const err = new Error("会话不存在");
      err.status = 404;
      throw err;
    }
    const cleanTitle = String(title || "").trim().slice(0, 30);
    if (!cleanTitle) {
      const err = new Error("会话名称不能为空");
      err.status = 400;
      throw err;
    }
    target.title = cleanTitle;
    target.updatedAt = new Date().toISOString();
    await saveSessions();
    broadcastState(sid);
    return target;
  }

  async function deleteSession(sessionId) {
    await ensureInit();
    const sid = safeSessionId(sessionId);
    if (sid === "main") {
      const err = new Error("默认主控制窗不可删除，可点击清空消息");
      err.status = 400;
      throw err;
    }
    sessions = sessions.filter((s) => s.id !== sid);
    sessionQueues.delete(sid);
    suspendedTasks.delete(sid);
    if (typeof onSessionReset === "function") {
      try { onSessionReset(sid); } catch {}
    }
    await saveSessions();
    await fs.rm(messageFilePath(sid), { force: true }).catch(() => {});
    broadcastState("main");
    return { deleted: true };
  }

  async function clearSessionMessages(sessionId) {
    await ensureInit();
    const sid = safeSessionId(sessionId);
    interruptedNotes.delete(sid);
    suspendedTasks.delete(sid);
    await saveMessages(sid, []);
    if (typeof onSessionReset === "function") {
      try { onSessionReset(sid); } catch {}
    }
    broadcast("session_cleared", { sessionId: sid });
    broadcastState(sid);
    return { cleared: true };
  }

  function isAuthorized(req, url) {
    if (!consoleToken) return true;
    const queryToken = url.searchParams.get("token") || "";
    const headerToken = req.headers["x-console-token"] || "";
    const authHeader = String(req.headers.authorization || "");
    const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const cookieToken = parseCookies(req.headers.cookie).console_token || "";

    if (
      tokensEqual(queryToken, consoleToken) ||
      tokensEqual(headerToken, consoleToken) ||
      tokensEqual(bearerToken, consoleToken) ||
      tokensEqual(cookieToken, consoleToken)
    ) {
      return true;
    }
    return isLocalAddress(req.socket?.remoteAddress);
  }

  function sendJson(res, status, body, extraHeaders = {}) {
    const payload = Buffer.from(JSON.stringify(body));
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": payload.length,
      "Cache-Control": "no-store",
      ...extraHeaders
    });
    res.end(payload);
  }

  async function readRawBody(req, maxBytes = 20 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      req.on("data", (c) => {
        total += c.length;
        if (total > maxBytes) {
          reject(Object.assign(new Error("request too large"), { status: 413 }));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on("end", () => resolve(Buffer.concat(chunks)));
      req.on("error", reject);
    });
  }

  async function readJsonBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      req.on("data", (c) => {
        total += c.length;
        if (total > 20 * 1024 * 1024) {
          reject(Object.assign(new Error("request too large"), { status: 413 }));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        if (!raw) return resolve({});
        try {
          resolve(JSON.parse(raw));
        } catch {
          reject(Object.assign(new Error("invalid json"), { status: 400 }));
        }
      });
      req.on("error", reject);
    });
  }

  // 可选免 ADB 备用无障碍长轮询桥（仅在手机端手动打开无障碍服务时激活，平时零占用）
  let a11yLastPollAtMs = 0;
  let a11yPollWaiter = null;
  const a11yCommandQueue = [];
  const a11yPending = new Map();

  function isA11yFallbackOnline() {
    return Boolean(a11yPollWaiter) || (a11yLastPollAtMs > 0 && (Date.now() - a11yLastPollAtMs) < 35000);
  }

  function mergePhoneWithA11yFallback(phone) {
    const base = phone && typeof phone === "object" ? phone : { connected: false };
    if (base.connected) {
      return { ...base, channel: "adb", a11yFallbackOnline: isA11yFallbackOnline() };
    }
    if (isA11yFallbackOnline()) {
      return {
        ...base,
        connected: true,
        channel: "a11y_fallback",
        serial: base.serial || "a11y-fallback",
        a11yFallbackOnline: true
      };
    }
    return { ...base, channel: "none", a11yFallbackOnline: false };
  }

  function flushA11yQueue() {
    if (!a11yPollWaiter || a11yCommandQueue.length === 0) return;
    const waiter = a11yPollWaiter;
    a11yPollWaiter = null;
    clearTimeout(waiter.timer);
    const cmd = a11yCommandQueue.shift();
    try {
      sendJson(waiter.res, 200, cmd);
    } catch {}
  }

  function dispatchA11yCommand(payload, timeoutMs = 22000) {
    return new Promise((resolve) => {
      if (!isA11yFallbackOnline()) {
        resolve({ ok: false, error: "a11y_fallback_offline" });
        return;
      }
      const id = `a11y_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
      const cmd = { ...(payload || {}), id };
      const timer = setTimeout(() => {
        a11yPending.delete(id);
        resolve({ ok: false, error: "a11y_command_timeout" });
      }, Math.max(3000, Math.min(35000, Number(timeoutMs) || 22000)));
      timer.unref();
      a11yPending.set(id, { resolve, timer });
      a11yCommandQueue.push(cmd);
      flushA11yQueue();
    });
  }

  async function handleRoute(req, res, url) {
    const pathname = url.pathname;
    if (pathname !== "/console" && !pathname.startsWith("/api/console/")) {
      return false;
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, X-Console-Token, Authorization"
      });
      res.end();
      return true;
    }

    if (!isAuthorized(req, url)) {
      sendJson(res, 401, { error: "unauthorized: missing or invalid console token" });
      return true;
    }

    await ensureInit();

    if (req.method === "GET" && pathname === "/console") {
      const html = fsSync.readFileSync(htmlFile, "utf8");
      const headers = {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache"
      };
      const queryToken = url.searchParams.get("token");
      if (consoleToken && queryToken && tokensEqual(queryToken, consoleToken)) {
        headers["Set-Cookie"] = `console_token=${encodeURIComponent(consoleToken)}; Path=/; SameSite=Lax; Max-Age=31536000`;
      }
      const buf = Buffer.from(html, "utf8");
      headers["Content-Length"] = buf.length;
      res.writeHead(200, headers);
      res.end(buf);
      return true;
    }

    if (req.method === "GET" && pathname === "/api/console/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no"
      });
      const sid = url.searchParams.get("sessionId") || "main";
      res.write(`data: ${JSON.stringify({ type: "state_changed", payload: buildStateSnapshot(sid), ts: Date.now() })}\n\n`);
      sseClients.add(res);
      const keepalive = setInterval(() => {
        try {
          res.write(": keepalive\n\n");
        } catch {
          clearInterval(keepalive);
          sseClients.delete(res);
        }
      }, 15000);
      keepalive.unref();
      req.on("close", () => {
        clearInterval(keepalive);
        sseClients.delete(res);
      });
      return true;
    }

    if (req.method === "GET" && pathname === "/api/console/state") {
      const sid = safeSessionId(url.searchParams.get("sessionId") || "main");
      const includePhone = url.searchParams.get("phone") === "1";
      const includeMessages = url.searchParams.get("messages") !== "0";
      const snap = buildStateSnapshot(sid);
      if (includeMessages) {
        snap.messages = await loadMessages(sid);
      }
      if (includePhone) {
        snap.phone = mergePhoneWithA11yFallback(await getPhoneStatus());
      }
      sendJson(res, 200, snap);
      return true;
    }

    if (req.method === "GET" && pathname === "/api/console/phone/status") {
      const phone = mergePhoneWithA11yFallback(await getPhoneStatus());
      sendJson(res, 200, { phone, blackScreen: getBlackScreenStatus() });
      return true;
    }

    if (req.method === "GET" && pathname === "/api/console/a11y/status") {
      sendJson(res, 200, {
        connected: isA11yFallbackOnline(),
        lastSeenAtMs: a11yLastPollAtMs
      });
      return true;
    }

    if (req.method === "GET" && pathname === "/api/console/a11y/poll") {
      a11yLastPollAtMs = Date.now();
      if (a11yCommandQueue.length > 0) {
        sendJson(res, 200, a11yCommandQueue.shift());
        return true;
      }
      if (a11yPollWaiter) {
        const old = a11yPollWaiter;
        a11yPollWaiter = null;
        clearTimeout(old.timer);
        try { old.res.writeHead(204); old.res.end(); } catch {}
      }
      const timer = setTimeout(() => {
        if (a11yPollWaiter && a11yPollWaiter.res === res) {
          a11yPollWaiter = null;
          try { sendJson(res, 200, { noop: true }); } catch {}
        }
      }, 25000);
      timer.unref();
      a11yPollWaiter = { res, timer };
      req.on("close", () => {
        if (a11yPollWaiter && a11yPollWaiter.res === res) {
          clearTimeout(a11yPollWaiter.timer);
          a11yPollWaiter = null;
        }
      });
      return true;
    }

    if (req.method === "POST" && pathname === "/api/console/a11y/result") {
      a11yLastPollAtMs = Date.now();
      const body = await readJsonBody(req);
      const id = String(body.id || "").trim();
      const entry = id ? a11yPending.get(id) : null;
      if (entry) {
        a11yPending.delete(id);
        clearTimeout(entry.timer);
        entry.resolve(body);
      }
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (req.method === "POST" && pathname === "/api/console/a11y/exec") {
      if (!isLocalAddress(req.socket?.remoteAddress)) {
        sendJson(res, 403, { ok: false, error: "localhost_only" });
        return true;
      }
      const body = await readJsonBody(req);
      const result = await dispatchA11yCommand(body, body.timeoutMs || 22000);
      sendJson(res, result.ok ? 200 : 503, result);
      return true;
    }

    if (req.method === "GET" && pathname === "/api/console/quota") {
      const force = url.searchParams.get("refresh") === "1";
      const quota = await refreshGeminiQuota(force);
      sendJson(res, 200, { quota });
      return true;
    }

    if (req.method === "POST" && pathname === "/api/console/phone/reconnect") {
      const body = await readJsonBody(req);
      const result = await reconnectPhone(body.address || "");
      const phone = mergePhoneWithA11yFallback(await getPhoneStatus());
      sendJson(res, 200, { ...result, phone });
      return true;
    }

    const attMatch = pathname.match(/^\/api\/console\/attachments\/([a-zA-Z0-9._-]+)$/);
    if (req.method === "GET" && attMatch) {
      const fname = attMatch[1];
      const fpath = path.join(attachmentsDir, fname);
      try {
        const buf = await fs.readFile(fpath);
        const ext = path.extname(fname).toLowerCase();
        const ct = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : ext === ".gif" ? "image/gif" : "image/jpeg";
        res.writeHead(200, {
          "Content-Type": ct,
          "Content-Length": buf.length,
          "Cache-Control": "private, max-age=86400"
        });
        res.end(buf);
      } catch {
        sendJson(res, 404, { error: "attachment not found" });
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/console/send") {
      const body = await readJsonBody(req);
      const result = await handleSend({
        sessionId: body.sessionId || "main",
        text: body.text || "",
        images: Array.isArray(body.images) ? body.images : [],
        interrupt: Boolean(body.interrupt),
        voiceReply: Boolean(body.voiceReply)
      });
      sendJson(res, 200, result);
      return true;
    }

    if (req.method === "POST" && pathname === "/api/console/pause") {
      const body = await readJsonBody(req);
      sendJson(res, 200, await handlePause(body.sessionId || "main"));
      return true;
    }

    if (req.method === "POST" && pathname === "/api/console/resume") {
      const body = await readJsonBody(req);
      sendJson(res, 200, await handleResume(body.sessionId || "main", { forceContinue: Boolean(body.forceContinue) }));
      return true;
    }

    if (req.method === "POST" && pathname === "/api/console/stop") {
      const body = await readJsonBody(req);
      sendJson(res, 200, await handleStop(body.sessionId || "main"));
      return true;
    }

    if (req.method === "POST" && pathname === "/api/console/queue/clear") {
      const body = await readJsonBody(req);
      const sid = safeSessionId(body.sessionId || "main");
      const q = getQueue(sid);
      const s = getSuspendedStack(sid);
      const cleared = q.length + s.length;
      q.length = 0;
      s.length = 0;
      broadcast("queue_updated", queueSummary(sid));
      sendJson(res, 200, { cleared, queue: queueSummary(sid) });
      return true;
    }

    if (req.method === "POST" && pathname === "/api/console/engine") {
      const body = await readJsonBody(req);
      const sess = await switchEngine(body.sessionId || "main", body.engine);
      sendJson(res, 200, { session: sess, state: buildStateSnapshot(sess.id) });
      return true;
    }

    if (req.method === "POST" && pathname === "/api/console/tier") {
      const body = await readJsonBody(req);
      const sess = await switchTier(body.sessionId || "main", body.tier);
      sendJson(res, 200, { session: sess, state: buildStateSnapshot(sess.id) });
      return true;
    }

    if (req.method === "POST" && pathname === "/api/console/sessions") {
      const body = await readJsonBody(req);
      const sess = await createSession(body);
      sendJson(res, 200, { session: sess, sessions });
      return true;
    }

    const renameMatch = pathname.match(/^\/api\/console\/sessions\/([^/]+)\/rename$/);
    if (req.method === "POST" && renameMatch) {
      const body = await readJsonBody(req);
      const sess = await renameSession(decodeURIComponent(renameMatch[1]), body.title);
      sendJson(res, 200, { session: sess, sessions, state: buildStateSnapshot(sess.id) });
      return true;
    }

    const patchMatch = pathname.match(/^\/api\/console\/sessions\/([^/]+)$/);
    if (req.method === "PATCH" && patchMatch) {
      const body = await readJsonBody(req);
      const sess = await renameSession(decodeURIComponent(patchMatch[1]), body.title);
      sendJson(res, 200, { session: sess, sessions, state: buildStateSnapshot(sess.id) });
      return true;
    }

    const clearMatch = pathname.match(/^\/api\/console\/sessions\/([^/]+)\/clear$/);
    if (req.method === "POST" && clearMatch) {
      sendJson(res, 200, await clearSessionMessages(decodeURIComponent(clearMatch[1])));
      return true;
    }

    const delMatch = pathname.match(/^\/api\/console\/sessions\/([^/]+)$/);
    if (req.method === "DELETE" && delMatch) {
      sendJson(res, 200, await deleteSession(decodeURIComponent(delMatch[1])));
      return true;
    }

    if (req.method === "POST" && pathname === "/api/console/screen/black") {
      const resBlack = await ensurePhoneBlackScreen();
      broadcastState("main");
      sendJson(res, resBlack.ok ? 200 : 500, { ...resBlack, blackScreen: getBlackScreenStatus() });
      return true;
    }

    if (req.method === "POST" && pathname === "/api/console/screen/wake") {
      const resWake = await stopBlackScreenAndWake();
      broadcastState("main");
      sendJson(res, 200, { ...resWake, blackScreen: getBlackScreenStatus() });
      return true;
    }

    if (req.method === "POST" && pathname === "/api/console/screen/auto") {
      const body = await readJsonBody(req);
      await setAutoBlackScreen(Boolean(body.enabled));
      broadcastState("main");
      sendJson(res, 200, { blackScreen: getBlackScreenStatus() });
      return true;
    }

    if (req.method === "POST" && pathname === "/api/console/autoyield") {
      const body = await readJsonBody(req);
      const sid = safeSessionId(body.sessionId || "main");
      const wasYieldPaused = Boolean(paused && getAutoYieldStatus().waitingForLock);
      await setAutoYield({
        enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
        resumeDelayMs: body.resumeDelayMs
      });
      if (body.enabled === false && wasYieldPaused) {
        paused = false;
        pausedSessionId = "";
      }
      broadcastState(sid);
      sendJson(res, 200, { autoYield: getAutoYieldStatus(), state: buildStateSnapshot(sid) });
      return true;
    }

    if (req.method === "POST" && pathname === "/api/console/control-lock") {
      await ensureInit();
      const body = await readJsonBody(req);
      const sid = safeSessionId(body.sessionId || "main");
      const locked = Boolean(body.locked);
      const reason = String(body.reason || (locked ? "手机端已开启「禁止电脑操控」" : "")).trim();
      let abortedDisplay = "";
      let clearedCount = 0;
      if (locked) {
        cancelAutoYield();
        paused = false;
        pausedSessionId = "";
        for (const [k, q] of sessionQueues.entries()) {
          clearedCount += q.length;
          q.length = 0;
          const s = getSuspendedStack(k);
          clearedCount += s.length;
          s.length = 0;
          broadcast("queue_updated", queueSummary(k));
        }
        for (const [k, s] of suspendedTasks.entries()) {
          if (s.length > 0) {
            clearedCount += s.length;
            s.length = 0;
            broadcast("queue_updated", queueSummary(k));
          }
        }
        const ab = abortActiveTask({ mode: "stop", reason: reason || "用户开启禁止电脑操控", source: "console" });
        if (ab && ab.aborted) abortedDisplay = ab.displayName || "当前任务";
        interruptedNotes.delete(sid);
        pendingVoiceReplySessions.delete(sid);
      }
      const lockRes = await setPhoneControlLock({ locked, reason });
      const killedCount = Number(lockRes?.killedCount || 0);
      const statusParts = [];
      if (abortedDisplay) statusParts.push(`已停 ${abortedDisplay}`);
      if (clearedCount > 0) statusParts.push(`已清 ${clearedCount} 条排队`);
      if (killedCount > 0) statusParts.push(`已终止 ${killedCount} 个电脑操控进程`);
      const extraNote = statusParts.length > 0 ? `（${statusParts.join("，")}）` : "";
      await appendMessage(sid, {
        role: "system",
        status: "ok",
        text: locked
          ? `🛑 已禁止电脑操控手机（持久锁定）${extraNote}，再点「已禁控」可恢复。`
          : "✅ 已解除禁控，电脑可重新操控手机。"
      });
      broadcastState(sid);
      sendJson(res, 200, {
        controlLock: getPhoneControlLockStatus(),
        killedCount,
        aborted: Boolean(abortedDisplay),
        state: buildStateSnapshot(sid)
      });
      return true;
    }

    if (req.method === "GET" && pathname === "/api/console/voice/status") {
      sendJson(res, 200, {
        available: Boolean(voiceRuntime && voiceRuntime.isAvailable()),
        wakeWord: resolvedBridge.wakeWord,
        bridge: resolvedBridge,
        voice: voiceRuntime ? voiceRuntime.voiceName : "",
        voiceprint: voiceRuntime ? voiceRuntime.getVoiceprintStatus() : null,
        lastVoiceReply
      });
      return true;
    }

    if (req.method === "GET" && pathname === "/api/console/voice/voiceprint") {
      sendJson(res, 200, {
        ok: true,
        voiceprint: voiceRuntime ? voiceRuntime.getVoiceprintStatus() : { modelAvailable: false, enabled: false, sampleCount: 0 }
      });
      return true;
    }

    if (req.method === "POST" && pathname === "/api/console/voice/voiceprint/enroll") {
      if (!voiceRuntime || !voiceRuntime.isAvailable()) {
        sendJson(res, 503, { ok: false, error: "voice_runtime_not_installed" });
        return true;
      }
      const ct = String(req.headers["content-type"] || "").toLowerCase();
      let audioBuf;
      let ext = ".wav";
      if (ct.includes("application/json")) {
        const body = await readJsonBody(req);
        if (body.ext) ext = String(body.ext);
        audioBuf = Buffer.from(String(body.audioBase64 || ""), "base64");
      } else {
        audioBuf = await readRawBody(req, 15 * 1024 * 1024);
      }
      const resEnroll = await voiceRuntime.enrollVoiceprintBuffer(audioBuf, ext);
      console.log(`[VoiceprintEnroll] ok=${resEnroll.ok} count=${resEnroll.status?.sampleCount || 0} text=${JSON.stringify(resEnroll.text || "")} err=${resEnroll.error || ""}`);
      sendJson(res, resEnroll.ok ? 200 : 400, resEnroll);
      return true;
    }

    if (req.method === "POST" && pathname === "/api/console/voice/voiceprint/config") {
      if (!voiceRuntime) {
        sendJson(res, 503, { ok: false, error: "voice_runtime_not_installed" });
        return true;
      }
      const body = await readJsonBody(req);
      const resCfg = await voiceRuntime.updateVoiceprintConfig({
        enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
        threshold: body.threshold
      });
      sendJson(res, resCfg.ok ? 200 : 400, resCfg);
      return true;
    }

    if (req.method === "DELETE" && pathname === "/api/console/voice/voiceprint") {
      if (!voiceRuntime) {
        sendJson(res, 503, { ok: false, error: "voice_runtime_not_installed" });
        return true;
      }
      sendJson(res, 200, await voiceRuntime.clearVoiceprint());
      return true;
    }

    const voiceAudioMatch = pathname.match(/^\/api\/console\/voice\/audio\/([a-fA-F0-9]{12,32})$/);
    if (req.method === "GET" && voiceAudioMatch) {
      const audioPath = voiceRuntime ? voiceRuntime.getCachedAudioPath(voiceAudioMatch[1]) : "";
      if (!audioPath) {
        sendJson(res, 404, { error: "voice audio not found" });
        return true;
      }
      try {
        const buf = await fs.readFile(audioPath);
        res.writeHead(200, {
          "Content-Type": "audio/mpeg",
          "Content-Length": buf.length,
          "Cache-Control": "private, max-age=3600"
        });
        res.end(buf);
      } catch {
        sendJson(res, 404, { error: "voice audio read failed" });
      }
      return true;
    }

    if (req.method === "POST" && pathname === "/api/console/voice/tts") {
      if (!voiceRuntime || !voiceRuntime.isAvailable()) {
        sendJson(res, 503, { ok: false, error: "voice_runtime_not_installed" });
        return true;
      }
      const body = await readJsonBody(req);
      const ttsRes = await voiceRuntime.synthesizeSpeech(body.text || "", {
        format: Boolean(body.format),
        voice: body.voice || undefined,
        rate: body.rate || undefined
      });
      sendJson(res, ttsRes.ok ? 200 : 500, ttsRes);
      return true;
    }

    if (req.method === "POST" && pathname === "/api/console/voice/speak") {
      const body = await readJsonBody(req);
      const rawText = String(body.text || "").trim();
      if (!rawText) {
        sendJson(res, 400, { ok: false, error: "empty_text" });
        return true;
      }
      const shouldFormat = body.format !== false;
      const formatted = shouldFormat
        ? formatForSpeech(rawText)
        : { spokenText: rawText, expectFollowUp: /[？?]\s*$/.test(rawText) };
      const replyId = `vs_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
      let ttsRes = { ok: false };
      if (voiceRuntime && voiceRuntime.isAvailable()) {
        ttsRes = await voiceRuntime.synthesizeSpeech(formatted.spokenText, { format: false }).catch(() => ({ ok: false }));
      }
      sendJson(res, 200, {
        ok: true,
        id: replyId,
        spokenText: formatted.spokenText,
        audioUrl: ttsRes && ttsRes.ok ? ttsRes.audioUrl : "",
        expectFollowUp: formatted.expectFollowUp,
        engine: ttsRes?.engine || "local-fallback"
      });
      return true;
    }

    if (req.method === "POST" && pathname === "/api/console/voice/wake-check") {
      if (!voiceRuntime || !voiceRuntime.isAvailable()) {
        sendJson(res, 503, { ok: false, wake: false, error: "voice_runtime_not_installed", bridge: resolvedBridge });
        return true;
      }
      const sid = safeSessionId(url.searchParams.get("sessionId") || "main");
      const isBargeIn = url.searchParams.get("bargeIn") === "1";
      const deferCommand = url.searchParams.get("deferCommand") === "1";
      const audioBuf = await readRawBody(req, 8 * 1024 * 1024);
      // 唤醒复核阶段只跑 STT，绝不对电视/旁人背景音白跑声纹模型（速度提 3 倍，CPU 降 80%）
      const sttRes = await voiceRuntime.transcribeAudioBuffer(audioBuf, ".wav", { withEmbedding: false });
      if (!sttRes || !sttRes.ok) {
        sendJson(res, 200, { ok: false, wake: false, error: sttRes?.error || "stt_failed", bridge: resolvedBridge });
        return true;
      }
      const rawText = String(sttRes.rawText || sttRes.text || "").replace(/<\|[^|]*\|>/g, "").trim();
      const parsed = parseWakeTranscript(rawText, { bargeIn: isBargeIn, wakeWord: resolvedBridge.wakeWord });
      if (rawText && (!isBargeIn || parsed.matched)) {
        console.log(`[VoiceWakeCheck] bargeIn=${isBargeIn} sttMs=${sttRes.elapsedMs || 0} wake=${parsed.matched} raw=${JSON.stringify(rawText)} cmd=${JSON.stringify(parsed.command)}`);
      }
      if (!parsed.matched) {
        sendJson(res, 200, { ok: true, wake: false, rawText, sttMs: sttRes.elapsedMs || 0, bridge: resolvedBridge });
        return true;
      }

      // 播报打断（bargeIn=1）时若开启声纹锁，即便是纯唤醒词也做声纹校验，彻底防止 AI 播报文本里提到「大白大白」自触发
      const vpStatus = voiceRuntime.getVoiceprintStatus();
      const vpEnabled = Boolean(vpStatus && vpStatus.enabled);
      if (isBargeIn && vpEnabled) {
        const embRes = await voiceRuntime.extractEmbeddingBuffer(audioBuf, ".wav").catch(() => null);
        const emb = embRes && embRes.ok ? embRes.embedding : null;
        const bargeThreshold = Math.max(0.28, (vpStatus.threshold || 0.4) - 0.08);
        const vpBarge = voiceRuntime.verifyEmbedding(emb, {
          text: parsed.command || rawText,
          durationSec: sttRes.durationSec || 0,
          thresholdOverride: bargeThreshold,
          allowAutoEnroll: false
        });
        console.log(`[VoiceBargeVerify] allowed=${vpBarge.allowed} score=${vpBarge.score} threshold=${vpBarge.threshold} raw=${JSON.stringify(rawText)}`);
        if (!vpBarge.allowed) {
          sendJson(res, 200, {
            ok: true,
            wake: false,
            bargeInRejected: true,
            rawText,
            voiceprint: vpBarge,
            sttMs: sttRes.elapsedMs || 0,
            bridge: resolvedBridge
          });
          return true;
        }
      }

      if (!parsed.command) {
        // 模式 A：仅唤醒阶段不卡声纹（播报打断除外），保持 0 延迟无感唤醒
        sendJson(res, 200, { ok: true, wake: true, command: "", rawText, sttMs: sttRes.elapsedMs || 0, bridge: resolvedBridge });
        return true;
      }

      const cmdText = parsed.command;
      let emb = null;
      if (vpEnabled) {
        const embRes = await voiceRuntime.extractEmbeddingBuffer(audioBuf, ".wav").catch(() => null);
        emb = embRes && embRes.ok ? embRes.embedding : null;
      }
      const vpCheck = voiceRuntime.verifyEmbedding(emb, {
        text: cmdText,
        durationSec: sttRes.durationSec || 0,
        thresholdOverride: isBargeIn ? Math.max(0.28, (vpStatus.threshold || 0.4) - 0.08) : null,
        allowAutoEnroll: !isBargeIn
      });
      if (vpCheck.checked) {
        console.log(`[VoiceVerify] one-breath allowed=${vpCheck.allowed} score=${vpCheck.score} maxSim=${vpCheck.maxSampleSim || 0} threshold=${vpCheck.threshold} cmd=${JSON.stringify(cmdText)}`);
      }
      if (!vpCheck.allowed) {
        const rejectText = "抱歉，未识别为主人声音。";
        const rejectTts = await voiceRuntime.synthesizeSpeech(rejectText, { format: false }).catch(() => ({ ok: false }));
        sendJson(res, 200, {
          ok: true,
          wake: true,
          rejected: true,
          reason: "voiceprint_mismatch",
          voiceprint: vpCheck,
          command: cmdText,
          rawText,
          ackText: rejectText,
          ackAudioUrl: rejectTts && rejectTts.ok ? rejectTts.audioUrl : "",
          taskStarted: false,
          bridge: resolvedBridge
        });
        return true;
      }

      const interruptCmd = parseInterruptCommand(cmdText);
      const screenCmd = parseInstantPhoneScreenCommand(cmdText);
      const isResume = /^(?:继续|恢复|\/resume)[!！。.\s]*$/i.test(cmdText);
      const isInstantControl = Boolean((interruptCmd && !interruptCmd.nextText) || screenCmd || isResume);
      if (deferCommand && !isInstantControl) {
        console.log(`[VoiceWakeCheck] deferred partial command for full capture: ${JSON.stringify(cmdText)}`);
        sendJson(res, 200, {
          ok: true,
          wake: true,
          command: "",
          deferredCommand: cmdText,
          rawText,
          sttMs: sttRes.elapsedMs || 0,
          voiceprint: vpCheck,
          bridge: resolvedBridge
        });
        return true;
      }

      const ackText = buildInstantAck(cmdText, {
        isStop: Boolean(interruptCmd && !interruptCmd.nextText && interruptCmd.mode !== "pause"),
        isPause: Boolean(interruptCmd && !interruptCmd.nextText && interruptCmd.mode === "pause"),
        isResume,
        isScreen: screenCmd ? screenCmd.type : ""
      });
      const [sendResult, ackTts] = await Promise.all([
        handleSend({ sessionId: sid, text: cmdText, voiceReply: true }),
        voiceRuntime.synthesizeSpeech(ackText, { format: false }).catch(() => ({ ok: false }))
      ]);
      sendJson(res, 200, {
        ok: true,
        wake: true,
        command: cmdText,
        rawText,
        sttMs: sttRes.elapsedMs || 0,
        voiceprint: vpCheck,
        ackText,
        ackAudioUrl: ackTts && ackTts.ok ? ackTts.audioUrl : "",
        instant: Boolean(sendResult?.instant),
        taskStarted: !sendResult?.instant,
        bridge: resolvedBridge
      });
      return true;
    }

    if (req.method === "POST" && pathname === "/api/console/voice/command") {
      if (!voiceRuntime || !voiceRuntime.isAvailable()) {
        sendJson(res, 503, { ok: false, error: "voice_runtime_not_installed" });
        return true;
      }
      const ct = String(req.headers["content-type"] || "").toLowerCase();
      let audioBuf;
      let sid = safeSessionId(url.searchParams.get("sessionId") || "main");
      let ext = ".wav";
      if (ct.includes("application/json")) {
        const body = await readJsonBody(req);
        if (body.sessionId) sid = safeSessionId(body.sessionId);
        if (body.ext) ext = String(body.ext);
        audioBuf = Buffer.from(String(body.audioBase64 || ""), "base64");
      } else {
        audioBuf = await readRawBody(req, 15 * 1024 * 1024);
        if (ct.includes("mp4") || ct.includes("m4a")) ext = ".m4a";
        else if (ct.includes("mpeg") || ct.includes("mp3")) ext = ".mp3";
        else if (ct.includes("ogg")) ext = ".ogg";
      }

      const source = String(url.searchParams.get("source") || "").toLowerCase();
      const isFollowUp = url.searchParams.get("followUp") === "1";
      const prefixText = String(url.searchParams.get("prefix") || "").trim();
      const skipVoiceprint = source === "hold";
      const vpEnabled = !skipVoiceprint && Boolean(voiceRuntime.getVoiceprintStatus().enabled);
      const sttRes = await voiceRuntime.transcribeAudioBuffer(audioBuf, ext, { withEmbedding: vpEnabled });
      if (!sttRes || !sttRes.ok) {
        sendJson(res, 500, { ok: false, error: sttRes?.error || "stt_failed", bridge: resolvedBridge });
        return true;
      }
      const sttText = String(sttRes.text || "").trim();
      let text = sttText;
      if (prefixText) {
        if (!sttText) {
          text = prefixText;
        } else if (sttText.startsWith(prefixText)) {
          text = sttText;
        } else {
          text = `${prefixText}${sttText}`;
        }
      }
      if (!text) {
        sendJson(res, 200, { ok: true, empty: true, text: "", sttMs: sttRes.elapsedMs || 0, bridge: resolvedBridge });
        return true;
      }

      // 若录到的内容明显是在喊另一台手机的助手（如「小白小白」），直接忽略避免两台手机串话
      if (!skipVoiceprint && isOtherAssistantAddress(text, resolvedBridge.wakeWord)) {
        console.log(`[VoiceCommand] ignored other assistant address: ${JSON.stringify(text)}`);
        sendJson(res, 200, { ok: true, empty: true, ignoredOtherAssistant: true, text, sttMs: sttRes.elapsedMs || 0, bridge: resolvedBridge });
        return true;
      }

      // 模式 A 指令级声纹锁：免提唤醒走声纹校验，手机屏幕按住输入栏（source=hold）或已校验过的纯前缀续听无新语音时放行
      const skipVpBecauseVerifiedPrefixOnly = Boolean(prefixText && !sttText);
      const vpCheck = (skipVoiceprint || skipVpBecauseVerifiedPrefixOnly)
        ? { checked: false, allowed: true, score: 1, threshold: 0 }
        : voiceRuntime.verifyEmbedding(sttRes.embedding, { text, durationSec: sttRes.durationSec || 0 });
      if (vpCheck.checked) {
        console.log(`[VoiceVerify] command followUp=${isFollowUp} allowed=${vpCheck.allowed} score=${vpCheck.score} maxSim=${vpCheck.maxSampleSim || 0} threshold=${vpCheck.threshold} dur=${sttRes.durationSec || 0}s embedMs=${sttRes.embedMs || 0} text=${JSON.stringify(text)}`);
      }
      if (!vpCheck.allowed) {
        if (isFollowUp) {
          // 追问连麦期间如果录到环境杂音/电视声，静默退回待机，不突然大声播报拒绝提示
          sendJson(res, 200, {
            ok: true,
            empty: true,
            rejected: true,
            silentReject: true,
            reason: "voiceprint_mismatch",
            voiceprint: vpCheck,
            text,
            sttMs: sttRes.elapsedMs || 0,
            bridge: resolvedBridge
          });
          return true;
        }
        const rejectText = "抱歉，未识别为主人声音。";
        const rejectTts = await voiceRuntime.synthesizeSpeech(rejectText, { format: false }).catch(() => ({ ok: false }));
        sendJson(res, 200, {
          ok: true,
          empty: false,
          rejected: true,
          reason: "voiceprint_mismatch",
          voiceprint: vpCheck,
          text,
          sttMs: sttRes.elapsedMs || 0,
          ackText: rejectText,
          ackAudioUrl: rejectTts && rejectTts.ok ? rejectTts.audioUrl : "",
          taskStarted: false,
          bridge: resolvedBridge
        });
        return true;
      }

      const interruptCmd = parseInterruptCommand(text);
      const screenCmd = parseInstantPhoneScreenCommand(text);
      const isResume = /^(?:继续|恢复|\/resume)[!！。.\s]*$/i.test(text);
      const ackText = buildInstantAck(text, {
        isStop: Boolean(interruptCmd && !interruptCmd.nextText && interruptCmd.mode !== "pause"),
        isPause: Boolean(interruptCmd && !interruptCmd.nextText && interruptCmd.mode === "pause"),
        isResume,
        isScreen: screenCmd ? screenCmd.type : ""
      });

      // 并行：一边立刻派发任务让 AI 开干，一边合成即时语音确认
      const [sendResult, ackTts] = await Promise.all([
        handleSend({ sessionId: sid, text, voiceReply: true }),
        voiceRuntime.synthesizeSpeech(ackText, { format: false }).catch(() => ({ ok: false }))
      ]);

      sendJson(res, 200, {
        ok: true,
        empty: false,
        text,
        sttMs: sttRes.elapsedMs || 0,
        voiceprint: vpCheck,
        ackText,
        ackAudioUrl: ackTts && ackTts.ok ? ackTts.audioUrl : "",
        instant: Boolean(sendResult?.instant),
        taskStarted: !sendResult?.instant,
        bridge: resolvedBridge,
        state: sendResult?.state || buildStateSnapshot(sid)
      });
      return true;
    }

    sendJson(res, 404, { error: "console route not found" });
    return true;
  }

  function notifyExternalStateChange() {
    const sid = liveProgress.sessionId || "main";
    broadcastState(sid);
    if (!paused && !runningConsole && !getActiveTaskStatus().active) {
      const nextSid = findNextQueuedSession(sid);
      if (nextSid) scheduleDrain(nextSid, 20);
    }
  }

  return {
    handleRoute,
    handleSend,
    handlePause,
    handleResume,
    handleStop,
    getInitialState: async (sessionId = "main") => {
      await ensureInit();
      const sid = safeSessionId(sessionId);
      return {
        ...buildStateSnapshot(sid),
        messages: await loadMessages(sid)
      };
    },
    notifyExternalStateChange,
    buildStateSnapshot
  };
}

module.exports = { createConsoleHub };
