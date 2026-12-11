#!/usr/bin/env bash
# 将 Mac 端实时控制台 + 手机原生悬浮窗 APK 打包为可直接传到 MacBook Air 的一键安装包
set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")" && pwd)"
BRIDGE_DIR="/Users/quanquan/Documents/New project/feishu-codex-bridge"
DIST_DIR="$APP_DIR/dist"
KIT_NAME="phone-ai-window-air-kit"
KIT_DIR="$DIST_DIR/$KIT_NAME"
ZIP_PATH="$DIST_DIR/$KIT_NAME.zip"

echo "==> 1. 构建通用版 PhoneAIWindow.apk（默认 127.0.0.1:4370 走 ADB 反向隧道，原生兼容大白大白/小白小白，不含任何本机密钥）"
bash "$APP_DIR/build.sh" "http://127.0.0.1:4370" "" ""

echo "==> 2. 组装一键部署包: $KIT_DIR"
rm -rf "$KIT_DIR" "$ZIP_PATH"
mkdir -p "$KIT_DIR/bridge/scripts" "$KIT_DIR/bridge/launchd" "$KIT_DIR/bridge/test"

cp "$APP_DIR/build/PhoneAIWindow.apk" "$KIT_DIR/PhoneAIWindow.apk"
if [ -f "$APP_DIR/assets/ADBKeyboard.apk" ]; then
  cp "$APP_DIR/assets/ADBKeyboard.apk" "$KIT_DIR/ADBKeyboard.apk"
fi

for f in server.js console-hub.js console-web.html gemini-runner.js phone-estop.js process-tree.js bridge-runtime.js voice-runtime.js package.json package-lock.json .env.example .gitignore README.md; do
  cp "$BRIDGE_DIR/$f" "$KIT_DIR/bridge/$f"
done
find "$BRIDGE_DIR/scripts" -maxdepth 1 -type f -exec cp {} "$KIT_DIR/bridge/scripts/" \;
cp "$BRIDGE_DIR/launchd/"* "$KIT_DIR/bridge/launchd/"
cp "$BRIDGE_DIR/test/"*.test.js "$KIT_DIR/bridge/test/"

cat > "$KIT_DIR/install_on_mac.sh" <<'INSTALL_EOF'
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
    "$HOME/Antigravity/feishu-codex-bridge" \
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
  for f in server.js console-hub.js console-web.html gemini-runner.js phone-estop.js process-tree.js bridge-runtime.js voice-runtime.js package.json; do
    [ -f "$TARGET_DIR/$f" ] && cp "$TARGET_DIR/$f" "$BACKUP_DIR/$f"
  done
  echo "==> 已备份旧代码到: $BACKUP_DIR（保留你原有的 .env 和聊天记录 data/）"
fi

# 若旧版曾把唤醒词「小白小白」直接改写在 voice-runtime.js 而未写入 .env，覆盖前自动保留到 .env
if [ -f "$TARGET_DIR/.env" ] && [ -f "$TARGET_DIR/voice-runtime.js" ] && ! grep -q '^VOICE_WAKE_WORD=' "$TARGET_DIR/.env"; then
  if grep -q 'VOICE_WAKE_WORD || "小白小白"' "$TARGET_DIR/voice-runtime.js"; then
    printf '\nVOICE_WAKE_WORD=小白小白\n' >> "$TARGET_DIR/.env"
    chmod 600 "$TARGET_DIR/.env"
    echo "==> 检测到原机器为「小白小白」，已自动写入 .env 的 VOICE_WAKE_WORD=小白小白"
  fi
fi

echo "==> 1. 同步最新版桥接与实时悬浮窗控制台代码"
for f in server.js console-hub.js console-web.html gemini-runner.js phone-estop.js process-tree.js bridge-runtime.js voice-runtime.js package.json package-lock.json .env.example .gitignore README.md; do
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
REMOTE_PORT="$(awk -F= '/^PHONE_REVERSE_REMOTE_PORT=/{print $2}' "$TARGET_DIR/.env" 2>/dev/null | tr -d '"\r\n' | head -n 1)"
REMOTE_PORT="${REMOTE_PORT:-$PORT}"
WAKE_WORD="$(awk -F= '/^VOICE_WAKE_WORD=/{print $2}' "$TARGET_DIR/.env" 2>/dev/null | tr -d '"\r\n' | head -n 1)"
PINNED_HW_SERIAL="$(awk -F= '/^PHONE_DEVICE_SERIAL=/{print $2}' "$TARGET_DIR/.env" 2>/dev/null | tr -d '"\r\n' | head -n 1)"
PREF_SERIAL="$(awk -F= '/^PHONE_ESTOP_SERIAL=/{print $2}' "$TARGET_DIR/.env" 2>/dev/null | tr -d '"\r\n' | head -n 1)"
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

pick_target_serial() {
  local all_devs usb_match any_match dev hw
  all_devs="$(adb devices | awk 'NR>1 && $2=="device" {print $1}')"
  [ -z "$all_devs" ] && return 0

  if [ -n "$PINNED_HW_SERIAL" ]; then
    usb_match=""
    any_match=""
    while IFS= read -r dev; do
      [ -z "$dev" ] && continue
      if [ "$dev" = "$PINNED_HW_SERIAL" ]; then
        echo "$dev"
        return 0
      fi
      hw="$(adb -s "$dev" shell getprop ro.serialno 2>/dev/null | tr -d '\r\n ' || true)"
      if [ "$hw" = "$PINNED_HW_SERIAL" ]; then
        if [[ "$dev" != *:* ]]; then
          usb_match="$dev"
        elif [ -z "$any_match" ]; then
          any_match="$dev"
        fi
      fi
    done <<< "$all_devs"
    if [ -n "$usb_match" ]; then echo "$usb_match"; return 0; fi
    if [ -n "$any_match" ]; then echo "$any_match"; return 0; fi
    return 1
  fi

  if [ -n "$PREF_SERIAL" ] && printf '%s\n' "$all_devs" | grep -Fxq "$PREF_SERIAL"; then
    echo "$PREF_SERIAL"
    return 0
  fi

  # 优先选 USB 设备，其次选第一个无线设备
  usb_match="$(printf '%s\n' "$all_devs" | awk 'index($0, ":") == 0 {print; exit}')"
  if [ -n "$usb_match" ]; then
    echo "$usb_match"
  else
    printf '%s\n' "$all_devs" | head -n 1
  fi
}

SERIAL="$(pick_target_serial || true)"
if [ -z "$SERIAL" ]; then
  if [ -n "$PINNED_HW_SERIAL" ]; then
    echo "⚠️ .env 已绑定硬件序列号 PHONE_DEVICE_SERIAL=${PINNED_HW_SERIAL}，但当前 adb devices 未发现该手机（已拒绝误装到其他手机）。"
  else
    echo "⚠️ 当前未检测到在线 ADB 手机。请先 USB/无线连接第二台手机，然后执行："
  fi
  echo "   adb install -r \"$KIT_DIR/PhoneAIWindow.apk\""
  echo "   adb reverse tcp:${REMOTE_PORT} tcp:${PORT}"
  echo "   adb shell am start -n com.quanquan.phoneaiwindow/.MainActivity"
  exit 0
fi

echo "检测到目标手机: $SERIAL"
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

adb -s "$SERIAL" reverse "tcp:${REMOTE_PORT}" "tcp:${PORT}"
AM_EXTRAS="--es server_url http://127.0.0.1:${REMOTE_PORT}"
if [ -n "$WAKE_WORD" ]; then
  WAKE_ARG="$WAKE_WORD"
  case "$WAKE_WORD" in
    *小白*) WAKE_ARG="xiaobai" ;;
    *大白*) WAKE_ARG="dabai" ;;
  esac
  AM_EXTRAS="${AM_EXTRAS} --es expected_wake_word ${WAKE_ARG}"
fi
adb -s "$SERIAL" shell "am start --user 0 -n com.quanquan.phoneaiwindow/.MainActivity ${AM_EXTRAS}" || \
  adb -s "$SERIAL" shell "am start -n com.quanquan.phoneaiwindow/.MainActivity ${AM_EXTRAS}" || true

echo ""
echo "✅ 全部部署完成！"
echo "   • Mac 浏览器控制台: http://127.0.0.1:${PORT}/console"
echo "   • 手机端隧道: 127.0.0.1:${REMOTE_PORT} -> Mac 127.0.0.1:${PORT}（唤醒词: ${WAKE_WORD:-自动跟随后端}）"
echo "   • 手机端: 已打开「AI 控制窗」，首次请在手机上开启「显示在其他应用上层」悬浮窗权限即可！"
INSTALL_EOF
chmod +x "$KIT_DIR/install_on_mac.sh"

cat > "$KIT_DIR/INSTALL_AIR.md" <<'DOC_EOF'
# 另一台 Mac（MacBook Air）+ 手机 一键安装指南

这套安装包包含：
- `bridge/`：最新版通用控制后端（实时悬浮窗 + 流式进度 + 暂停/继续/停止/纠偏 + 黑屏防误触 + ADB 反向隧道自动保活；兼容原有飞书通道）
- `PhoneAIWindow.apk`：通用版原生 Android 悬浮窗 App（默认走 `127.0.0.1:4370` ADB 反向隧道，绕开 Clash 等代理，无需在 Air 上安装 Android SDK）
- `install_on_mac.sh`：一键部署脚本

## 3 步完成部署

1. **连接手机**：把 Air 要操控的那台手机通过 USB 或无线 ADB（局域网 / Tailscale）连上 MacBook Air（在 Air 终端运行 `adb devices` 能看到 `device` 即可；如需一键黑屏防误触，提前 `brew install scrcpy`）。
2. **解压并一键运行**：
   ```bash
   unzip phone-ai-window-air-kit.zip
   cd phone-ai-window-air-kit
   bash install_on_mac.sh
   ```
   - 如果 Air 上之前已经装过 `feishu-codex-bridge`，脚本会自动定位原目录、备份旧代码、**完整保留 Air 原有的 `.env`（飞书配置）和聊天记录**，只升级代码并重启后台服务。
   - 如果 Air 上还没装过，脚本会自动装到 `~/feishu-codex-bridge` 并以纯悬浮窗模式启动。
3. **手机点 1 下授权**：
   - 脚本会自动把 **「AI 控制窗」** 装到手机上并打开引导页。
   - 在手机上点蓝色按钮开启 **「显示在其他应用上层」** 权限后返回，悬浮控制窗即刻弹出！
   - 顶部点 **「—」** 最小化成贴边悬浮球后台运行，点悬浮球 0 延迟恢复窗口。
   - Air 电脑浏览器随时可打开 `http://127.0.0.1:4370/console`。
DOC_EOF

echo "==> 3. 压缩打包为 $ZIP_PATH"
(cd "$DIST_DIR" && zip -qr "$ZIP_PATH" "$KIT_NAME")
ls -lh "$ZIP_PATH"
echo "✅ 打包完成: $ZIP_PATH"
