const { spawn, execFile } = require("node:child_process");
const { createInterface } = require("node:readline");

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

function killProcessTree(child, forceAfterMs = 300) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const send = (sig) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (child.pid && process.platform !== "win32") {
      try {
        process.kill(-child.pid, sig);
        return;
      } catch {}
    }
    try { child.kill(sig); } catch {}
  };
  send("SIGTERM");
  if (forceAfterMs > 0) {
    const timer = setTimeout(() => send("SIGKILL"), forceAfterMs);
    timer.unref();
    return timer;
  }
  send("SIGKILL");
  return null;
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

function runGeminiPrompt(prompt, { bin, cwd, timeoutMs = 600000, httpsProxy, model, signal, onProgress }) {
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
      forceKillTimer = killProcessTree(child, 300);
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
      if (forceKillTimer) clearTimeout(forceKillTimer);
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

module.exports = { runGeminiPrompt, parseGeminiUsageOutput, fetchGeminiQuota };
