"use strict";

const crypto = require("crypto");
const fsSync = require("fs");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const readline = require("readline");

function formatForSpeech(rawText, { maxChars = 165 } = {}) {
  let s = String(rawText || "");
  // Remove fenced code blocks
  s = s.replace(/```[\s\S]*?```/g, "，代码细节请看屏幕，");
  // Convert markdown links [label](url) -> label
  s = s.replace(/\[([^\]]+)\]\((?:https?|file):\/\/[^)]+\)/g, "$1");
  // Strip raw URLs and file paths
  s = s.replace(/(?:https?|file):\/\/\S+/g, "");
  s = s.replace(/\/(?:Users|data|tmp|var|opt|etc)\/[^\s，。！？,)]+/g, "");
  // Strip markdown formatting symbols & tables
  s = s.replace(/^\s*\|[-:| ]+\|\s*$/gm, "");
  s = s.replace(/[|`*_#>~]+/g, " ");
  // Convert bullet newlines into natural pauses
  s = s.replace(/\r?\n+/g, "。");
  // Remove excessive emoji/symbols while keeping Chinese/English/digits/basic punctuation
  s = s.replace(/[^\u4e00-\u9fffA-Za-z0-9，。！？、：；,.!?:;%\-+~（）() ]+/g, " ");
  // Collapse repeated punctuation & whitespace
  s = s.replace(/\s+/g, " ");
  s = s.replace(/[。，、：；\s]*([。！？])[。，、：；\s]*/g, "$1");
  s = s.replace(/^[。，、：；\s]+/, "").trim();

  if (!s) {
    return { spokenText: "操作已完成，请看屏幕。", expectFollowUp: false };
  }

  let truncated = false;
  if (s.length > maxChars) {
    const slice = s.slice(0, maxChars);
    const lastEnd = Math.max(slice.lastIndexOf("。"), slice.lastIndexOf("！"), slice.lastIndexOf("？"));
    if (lastEnd >= Math.floor(maxChars * 0.45)) {
      s = slice.slice(0, lastEnd + 1);
    } else {
      const lastComma = slice.lastIndexOf("，");
      s = (lastComma >= Math.floor(maxChars * 0.5) ? slice.slice(0, lastComma) : slice) + "。";
    }
    truncated = true;
  }

  const expectFollowUp = /[？?]\s*$/.test(s);
  if (truncated && !expectFollowUp) {
    s = s.replace(/[。！]$/, "") + "，详细内容看屏幕。";
  }
  return { spokenText: s, expectFollowUp };
}

function parseWakeTranscript(rawText) {
  const txt = String(rawText || "").trim();
  if (!txt) return { matched: false, command: "", raw: "" };

  // 1. 主唤醒词「大白大白」（含首字轻吞音「白大白」及常见轻读近音）
  const dabaiRe = /(?:^|[\s，,。！？!?.嗯啊哦呃])(?:大白大白|大白[，,\s]+大白|白大白|哒白大白|大白哒白|大白大拜|大白大百|大白大伯|打白打白)(?:[，,、。.\s:：!！?？]*)(.*)$/;
  const dm = txt.match(dabaiRe);
  if (dm) {
    return { matched: true, command: String(dm[1] || "").trim(), raw: txt };
  }

  // 2. 开头单喊「大白，帮我...」（后面明确接指令时也顺手支持，避免纯聊「大白菜」误触）
  const singleDabaiRe = /^(?:[嗯啊哦呃，,。.\s]*)大白[，,、\s]+(.{2,})$/;
  const sm = txt.match(singleDabaiRe);
  if (sm && !/^[菜兔鹅熊鲨]/.test(sm[1].trim())) {
    return { matched: true, command: sm[1].trim(), raw: txt };
  }

  return { matched: false, command: "", raw: txt };
}

function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = Number(a[i]) || 0;
    const y = Number(b[i]) || 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

function scoreVoiceprint(embedding, samples) {
  if (!Array.isArray(embedding) || embedding.length === 0 || !Array.isArray(samples) || samples.length === 0) {
    return { score: 0, centroidSim: 0, maxSampleSim: 0 };
  }
  const dim = embedding.length;
  const centroid = new Array(dim).fill(0);
  let valid = 0;
  let maxSampleSim = -1;
  for (const item of samples) {
    const emb = Array.isArray(item) ? item : item?.embedding;
    if (!Array.isArray(emb) || emb.length !== dim) continue;
    valid++;
    for (let i = 0; i < dim; i++) centroid[i] += Number(emb[i]) || 0;
    const sim = cosineSimilarity(embedding, emb);
    if (sim > maxSampleSim) maxSampleSim = sim;
  }
  if (valid === 0) return { score: 0, centroidSim: 0, maxSampleSim: 0 };
  const centroidSim = cosineSimilarity(embedding, centroid);
  const score = Math.max(centroidSim, maxSampleSim * 0.96);
  return {
    score: Math.round(score * 1000) / 1000,
    centroidSim: Math.round(centroidSim * 1000) / 1000,
    maxSampleSim: Math.round(maxSampleSim * 1000) / 1000
  };
}

function buildInstantAck(userText, { isStop = false, isPause = false, isResume = false, isScreen = "" } = {}) {
  if (isStop) return "好的，已经停下来了。";
  if (isPause) return "好的，先暂停一下。";
  if (isResume) return "好的，继续执行。";
  if (isScreen === "blackscreen_on") return "好的，这就开启黑屏。";
  if (isScreen === "blackscreen_off") return "好的，已经亮屏了。";

  const t = String(userText || "");
  if (/闲鱼/.test(t)) return "收到，马上帮你看闲鱼。";
  if (/微信/.test(t)) return "收到，马上帮你处理微信。";
  if (/淘宝|京东|拼多多|美团|外卖|抖音|小红书/.test(t)) return "收到，马上帮你打开看看。";
  if (/截图|截屏|看一下|看看/.test(t)) return "好的，我马上看一下。";
  if (/回复|发消息|发给/.test(t)) return "收到，我这就去帮你处理。";
  return "收到，我这就开始处理。";
}

function createVoiceRuntime({
  bridgeDir = __dirname,
  dataDir = path.join(__dirname, "data"),
  voiceName = process.env.VOICE_TTS_VOICE || "zh-CN-YunxiNeural",
  voiceRate = process.env.VOICE_TTS_RATE || "+6%",
  wakeWord = process.env.VOICE_WAKE_WORD || "大白大白"
} = {}) {
  const venvPython = path.join(bridgeDir, ".voice-venv", "bin", "python");
  const workerScript = path.join(bridgeDir, "scripts", "voice-worker.py");
  const cacheDir = path.join(dataDir, "voice-cache");
  const modelsDir = path.join(dataDir, "voice-models");
  const voiceprintFile = path.join(dataDir, "voiceprint.json");
  const defaultThreshold = Math.max(0.3, Math.min(0.85, Number(process.env.VOICE_PRINT_THRESHOLD || 0.5)));

  let child = null;
  let readyPromise = null;
  let reqSeq = 0;
  const pending = new Map();
  let voiceprintState = loadVoiceprintSync();
  let lastVerify = null;

  function loadVoiceprintSync() {
    try {
      const raw = JSON.parse(fsSync.readFileSync(voiceprintFile, "utf8"));
      return {
        enabled: Boolean(raw.enabled),
        threshold: Math.max(0.3, Math.min(0.85, Number(raw.threshold) || defaultThreshold)),
        samples: Array.isArray(raw.samples) ? raw.samples.filter((s) => Array.isArray(s?.embedding) && s.embedding.length > 0) : []
      };
    } catch {
      return { enabled: false, threshold: defaultThreshold, samples: [] };
    }
  }

  async function saveVoiceprint() {
    await fs.mkdir(dataDir, { recursive: true });
    await fs.writeFile(voiceprintFile, JSON.stringify(voiceprintState, null, 2), { mode: 0o600 });
  }

  function hasSpeakerModel() {
    try {
      if (!fsSync.existsSync(modelsDir)) return false;
      return fsSync.readdirSync(modelsDir).some((f) => /speaker.*\.onnx$/i.test(f));
    } catch {
      return false;
    }
  }

  function getVoiceprintStatus() {
    const modelAvailable = isAvailable() && hasSpeakerModel();
    const count = voiceprintState.samples.length;
    return {
      modelAvailable,
      enabled: Boolean(modelAvailable && voiceprintState.enabled && count > 0),
      rawEnabled: Boolean(voiceprintState.enabled),
      threshold: voiceprintState.threshold,
      sampleCount: count,
      recommendedSamples: 3,
      lastVerify
    };
  }

  function verifyEmbedding(embedding) {
    const st = getVoiceprintStatus();
    if (!st.enabled) {
      return { checked: false, allowed: true, score: 1, threshold: st.threshold };
    }
    if (!Array.isArray(embedding) || embedding.length === 0) {
      // 过短的极短指令（<0.45s，如“停”）无法提稳定声纹：仅拒绝非急停指令，急停放行交给上层处理
      return { checked: true, allowed: false, missingEmbedding: true, score: 0, threshold: st.threshold };
    }
    const { score, centroidSim, maxSampleSim } = scoreVoiceprint(embedding, voiceprintState.samples);
    const allowed = score >= st.threshold;
    lastVerify = { allowed, score, centroidSim, maxSampleSim, threshold: st.threshold, at: new Date().toISOString() };
    return { checked: true, allowed, score, centroidSim, maxSampleSim, threshold: st.threshold };
  }

  async function enrollVoiceprintBuffer(audioBuf, ext = ".wav") {
    if (!Buffer.isBuffer(audioBuf) || audioBuf.length < 1600) {
      return { ok: false, error: "录音太短，请说一句完整的话（约 2–4 秒）", status: getVoiceprintStatus() };
    }
    const safeExt = /^[.a-zA-Z0-9]+$/.test(ext) ? ext : ".wav";
    const tmpPath = path.join(os.tmpdir(), `voice-enroll-${Date.now()}-${crypto.randomBytes(4).toString("hex")}${safeExt}`);
    await fs.writeFile(tmpPath, audioBuf);
    try {
      const res = await callWorker({ op: "embed", audioPath: tmpPath }, 20000);
      if (!res || !res.ok || !Array.isArray(res.embedding)) {
        const reason = res?.error === "audio_too_short"
          ? "录音太短（少于 0.8 秒），请多说几个字"
          : (res?.error || "声纹提取失败");
        return { ok: false, error: reason, status: getVoiceprintStatus() };
      }
      voiceprintState.samples.push({
        id: `vp_${Date.now()}_${crypto.randomBytes(2).toString("hex")}`,
        text: String(res.text || ""),
        durationSec: Number(res.durationSec || 0),
        createdAt: new Date().toISOString(),
        embedding: res.embedding
      });
      if (voiceprintState.samples.length > 10) {
        voiceprintState.samples = voiceprintState.samples.slice(-10);
      }
      // 录满 3 条样本后自动开启声纹锁
      if (voiceprintState.samples.length >= 3) {
        voiceprintState.enabled = true;
      }
      await saveVoiceprint();
      return {
        ok: true,
        text: res.text || "",
        durationSec: res.durationSec || 0,
        embedMs: res.embedMs || 0,
        status: getVoiceprintStatus()
      };
    } finally {
      fs.unlink(tmpPath).catch(() => {});
    }
  }

  async function updateVoiceprintConfig({ enabled, threshold } = {}) {
    if (typeof enabled === "boolean") {
      if (enabled && voiceprintState.samples.length === 0) {
        return { ok: false, error: "尚未录入主人声纹，请先录 3 句声音", status: getVoiceprintStatus() };
      }
      voiceprintState.enabled = enabled;
    }
    if (threshold !== undefined && Number.isFinite(Number(threshold))) {
      voiceprintState.threshold = Math.max(0.3, Math.min(0.85, Number(threshold)));
    }
    await saveVoiceprint();
    return { ok: true, status: getVoiceprintStatus() };
  }

  async function clearVoiceprint() {
    voiceprintState.samples = [];
    voiceprintState.enabled = false;
    lastVerify = null;
    await saveVoiceprint();
    return { ok: true, status: getVoiceprintStatus() };
  }

  function isAvailable() {
    return fsSync.existsSync(venvPython) && fsSync.existsSync(workerScript);
  }

  function cleanupChild(errMsg = "voice_worker_closed") {
    if (child) {
      try {
        child.kill("SIGTERM");
      } catch {}
    }
    child = null;
    readyPromise = null;
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, error: errMsg });
      pending.delete(id);
    }
  }

  function ensureWorker() {
    if (!isAvailable()) {
      return Promise.reject(new Error("voice_runtime_not_installed"));
    }
    if (readyPromise && child && child.exitCode === null) {
      return readyPromise;
    }

    readyPromise = new Promise((resolve, reject) => {
      const proc = spawn(venvPython, [workerScript], {
        cwd: bridgeDir,
        env: {
          ...process.env,
          PYTHONUNBUFFERED: "1",
          VOICE_TTS_VOICE: voiceName,
          VOICE_TTS_RATE: voiceRate
        },
        stdio: ["pipe", "pipe", "pipe"]
      });
      child = proc;

      let settled = false;
      const startTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          cleanupChild("voice_worker_start_timeout");
          reject(new Error("voice_worker_start_timeout"));
        }
      }, 15000);
      startTimer.unref();

      const rl = readline.createInterface({ input: proc.stdout });
      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg;
        try {
          msg = JSON.parse(trimmed);
        } catch {
          return;
        }
        if (!settled && msg.ready) {
          settled = true;
          clearTimeout(startTimer);
          resolve(proc);
          return;
        }
        const entry = pending.get(msg.id);
        if (entry) {
          clearTimeout(entry.timer);
          pending.delete(msg.id);
          entry.resolve(msg);
        }
      });

      proc.on("error", (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(startTimer);
          reject(err);
        }
        cleanupChild(err.message || "voice_worker_error");
      });

      proc.on("exit", (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(startTimer);
          reject(new Error(`voice_worker_exited_${code}`));
        }
        cleanupChild(`voice_worker_exited_${code}`);
      });
    });

    return readyPromise;
  }

  async function callWorker(payload, timeoutMs = 20000) {
    const proc = await ensureWorker();
    const id = ++reqSeq;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve({ ok: false, error: "voice_worker_timeout" });
      }, timeoutMs);
      timer.unref();
      pending.set(id, { resolve, timer });
      try {
        proc.stdin.write(JSON.stringify({ ...payload, id }) + "\n");
      } catch (err) {
        clearTimeout(timer);
        pending.delete(id);
        resolve({ ok: false, error: err.message || "voice_write_failed" });
      }
    });
  }

  async function warm() {
    if (!isAvailable()) return { ok: false, error: "not_installed" };
    try {
      await fs.mkdir(cacheDir, { recursive: true });
      const res = await callWorker({ op: "warm" }, 25000);
      // 后台预生成常用即时应答语音缓存，语音下指令时 0ms 零延迟回复
      const presetAcks = [
        "收到，我这就开始处理。",
        "收到，马上帮你看闲鱼。",
        "收到，马上帮你处理微信。",
        "收到，马上帮你打开看看。",
        "好的，我马上看一下。",
        "收到，我这就去帮你处理。",
        "好的，已经停下来了。",
        "好的，先暂停一下。",
        "好的，继续执行。",
        "好的，这就开启黑屏。",
        "好的，已经亮屏了。",
        "抱歉，未识别为主人声音。"
      ];
      (async () => {
        for (const phrase of presetAcks) {
          try {
            await synthesizeSpeech(phrase, { format: false });
          } catch {}
        }
      })();
      return res;
    } catch (err) {
      return { ok: false, error: err.message || "warm_failed" };
    }
  }

  async function transcribeAudioBuffer(audioBuf, ext = ".wav", { withEmbedding = false } = {}) {
    if (!Buffer.isBuffer(audioBuf) || audioBuf.length < 200) {
      return { ok: true, text: "", elapsedMs: 0 };
    }
    const safeExt = /^[.a-zA-Z0-9]+$/.test(ext) ? ext : ".wav";
    const tmpPath = path.join(os.tmpdir(), `voice-in-${Date.now()}-${crypto.randomBytes(4).toString("hex")}${safeExt}`);
    await fs.writeFile(tmpPath, audioBuf);
    try {
      return await callWorker({ op: "stt", audioPath: tmpPath, withEmbedding: Boolean(withEmbedding) }, 20000);
    } finally {
      fs.unlink(tmpPath).catch(() => {});
    }
  }

  async function pruneCache() {
    try {
      const files = await fs.readdir(cacheDir);
      const mp3s = files.filter((f) => f.endsWith(".mp3"));
      if (mp3s.length <= 80) return;
      const stats = await Promise.all(
        mp3s.map(async (name) => {
          const full = path.join(cacheDir, name);
          const st = await fs.stat(full).catch(() => null);
          return { full, mtimeMs: st ? st.mtimeMs : 0 };
        })
      );
      stats.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const item of stats.slice(60)) {
        await fs.unlink(item.full).catch(() => {});
      }
    } catch {}
  }

  async function synthesizeSpeech(rawText, { format = false, voice = voiceName, rate = voiceRate } = {}) {
    if (!isAvailable()) {
      return { ok: false, error: "voice_runtime_not_installed" };
    }
    const formatted = format ? formatForSpeech(rawText) : {
      spokenText: String(rawText || "").trim(),
      expectFollowUp: /[？?]\s*$/.test(String(rawText || "").trim())
    };
    const spokenText = formatted.spokenText;
    if (!spokenText) {
      return { ok: false, error: "empty_text" };
    }
    await fs.mkdir(cacheDir, { recursive: true });
    const audioId = crypto
      .createHash("sha256")
      .update(`${voice}|${rate}|${spokenText}`)
      .digest("hex")
      .slice(0, 20);
    const outPath = path.join(cacheDir, `${audioId}.mp3`);

    if (fsSync.existsSync(outPath) && fsSync.statSync(outPath).size > 100) {
      return {
        ok: true,
        cached: true,
        audioId,
        audioUrl: `/api/console/voice/audio/${audioId}`,
        filePath: outPath,
        spokenText,
        expectFollowUp: formatted.expectFollowUp,
        bytes: fsSync.statSync(outPath).size
      };
    }

    const res = await callWorker({ op: "tts", text: spokenText, voice, rate, outPath }, 15000);
    if (!res.ok) {
      return { ok: false, error: res.error || "tts_failed", spokenText, expectFollowUp: formatted.expectFollowUp };
    }
    pruneCache().catch(() => {});
    return {
      ok: true,
      cached: false,
      audioId,
      audioUrl: `/api/console/voice/audio/${audioId}`,
      filePath: outPath,
      spokenText,
      expectFollowUp: formatted.expectFollowUp,
      bytes: res.bytes || 0,
      engine: res.engine || "edge-tts",
      elapsedMs: res.elapsedMs || 0
    };
  }

  function getCachedAudioPath(audioId) {
    if (!/^[a-f0-9]{12,32}$/i.test(String(audioId || ""))) return "";
    const full = path.join(cacheDir, `${audioId}.mp3`);
    return fsSync.existsSync(full) ? full : "";
  }

  function stop() {
    cleanupChild("shutdown");
  }

  return {
    isAvailable,
    warm,
    transcribeAudioBuffer,
    synthesizeSpeech,
    getCachedAudioPath,
    getVoiceprintStatus,
    verifyEmbedding,
    enrollVoiceprintBuffer,
    updateVoiceprintConfig,
    clearVoiceprint,
    stop,
    wakeWord,
    voiceName
  };
}

module.exports = {
  formatForSpeech,
  parseWakeTranscript,
  cosineSimilarity,
  scoreVoiceprint,
  buildInstantAck,
  createVoiceRuntime
};
