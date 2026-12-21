const { spawn, execFile } = require("node:child_process");
const { createInterface } = require("node:readline");
const { killProcessTree } = require("./process-tree");

const DEFAULT_GEMINI_TIER_MODELS = Object.freeze({
  low: "gemini-helium-high",
  mid: "gemini-4-neon-high",
  high: "gemini-4-carbon-high"
});

const EFFORT_LABELS = {
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "最高"
};

function formatGeminiModelLabel(model) {
  const raw = String(model || "").trim();
  if (!raw) return "默认";
  const lower = raw.toLowerCase();
  if (lower === "gemini-pro-orchestrator-neon" || lower === "orchestrator (neon)") return "协同(Neon)";
  if (lower === "gemini-pro-orchestrator" || lower === "orchestrator (carbon)") return "协同(Carbon)";
  const geminiMatch = lower.match(/^gemini-(?:4-)?(helium|neon|carbon|hydrogen|argon)-(low|medium|high|xhigh|max)$/);
  if (geminiMatch) {
    const family = geminiMatch[1][0].toUpperCase() + geminiMatch[1].slice(1);
    return `${family} ${EFFORT_LABELS[geminiMatch[2]] || geminiMatch[2]}`;
  }
  const claudeMatch = lower.match(/^claude-(opus|sonnet)-([\d-]+)-(low|medium|high|xhigh|max)$/);
  if (claudeMatch) {
    const family = claudeMatch[1][0].toUpperCase() + claudeMatch[1].slice(1);
    return `${family} ${EFFORT_LABELS[claudeMatch[3]] || claudeMatch[3]}`;
  }
  return raw;
}

const SHORT_CONTINUATION_RE = /^(?:[1-4a-dA-D]|好|好的|行|可以|继续|继续吧|开始|执行|就这个|就它|改吧|弄吧|办吧|同意|确认|按这个来|就按这个|没问题|嗯|对|是的|要|帮我改|帮我办|改方案\s*[a-dA-D1-4]|方案\s*[a-dA-D1-4]|选\s*[a-dA-D1-4])[。！!.，,吗?？\s]*$/;
const EXPLICIT_HIGH_RE = /(?:^|[，,。！!\s])(?:请|先|直接|给我|帮我)?(?:用|切到?|换成?|上)\s*(?:高档|最高档|最强(?:模型)?|carbon\b|碳|neon\s*xhigh\b|极高档?)/i;
const EXPLICIT_MID_RE = /(?:^|[，,。！!\s])(?:请|先|直接|给我|帮我)?(?:用|切到?|换成?|上)\s*(?:中档|neon\b|氖|协同|orchestrator\b)/i;
const EXPLICIT_LOW_RE = /(?:^|[，,。！!\s])(?:请|先|直接|给我|帮我)?(?:用|切到?|换成?|上)\s*(?:低档|helium\b|氦|极速(?:模式)?|快速模式)/i;

const HIGH_COMPLEXITY_RE = /(?:深度(?:分析|调研|复盘|拆解|研究|思考)|深入(?:分析|排查|拆解|研究)|彻底(?:重构|排查|解决|根治)|底层(?:逻辑|框架|原理|架构)|根因|根本原因|死磕|架构设计|系统重构|大重构|跨模块重构|安全审计|代码审查|code\s*review|并发|竞态|死锁|内存泄漏|性能瓶颈|算法推导|估值模型|期权策略|资产配置|长期规划|人生规划|商业模式|战略规划|深度研报|从零搭建|完整架构)/i;
const HIGH_DEBUG_RE = /(?:traceback|stack\s*trace|assertionerror|segfault|unhandled|exception|errno|退出码\s*\d+)/i;
const HIGH_LONG_SIGNAL_RE = /(?:重构|架构|排查|报错|异常|崩溃|分析|对比|方案|设计|规划|策略|代码|实现|为什么|系统)/i;

const MID_PLAN_COMPARE_RE = /(?:对比|比较一下?|排个?序|排名|性价比|哪个好|哪家好|哪个便宜|最便宜|好评|口碑|比价|测评|推荐(?:一下|几个|几款)?|方案|规划|行程|攻略|交叉查|全网调研|调研|核验|核实|算一下|算总账|机票|航班|酒店|租车|续租|退票|转机|拆单|排期)/i;
const MID_CONTENT_RE = /(?:写一篇|二创|改写|文案|脚本|口播|总结一下?|提炼|翻译|生成.*图|画一张|做一张图|生图|精读|文章)/i;
const MID_TECH_RE = /(?:改代码|写代码|修\s*bug|修复|开发|实现|升级|重构|配置|脚本|自动化|智能调度|路由|接口|部署|定时任务|技能|skill|单测|测试|排查|诊断|为什么|怎么回事|原因是什么|报错|打不开|连不上|没反应|无响应|怎么解决|怎么恢复|能不能.*调度)/i;
const MID_MULTI_OP_RE = /(?:上架|下架|打码|改价|转发.*信息|转发.*股票|多开.*上架|批量修改)/i;

function classifyGeminiTaskTier({ text = "", images = [], history = [], previousTier = "" } = {}) {
  const trimmed = String(text || "").trim();
  const hasImages = Array.isArray(images) && images.length > 0;
  const prev = String(previousTier || "").trim().toLowerCase();

  if (EXPLICIT_HIGH_RE.test(trimmed)) return { tier: "high", reason: "手动指定高档" };
  if (EXPLICIT_MID_RE.test(trimmed)) return { tier: "mid", reason: "手动指定中档" };
  if (EXPLICIT_LOW_RE.test(trimmed)) return { tier: "low", reason: "手动指定低档" };

  if (!hasImages && trimmed && SHORT_CONTINUATION_RE.test(trimmed)) {
    if (prev === "high" || prev === "mid") {
      return { tier: prev, reason: "承接上轮" };
    }
    if (Array.isArray(history) && history.length > 0) {
      for (let i = history.length - 1; i >= 0; i -= 1) {
        if (history[i]?.role === "assistant" && history[i]?.text) {
          if (/(?:方案\s*[aAbB12]|改代码|重构|架构|升级|拆单|下单|订票|排查)/i.test(history[i].text)) {
            return { tier: "mid", reason: "承接方案" };
          }
          break;
        }
      }
    }
  }

  if (HIGH_COMPLEXITY_RE.test(trimmed)) {
    return { tier: "high", reason: "深度推理" };
  }
  if (trimmed.length >= 60 && HIGH_DEBUG_RE.test(trimmed)) {
    return { tier: "high", reason: "疑难排错" };
  }
  if (trimmed.length >= 220 && HIGH_LONG_SIGNAL_RE.test(trimmed)) {
    return { tier: "high", reason: "复杂长任务" };
  }

  if (hasImages) {
    return { tier: "mid", reason: "图文分析" };
  }
  if (MID_TECH_RE.test(trimmed)) {
    return { tier: "mid", reason: "技术处理" };
  }
  if (MID_PLAN_COMPARE_RE.test(trimmed)) {
    return { tier: "mid", reason: "对比规划" };
  }
  if (MID_CONTENT_RE.test(trimmed)) {
    return { tier: "mid", reason: "内容创作" };
  }
  if (MID_MULTI_OP_RE.test(trimmed)) {
    return { tier: "mid", reason: "多步操作" };
  }
  if (trimmed.length >= 75) {
    return { tier: "mid", reason: "长指令处理" };
  }

  return { tier: "low", reason: "轻量快反" };
}

function resolveGeminiRouting({
  tier = "auto",
  text = "",
  images = [],
  history = [],
  previousTier = "",
  tierModels = DEFAULT_GEMINI_TIER_MODELS,
  fallbackModel = DEFAULT_GEMINI_TIER_MODELS.low
} = {}) {
  const models = {
    low: tierModels?.low || fallbackModel || DEFAULT_GEMINI_TIER_MODELS.low,
    mid: tierModels?.mid || DEFAULT_GEMINI_TIER_MODELS.mid,
    high: tierModels?.high || DEFAULT_GEMINI_TIER_MODELS.high
  };
  const requested = String(tier || "auto").trim().toLowerCase();
  if (requested === "low" || requested === "mid" || requested === "high") {
    const model = models[requested] || fallbackModel;
    return {
      requestedTier: requested,
      resolvedTier: requested,
      model,
      modelLabel: formatGeminiModelLabel(model),
      isAuto: false,
      reason: "手动指定"
    };
  }
  const decision = classifyGeminiTaskTier({ text, images, history, previousTier });
  const resolvedTier = decision.tier;
  const model = models[resolvedTier] || fallbackModel;
  return {
    requestedTier: "auto",
    resolvedTier,
    model,
    modelLabel: formatGeminiModelLabel(model),
    isAuto: true,
    reason: decision.reason
  };
}

function geminiEnvironment(httpsProxy) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(HOME|USER|LOGNAME|PATH|SHELL|TMPDIR|TMP|TEMP|LANG|LC_\w+|XDG_(CONFIG|DATA|STATE|CACHE|RUNTIME)_(HOME|DIR)|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR)$/i.test(key)) {
      env[key] = value;
    }
  }
  if (httpsProxy) env.https_proxy = env.HTTPS_PROXY = httpsProxy;
  return env;
}

function failure(reason, code) {
  if (/flag provided but not defined|unknown (?:flag|option|--(?:input|output)-format)|unrecognized option/i.test(reason)) {
    return "当前 Gemini CLI 版本不支持后台调用参数，请检查 Antigravity CLI 的版本。";
  }
  if (/(?:^|[\s:])timed?[\s_]*out\b|deadline exceeded/i.test(reason)) return "Gemini CLI 执行超时，已取消。";
  if (/resource.?exhausted|quota|rate.?limit|too many requests|\b429\b/i.test(reason)) return "Gemini CLI 额度已用完或请求过于频繁。";
  if (/unauthenticated|not (?:signed in|logged in|authenticated)|invalid_grant|authentication required|\b401\b/i.test(reason)) {
    return "Gemini CLI 需要重新登录，请在这台 Mac 的终端运行 agy。";
  }
  if (/permission|approval/i.test(reason)) return "Gemini CLI 未获得执行此操作所需的权限。";
  if (/connection refused|network is unreachable|no such host|proxyconnect|unavailable/i.test(reason)) {
    return "Gemini CLI 暂时无法连接服务。";
  }
  return code ? `Gemini CLI 执行失败（退出码 ${code}）。` : "Gemini CLI 未返回完整答复。";
}

function normalizeTimeoutMs(timeoutMs, fallbackMs = 600000) {
  if (timeoutMs === 0) return 0;
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) return Math.ceil(timeoutMs);
  return fallbackMs;
}

function summarizeGeminiEvent(item) {
  if (!item || typeof item !== "object") return null;
  if (item.event === "init") {
    return { kind: "status", stepType: "init", state: "DONE", summary: "Gemini 会话已建立" };
  }
  if (item.event === "step_update" && item.step_update && typeof item.step_update === "object") {
    const u = item.step_update;
    const stepType = String(u.step_type || u.type || "").trim();
    const state = String(u.state || "").trim();
    const textDelta = typeof u.text_delta === "string" ? u.text_delta : "";
    const thinkingDelta = typeof u.thinking_delta === "string" ? u.thinking_delta : "";
    const toolName = String(u.tool_name || u.tool || u.name || "").trim();
    const summaryText = String(u.summary || u.tool_summary || u.command || u.path || u.text || "").trim();

    if (textDelta) {
      return {
        kind: "delta",
        stepType: stepType || "agent_response",
        state,
        textDelta,
        summary: "正在生成回复…"
      };
    }
    if (thinkingDelta || stepType === "thinking" || stepType === "reasoning") {
      return {
        kind: "thinking",
        stepType: stepType || "thinking",
        state,
        summary: "正在思考规划…"
      };
    }
    if (stepType === "user_input") {
      return { kind: "status", stepType, state, summary: "已收到指令，开始分析…" };
    }
    if (toolName || (stepType && stepType !== "agent_response")) {
      const label = toolName || stepType;
      const detail = summaryText ? `：${summaryText.replace(/\s+/g, " ").slice(0, 80)}` : "";
      const stateTag = state === "DONE" ? "完成" : "执行中";
      return {
        kind: "tool",
        stepType: label,
        state,
        summary: `${label} (${stateTag})${detail}`
      };
    }
  }
  return null;
}

function runGeminiPrompt(prompt, { bin, cwd, timeoutMs = 600000, httpsProxy, model, effort, signal, onProgress }) {
  const limit = normalizeTimeoutMs(timeoutMs, 600000);
  if (signal?.aborted) {
    const abortReason = String(signal.reason || "用户主动停止");
    return Promise.resolve({ ok: false, aborted: true, abortReason, output: abortReason });
  }
  const args = [
    "--disable-slash-commands", "--input-format", "stream-json", "--output-format", "stream-json",
    "--print-timeout", limit > 0 ? `${limit}ms` : "0s"
  ];
  if (model) args.push("--model", model);
  if (effort) args.push("--effort", effort);

  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      cwd, env: geminiEnvironment(httpsProxy), stdio: ["pipe", "pipe", "pipe"], detached: true
    });
    let result;
    let timedOut = false;
    let aborted = false;
    let abortReason = "";
    let spawnError;
    let stderr = "";
    let forceKillTimer = null;
    const timer = limit > 0
      ? setTimeout(() => {
          timedOut = true;
          forceKillTimer = killProcessTree(child, 0);
        }, limit)
      : null;

    const onAbort = () => {
      if (aborted) return;
      aborted = true;
      abortReason = String(signal?.reason || "用户主动停止");
      forceKillTimer = killProcessTree(child, 150);
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => {
      try {
        const item = JSON.parse(line);
        if (item?.event === "result") result = item.result;
        if (typeof onProgress === "function") {
          const progress = summarizeGeminiEvent(item);
          if (progress) {
            try { onProgress(progress); } catch {}
          }
        }
      } catch { /* Ignore CLI banners and diagnostics outside the result event. */ }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { if (stderr.length < 4096) stderr += chunk.slice(0, 4096 - stderr.length); });
    child.on("error", (error) => { spawnError = error; });
    child.stdin.on("error", (error) => { if (error.code !== "EPIPE") spawnError = error; });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      if (forceKillTimer && !aborted && !timedOut) clearTimeout(forceKillTimer);
      if (signal) signal.removeEventListener("abort", onAbort);
      if (aborted) {
        resolve({ ok: false, aborted: true, abortReason, output: abortReason });
        return;
      }
      const output = typeof result?.response === "string" ? result.response.trim() : "";
      if (!timedOut && !spawnError && code === 0 && result?.status === "SUCCESS" && output) {
        resolve({ ok: true, output });
        return;
      }
      const reason = timedOut ? "timeout" : `${result?.status || ""} ${result?.error || ""} ${stderr}`;
      resolve({ ok: false, output: spawnError?.code === "ENOENT"
        ? "无法启动 Gemini CLI，请检查 agy 和工作目录的路径。" : failure(reason, code) });
    });
    child.stdin.end(JSON.stringify({ event: "user", message: { content: prompt } }) + "\n");
  });
}

function parseGeminiUsageOutput(stdout) {
  const items = [];
  let fiveHourRemaining = null;
  let fiveHourResetAt = "";
  let weeklyRemaining = null;
  let weeklyResetAt = "";

  for (const rawLine of String(stdout || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cols = line.split(/\t+/).map((s) => s.trim()).filter(Boolean);
    if (cols.length < 3) continue;
    const group = cols[0];
    const metric = cols[1];
    const pctMatch = cols[2].match(/(\d+(?:\.\d+)?)\s*%/);
    if (!pctMatch) continue;
    const remaining = Math.round(Number(pctMatch[1]));
    const resetAt = cols[3] && !cols[3].startsWith("1970-01-01") ? cols[3] : "";
    items.push({ group, metric, remaining, resetAt });

    if (/gemini/i.test(group)) {
      if (/five\s*hour|5\s*h/i.test(metric)) {
        fiveHourRemaining = remaining;
        fiveHourResetAt = resetAt;
      } else if (/weekly|week/i.test(metric)) {
        weeklyRemaining = remaining;
        weeklyResetAt = resetAt;
      }
    }
  }

  return {
    ok: fiveHourRemaining !== null || weeklyRemaining !== null || items.length > 0,
    fiveHourRemaining,
    fiveHourResetAt,
    weeklyRemaining,
    weeklyResetAt,
    items
  };
}

function fetchGeminiQuota({ bin, cwd, httpsProxy, timeoutMs = 15000 } = {}) {
  return new Promise((resolve) => {
    execFile(
      bin,
      ["-p", "/usage", "--print-timeout", `${Math.max(5, Math.ceil(timeoutMs / 1000))}s`],
      { cwd, env: geminiEnvironment(httpsProxy), timeout: timeoutMs },
      (error, stdout, stderr) => {
        const parsed = parseGeminiUsageOutput(stdout);
        if (parsed.ok) {
          resolve({ ...parsed, fetchedAt: new Date().toISOString(), error: "" });
          return;
        }
        resolve({
          ok: false,
          fiveHourRemaining: null,
          fiveHourResetAt: "",
          weeklyRemaining: null,
          weeklyResetAt: "",
          items: [],
          fetchedAt: new Date().toISOString(),
          error: (error?.message || String(stderr || "").trim() || "无法读取 Gemini 用量").slice(0, 160)
        });
      }
    );
  });
}

function createGeminiWorkerPool({
  bin,
  cwd,
  httpsProxy = "",
  model = "",
  prewarmModels = [],
  effort = "",
  idleTtlMs = 15 * 60 * 1000,
  maxTurnsPerWorker = 25,
  prewarmStandby = true
} = {}) {
  const sessionWorkers = new Map();
  const standbyByModel = new Map();
  const pendingPrewarmModels = new Set();
  let prewarmTimer = null;
  let disposed = false;

  const configuredPrewarmModels = Array.from(
    new Set(
      (Array.isArray(prewarmModels) && prewarmModels.length > 0 ? prewarmModels : [model])
        .map((m) => String(m || ""))
    )
  );

  function buildArgs(workerModel = model) {
    const args = [
      "--disable-slash-commands",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--print-timeout", "0s"
    ];
    if (workerModel) args.push("--model", workerModel);
    if (effort) args.push("--effort", effort);
    return args;
  }

  function hasActiveSessionWithModel(targetModel) {
    for (const w of sessionWorkers.values()) {
      if (w && !w.dead && w.model === targetModel) return true;
    }
    return false;
  }

  function destroyWorker(worker, forceAfterMs = 200) {
    if (!worker) return;
    worker.dead = true;
    if (worker.idleTimer) {
      clearTimeout(worker.idleTimer);
      worker.idleTimer = null;
    }
    if (standbyByModel.get(worker.model) === worker) {
      standbyByModel.delete(worker.model);
    }
    if (worker.sessionKey && sessionWorkers.get(worker.sessionKey) === worker) {
      sessionWorkers.delete(worker.sessionKey);
    }
    try { worker.lines?.close(); } catch {}
    try { worker.child?.stdin?.end(); } catch {}
    killProcessTree(worker.child, forceAfterMs);
  }

  function resetIdleTimer(worker) {
    if (worker.idleTimer) clearTimeout(worker.idleTimer);
    if (!idleTtlMs || idleTtlMs <= 0 || worker.dead) return;
    worker.idleTimer = setTimeout(() => {
      if (!worker.busy && !worker.dead) {
        destroyWorker(worker, 200);
      }
    }, idleTtlMs);
    worker.idleTimer.unref();
  }

  function spawnWorker(workerModel = model) {
    const child = spawn(bin, buildArgs(workerModel), {
      cwd,
      env: geminiEnvironment(httpsProxy),
      stdio: ["pipe", "pipe", "pipe"],
      detached: true
    });
    const worker = {
      child,
      lines: null,
      sessionKey: "",
      model: workerModel || "",
      dead: false,
      busy: false,
      turnCount: 0,
      idleTimer: null,
      pendingTurn: null,
      stderr: "",
      spawnError: null
    };
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    worker.lines = lines;

    lines.on("line", (line) => {
      try {
        const item = JSON.parse(line);
        const turn = worker.pendingTurn;
        if (!turn) return;
        turn.gotEvent = true;
        if (typeof turn.onProgress === "function") {
          const progress = summarizeGeminiEvent(item);
          if (progress) {
            try { turn.onProgress(progress); } catch {}
          }
        }
        if (item?.event === "result") {
          turn.onResult(item.result);
        }
      } catch { /* Ignore CLI banners outside JSON frames. */ }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      if (worker.stderr.length < 4096) {
        worker.stderr += chunk.slice(0, 4096 - worker.stderr.length);
      }
    });

    child.on("error", (error) => {
      worker.spawnError = error;
    });

    child.stdin.on("error", (error) => {
      if (error.code !== "EPIPE") worker.spawnError = error;
      if (worker.pendingTurn) {
        worker.pendingTurn.onEarlyClose(null, error);
      }
    });

    child.on("close", (code) => {
      worker.dead = true;
      if (worker.idleTimer) {
        clearTimeout(worker.idleTimer);
        worker.idleTimer = null;
      }
      if (standbyByModel.get(worker.model) === worker) {
        standbyByModel.delete(worker.model);
      }
      if (worker.sessionKey && sessionWorkers.get(worker.sessionKey) === worker) {
        sessionWorkers.delete(worker.sessionKey);
      }
      if (worker.pendingTurn) {
        worker.pendingTurn.onEarlyClose(code, null);
      }
    });

    resetIdleTimer(worker);
    return worker;
  }

  function schedulePrewarm(delayMs = 1200, targetModels = null) {
    if (!prewarmStandby || disposed) return;
    const list = targetModels
      ? (Array.isArray(targetModels) ? targetModels : [targetModels])
      : configuredPrewarmModels;
    for (const m of list) {
      pendingPrewarmModels.add(String(m || ""));
    }
    if (prewarmTimer) clearTimeout(prewarmTimer);
    prewarmTimer = setTimeout(() => {
      prewarmTimer = null;
      const batch = Array.from(pendingPrewarmModels);
      pendingPrewarmModels.clear();
      prewarm(batch);
    }, Math.max(0, delayMs));
    prewarmTimer.unref();
  }

  function prewarm(targetModels = null) {
    if (!prewarmStandby || disposed) return false;
    const list = targetModels
      ? (Array.isArray(targetModels) ? targetModels : [targetModels]).map((m) => String(m || ""))
      : configuredPrewarmModels;
    let warmedAny = false;
    for (const m of list) {
      const existing = standbyByModel.get(m);
      if (existing && !existing.dead) {
        warmedAny = true;
        continue;
      }
      if (hasActiveSessionWithModel(m)) {
        continue;
      }
      try {
        standbyByModel.set(m, spawnWorker(m));
        warmedAny = true;
      } catch {
        // Ignore transient spawn failure on prewarm
      }
    }
    return warmedAny;
  }

  function executeOnWorker(worker, promptText, { timeoutMs, signal, onProgress, reusedSession, reusedStandby }) {
    const limit = normalizeTimeoutMs(timeoutMs, 600000);
    return new Promise((resolve) => {
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let abortReason = "";

      if (worker.idleTimer) {
        clearTimeout(worker.idleTimer);
        worker.idleTimer = null;
      }
      worker.busy = true;
      worker.stderr = "";

      const cleanupTurn = () => {
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
        if (worker.pendingTurn === turn) worker.pendingTurn = null;
        worker.busy = false;
      };

      const finish = (payload) => {
        if (settled) return;
        settled = true;
        cleanupTurn();
        resolve(payload);
      };

      const timer = limit > 0
        ? setTimeout(() => {
            timedOut = true;
            destroyWorker(worker, 0);
            finish({ ok: false, output: failure("timeout", null) });
          }, limit)
        : null;
      if (timer) timer.unref();

      const onAbort = () => {
        if (aborted || settled) return;
        aborted = true;
        abortReason = String(signal?.reason || "用户主动停止");
        destroyWorker(worker, 150);
        schedulePrewarm(1200);
        finish({ ok: false, aborted: true, abortReason, output: abortReason });
      };
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      const turn = {
        gotEvent: false,
        onProgress,
        onResult: (result) => {
          const output = typeof result?.response === "string" ? result.response.trim() : "";
          if (!timedOut && !aborted && result?.status === "SUCCESS" && output) {
            worker.turnCount += 1;
            resetIdleTimer(worker);
            finish({ ok: true, output, reusedSession, reusedStandby, turnCount: worker.turnCount });
            return;
          }
          const reason = `${result?.status || ""} ${result?.error || ""} ${worker.stderr}`;
          destroyWorker(worker, 200);
          finish({ ok: false, output: failure(reason, null), canRetryFresh: !turn.gotEvent && (reusedSession || reusedStandby) });
        },
        onEarlyClose: (code, pipeErr) => {
          if (aborted) {
            finish({ ok: false, aborted: true, abortReason, output: abortReason });
            return;
          }
          if (timedOut) {
            finish({ ok: false, output: failure("timeout", code) });
            return;
          }
          const canRetryFresh = !turn.gotEvent && (reusedSession || reusedStandby) && worker.spawnError?.code !== "ENOENT";
          if (worker.spawnError?.code === "ENOENT") {
            finish({ ok: false, output: "无法启动 Gemini CLI，请检查 agy 和工作目录的路径。" });
            return;
          }
          const reason = `${pipeErr?.message || ""} ${worker.stderr}`;
          finish({ ok: false, output: failure(reason, code), canRetryFresh });
        }
      };

      worker.pendingTurn = turn;
      try {
        worker.child.stdin.write(JSON.stringify({ event: "user", message: { content: promptText } }) + "\n");
      } catch (err) {
        turn.onEarlyClose(null, err);
      }
    });
  }

  async function runTurn({ sessionKey = "", model: turnModel, prompt, warmPrompt = "", timeoutMs = 600000, signal, onProgress }) {
    if (signal?.aborted) {
      const abortReason = String(signal.reason || "用户主动停止");
      return { ok: false, aborted: true, abortReason, output: abortReason };
    }
    const key = String(sessionKey || "").trim();
    const targetModel = turnModel !== undefined ? String(turnModel || "") : String(model || "");
    let worker = null;
    let reusedSession = false;
    let reusedStandby = false;
    let switchedAwayModel = null;

    if (key && sessionWorkers.has(key)) {
      const existing = sessionWorkers.get(key);
      if (!existing.dead && !existing.busy && existing.model === targetModel && existing.turnCount < maxTurnsPerWorker) {
        worker = existing;
        reusedSession = existing.turnCount > 0;
      } else if (!existing.busy) {
        if (existing.model !== targetModel) {
          switchedAwayModel = existing.model;
        }
        destroyWorker(existing, 200);
      }
    }

    if (!worker) {
      const candidate = standbyByModel.get(targetModel);
      if (candidate && !candidate.dead && !candidate.busy) {
        worker = candidate;
        standbyByModel.delete(targetModel);
        reusedStandby = true;
      }
    }

    if (!worker) {
      worker = spawnWorker(targetModel);
    }

    if (key) {
      worker.sessionKey = key;
      sessionWorkers.set(key, worker);
    }

    if (switchedAwayModel !== null && configuredPrewarmModels.includes(switchedAwayModel)) {
      schedulePrewarm(600, [switchedAwayModel]);
    }

    const promptToSend = reusedSession && warmPrompt ? warmPrompt : prompt;
    const first = await executeOnWorker(worker, promptToSend, {
      timeoutMs,
      signal,
      onProgress,
      reusedSession,
      reusedStandby
    });

    if (!first.ok && first.canRetryFresh && !signal?.aborted) {
      const fresh = spawnWorker(targetModel);
      if (key) {
        fresh.sessionKey = key;
        sessionWorkers.set(key, fresh);
      }
      return executeOnWorker(fresh, prompt, {
        timeoutMs,
        signal,
        onProgress,
        reusedSession: false,
        reusedStandby: false
      });
    }

    return first;
  }

  function resetSession(sessionKey) {
    const key = String(sessionKey || "").trim();
    if (!key) return;
    const w = sessionWorkers.get(key);
    const oldModel = w ? w.model : null;
    if (w) destroyWorker(w, 200);
    if (sessionWorkers.size === 0) {
      schedulePrewarm(800);
    } else if (oldModel !== null && configuredPrewarmModels.includes(oldModel)) {
      schedulePrewarm(800, [oldModel]);
    }
  }

  function disposeAll() {
    disposed = true;
    if (prewarmTimer) {
      clearTimeout(prewarmTimer);
      prewarmTimer = null;
    }
    pendingPrewarmModels.clear();
    for (const w of Array.from(standbyByModel.values())) {
      destroyWorker(w, 150);
    }
    standbyByModel.clear();
    for (const w of Array.from(sessionWorkers.values())) {
      destroyWorker(w, 150);
    }
    sessionWorkers.clear();
  }

  function getStats() {
    const standbyModels = [];
    for (const [m, w] of standbyByModel.entries()) {
      if (w && !w.dead) standbyModels.push(m || "default");
    }
    return {
      hasStandby: standbyModels.length > 0,
      standbyModels,
      prewarmModels: configuredPrewarmModels.map((m) => m || "default"),
      activeSessions: sessionWorkers.size,
      model: model || "default",
      effort: effort || ""
    };
  }

  return { prewarm, runTurn, resetSession, disposeAll, getStats };
}

module.exports = {
  DEFAULT_GEMINI_TIER_MODELS,
  formatGeminiModelLabel,
  classifyGeminiTaskTier,
  resolveGeminiRouting,
  runGeminiPrompt,
  createGeminiWorkerPool,
  parseGeminiUsageOutput,
  fetchGeminiQuota
};
