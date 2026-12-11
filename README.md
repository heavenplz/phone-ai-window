# Phone AI Window（手机悬浮 AI 控制窗 + Mac 实时后端）

仓库已直接包含 **Mac 端 + 手机端全部文件**（无需在另一台 Mac 上安装 Android SDK）：
- `PhoneAIWindow.apk`：手机原生悬浮控制窗通用版 App（可最小化成贴边悬浮球 0 延迟恢复；支持「大白大白 / 小白小白」离线+远程双引擎唤醒、播报期间硬件 AEC 打断唤醒、32 条持久化语音防重播、气泡自由选字/选词/复制、重点红字渲染、操作避让实时开关）
- `ADBKeyboard.apk`：手机中文输入法组件（供 AI 稳定输入中文，每次用完自动切回原输入法）
- `bridge/`：Mac 实时控制后端（支持 `Gemini | Codex` 切换、实时流式步骤、继续/暂停/停止/黑屏防误触、整棵子进程树秒杀、触屏自动避让断线自愈、多机硬件序列号与端口隔离、兼容原有飞书通道）
- `install_on_mac.sh`：Mac + 手机一键安装 / 升级脚本
- `android/`：Android 悬浮窗 App 完整源码

## 另一台 Mac + 手机一键安装 / 升级

先用 USB 或无线 ADB 把该台 Mac 对应的手机连上（终端 `adb devices` 可见 `device`），以下**两种方式任选其一**即可全自动升级电脑后端并安装新版手机 App：

### 方式一：直接克隆仓库运行（推荐给另一台机器上的 AI 直接执行）
```bash
rm -rf /tmp/phone-ai-window && git clone --depth 1 https://github.com/heavenplz/phone-ai-window.git /tmp/phone-ai-window && bash /tmp/phone-ai-window/install_on_mac.sh
```

### 方式二：单行下载 Release 压缩包运行
```bash
curl -fL https://github.com/heavenplz/phone-ai-window/releases/latest/download/phone-ai-window-air-kit.zip -o /tmp/phone-ai-window-air-kit.zip && rm -rf /tmp/phone-ai-window-air-kit && unzip -qo /tmp/phone-ai-window-air-kit.zip -d /tmp && bash /tmp/phone-ai-window-air-kit/install_on_mac.sh
```

### 手机端 APK 单独直链
- 悬浮窗 App：https://github.com/heavenplz/phone-ai-window/releases/latest/download/PhoneAIWindow.apk
- 中文输入法组件：https://github.com/heavenplz/phone-ai-window/releases/latest/download/ADBKeyboard.apk

## 多机多手机隔离配置（如两台 Mac + 两台手机同局域网/Tailscale）

在每台 Mac 的 `feishu-codex-bridge/.env` 中配置对应设备参数，彻底避免串机、抢屏与重复播报：
```dotenv
# 绑定本台 Mac 专属手机的硬件序列号（adb shell getprop ro.serialno）
PHONE_DEVICE_SERIAL=你的手机硬件序列号
# 禁止局域网 mDNS 自动扫到另一台手机
PHONE_ADB_DISABLE_MDNS=1
# 本机对应的唤醒词（支持 大白大白 或 小白小白；App 会自动切换本地 KWS 与身份校验）
VOICE_WAKE_WORD=小白小白
# 可选：若需与另一台 Mac 避开共享 4370 端口，可设独立手机端隧道端口（如 4372）
# PHONE_REVERSE_REMOTE_PORT=4370
```

> - 若该 Mac 之前已装过 `feishu-codex-bridge`，`install_on_mac.sh` 会自动定位原目录、备份旧代码并**完整保留原有 `.env` 和聊天记录**（若配置了 `PHONE_DEVICE_SERIAL`，还会严格只向该序列号手机安装 APK 与建隧道）。
> - 安装完成后，首次在手机上点一下开启「显示在其他应用上层」悬浮窗权限即可使用；Mac 浏览器随时可访问 `http://127.0.0.1:4370/console`。
> - 如需一键物理黑屏防误触，确认 Mac 已装 `scrcpy`（`brew install scrcpy`）。
