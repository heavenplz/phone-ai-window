#!/usr/bin/env bash
# 在另一台 Mac（如 MacBook Air）上一键部署：
#   1. 自动更新（或全新安装）feishu-codex-bridge 实时悬浮窗后端（保留已有 .env 和 data/）
#   2. 重启后台 LaunchAgent 常驻服务，自动维持 ADB 反向隧道 (phone 127.0.0.1:4370 -> Mac 127.0.0.1:4370)
#   3. 自动向已连接的 Android 手机安装「AI 控制窗」APK 并打开权限引导页
set -euo pipefail

KIT_DIR="$(cd "$(dirname "$0")" && pwd)"
PLIST="$HOME/Library/LaunchAgents/com.codex.feishu-bridge.plist"
TARGET_DIR="${1:-}"

detect_existing_bridge_dir() {
  # 1. 优先从已安装的 LaunchAgent plist 里读取真实路径
  if [ -f "$PLIST" ]; then
    local wd
    wd="$(/usr/libexec/PlistBuddy -c 'Print :WorkingDirectory' "$PLIST" 2>/dev/null || true)"
    if [ -n "$wd" ] && [ -f "$wd/server.js" ]; then
      echo "$wd"
      return 0
    fi
    local arg2
    arg2="$(/usr/libexec/PlistBuddy -c 'Print :ProgramArguments:2' "$PLIST" 2>/dev/null || true)"
    if [[ "$arg2" =~ cd\ \'([^\']+)\' ]]; then
      local parsed="${BASH_REMATCH[1]}"
      if [ -f "$parsed/server.js" ]; then
        echo "$parsed"
        return 0
      fi
    fi
  fi

  # 2. 扫描常见目录
  for candidate in \
    "$HOME/Documents/New project/feishu-codex-bridge" \
    "$HOME/feishu-codex-bridge" \
    "$HOME/projects/feishu-codex-bridge" \
    "$HOME/Desktop/feishu-codex-bridge"; do
    if [ -f "$candidate/server.js" ]; then
      echo "$candidate"
      return 0
    fi
  done
  return 1
}

if [ -z "$TARGET_DIR" ]; then
  TARGET_DIR="$(detect_existing_bridge_dir || true)"
fi
if [ -z "$TARGET_DIR" ]; then
  TARGET_DIR="$HOME/feishu-codex-bridge"
fi

echo "==> 目标后端目录: $TARGET_DIR"
mkdir -p "$TARGET_DIR/scripts" "$TARGET_DIR/launchd" "$TARGET_DIR/test" "$TARGET_DIR/data"

if [ -f "$TARGET_DIR/server.js" ]; then
  BACKUP_DIR="$TARGET_DIR/backup-before-console-$(date +%Y%m%d-%H%M%S)"
  mkdir -p "$BACKUP_DIR"
  for f in server.js console-hub.js console-web.html gemini-runner.js phone-estop.js bridge-runtime.js voice-runtime.js package.json; do
    [ -f "$TARGET_DIR/$f" ] && cp "$TARGET_DIR/$f" "$BACKUP_DIR/$f"
  done
  echo "==> 已备份旧代码到: $BACKUP_DIR（保留你原有的 .env 和聊天记录 data/）"
fi

echo "==> 1. 同步最新版桥接与实时悬浮窗控制台代码"
for f in server.js console-hub.js console-web.html gemini-runner.js phone-estop.js bridge-runtime.js voice-runtime.js package.json package-lock.json .env.example .gitignore README.md; do
  cp "$KIT_DIR/bridge/$f" "$TARGET_DIR/$f"
done
cp "$KIT_DIR/bridge/scripts/"* "$TARGET_DIR/scripts/"
cp "$KIT_DIR/bridge/launchd/"* "$TARGET_DIR/launchd/"
cp "$KIT_DIR/bridge/test/"*.test.js "$TARGET_DIR/test/"
chmod +x "$TARGET_DIR/scripts/install-launch-agent.sh"
[ -f "$TARGET_DIR/scripts/fast-phone.py" ] && chmod +x "$TARGET_DIR/scripts/fast-phone.py"

if [ ! -f "$TARGET_DIR/.env" ]; then
  echo "==> 首次安装：生成默认 .env（纯悬浮窗模式；如需同时接飞书，再填 FEISHU_APP_ID/SECRET 并改回 websocket）"
  cp "$TARGET_DIR/.env.example" "$TARGET_DIR/.env"
  python3 - "$TARGET_DIR/.env" <<'PY'
import secrets, sys
from pathlib import Path
p = Path(sys.argv[1])
txt = p.read_text(encoding="utf-8")
txt = txt.replace("FEISHU_EVENT_MODE=websocket", "FEISHU_EVENT_MODE=none")
txt = txt.replace("PHONE_ESTOP_ENABLED=0", "PHONE_ESTOP_ENABLED=1")
txt = txt.rstrip() + f"\nGEMINI_CLI_TIMEOUT_MS=0\nCONSOLE_TAILSCALE=1\nCONSOLE_TOKEN={secrets.token_hex(24)}\n"
p.write_text(txt, encoding="utf-8")
p.chmod(0o600)
PY
else
  # 已有 .env：仅补齐缺失的悬浮窗与提速配置，不动其他配置
  python3 - "$TARGET_DIR/.env" <<'PY'
import secrets, sys
from pathlib import Path
p = Path(sys.argv[1])
txt = p.read_text(encoding="utf-8")
changed = False
if "CONSOLE_TOKEN=" not in txt:
    txt = txt.rstrip() + f"\nCONSOLE_TOKEN={secrets.token_hex(24)}\n"
    changed = True
if "CONSOLE_TAILSCALE=" not in txt:
    txt = txt.rstrip() + "\nCONSOLE_TAILSCALE=1\n"
    changed = True
if "GEMINI_CLI_MODEL=" not in txt:
    txt = txt.rstrip() + "\nGEMINI_CLI_MODEL=gemini-4-hydrogen-medium\n"
    changed = True
if "GEMINI_WARM_POOL=" not in txt:
    txt = txt.rstrip() + "\nGEMINI_WARM_POOL=1\n"
    changed = True
if changed:
    p.write_text(txt, encoding="utf-8")
    p.chmod(0o600)
PY
fi

echo "==> 2. 检查 Node.js、依赖与单元测试"
if ! command -v node >/dev/null 2>&1; then
  echo "❌ 未检测到 node，请先运行: brew install node"
  exit 1
fi
if [ ! -d "$TARGET_DIR/node_modules/@larksuiteoapi" ]; then
  echo "正在安装 npm 依赖..."
  (cd "$TARGET_DIR" && npm install)
fi
(cd "$TARGET_DIR" && npm run check && npm test)

echo "==> 3. 安装/重启 macOS 常驻后台服务 (com.codex.feishu-bridge)"
if [ -f "$PLIST" ]; then
  launchctl kickstart -k "gui/$(id -u)/com.codex.feishu-bridge" || bash "$TARGET_DIR/scripts/install-launch-agent.sh"
else
  bash "$TARGET_DIR/scripts/install-launch-agent.sh"
fi
sleep 1.5
PORT="$(awk -F= '/^PORT=/{print $2}' "$TARGET_DIR/.env" 2>/dev/null | tr -d '"\r\n' | head -n 1)"
PORT="${PORT:-4370}"
echo "健康检查:"
curl -sS --noproxy '*' "http://127.0.0.1:${PORT}/health" || true
echo ""

echo "==> 4. 检查 ADB / scrcpy 并安装手机「AI 控制窗」APK"
if ! command -v scrcpy >/dev/null 2>&1; then
  echo "⚠️ 未检测到 scrcpy（一键黑屏防误触需要）。如需黑屏功能，请运行: brew install scrcpy"
fi
if ! command -v adb >/dev/null 2>&1; then
  echo "⚠️ 未检测到 adb，请运行: brew install android-platform-tools，然后重跑本脚本或手动安装 PhoneAIWindow.apk"
  exit 0
fi

SERIAL="$(adb devices | awk 'NR>1 && $2=="device" {print $1; exit}')"
if [ -z "$SERIAL" ]; then
  echo "⚠️ 当前未检测到在线 ADB 手机。请先 USB/无线连接第二台手机，然后执行："
  echo "   adb install -r \"$KIT_DIR/PhoneAIWindow.apk\""
  echo "   adb reverse tcp:${PORT} tcp:${PORT}"
  echo "   adb shell am start -n com.quanquan.phoneaiwindow/.MainActivity"
  exit 0
fi

echo "检测到手机: $SERIAL"
if ! adb -s "$SERIAL" install --user 0 -r "$KIT_DIR/PhoneAIWindow.apk" 2>/dev/null; then
  adb -s "$SERIAL" install -r "$KIT_DIR/PhoneAIWindow.apk"
fi

# 若手机尚未安装 ADBKeyboard（AI 输入中文所需），顺手安装并启用，但不改动用户当前输入法
if [ -f "$KIT_DIR/ADBKeyboard.apk" ]; then
  if ! adb -s "$SERIAL" shell "pm path com.android.adbkeyboard" 2>/dev/null | grep -q "package:"; then
    echo "正在为手机安装 ADBKeyboard（供 AI 输入中文，用完自动切回微信输入法）..."
    if ! adb -s "$SERIAL" install --user 0 -r "$KIT_DIR/ADBKeyboard.apk" 2>/dev/null; then
      adb -s "$SERIAL" install -r "$KIT_DIR/ADBKeyboard.apk" || true
    fi
  fi
  adb -s "$SERIAL" shell "ime enable com.android.adbkeyboard/.AdbIME" >/dev/null 2>&1 || true
fi

adb -s "$SERIAL" reverse "tcp:${PORT}" "tcp:${PORT}"
adb -s "$SERIAL" shell "am start --user 0 -n com.quanquan.phoneaiwindow/.MainActivity" || \
  adb -s "$SERIAL" shell "am start -n com.quanquan.phoneaiwindow/.MainActivity" || true

echo ""
echo "✅ 全部部署完成！"
echo "   • Mac 浏览器控制台: http://127.0.0.1:${PORT}/console"
echo "   • 手机端: 已打开「AI 控制窗」，首次请在手机上开启「显示在其他应用上层」悬浮窗权限即可！"
