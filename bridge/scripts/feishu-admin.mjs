import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const projectDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const env = await loadEnv(path.join(projectDir, ".env"));
const apiBase = env.FEISHU_OPEN_API_BASE || "https://open.feishu.cn";
const appId = env.FEISHU_APP_ID || "";
const appSecret = env.FEISHU_APP_SECRET || "";

if (!appId || !appSecret) {
  throw new Error("FEISHU_APP_ID/FEISHU_APP_SECRET 未配置。");
}

const action = process.argv[2] || "list";
const token = await getTenantAccessToken();

if (action === "list") {
  const chats = await listChats();
  process.stdout.write(JSON.stringify(chats.map(({ chat_id, name, description }) => ({ chat_id, name, description })), null, 2));
} else if (action === "send") {
  const targetName = process.argv[3];
  const messagePath = process.argv[4];
  const attachments = process.argv.slice(5);
  if (!targetName || !messagePath) {
    throw new Error("用法：send <群名> <消息文件> [附件...]");
  }

  const chats = await listChats();
  const exactMatches = chats.filter((item) => normalize(item.name) === normalize(targetName));
  if (exactMatches.length !== 1) {
    throw new Error(`目标群精确匹配数量为 ${exactMatches.length}，已停止发送。`);
  }

  const chat = exactMatches[0];
  const text = await fs.readFile(messagePath, "utf8");
  const sent = [];
  sent.push(await sendText(chat.chat_id, text));
  for (const attachmentPath of attachments) {
    const fileKey = await uploadFile(attachmentPath);
    sent.push(await sendFile(chat.chat_id, fileKey));
  }

  process.stdout.write(JSON.stringify({
    ok: true,
    chat: { chat_id: chat.chat_id, name: chat.name },
    sentMessageIds: sent.map((item) => item.message_id).filter(Boolean),
    attachmentCount: attachments.length,
  }, null, 2));
} else {
  throw new Error(`未知操作：${action}`);
}

async function getTenantAccessToken() {
  const response = await fetch(`${apiBase}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
  });
  const body = await response.json();
  if (!response.ok || body.code !== 0 || !body.tenant_access_token) {
    throw new Error(`获取 tenant token 失败：HTTP ${response.status} code=${body.code} msg=${body.msg || ""}`);
  }
  return body.tenant_access_token;
}

async function listChats() {
  const items = [];
  let pageToken = "";
  do {
    const url = new URL(`${apiBase}/open-apis/im/v1/chats`);
    url.searchParams.set("page_size", "100");
    if (pageToken) url.searchParams.set("page_token", pageToken);
    const body = await apiJson(url, { method: "GET" });
    items.push(...(body.data?.items || []));
    pageToken = body.data?.has_more ? (body.data?.page_token || "") : "";
  } while (pageToken);
  return items;
}

async function sendText(chatId, text) {
  const body = await apiJson(`${apiBase}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      receive_id: chatId,
      msg_type: "text",
      content: JSON.stringify({ text }),
    }),
  });
  return body.data || {};
}

async function uploadFile(filePath) {
  const bytes = await fs.readFile(filePath);
  const fileName = path.basename(filePath);
  const form = new FormData();
  form.append("file_type", "stream");
  form.append("file_name", fileName);
  form.append("file", new Blob([bytes]), fileName);
  const body = await apiJson(`${apiBase}/open-apis/im/v1/files`, {
    method: "POST",
    body: form,
  });
  const fileKey = body.data?.file_key;
  if (!fileKey) throw new Error(`上传文件 ${fileName} 后未返回 file_key。`);
  return fileKey;
}

async function sendFile(chatId, fileKey) {
  const body = await apiJson(`${apiBase}/open-apis/im/v1/messages?receive_id_type=chat_id`, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      receive_id: chatId,
      msg_type: "file",
      content: JSON.stringify({ file_key: fileKey }),
    }),
  });
  return body.data || {};
}

async function apiJson(url, options) {
  const headers = new Headers(options.headers || {});
  headers.set("Authorization", `Bearer ${token}`);
  const response = await fetch(url, { ...options, headers });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.code !== 0) {
    throw new Error(`飞书 API 失败：HTTP ${response.status} code=${body.code} msg=${body.msg || ""}`);
  }
  return body;
}

async function loadEnv(filePath) {
  const values = {};
  const text = await fs.readFile(filePath, "utf8");
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const index = line.indexOf("=");
    if (index < 1) continue;
    const key = line.slice(0, index).trim();
    let value = line.slice(index + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

function normalize(value) {
  return String(value || "").trim().toLocaleLowerCase("zh-CN").replace(/\s+/g, " ");
}
