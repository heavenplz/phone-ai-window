const LEGACY_FAILURE = /^(?:Codex 执行失败：|Claude Code 执行失败：|本机桥接服务出错：)/;

function trimHistoryForPrompt(items, contextChars = 8000) {
  const budget = Number.isFinite(contextChars) ? Math.max(0, Math.floor(contextChars)) : 8000;
  const result = [];
  let used = 0;
  for (const item of [...items].reverse()) {
    if (!item || !["user", "assistant"].includes(item.role)) continue;
    const text = String(item.text || "");
    if (item.role === "assistant" && (item.ok === false || LEGACY_FAILURE.test(text.trimStart()))) continue;
    const imageCost = Array.isArray(item.images) && item.images.length ? "\n[包含图片]".length : 0;
    const available = Math.min(4000, budget - used - imageCost - 32);
    if (available <= 0) break;
    const suffix = "…[历史内容已截断]";
    const clipped = text.length <= available ? text
      : available >= suffix.length ? text.slice(0, available - suffix.length) + suffix
      : text.slice(0, available);
    result.push({ ...item, text: clipped });
    used += clipped.length + imageCost + 32;
  }
  return result.reverse();
}

function codexExecutionResult(result, finalOutput = "") {
  const events = [];
  for (const line of String(result.stdout || "").split(/\r?\n/)) {
    try { events.push(JSON.parse(line)); } catch {}
  }
  const messages = events.filter((e) => e?.type === "item.completed" && e.item?.type === "agent_message")
    .map((e) => String(e.item.text || "").trim()).filter(Boolean);
  const output = String(finalOutput || "").trim() || messages.join("\n\n");
  const failures = events.filter((e) => e?.type === "turn.failed");
  if (result.code === 0 && !result.timedOut && failures.length === 0 && output) return { ok: true, output };
  if (result.timedOut) return { ok: false, output: "Codex 执行超时，已取消。" };
  const failedTurn = failures.map((e) => e.error?.message).filter(Boolean).pop();
  const eventError = events.filter((e) => e?.type === "error").map((e) => e.message).filter(Boolean).pop();
  const stderrError = String(result.stderr || "").split(/\r?\n/).filter((line) => /^Error:\s*\S/.test(line)).pop();
  const reason = String(failedTurn || eventError || stderrError || "").trim();
  return {
    ok: false,
    output: reason ? reason.slice(0, 1600)
      : result.code === 0 ? "Codex 未返回最终答复，请查看本机诊断日志。"
      : `Codex 进程异常退出（退出码 ${result.code ?? "unknown"}），请查看本机诊断日志。`
  };
}

module.exports = { trimHistoryForPrompt, codexExecutionResult };
