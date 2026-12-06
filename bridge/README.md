# Feishu Codex Bridge

这个本地服务让飞书机器人把消息转给本机 Codex 或 Gemini，再把答复发回当前聊天。

## 另一台 Mac Air 快速安装

下载公开仓库 ZIP：

```bash
curl -L https://github.com/heavenplz/feishu-codex-bridge/archive/refs/heads/main.zip -o feishu-codex-bridge.zip
unzip feishu-codex-bridge.zip
mv feishu-codex-bridge-main feishu-codex-bridge
cd feishu-codex-bridge
```

准备运行环境：

```bash
node --version
codex --version
```

需要 Node.js 18+ 和 Codex CLI。缺哪个先在那台 Mac 上安装哪个。

复制配置模板：

```bash
cp .env.example .env
```

编辑 `.env`，填入飞书开放平台里的配置。`.env` 和 `data/` 已加入 `.gitignore`，不会上传到 GitHub。

## 本地启动

```bash
npm start
```

健康检查：

```bash
curl http://localhost:4370/health
```

## macOS 常驻服务

安装 LaunchAgent，让桥接服务登录后自动启动，并在退出后自动拉起：

```bash
bash scripts/install-launch-agent.sh
```

已安装位置：

```text
~/Library/LaunchAgents/com.codex.feishu-bridge.plist
```

检查状态：

```bash
launchctl print gui/$(id -u)/com.codex.feishu-bridge
curl http://localhost:4370/health
```

手动重启：

```bash
launchctl kickstart -k gui/$(id -u)/com.codex.feishu-bridge
```

日志：

```text
feishu-codex-bridge/data/launchd.out.log
feishu-codex-bridge/data/launchd.err.log
```

## 事件接收模式

默认使用飞书 SDK 长连接模式：

```env
FEISHU_EVENT_MODE=websocket
```

长连接由本机主动连接飞书开放平台，不需要公网回调地址，也不需要 `cloudflared`。

如需临时回退到旧的 Webhook 模式，可改为：

```env
FEISHU_EVENT_MODE=webhook
```

旧 Webhook 模式需要公网 HTTPS 地址。可以用 `cloudflared`：

```bash
npm run tunnel
```

终端会输出一个 `https://...trycloudflare.com` 地址。飞书事件订阅的请求网址填：

```text
https://...trycloudflare.com/webhook/event
```

## 飞书后台配置

在飞书开放平台里打开用于这台 Mac Air 的机器人应用：

1. 机器人能力里把机器人名称改成你要给这台机器用的名称，例如 `Mac Air`。
2. 在「事件与回调」里把订阅方式改为「使用长连接接收事件」。
3. 在「权限管理」里开通：
   - `im:message.p2p_msg:readonly`，用于接收单聊消息。
   - `im:message.group_at_msg:readonly`，用于接收群里 @ 机器人的消息。
   - `im:message.group_msg`，用于接收机器人所在群里的普通消息；这是敏感权限，开通后群里不 @ 机器人也会触发。
   - `im:message:send_as_bot` 或 `im:message`，用于机器人回复消息。
   - `im:chat:create`（开放平台界面里显示为「创建群」），用于收到 `新对话 标题` 时自动创建飞书群。
4. 在「事件订阅」里添加 `im.message.receive_v1`。
5. 发布或提交版本，让权限和事件订阅生效。

长连接模式下不需要配置请求网址。`Verification Token` 和 `Encrypt Key` 只有 Webhook 回退模式需要。

需要发给另一台 Mac 的配置项：

```env
PORT=4370
HOST=127.0.0.1
FEISHU_EVENT_MODE=websocket
FEISHU_APP_ID=
FEISHU_APP_SECRET=
FEISHU_OPEN_API_BASE=https://open.feishu.cn
FEISHU_VERIFICATION_TOKEN=
FEISHU_ENCRYPT_KEY=
FEISHU_ALLOWED_OPEN_IDS=
FEISHU_ALLOWED_USER_IDS=
FEISHU_ALLOWED_CHAT_IDS=
CODEX_BIN=codex
CODEX_WORKDIR=
CODEX_SANDBOX=workspace-write
CODEX_APPROVAL=never
CODEX_DANGEROUSLY_BYPASS_APPROVALS_AND_SANDBOX=0
CODEX_TIMEOUT_MS=600000
BRIDGE_ACK_TEXT=
BRIDGE_MAX_OUTPUT_CHARS=12000
BRIDGE_KEEP_AWAKE_DEFAULT_MINUTES=60
BRIDGE_KEEP_AWAKE_MAX_MINUTES=240
FEISHU_REPLY_CHUNK_CHARS=3200
FEISHU_MAX_IMAGE_BYTES=26214400
FEISHU_CONTEXT_MESSAGES=12
FEISHU_CONTEXT_CHARS=8000
FEISHU_STORED_MESSAGES=80
```

长连接模式最少必填的是 `FEISHU_APP_ID` 和 `FEISHU_APP_SECRET`。如果使用 Webhook 回退模式，还需要 `FEISHU_VERIFICATION_TOKEN` 和按后台配置填写 `FEISHU_ENCRYPT_KEY`。

## 使用

默认使用 Codex。在飞书聊天里单独发送 `/gemini` 或 `/codex`，收到切换确认后直接发下一条消息。选择对当前聊天生效，重启后台后继续保留。两个助手分别保存最近的对话，切回来可以接着聊。发送“桥接状态”可查看当前助手。

Gemini 使用本机已登录的 Antigravity CLI（`agy`），默认路径为 `~/.local/bin/agy`。可通过 `GEMINI_CLI_BIN` 指定其他安装位置，通过 `GEMINI_CLI_HTTPS_PROXY` 单独设置它的 HTTPS 代理；`CODEX_TIMEOUT_MS`、`GEMINI_CLI_TIMEOUT_MS`、`CLAUDE_CODE_TIMEOUT_MS` 均支持设为 `0` 表示不超时（一直等到任务结束或手动停止）。

给机器人发文字或图片消息即可。机器人收到后会：

1. 长连接收到事件后先快速 ACK，避免飞书重试。
2. 如果配置了 `BRIDGE_ACK_TEXT`，可选发送处理中提示；留空则不发送。
3. 如果消息里有图片，先下载到 `data/attachments/`。Codex 使用 `--image` 接收图片，Gemini 使用提示中给出的本地图片路径。
4. 读取同一 `chat_id` 的最近上下文，默认带入最近 12 条问答。
5. 在 `CODEX_WORKDIR` 下运行当前聊天选择的 CLI。
6. 把最终回复按长度拆分后发回飞书。

如果消息文本以 `CC` 开头，桥接服务会改走 Claude Code：

```text
CC 帮我检查当前项目结构
```

默认会剥掉 `CC` 前缀，把后面的内容发送给 `../tools/claude-deepseek`，也就是当前项目里已配置好的 DeepSeek 版 Claude Code。可通过 `.env` 调整：

```env
CLAUDE_CODE_PREFIX=CC
CLAUDE_CODE_BIN=
CLAUDE_CODE_WORKDIR=
CLAUDE_CODE_TIMEOUT_MS=600000
CLAUDE_CODE_DANGEROUSLY_SKIP_PERMISSIONS=1
```

如果消息文本以 `新对话` 或 `新会话` 开头，桥接服务会创建一个新的私有飞书群：

```text
新对话 日本节点排查
新会话 日本节点排查
```

群名格式为「机器人名称 会话标题」，例如 `Mac Air 日本节点排查`。新群会使用独立的 `chat_id` 保存上下文；开通 `im:message.group_msg` 后，在群里直接发消息即可对话，不需要 @ 机器人。

## 飞书工作模式

桥接服务支持几个本机控制指令：

```text
工作模式 60
停止工作模式
桥接状态
解锁
停 / 停止 / 别点了 / /stop
暂停 / 停一下 / /pause
停 <新指令>
```

* `停` / `停止` / `别点了` / `/stop`：不进队列，立刻中止正在运行的 Codex / Gemini / Claude Code 进程树，并丢弃同聊天排队的旧消息。
* `暂停` / `停一下` / `/pause`：立刻暂停当前操作并保留上下文，方便直接发下一条消息纠偏。
* `停 <新指令>`（例如 `停 换隔壁评分高的那家`）：立刻刹停当前操作，紧接着按新指令继续。
* **手机物理急停**（`.env` 设置 `PHONE_ESTOP_ENABLED=1` 时生效）：AI 执行任务期间，在手机上 **2.5 秒内连按 3 次音量下键（或音量上键）**，会立刻中止当前 AI 操作并在飞书发通知。
* `手机状态` / `重连手机 [IP:端口]`：查看当前 ADB 手机连接状态，或通过 mDNS 自动发现手机的「无线调试」端口及 `.env` 中配置的 `PHONE_ADB_ENDPOINTS` 一键重连。
* `黑屏模式`（或 `防误触` / `口袋模式`）与 `亮屏`（或 `关闭黑屏`）：通过本机 `scrcpy --no-video --no-audio --no-window --turn-screen-off` 物理关闭手机屏幕与触控防兜里误触，同时保持 AI 可正常操控；发 `自动黑屏开` / `自动黑屏关` 可切换每次任务是否自动开启黑屏防误触。

`工作模式 60` 会在当前 Mac 未锁屏时启动 `/usr/bin/caffeinate`，临时阻止显示器熄灭 60 分钟，避免浏览器/飞书开放平台操作被自动锁屏打断。到期会自动恢复系统原本的自动熄屏/锁屏策略，也可以发送 `停止工作模式` 提前结束。

`桥接状态` 会回报当前锁屏状态、工作模式剩余时间和 GUI 是否可操作。

`解锁` 不会真正解锁 Mac。桥接服务不会保存、使用或转发本机密码；macOS 锁屏后，飞书仍可触发命令行/API任务，但不能操作 Chrome、飞书开放平台页面等 GUI。

可通过 `.env` 调整默认时长和最大时长：

```env
BRIDGE_KEEP_AWAKE_DEFAULT_MINUTES=60
BRIDGE_KEEP_AWAKE_MAX_MINUTES=240
```

会话上下文保存在：

```text
feishu-codex-bridge/data/conversations/
```

可通过 `.env` 调整：

```env
FEISHU_CONTEXT_MESSAGES=12
FEISHU_CONTEXT_CHARS=8000
FEISHU_STORED_MESSAGES=80
```

## 安全边界

飞书消息会触发本机 `codex exec`。测试通过后建议设置：

```env
FEISHU_ALLOWED_OPEN_IDS=ou_xxx
FEISHU_ALLOWED_CHAT_IDS=oc_xxx
```

没有 allowlist 时，机器人可用范围内的用户都能触发本机 Codex。
