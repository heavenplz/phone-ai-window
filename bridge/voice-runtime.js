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

  // 1. 带问候词（Hi / Hey / 嗨 / 嘿 / 海）时，宽容匹配各类中英口音及远场弱音节被 SenseVoice 转写出的常见近音词
  const withGreetingRe = /(?:^|[\s，,。！？!?.])(?:hi|hey|hello|hai|嗨|嘿|海|哈喽)\s*[-,，.\s]*(?:gemini|jemini|gemeni|geminy|gemmini|germini|jemi|gemi|gimi|jemmy|jimmy|jimmie|jamie|gemmy|gemma|germany|genie|gem|jem|jmn|jm|杰米奈|杰米尼|杰米|杰姆奈|杰姆尼|杰姆|洁米奈|洁米尼|吉米奈|吉米尼|吉米|哲米奈|哲米尼|折米奈|盖米奈|加米奈|姐米奈|节米奈|节米|接米奈|热米奈)(?:[，,、。.\s:：!！?？]*)(.*)$/i;
  const gm = txt.match(withGreetingRe);
  if (gm) {
    return { matched: true, command: String(gm[1] || "").trim(), raw: txt };
  }

  // 2. 不带问候词但明确开头喊了 Gemini / 杰米奈 / 杰米尼（排除纯英文科普长句）
  const bareRe = /^(?:[嗯啊哦呃，,。.\s]*)(?:gemini|jemini|gemeni|geminy|gemmini|杰米奈|杰米尼|洁米奈|洁米尼|吉米奈|吉米尼)(?:[，,、。.\s:：!！?？]*)(.*)$/i;
  const bm = txt.match(bareRe);
  if (bm) {
    const cmd = String(bm[1] || "").trim();
    if (!/^[a-zA-Z\s]{15,}$/.test(cmd)) {
      return { matched: true, command: cmd, raw: txt };
    }
  }

  return { matched: false, command: "", raw: txt };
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
  wakeWord = process.env.VOICE_WAKE_WORD || "Hi Gemini"
} = {}) {
  const venvPython = path.join(bridgeDir, ".voice-venv", "bin", "python");
  const workerScript = path.join(bridgeDir, "scripts", "voice-worker.py");
  const cacheDir = path.join(dataDir, "voice-cache");

  let child = null;
  let readyPromise = null;
  let reqSeq = 0;
  const pending = new Map();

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
        "好的，已经亮屏了。"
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

  async function transcribeAudioBuffer(audioBuf, ext = ".wav") {
    if (!Buffer.isBuffer(audioBuf) || audioBuf.length < 200) {
      return { ok: true, text: "", elapsedMs: 0 };
    }
    const safeExt = /^[.a-zA-Z0-9]+$/.test(ext) ? ext : ".wav";
    const tmpPath = path.join(os.tmpdir(), `voice-in-${Date.now()}-${crypto.randomBytes(4).toString("hex")}${safeExt}`);
    await fs.writeFile(tmpPath, audioBuf);
    try {
      return await callWorker({ op: "stt", audioPath: tmpPath }, 20000);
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
    stop,
    wakeWord,
    voiceName
  };
}

module.exports = {
  formatForSpeech,
  parseWakeTranscript,
  buildInstantAck,
  createVoiceRuntime
};
