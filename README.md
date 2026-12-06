# Phone AI Window（手机悬浮 AI 控制窗）

通过 Mac 上已登录的 **Gemini (`agy`) / Codex** 操控 Android 手机上的任意 App（微信回复、总结群聊、闲鱼等），并在手机端提供一个可随时 **最小化成贴边悬浮球 / 一键恢复** 的原生悬浮控制窗口（同时兼容原有飞书通道与 Mac 网页端）。

## 核心特性
- **原生悬浮窗 + 最小化悬浮球**：展开悬浮对话，点顶部「—」收起为贴边 `● AI 待机` / `● AI 运行中` 悬浮球，不拦截下方 App 操控，点一下 0 延迟恢复窗口；通知栏同步提供恢复/最小化/关闭快捷操作。
- **实时流式进度 + 随时干预**：顶部一键切换 `Gemini` / `Codex`，一键 **▶ 继续 / ⏸ 暂停 / ⏹ 停止 / 🌙 黑屏（物理熄屏防误触）**，执行中支持连续追加多句或点 **⚡ 纠偏** 立即改方向。
- **绕开代理稳定直连**：Mac 后端每 20 秒自动维护 `ADB reverse (phone 127.0.0.1:4370 → Mac 127.0.0.1:4370)`，无需在手机装 Android SDK，4G/5G/Clash/Tailscale 均可直连。
- **自动恢复微信输入法**：每次任务结束或中断后自动检测，如停留在 `ADBKeyboard` 则自动切回微信输入法（未安装则恢复原输入法）。

## 另一台 Mac（如 MacBook Air）一键安装

先用 USB 或无线 ADB 把手机连上 Mac（`adb devices` 可见 `device`），在终端执行这一行即可完成后端升级/安装 + 启动常驻服务 + 安装手机悬浮窗 App：

```bash
curl -fL https://github.com/heavenplz/phone-ai-window/releases/latest/download/phone-ai-window-air-kit.zip -o /tmp/phone-ai-window-air-kit.zip && rm -rf /tmp/phone-ai-window-air-kit && unzip -qo /tmp/phone-ai-window-air-kit.zip -d /tmp && bash /tmp/phone-ai-window-air-kit/install_on_mac.sh
```

> - 若该 Mac 之前已装过 `feishu-codex-bridge`，脚本会自动定位原目录、备份旧代码并**完整保留原有 `.env` 和聊天记录**。
> - 安装完成后，首次在手机上打开「显示在其他应用上层」悬浮窗权限即可使用。
> - Mac 浏览器随时可访问 `http://127.0.0.1:4370/console`。
> - 如需一键物理黑屏防误触，确认 Mac 已装 `scrcpy`（`brew install scrcpy`）。
