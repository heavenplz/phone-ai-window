# Phone AI Window（手机悬浮 AI 控制窗 + Mac 实时后端）

仓库里已直接包含 **Mac 端 + 手机端全部文件**（无需在另一台 Mac 上安装 Android SDK）：
- `PhoneAIWindow.apk`：手机原生悬浮控制窗 App（可最小化成 `● AI 待机` / `● AI 运行中` 贴边悬浮球，0 延迟恢复窗口）
- `ADBKeyboard.apk`：手机中文输入法组件（供 AI 稳定输入中文，每次用完自动切回微信输入法）
- `bridge/`：Mac 实时控制后端（支持 `Gemini | Codex` 切换、实时流式步骤、继续/暂停/停止/黑屏防误触、ADB 反向隧道自动保活、自动恢复微信输入法，兼容原有飞书通道）
- `install_on_mac.sh`：Mac + 手机一键安装脚本
- `android/`：Android 悬浮窗 App 完整源码

## 另一台 Mac（如 MacBook Air）+ 手机一键安装

先用 USB 或无线 ADB 把手机连上 Mac（终端 `adb devices` 可见 `device`），以下**两种方式任选其一**即可全自动装好电脑后端和手机 App：

### 方式一：直接克隆仓库运行（推荐给另一台机器上的 AI 直接执行）
```bash
git clone https://github.com/heavenplz/phone-ai-window.git /tmp/phone-ai-window && bash /tmp/phone-ai-window/install_on_mac.sh
```

### 方式二：单行下载 Release 压缩包运行
```bash
curl -fL https://github.com/heavenplz/phone-ai-window/releases/latest/download/phone-ai-window-air-kit.zip -o /tmp/phone-ai-window-air-kit.zip && rm -rf /tmp/phone-ai-window-air-kit && unzip -qo /tmp/phone-ai-window-air-kit.zip -d /tmp && bash /tmp/phone-ai-window-air-kit/install_on_mac.sh
```

### 手机端 APK 单独直链（如需直接在手机浏览器下载）
- 悬浮窗 App：https://github.com/heavenplz/phone-ai-window/releases/latest/download/PhoneAIWindow.apk
- 中文输入法组件：https://github.com/heavenplz/phone-ai-window/releases/latest/download/ADBKeyboard.apk

> - 若该 Mac 之前已装过 `feishu-codex-bridge`，`install_on_mac.sh` 会自动定位原目录、备份旧代码并**完整保留原有 `.env` 和聊天记录**。
> - 安装完成后，首次在手机上点一下开启「显示在其他应用上层」悬浮窗权限即可使用。
> - Mac 浏览器随时可访问 `http://127.0.0.1:4370/console`。
> - 如需一键物理黑屏防误触，确认 Mac 已装 `scrcpy`（`brew install scrcpy`）。
