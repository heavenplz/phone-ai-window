"use strict";

const crypto = require("crypto");
const fsSync = require("fs");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const readline = require("readline");

function cleanSpeechFragment(text) {
  let s = String(text || "");
  s = s.replace(/```[\s\S]*?```/g, "");
  // Markdown 链接：代码/本地文件路径直接省略，普通文字链接保留标题
  s = s.replace(/\[([^\]]+)\]\((?:https?|file):\/\/[^)]+\)/g, (_, label) => {
    const cleanLabel = String(label || "").trim();
    if (/\.(?:js|ts|py|java|html|css|json|md|sh|log|xml|apk|txt|csv)$/i.test(cleanLabel)) {
      return "";
    }
    return cleanLabel;
  });
  s = s.replace(/(?:https?|file):\/\/\S+/g, "");
  s = s.replace(/\/(?:Users|data|tmp|var|opt|etc)\/[^\s，。！？,)]+/g, "");
  // 去掉红字标记，保留内部重点文字
  s = s.replace(/==\s*((?:(?!==)[^\n])+?)\s*==/g, "$1");
  s = s.replace(/<\/?red>/gi, "");
  // 价格符号转口语（¥1,582 -> 1582元，¥198 -> 198元）
  s = s.replace(/[¥￥]\s*(\d{1,3}(?:,\d{3})*(?:\.\d+)?)/g, (_, num) => `${num.replace(/,/g, "")}元`);
  // 去掉括号里的文件名、版本号、大小、IP、输入法恢复等纯过程/技术噪音
  s = s.replace(/[（(][^（）()]{4,}[）)]/g, (m) => {
    if (/(?:\.mkv|\.mp4|\.apk|\.js|\.java|\.html|v\d+\.\d+|MB|GB|127\.|100\.|BluRay|x265|1080p|输入法|红点已消|实屏核验|未改动|已核验恢复|当前停在|户号|定位|注：)/i.test(m) || m.length >= 24) {
      return "";
    }
    return m;
  });
  s = s.replace(/^\s*(?:[-*•]|\d+[.、])\s*/g, "");
  s = s.replace(/[|`*_#>~]+/g, "");
  // 去掉行内过程性附注
  s = s.replace(/[，,、；;]?\s*(?:已恢复默认|仍保持默认|未改动默认)\s*[\u4e00-\u9fffA-Za-z0-9]*输入法/g, "");
  s = s.replace(/[，,、；;]?\s*(?:并)?(?:实屏|逐条)?核验(?:发出)?成功/g, "");
  s = s.replace(/[｜|]/g, "，");
  s = s.replace(/\s*[—–]\s*/g, "，");
  s = s.replace(/\b\d{8,}\b/g, "");
  s = s.replace(/[^\u4e00-\u9fffA-Za-z0-9《》「」【】，。！？、：；,.!?:;%\-+ ]+/g, " ");
  s = s.replace(/\s+/g, " ");
  s = s.replace(/([\u4e00-\u9fff])\s+([\u4e00-\u9fff])/g, "$1$2");
  s = s.replace(/[，,、；;]{2,}/g, "，");
  s = s.replace(/[。，、：；\s]*([。！？])[。，、：；\s]*/g, "$1");
  s = s.replace(/^[。，、：；\s]+/, "").trim();
  return s;
}

function isIntermediateProgressLine(line) {
  const t = String(line || "").trim();
  if (!t) return true;
  if (/^[-_*=]{3,}$/.test(t)) return true;
  const plain = t
    .replace(/==\s*((?:(?!==)[^\n])+?)\s*==/g, "$1")
    .replace(/<\/?red>/gi, "")
    .replace(/[`*_#>~]+/g, "")
    .trim();
  if (!plain) return true;
  if (/(?:请稍候|稍候片刻|稍等片刻|稍后自动继续|马上查看|马上为您打开|马上汇报|马上完成|马上结束|马上处理|很快就好|正在为您推进|稍候马上|随后立刻|几秒钟内完成)/.test(plain)) {
    return true;
  }
  if (/^(?:正在|准备|即将|马上|接下来正在|现在正在|已点击\s*继续下载|手机已重新解锁[，,]正在|已切换到.*正在|已切换回.*正在|已定位到.*正在|已扫完.*正在|已进入.*正在|已看清.*正在|已修复.*正在|已启动.*正在)/.test(plain)) {
    return true;
  }
  if (/^(?:修改文件|相关文件|改动文件|本地文件|电脑端文件|交付位置|预约脚本|执行脚本|手机当前页面|日志位置|验证与生效)[：:]/.test(plain)) {
    return true;
  }
  if (/^(?:已恢复默认|本次未切换输入法|当前画面已停留在)/.test(plain)) {
    return true;
  }
  return false;
}

function isFillerClosingLine(line) {
  const t = String(line || "").replace(/[`*_#>~]+/g, "").trim();
  return /^(?:如需|如果您需要|有需要|若需|看中哪几套|晚安).*(?:告诉我|联系我|即可|结果)[。！!]?$/.test(t);
}

function trimToBoundary(text, maxChars, expectFollowUp = false) {
  let s = String(text || "").trim();
  if (s.length > maxChars) {
    const slice = s.slice(0, maxChars);
    const lastEnd = Math.max(
      slice.lastIndexOf("。"),
      slice.lastIndexOf("！"),
      slice.lastIndexOf("？"),
      slice.lastIndexOf("；"),
      slice.lastIndexOf("，")
    );
    s = lastEnd >= Math.floor(maxChars * 0.45) ? slice.slice(0, lastEnd) : slice;
  }
  s = s.replace(/[，,、：:；;]+$/, "").trim();
  if (s && !/[。！？?]$/.test(s)) {
    s += expectFollowUp ? "？" : "。";
  }
  return s;
}

function formatForSpeech(rawText, { maxChars = 420 } = {}) {
  const raw = String(rawText || "").replace(/```[\s\S]*?```/g, "\n");
  const rawLines = raw
    .split(/\r?\n+/)
    .map((l) => l.trim())
    .filter((l) => l && !/^\|[-:| ]+\|$/.test(l) && !/^[-_*=]{3,}$/.test(l));

  // 1. 严格过滤中间过程播报、文件路径附注与客套尾句
  const meaningful = rawLines.filter((l) => !isIntermediateProgressLine(l) && !isFillerClosingLine(l));
  const lines = meaningful.length > 0 ? meaningful : rawLines;

  let lead = "";
  let blocker = "";
  let actionPrompt = "";
  const items = [];
  let currentHeading = "";
  let sectionIdx = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const isHeading = /^#{1,4}\s+/.test(line);
    const isBullet = /^\s*(?:[-*•]|\d+[.、])\s+/.test(line);
    const hasRed = /==\s*(?:(?!==)[^\n])+?\s*==|<red>[^<\n]+<\/red>/i.test(line);
    const hasBold = /\*\*[^*\n]+\*\*/.test(line);
    const cleaned = cleanSpeechFragment(line);
    if (!cleaned || cleaned.length < 2) continue;

    if (isHeading) {
      sectionIdx += 1;
      currentHeading = cleaned.replace(/^[一二三四五六七八九十\d]+[、.．]\s*/, "").replace(/[：:]+$/, "").trim();
      // 若标题本身就是独立结论句且后面没有列表，也记录为候选
      if (!lead && lines.length <= 4 && currentHeading.length >= 4) {
        lead = currentHeading;
      }
      continue;
    }

    // 捕获关键阻塞/失败原因
    if (!blocker && /^(?:阻塞原因|失败原因|报错原因|原因)[：:]/.test(cleaned)) {
      const body = cleaned.replace(/^(?:阻塞原因|失败原因|报错原因|原因)[：:]\s*/, "");
      const firstSent = body.split(/[。！？]/)[0].trim();
      if (firstSent && firstSent.length >= 4) {
        blocker = firstSent;
      }
      continue;
    }

    // 捕获末尾需要用户拍板/回答的问题句
    if (/(?:请确认|请告诉我|是否|要不要|二选一|哪家|请问|怎么回|怎么处理|？|\?)/.test(cleaned) && !isBullet) {
      actionPrompt = cleaned;
      continue;
    }

    const isIntroStub = /(?:以下情况|如下|汇总如下|详情如下|状态如下)[：:]?$/.test(cleaned);
    if (!lead && !isBullet && !isIntroStub) {
      lead = cleaned
        .replace(/[，,]?\s*目前已为您核查到以下情况[：:]?/, "")
        .replace(/[，,]?\s*但启动时遇到了拦截[：:]?/, "，但启动被拦截")
        .replace(/[：:]+$/, "")
        .trim();
      continue;
    }
    if (isIntroStub) continue;

    const isLowPriority =
      !hasRed &&
      (/^(?:其余分身|其余\s*\d+\s*个|未重复发布|注：|顺带提醒)/.test(cleaned) ||
        /(?:无新增|未登录|0\s*条未读|0\s*未读|无新待回复)$/.test(cleaned));

    items.push({
      idx: i,
      sectionIdx,
      heading: currentHeading,
      text: cleaned.replace(/[：:]+$/, "").trim(),
      hasRed,
      hasBold,
      isBullet,
      isLowPriority
    });
  }

  // 若未抓到 lead 且存在正文项，取第一条提升为 lead（仅当没有多条结构化项时）
  if (!lead && items.length > 0 && !items[0].heading) {
    lead = items.shift().text;
  }

  // 精简 actionPrompt 到核心问句
  if (actionPrompt) {
    const qParts = actionPrompt
      .split(/(?<=[。！？?])/)
      .map((x) => x.trim())
      .filter(Boolean);
    const qHit = qParts.find((x) => /[？?]|请确认|请告诉我|是否|要不要|怎么回|怎么处理/.test(x)) || qParts[0] || "";
    actionPrompt = qHit
      .replace(/^[，,、\s]+/, "")
      .replace(/[，,]?\s*(?:我马上帮您|您确认后我立刻|我立刻帮您).*$/, "")
      .replace(/\s*\+\s*/g, "和")
      .trim();
  }

  const expectFollowUp =
    /[？?]\s*$/.test(actionPrompt) ||
    /(?:请确认|请告诉我|是否|要不要|怎么回|怎么处理)/.test(actionPrompt);

  // 组装正文段落：带齐所有重点内容（优先保留每个分区的核心结论与红字重点，自动省略无新增/过程噪音）
  const joinPieces = (selectedItems) => {
    const segs = [];
    if (lead) segs.push(lead);
    if (blocker && !lead.includes(blocker.slice(0, 8))) segs.push(blocker);

    let lastHeading = "";
    for (const it of selectedItems) {
      let piece = it.text;
      if (!piece) continue;
      if (lead && lead.includes(piece.slice(0, Math.min(12, piece.length)))) continue;
      if (it.heading && it.heading !== lastHeading && !piece.startsWith(it.heading)) {
        piece = `${it.heading}：${piece}`;
        lastHeading = it.heading;
      }
      segs.push(piece);
    }

    if (actionPrompt) {
      const joinedSoFar = segs.join("。");
      if (!joinedSoFar.includes(actionPrompt.slice(0, Math.min(8, actionPrompt.length))) && !(blocker && actionPrompt.startsWith("为避免"))) {
        segs.push(actionPrompt);
      }
    }

    return segs
      .map((p) => p.replace(/[。！，,：:；;]+$/, "").trim())
      .filter(Boolean)
      .join("。");
  };

  // 先尝试放入所有高价值条目（非低优先级）
  const primaryItems = items.filter((it) => !it.isLowPriority);
  const allItems = primaryItems.length > 0 ? primaryItems : items;
  let full = joinPieces(allItems);

  // 如果全部放得下且还有空间，保留简短低优先级项也无妨；通常忽略无新增噪音更干脆
  if (full.length > maxChars && allItems.length > 1) {
    // 按优先级挑重点（红字重点 > 每分区首条 > 加粗条 > 其余），再恢复原顺序
    const seenSections = new Set();
    const scored = allItems.map((it) => {
      let score = 0;
      if (it.hasRed) score += 100;
      if (it.sectionIdx > 0 && !seenSections.has(it.sectionIdx)) {
        seenSections.add(it.sectionIdx);
        score += 40;
      }
      if (it.hasBold) score += 20;
      if (/[¥￥]|\d+元|\d+%|\d+条|\d+套/.test(it.text)) score += 10;
      return { it, score };
    });
    scored.sort((a, b) => b.score - a.score || a.it.idx - b.it.idx);

    const picked = [];
    for (const entry of scored) {
      const cand = [...picked, entry.it].sort((a, b) => a.idx - b.idx);
      const textCand = joinPieces(cand);
      if (textCand.length <= maxChars || picked.length === 0) {
        picked.push(entry.it);
      }
    }
    picked.sort((a, b) => a.idx - b.idx);
    full = joinPieces(picked);
  }

  if (!full) {
    return { spokenText: "操作已完成。", expectFollowUp: false };
  }

  const finalExpectFollowUp = expectFollowUp || /[？?]\s*$/.test(full);

  if (full.length > maxChars) {
    if (actionPrompt && actionPrompt.length < maxChars - 16) {
      const budget = Math.max(18, maxChars - actionPrompt.length - 2);
      const bodyOnly = full.endsWith(actionPrompt.replace(/[。！？?]+$/, ""))
        ? full.slice(0, Math.max(0, full.length - actionPrompt.length)).replace(/[。！，,：:；;]+$/, "")
        : full;
      const trimmedBody = trimToBoundary(bodyOnly, budget, false).replace(/[。！？?]+$/, "");
      full = trimmedBody ? `${trimmedBody}。${actionPrompt}` : actionPrompt;
    } else {
      full = trimToBoundary(full, maxChars, finalExpectFollowUp);
    }
  }

  const spokenText = trimToBoundary(full, maxChars + 4, finalExpectFollowUp);
  return { spokenText, expectFollowUp: finalExpectFollowUp };
}

function parseWakeTranscript(rawText, { bargeIn = false, wakeWord = "大白大白" } = {}) {
  const txt = String(rawText || "").trim();
  if (!txt) return { matched: false, command: "", raw: "" };

  const isXiaobai = String(wakeWord || "").includes("小白");
  if (isXiaobai) {
    // 1. 精确「小白小白」（含播报打断前导漏音）
    const exactXiaobaiRe = /(?:小白小白|小白[，,\s]+小白)(?:[，,、。.\s:：!！?？]*)(.*)$/;
    const ex = txt.match(exactXiaobaiRe);
    if (ex) {
      return { matched: true, command: String(ex[1] || "").trim(), raw: txt };
    }

    // 2. 主唤醒词「小白小白」ABAB 近音容错
    const xiaobaiRe = /(?:^|[\s，,。！？!?.嗯啊哦呃])(?:[白来摆百]小[白来]|小白小百|小百小白|晓白小白|小白晓白|[小晓孝笑销][白百摆拜败伯柏别来][，,\s]*[小晓孝笑销][白百摆拜败伯柏别来])(?:[，,、。.\s:：!！?？]*)(.*)$/;
    const xm = txt.match(xiaobaiRe);
    if (xm) {
      return { matched: true, command: String(xm[1] || "").trim(), raw: txt };
    }

    // 3. 播报打断模式：允许前导漏音后紧接常见近音
    if (bargeIn) {
      const bargeXbRe = /(?:[小晓孝笑销][白百摆拜败别来][，,\s]*[小晓孝笑销][白百摆拜败别来])(?:[，,、。.\s:：!！?？]*)(.*)$/;
      const bx = txt.match(bargeXbRe);
      if (bx) {
        return { matched: true, command: String(bx[1] || "").trim(), raw: txt };
      }
    }

    // 4. 开头单喊「小白，帮我...」（排除小白菜/小白兔/小白鼠等词）
    const singleXiaobaiRe = /^(?:[嗯啊哦呃，,。.\s]*)小白[，,、\s]+(.{2,})$/;
    const sx = txt.match(singleXiaobaiRe);
    if (sx && !/^[菜兔鼠鞋龙脸羊花]/.test(sx[1].trim())) {
      return { matched: true, command: sx[1].trim(), raw: txt };
    }

    return { matched: false, command: "", raw: txt };
  }

  // 1. 精确「大白大白」（播报打断场景中前面可能紧贴 AI 语音漏音，不要求前导标点/空格）
  const exactDabaiRe = /(?:大白大白|大白[，,\s]+大白)(?:[，,、。.\s:：!！?？]*)(.*)$/;
  const em = txt.match(exactDabaiRe);
  if (em) {
    return { matched: true, command: String(em[1] || "").trim(), raw: txt };
  }

  // 2. 主唤醒词「大白大白」（ABAB 近音容错 + 首字轻吞音及高噪环境常见转写；经全量 2342 条真实语料验证 0 误触）
  const dabaiRe = /(?:^|[\s，,。！？!?.嗯啊哦呃])(?:[白来摆百]大[白来]|大白蛋白|大概大白|大白大概|大概大饼|大俾大饼|打俾得饼|打啤得饼|[大打搭达答哒嗒][白百摆拜败伯柏别来牌拍派买饼啤俾彼杯贝背][，,\s]*[大打搭达答哒嗒得德了][白百摆拜败伯柏别来牌拍派买饼啤俾彼杯贝背])(?:[，,、。.\s:：!！?？]*)(.*)$/;
  const dm = txt.match(dabaiRe);
  if (dm) {
    return { matched: true, command: String(dm[1] || "").trim(), raw: txt };
  }

  // 3. 播报打断模式：允许前导漏音后紧接常见近音「打白打白 / 大来大来 / 大别大白」
  if (bargeIn) {
    const bargeRe = /(?:[大打搭达答][白百摆拜败别来][，,\s]*[大打搭达答][白百摆拜败别来])(?:[，,、。.\s:：!！?？]*)(.*)$/;
    const bm = txt.match(bargeRe);
    if (bm) {
      return { matched: true, command: String(bm[1] || "").trim(), raw: txt };
    }
  }

  // 4. 开头单喊「大白，帮我...」（后面明确接指令时也顺手支持，避免纯聊「大白菜」误触）
  const singleDabaiRe = /^(?:[嗯啊哦呃，,。.\s]*)大白[，,、\s]+(.{2,})$/;
  const sm = txt.match(singleDabaiRe);
  if (sm && !/^[菜兔鹅熊鲨蛋]/.test(sm[1].trim())) {
    return { matched: true, command: sm[1].trim(), raw: txt };
  }

  return { matched: false, command: "", raw: txt };
}

function isOtherAssistantAddress(rawText, wakeWord = "大白大白") {
  const txt = String(rawText || "").trim();
  if (!txt) return false;
  if (String(wakeWord || "").includes("小白")) {
    // 当前是「小白小白」：明显在喊另一台机器的「大白 / 大头 / 花卷」时忽略，避免串话
    return /^(?:[嗯啊哦呃，,。.\s]*)(?:大白大白|大白[，,、\s]*$|(?:走|找|叫)?大白大白|大头大头|大头[，,、\s]*$|(?:走|找|叫)?大头大头|花卷花卷|花卷[，,、\s]*$|(?:走|找|叫)?花卷花卷)/.test(txt);
  }
  // 当前是「大白大白」：明显在喊另一台机器的「小白 / 大头 / 花卷」时直接忽略，避免多台设备串话
  return /^(?:[嗯啊哦呃，,。.\s]*)(?:小白小白|小白[，,、\s]*$|(?:走|找|叫)?小白小白|大头大头|大头[，,、\s]*$|(?:走|找|叫)?大头大头|花卷花卷|花卷[，,、\s]*$|(?:走|找|叫)?花卷花卷)/.test(txt);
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
  const defaultThreshold = Math.max(0.3, Math.min(0.85, Number(process.env.VOICE_PRINT_THRESHOLD || 0.40)));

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

  function verifyEmbedding(embedding, { text = "", durationSec = 0, thresholdOverride = null, allowAutoEnroll = true } = {}) {
    const st = getVoiceprintStatus();
    const effThreshold = Number.isFinite(Number(thresholdOverride))
      ? Math.max(0.22, Math.min(0.85, Number(thresholdOverride)))
      : st.threshold;
    if (!st.enabled) {
      return { checked: false, allowed: true, score: 1, threshold: effThreshold };
    }
    if (!Array.isArray(embedding) || embedding.length === 0) {
      // 过短的极短指令（<0.45s，如“停”）无法提稳定声纹：仅拒绝非急停指令，急停放行交给上层处理
      return { checked: true, allowed: false, missingEmbedding: true, score: 0, threshold: effThreshold };
    }
    const { score, centroidSim, maxSampleSim } = scoreVoiceprint(embedding, voiceprintState.samples);
    const allowed = score >= effThreshold;
    lastVerify = { allowed, score, centroidSim, maxSampleSim, threshold: effThreshold, at: new Date().toISOString() };

    // 防漂移主人自适应校准：仅当与「人工录入样本」高置信匹配 (>=0.54) 且时长充足 (>=0.9s) 时，
    // 最多追加 4 条真实手机麦样本，解决录音通道/远场声学差异，绝不覆盖人工样本、绝不向陌生人漂移。
    if (allowAutoEnroll && allowed && durationSec >= 0.9 && String(text || "").trim().length >= 4) {
      const manualSamples = voiceprintState.samples.filter((s) => s.source !== "auto");
      const autoSamples = voiceprintState.samples.filter((s) => s.source === "auto");
      if (manualSamples.length > 0 && autoSamples.length < 4) {
        const manualScore = scoreVoiceprint(embedding, manualSamples).score;
        if (manualScore >= 0.54) {
          voiceprintState.samples.push({
            id: `vp_auto_${Date.now()}_${crypto.randomBytes(2).toString("hex")}`,
            source: "auto",
            text: String(text || "").slice(0, 32),
            durationSec: Number(durationSec || 0),
            createdAt: new Date().toISOString(),
            embedding
          });
          saveVoiceprint().catch(() => {});
        }
      }
    }

    return { checked: true, allowed, score, centroidSim, maxSampleSim, threshold: effThreshold };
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

  async function extractEmbeddingBuffer(audioBuf, ext = ".wav") {
    if (!Buffer.isBuffer(audioBuf) || audioBuf.length < 400) {
      return { ok: false, embedding: null, embedMs: 0 };
    }
    const safeExt = /^[.a-zA-Z0-9]+$/.test(ext) ? ext : ".wav";
    const tmpPath = path.join(os.tmpdir(), `voice-emb-${Date.now()}-${crypto.randomBytes(4).toString("hex")}${safeExt}`);
    await fs.writeFile(tmpPath, audioBuf);
    try {
      return await callWorker({ op: "embed_only", audioPath: tmpPath }, 15000);
    } finally {
      fs.unlink(tmpPath).catch(() => {});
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

    const res = await callWorker({ op: "tts", text: spokenText, voice, rate, outPath }, 30000);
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
    extractEmbeddingBuffer,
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
  isOtherAssistantAddress,
  cosineSimilarity,
  scoreVoiceprint,
  buildInstantAck,
  createVoiceRuntime
};
