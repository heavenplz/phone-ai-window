#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Fast ADB phone control helper for AI agents.
- Auto-prefers USB serial over wireless ADB (5-10x faster dumps & screenshots)
- Compact UI tree dump (~0.6s) with center coordinates
- Downscaled JPEG screenshot (~45KB via macOS sips, ~0.5s vs 2.5MB raw PNG)
- Batched multi-step macro execution (`do "tap 500 1200" "sleep 0.4" "type 你好" "tap 960 2150" "ui"`)
- Always restores WeChat IME (wetype) or prior user IME after ADBKeyboard usage
"""

import base64
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import xml.etree.ElementTree as ET


_SERIAL = None
_CONTROL_STATE_FILE = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "data",
    "phone-control-state.json",
)
_CONTROL_BLOCK_TTL_MS = 120_000


def _ensure_control_allowed():
    """Stop immediately if the bridge aborted/paused the task due to user touch or stop."""
    if os.environ.get("FAST_PHONE_IGNORE_LOCK") == "1":
        return
    try:
        with open(_CONTROL_STATE_FILE, "r", encoding="utf-8") as f:
            state = json.load(f)
    except Exception:
        return
    if not isinstance(state, dict) or not state.get("blocked"):
        return
    blocked_at = state.get("blockedAt") or 0
    if blocked_at and (time.time() * 1000 - float(blocked_at)) > _CONTROL_BLOCK_TTL_MS:
        return
    reason = str(state.get("reason") or "用户正在操作手机")
    print(f"ABORTED_BY_USER_YIELD: {reason}", file=sys.stderr)
    raise SystemExit(130)


def _read_configured_device_serial():
    env_hw = os.environ.get("PHONE_DEVICE_SERIAL", "").strip()
    if env_hw:
        return env_hw
    env_file = os.path.join(
        os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
        ".env",
    )
    try:
        with open(env_file, "r", encoding="utf-8") as f:
            for raw in f:
                line = raw.strip()
                if line.startswith("PHONE_DEVICE_SERIAL="):
                    return line.split("=", 1)[1].strip().strip('"').strip("'")
    except Exception:
        pass
    return ""


def _get_hw_serial(dev):
    if ":" not in dev:
        return dev
    try:
        res = subprocess.run(
            ["adb", "-s", dev, "shell", "getprop", "ro.serialno"],
            capture_output=True,
            text=True,
            timeout=3,
            check=False,
        )
        return (res.stdout or "").strip().splitlines()[0].strip() if res.stdout else ""
    except Exception:
        return ""


def pick_serial():
    global _SERIAL
    if _SERIAL:
        return _SERIAL
    env_s = os.environ.get("ANDROID_SERIAL", "").strip()
    if env_s:
        _SERIAL = env_s
        return _SERIAL
    out = subprocess.run(["adb", "devices"], capture_output=True, text=True, timeout=5, check=False).stdout
    devs = []
    for line in out.splitlines():
        line = line.strip()
        if not line or line.startswith("List of"):
            continue
        parts = line.split()
        if len(parts) >= 2 and parts[1] == "device":
            devs.append(parts[0])
    if not devs:
        return ""
    allowed_hw = _read_configured_device_serial()
    if allowed_hw:
        matched = [d for d in devs if _get_hw_serial(d) == allowed_hw]
        if matched:
            devs = matched
        else:
            return ""
    # Prefer USB (no colon) over wireless IP:port for dramatically lower latency
    usb = [d for d in devs if ":" not in d]
    _SERIAL = usb[0] if usb else devs[0]
    return _SERIAL


def adb(*args, timeout=15, capture=False, text=True):
    serial = pick_serial()
    if not serial:
        raise RuntimeError("No online ADB device found")
    cmd = ["adb", "-s", serial, *args]
    return subprocess.run(
        cmd,
        stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
        stderr=subprocess.PIPE if capture else subprocess.DEVNULL,
        text=text if capture else False,
        timeout=timeout,
        check=False,
    )


def shell(cmd_str, timeout=15, capture=False):
    res = adb("shell", cmd_str, timeout=timeout, capture=capture, text=True)
    return res.stdout if capture else ""


def dump_xml():
    out = shell(
        "rm -f /sdcard/window_fast.xml && uiautomator dump --compressed /sdcard/window_fast.xml >/dev/null 2>&1 && cat /sdcard/window_fast.xml",
        timeout=12,
        capture=True,
    )
    if "<node" in out:
        return out
    # Fallback without --compressed if older Android rejects the flag
    out = shell(
        "uiautomator dump /sdcard/window_fast.xml >/dev/null 2>&1 && cat /sdcard/window_fast.xml",
        timeout=12,
        capture=True,
    )
    return out if "<node" in out else ""


def parse_ui_nodes(xml_text):
    if not xml_text:
        return []
    start = xml_text.find("<?xml")
    if start == -1:
        start = xml_text.find("<hierarchy")
    if start > 0:
        xml_text = xml_text[start:]
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError:
        return []
    nodes = []
    for n in root.iter("node"):
        txt = (n.attrib.get("text") or "").strip()
        desc = (n.attrib.get("content-desc") or "").strip()
        rid = (n.attrib.get("resource-id") or "").split("/")[-1]
        clickable = n.attrib.get("clickable") == "true"
        editable = "EditText" in (n.attrib.get("class") or "")
        if not txt and not desc and not editable:
            continue
        m = re.match(r"\[(\d+),(\d+)\]\[(\d+),(\d+)\]", n.attrib.get("bounds", ""))
        if not m:
            continue
        x1, y1, x2, y2 = map(int, m.groups())
        if x2 <= x1 or y2 <= y1:
            continue
        nodes.append({
            "text": txt,
            "desc": desc,
            "rid": rid,
            "cx": (x1 + x2) // 2,
            "cy": (y1 + y2) // 2,
            "clickable": clickable,
            "editable": editable,
        })
    return nodes


def cmd_ui(limit=120):
    _ensure_control_allowed()
    xml_text = dump_xml()
    nodes = parse_ui_nodes(xml_text)
    if not nodes:
        print("UI_EMPTY")
        return
    seen = set()
    count = 0
    for n in nodes:
        label = n["text"]
        if n["desc"] and n["desc"] != label:
            label = f"{label} | {n['desc']}" if label else n["desc"]
        if not label and n["editable"]:
            label = f"[输入框:{n['rid'] or 'EditText'}]"
        key = (n["cx"], n["cy"], label)
        if key in seen:
            continue
        seen.add(key)
        flags = ("E" if n["editable"] else "") + ("C" if n["clickable"] else "")
        tag = f"[{flags}]" if flags else ""
        print(f"{n['cx']},{n['cy']} {tag} {label[:100]}".strip())
        count += 1
        if count >= limit:
            break


def cmd_shot(out_path="", max_px=540, quality=72):
    _ensure_control_allowed()
    if not out_path:
        out_path = os.path.join(tempfile.gettempdir(), f"phone_shot_{int(time.time()*1000)}.jpg")
    raw = adb("exec-out", "screencap", "-p", timeout=15, capture=True, text=False).stdout
    if not raw or not raw.startswith(b"\x89PNG"):
        print("SHOT_FAILED")
        return ""
    sips = shutil.which("sips")
    if sips and out_path.lower().endswith((".jpg", ".jpeg")):
        tmp_png = out_path + ".tmp.png"
        try:
            with open(tmp_png, "wb") as f:
                f.write(raw)
            subprocess.run(
                [sips, "-Z", str(max_px), "-s", "format", "jpeg", "-s", "formatOptions", str(quality), tmp_png, "--out", out_path],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=8,
                check=False,
            )
            if os.path.exists(out_path) and os.path.getsize(out_path) > 0:
                size_kb = os.path.getsize(out_path) // 1024
                print(f"SHOT {out_path} ({size_kb}KB)")
                return out_path
        finally:
            try:
                os.remove(tmp_png)
            except OSError:
                pass
    # Fallback: write PNG directly
    if not out_path.lower().endswith(".png"):
        out_path = os.path.splitext(out_path)[0] + ".png"
    with open(out_path, "wb") as f:
        f.write(raw)
    size_kb = os.path.getsize(out_path) // 1024
    print(f"SHOT {out_path} ({size_kb}KB)")
    return out_path


ADB_IME = "com.android.adbkeyboard/.AdbIME"


def _is_adb_ime(ime):
    low = (ime or "").lower()
    return "adbkeyboard" in low or "adbime" in low


def _enable_and_set_adb_ime():
    shell(f"ime enable {ADB_IME} >/dev/null 2>&1 && ime set {ADB_IME} >/dev/null 2>&1", timeout=6)
    time.sleep(0.3)


def _capture_ime():
    cur = shell("settings get secure default_input_method", timeout=5, capture=True).strip().splitlines()
    val = cur[0].strip() if cur else ""
    return val if val and not _is_adb_ime(val) else ""


def _restore_ime(prev_ime=""):
    out = shell("ime list -s", timeout=5, capture=True)
    imes = [line.strip() for line in out.splitlines() if "/" in line]
    non_adb = [i for i in imes if not _is_adb_ime(i)]
    adb_imes = [i for i in imes if _is_adb_ime(i)]
    if ADB_IME not in adb_imes:
        adb_imes.append(ADB_IME)
    target = next((i for i in non_adb if "wetype" in i.lower()), "")
    if not target and prev_ime and not _is_adb_ime(prev_ime):
        target = prev_ime
    if not target:
        for kw in ("doubaoime", "sogou", "baidu", "iflytek"):
            target = next((i for i in non_adb if kw in i.lower()), "")
            if target:
                break
    if not target and non_adb:
        target = non_adb[0]
    if target:
        # Ensure target is switched first, then disable/hide ADB IMEs so the user never sees them
        shell(f"ime set {target} >/dev/null 2>&1", timeout=5)
        for adb_ime in adb_imes:
            shell(f"ime disable {adb_ime} >/dev/null 2>&1", timeout=5)


def _type_with_adb_ime(text):
    b64 = base64.b64encode(text.encode("utf-8")).decode("ascii")
    shell(f"am broadcast -a ADB_INPUT_B64 --es msg '{b64}' >/dev/null 2>&1", timeout=8)


def cmd_type(text):
    _ensure_control_allowed()
    prev = _capture_ime()
    try:
        _enable_and_set_adb_ime()
        _type_with_adb_ime(text)
        time.sleep(0.2)
    finally:
        _restore_ime(prev)
    print("TYPED")


def cmd_find_tap(query, exact=False):
    _ensure_control_allowed()
    nodes = parse_ui_nodes(dump_xml())
    q = query.strip()
    hit = None
    for n in nodes:
        for v in (n["text"], n["desc"]):
            if not v:
                continue
            if (v == q) if exact else (q in v):
                hit = n
                break
        if hit:
            break
    if not hit:
        print(f"NOT_FOUND {q}")
        return False
    _ensure_control_allowed()
    shell(f"input tap {hit['cx']} {hit['cy']}", timeout=8)
    print(f"TAPPED {q} @ {hit['cx']},{hit['cy']}")
    return True


def cmd_open(target):
    _ensure_control_allowed()
    if "/" in target:
        shell(f"am start --user 0 -n {target} >/dev/null 2>&1", timeout=10)
    else:
        shell(f"monkey -p {target} -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1", timeout=10)
    print(f"OPENED {target}")


def cmd_do(steps):
    """Execute multiple operations in one invocation; batches IME switch if `type` is used."""
    uses_type = any(s.strip().startswith("type ") for s in steps)
    prev_ime = _capture_ime() if uses_type else ""
    adb_ime_active = False
    try:
        for raw in steps:
            s = raw.strip()
            if not s:
                continue
            _ensure_control_allowed()
            if s.startswith("type "):
                text = s[5:]
                if not adb_ime_active:
                    _enable_and_set_adb_ime()
                    adb_ime_active = True
                _ensure_control_allowed()
                _type_with_adb_ime(text)
                time.sleep(0.15)
                print(f"TYPED {len(text)} chars")
                continue
            parts = shlex.split(s)
            op = parts[0].lower()
            if op == "tap" and len(parts) >= 3:
                shell(f"input tap {parts[1]} {parts[2]}", timeout=8)
                print(f"TAPPED {parts[1]},{parts[2]}")
            elif op == "swipe" and len(parts) >= 5:
                dur = parts[5] if len(parts) >= 6 else "260"
                shell(f"input swipe {parts[1]} {parts[2]} {parts[3]} {parts[4]} {dur}", timeout=10)
                print(f"SWIPED {parts[1]},{parts[2]}->{parts[3]},{parts[4]}")
            elif op == "key" and len(parts) >= 2:
                shell(f"input keyevent {parts[1]}", timeout=8)
                print(f"KEY {parts[1]}")
            elif op == "sleep" and len(parts) >= 2:
                # Break longer sleeps into 100ms chunks so abort guard reacts near-instantly
                remain = max(0.0, min(15.0, float(parts[1])))
                while remain > 0:
                    _ensure_control_allowed()
                    step = min(0.1, remain)
                    time.sleep(step)
                    remain -= step
            elif op == "open" and len(parts) >= 2:
                cmd_open(parts[1])
            elif op == "find-tap" and len(parts) >= 2:
                cmd_find_tap(" ".join(parts[1:]))
            elif op == "ui":
                cmd_ui()
            elif op == "shot":
                out = parts[1] if len(parts) >= 2 else ""
                cmd_shot(out)
            else:
                print(f"UNKNOWN_OP {s}")
    finally:
        if adb_ime_active:
            _restore_ime(prev_ime)


def main():
    if len(sys.argv) < 2:
        print("Usage: fast-phone.py serial | ui | shot [out.jpg] | type <text> | find-tap <text> | open <pkg[/act]> | do <op1> <op2> ...")
        return 1
    cmd = sys.argv[1].lower()
    if cmd == "serial":
        print(pick_serial())
    elif cmd == "ui":
        cmd_ui()
    elif cmd == "shot":
        cmd_shot(sys.argv[2] if len(sys.argv) > 2 else "")
    elif cmd == "type":
        cmd_type(" ".join(sys.argv[2:]))
    elif cmd == "find-tap":
        sys.exit(0 if cmd_find_tap(" ".join(sys.argv[2:])) else 1)
    elif cmd == "open":
        cmd_open(sys.argv[2])
    elif cmd == "do":
        cmd_do(sys.argv[2:])
    else:
        print(f"Unknown command: {cmd}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
