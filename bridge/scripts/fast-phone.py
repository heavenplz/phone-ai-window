#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Fast ADB phone control helper for AI agents.
- Auto-prefers USB serial over wireless ADB (5-10x faster dumps & screenshots)
- Compact UI tree dump (~0.6s) with center coordinates
- Downscaled JPEG screenshot (~45KB via macOS sips, ~0.5s vs 2.5MB raw PNG)
- Batched multi-step macro execution (`do "tap 500 1200" "sleep 0.4" "type 你好" "tap 960 2150" "ui"`)
- Zero-ADBKeyboard native typing: safe ASCII via chunked `input text`, Chinese/emoji via silent clipboard + `KEYCODE_PASTE` (279)
"""

import base64
import json
import math
import os
import random
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET


_SERIAL = None
_A11Y_CHECKED = False
_A11Y_ACTIVE = False
_HUMANIZE = os.environ.get("FAST_PHONE_HUMANIZE", "1").strip().lower() not in ("0", "false", "no", "off")


def _read_bridge_port():
    env_p = os.environ.get("BRIDGE_PORT", "").strip()
    if env_p.isdigit():
        return int(env_p)
    env_file = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".env")
    try:
        with open(env_file, "r", encoding="utf-8") as f:
            for raw in f:
                line = raw.strip()
                if line.startswith("PORT="):
                    val = line.split("=", 1)[1].strip().strip('"').strip("'")
                    if val.isdigit():
                        return int(val)
    except Exception:
        pass
    return 4370


def _use_a11y_fallback():
    """Automatically fall back to the built-in optional Accessibility channel when no ADB device is online."""
    global _A11Y_CHECKED, _A11Y_ACTIVE
    if os.environ.get("FAST_PHONE_FORCE_A11Y") == "1":
        return True
    if pick_serial():
        return False
    if _A11Y_CHECKED:
        return _A11Y_ACTIVE
    _A11Y_CHECKED = True
    port = _read_bridge_port()
    try:
        req = urllib.request.Request(f"http://127.0.0.1:{port}/api/console/a11y/status", method="GET")
        with urllib.request.urlopen(req, timeout=1.5) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            _A11Y_ACTIVE = bool(data.get("connected"))
    except Exception:
        _A11Y_ACTIVE = False
    return _A11Y_ACTIVE


def _a11y_exec(payload, timeout_sec=26):
    port = _read_bridge_port()
    body = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        f"http://127.0.0.1:{port}/api/console/a11y/exec",
        data=body,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        try:
            return json.loads(err.read().decode("utf-8"))
        except Exception:
            return {"ok": False, "error": f"http_{err.code}"}
    except Exception as err:
        return {"ok": False, "error": str(err)}


def _rhythm_state_path():
    serial = pick_serial() or "default"
    safe = re.sub(r"[^A-Za-z0-9_.-]+", "_", serial)
    return os.path.join(tempfile.gettempdir(), f".fast_phone_rhythm_{safe}.json")


def _load_rhythm_state():
    try:
        with open(_rhythm_state_path(), "r", encoding="utf-8") as f:
            data = json.load(f)
            return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _save_rhythm_state(state):
    try:
        tmp = _rhythm_state_path() + f".{os.getpid()}.tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(state, f)
        os.replace(tmp, _rhythm_state_path())
    except Exception:
        pass


def _human_sleep(seconds):
    """Interruptible sleep so abort/yield guards react within ~100ms."""
    remain = max(0.0, min(15.0, float(seconds)))
    while remain > 0:
        _ensure_control_allowed()
        step = min(0.1, remain)
        time.sleep(step)
        remain -= step


def _gauss_offset(max_delta):
    """2D-realistic clamped Gaussian offset (clusters naturally near center, never flat uniform box)."""
    if not _HUMANIZE or max_delta <= 0:
        return 0
    sigma = max(1.0, max_delta / 2.2)
    off = int(round(random.gauss(0.0, sigma)))
    return max(-max_delta, min(max_delta, off))


def _jitter_coord(val, delta=8):
    v = int(round(float(val)))
    if not _HUMANIZE or delta <= 0:
        return max(2, v)
    return max(2, v + _gauss_offset(delta))


def _human_reaction_gap_sec(burst_count=0):
    """Log-normal skewed human reaction time + occasional reading pause & micro-breather."""
    # Skewed base ~0.68s–1.75s (median ~1.05s)
    gap = random.lognormvariate(math.log(1.02), 0.28)
    gap = max(0.62, min(1.95, gap))
    # ~16% natural "glancing / reading" pause
    if random.random() < 0.16:
        gap += random.uniform(0.55, 1.45)
    # Every 6–9 consecutive actions, take an organic micro-breather so long chains never look metronomic
    if burst_count >= random.randint(6, 9):
        gap += random.uniform(1.10, 2.40)
    return min(4.8, gap)


def _enforce_cross_call_rhythm(op_name):
    """Prevent mechanical equidistant cadence even across separate CLI invocations."""
    if not _HUMANIZE:
        return
    st = _load_rhythm_state()
    last_ts = float(st.get("last_ts") or 0.0)
    burst = int(st.get("burst") or 0)
    now = time.time()
    if last_ts > 0 and (now - last_ts) < 12.0:
        needed = _human_reaction_gap_sec(burst)
        elapsed = now - last_ts
        if elapsed < needed:
            _human_sleep(needed - elapsed)
        if burst >= 8:
            burst = 0
    else:
        burst = 0
    st["burst"] = burst + 1
    st["last_op"] = op_name
    st["last_ts"] = time.time()
    _save_rhythm_state(st)


def _record_touch_point(x, y, op_name):
    st = _load_rhythm_state()
    st["last_ts"] = time.time()
    st["last_op"] = op_name
    st["last_x"] = int(x)
    st["last_y"] = int(y)
    _save_rhythm_state(st)


def _human_tap(cx, cy, max_dx=9, max_dy=9):
    """Humanized tap: 2D Gaussian landing + anti-same-pixel scatter + real 48–138ms finger press dwell with 0–2px micro-drift."""
    _ensure_control_allowed()
    _enforce_cross_call_rhythm("tap")
    if _use_a11y_fallback():
        res = _a11y_exec({"op": "tap", "x": int(round(float(cx))), "y": int(round(float(cy))), "dx": max_dx, "dy": max_dy})
        _record_touch_point(int(round(float(cx))), int(round(float(cy))), "tap")
        if res.get("ok"):
            return int(round(float(cx))), int(round(float(cy))), 85
        raise RuntimeError(f"a11y tap failed: {res.get('error') or res.get('output')}")
    x1 = _jitter_coord(cx, max_dx)
    y1 = _jitter_coord(cy, max_dy)

    # Anti-same-pixel guard: never tap identical pixel twice in a row within 8 seconds
    st = _load_rhythm_state()
    prev_x = st.get("last_x")
    prev_y = st.get("last_y")
    prev_ts = float(st.get("last_ts") or 0.0)
    if _HUMANIZE and prev_x is not None and prev_y is not None and (time.time() - prev_ts) < 8.0:
        if abs(x1 - int(prev_x)) <= 2 and abs(y1 - int(prev_y)) <= 2:
            nudge_x = random.choice([-1, 1]) * random.randint(3, max(4, min(8, max_dx)))
            nudge_y = random.choice([-1, 1]) * random.randint(3, max(4, min(8, max_dy)))
            x1 = max(2, x1 + nudge_x)
            y1 = max(2, y1 + nudge_y)

    if not _HUMANIZE:
        shell(f"input tap {x1} {y1}", timeout=8)
        _record_touch_point(x1, y1, "tap")
        return x1, y1, 0

    # Real finger tap has 48–138ms press dwell and 0–2px micro-drift (far below ~24px touchSlop)
    drift_x = random.choice([-2, -1, -1, 0, 0, 0, 1, 1, 2])
    drift_y = random.choice([-2, -1, -1, 0, 0, 0, 1, 1, 2])
    x2 = max(2, x1 + drift_x)
    y2 = max(2, y1 + drift_y)
    dwell_ms = int(round(max(48.0, min(138.0, random.gauss(84.0, 21.0)))))
    shell(f"input touchscreen swipe {x1} {y1} {x2} {y2} {dwell_ms}", timeout=8)
    _record_touch_point(x1, y1, "tap")
    return x1, y1, dwell_ms


def _human_swipe(x1_raw, y1_raw, x2_raw, y2_raw, raw_dur=None):
    """Humanized swipe: variable distance, Gaussian endpoints, natural thumb diagonal drift, skewed duration."""
    _ensure_control_allowed()
    _enforce_cross_call_rhythm("swipe")
    if _use_a11y_fallback():
        dur_req = 0 if raw_dur is None else int(round(float(raw_dur)))
        res = _a11y_exec({
            "op": "swipe",
            "x1": int(round(float(x1_raw))),
            "y1": int(round(float(y1_raw))),
            "x2": int(round(float(x2_raw))),
            "y2": int(round(float(y2_raw))),
            "dur": dur_req,
        })
        _record_touch_point(int(round(float(x2_raw))), int(round(float(y2_raw))), "swipe")
        if res.get("ok"):
            return int(round(float(x1_raw))), int(round(float(y1_raw))), int(round(float(x2_raw))), int(round(float(y2_raw))), dur_req or 460
        raise RuntimeError(f"a11y swipe failed: {res.get('error') or res.get('output')}")
    bx1, by1 = float(x1_raw), float(y1_raw)
    bx2, by2 = float(x2_raw), float(y2_raw)
    dx_raw = bx2 - bx1
    dy_raw = by2 - by1

    if not _HUMANIZE:
        dur = 260 if raw_dur is None else max(80, int(round(float(raw_dur))))
        shell(f"input touchscreen swipe {int(bx1)} {int(by1)} {int(bx2)} {int(by2)} {dur}", timeout=10)
        _record_touch_point(bx2, by2, "swipe")
        return int(bx1), int(by1), int(bx2), int(by2), dur

    # Slight distance variation (±8%) so repeated feed scrolls are never equidistant
    scale = random.uniform(0.92, 1.08)
    cx = (bx1 + bx2) / 2.0
    cy = (by1 + by2) / 2.0
    sx1 = cx - (dx_raw * scale) / 2.0
    sy1 = cy - (dy_raw * scale) / 2.0
    sx2 = cx + (dx_raw * scale) / 2.0
    sy2 = cy + (dy_raw * scale) / 2.0

    # Natural slight horizontal thumb drift on vertical swipes (real thumbs never move with dx==0)
    if abs(dy_raw) > 2.0 * abs(dx_raw) and abs(dy_raw) >= 120:
        thumb_drift = random.choice([-1, 1]) * random.randint(16, 48)
        sx1 += thumb_drift * -0.35
        sx2 += thumb_drift * 0.65
    elif abs(dx_raw) > 2.0 * abs(dy_raw) and abs(dx_raw) >= 120:
        thumb_drift = random.choice([-1, 1]) * random.randint(12, 34)
        sy1 += thumb_drift * -0.35
        sy2 += thumb_drift * 0.65

    x1 = _jitter_coord(sx1, 18)
    y1 = _jitter_coord(sy1, 22)
    x2 = _jitter_coord(sx2, 20)
    y2 = _jitter_coord(sy2, 24)
    dur = _jitter_duration(raw_dur)
    shell(f"input touchscreen swipe {x1} {y1} {x2} {y2} {dur}", timeout=10)
    _record_touch_point(x2, y2, "swipe")
    return x1, y1, x2, y2, dur


def _jitter_duration(raw_dur=None):
    if raw_dur is None:
        val = int(round(random.lognormvariate(math.log(465.0), 0.22)))
        return max(330, min(740, val)) if _HUMANIZE else 260
    base = max(80, int(round(float(raw_dur))))
    if not _HUMANIZE:
        return base
    factor = random.uniform(0.86, 1.36)
    return max(260, min(1450, int(round(base * factor))))


def _jitter_sleep_sec(raw_sec):
    base = max(0.0, min(15.0, float(raw_sec)))
    if not _HUMANIZE or base <= 0:
        return base
    jittered = base * random.uniform(0.92, 1.48) + random.uniform(0.10, 0.34)
    return max(0.14, min(15.0, jittered))
_CONTROL_STATE_FILE = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "data",
    "phone-control-state.json",
)
_CONTROL_BLOCK_TTL_MS = 120_000


def _ensure_control_allowed():
    """Stop immediately if the bridge aborted/paused the task due to user touch, stop, or manual control lock."""
    if os.environ.get("FAST_PHONE_IGNORE_LOCK") == "1":
        return
    try:
        with open(_CONTROL_STATE_FILE, "r", encoding="utf-8") as f:
            state = json.load(f)
    except Exception:
        return
    if not isinstance(state, dict) or not state.get("blocked"):
        return
    persistent = bool(state.get("persistent"))
    if persistent:
        reason = str(state.get("reason") or "手机端已开启「禁止电脑操控」")
        print(f"ABORTED_BY_MANUAL_LOCK: {reason}", file=sys.stderr)
        raise SystemExit(130)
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
            "w": x2 - x1,
            "h": y2 - y1,
            "clickable": clickable,
            "editable": editable,
        })
    return nodes


def cmd_ui(limit=120):
    _ensure_control_allowed()
    if _use_a11y_fallback():
        res = _a11y_exec({"op": "ui", "limit": limit})
        print(res.get("output") or "UI_EMPTY")
        return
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
    if _use_a11y_fallback():
        res = _a11y_exec({"op": "shot", "maxPx": max_px, "quality": quality})
        b64 = res.get("imageBase64") or ""
        if not res.get("ok") or not b64:
            print("SHOT_FAILED")
            return ""
        raw_jpg = base64.b64decode(b64)
        with open(out_path, "wb") as f:
            f.write(raw_jpg)
        size_kb = os.path.getsize(out_path) // 1024
        print(f"SHOT {out_path} ({size_kb}KB)")
        return out_path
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


CLIP_RECEIVER = "com.quanquan.phoneaiwindow/.ClipboardCommandReceiver"
CLIP_ACTION = "com.quanquan.phoneaiwindow.SET_CLIPBOARD"
_SAFE_ASCII_RE = re.compile(r"^[A-Za-z0-9._:@/+-]+$")


def _set_clipboard_native(text):
    b64 = base64.b64encode(text.encode("utf-8")).decode("ascii")
    out = shell(
        f"am broadcast --user 0 -n {CLIP_RECEIVER} -a {CLIP_ACTION} --es b64 '{b64}'",
        timeout=8,
        capture=True,
    )
    if "CLIP_OK:" not in out:
        raise RuntimeError(f"Silent clipboard write failed (ensure updated AI Control Window APK is installed): {out.strip()}")


def _clear_clipboard_native():
    try:
        shell(
            f"am broadcast --user 0 -n {CLIP_RECEIVER} -a {CLIP_ACTION} --ez clear true >/dev/null 2>&1",
            timeout=6,
        )
    except Exception:
        pass


def _split_human_segments(text):
    if not _HUMANIZE or len(text) <= 14:
        return [text]
    segs = []
    idx = 0
    total = len(text)
    breaks = set("，。！？；,.!?; \n")
    while idx < total:
        target = random.randint(8, 18)
        end = min(total, idx + target)
        if end < total:
            # Prefer a natural punctuation/newline boundary nearby
            look = end
            for probe in range(end, min(total, idx + 24)):
                if text[probe] in breaks:
                    look = probe + 1
                    break
            end = look
        segs.append(text[idx:end])
        idx = end
    return [s for s in segs if s]


def _type_native_no_adb_keyboard(text):
    """Type text without ADBKeyboard: pure safe ASCII via chunked input text; Chinese/Unicode via silent clipboard + KEYCODE_PASTE (279)."""
    if not text:
        return
    if _use_a11y_fallback():
        segments = _split_human_segments(text)
        for i, seg in enumerate(segments):
            _ensure_control_allowed()
            res = _a11y_exec({"op": "type", "text": seg})
            if not res.get("ok"):
                raise RuntimeError(f"a11y type failed: {res.get('error') or res.get('output')}")
            if i + 1 < len(segments):
                _human_sleep(random.uniform(0.32, 0.76) if _HUMANIZE else 0.15)
        return
    if _SAFE_ASCII_RE.match(text):
        idx = 0
        total = len(text)
        while idx < total:
            _ensure_control_allowed()
            n = random.randint(4, 9) if _HUMANIZE else total
            chunk = text[idx : idx + n]
            shell(f"input text {shlex.quote(chunk)}", timeout=8)
            idx += n
            if idx < total:
                _human_sleep(random.uniform(0.15, 0.36))
        return

    segments = _split_human_segments(text)
    try:
        for i, seg in enumerate(segments):
            _ensure_control_allowed()
            _set_clipboard_native(seg)
            _human_sleep(random.uniform(0.14, 0.28) if _HUMANIZE else 0.12)
            shell("input keyevent 279", timeout=8)  # KEYCODE_PASTE
            if i + 1 < len(segments):
                _human_sleep(random.uniform(0.32, 0.76) if _HUMANIZE else 0.15)
        _human_sleep(random.uniform(0.24, 0.45) if _HUMANIZE else 0.15)
    finally:
        _clear_clipboard_native()


def cmd_type(text):
    _ensure_control_allowed()
    _enforce_cross_call_rhythm("type")
    _type_native_no_adb_keyboard(text)
    _human_sleep(random.uniform(0.28, 0.62) if _HUMANIZE else 0.15)
    print("TYPED")


def cmd_find_tap(query, exact=False):
    _ensure_control_allowed()
    if _use_a11y_fallback():
        _enforce_cross_call_rhythm("tap")
        res = _a11y_exec({"op": "find-tap", "query": query.strip()})
        out = res.get("output") or f"NOT_FOUND {query}"
        print(out)
        return bool(res.get("ok"))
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
    dx = min(22, max(3, int(hit.get("w", 24) * 0.26)))
    dy = min(16, max(3, int(hit.get("h", 24) * 0.26)))
    tx, ty, dwell = _human_tap(hit["cx"], hit["cy"], dx, dy)
    print(f"TAPPED {q} @ {tx},{ty} ({dwell}ms)")
    return True


def cmd_open(target):
    _ensure_control_allowed()
    _enforce_cross_call_rhythm("open")
    if _use_a11y_fallback():
        res = _a11y_exec({"op": "open", "target": target})
        if _HUMANIZE:
            _human_sleep(random.uniform(0.65, 1.35))
        print(res.get("output") or f"OPENED {target}")
        return
    if "/" in target:
        shell(f"am start --user 0 -n {target} >/dev/null 2>&1", timeout=10)
    else:
        shell(f"monkey -p {target} -c android.intent.category.LAUNCHER 1 >/dev/null 2>&1", timeout=10)
    if _HUMANIZE:
        _human_sleep(random.uniform(0.65, 1.35))
    print(f"OPENED {target}")


def cmd_do(steps):
    """Execute multiple operations in one invocation without touching IMEs or ADBKeyboard."""
    for raw in steps:
        s = raw.strip()
        if not s:
            continue
        _ensure_control_allowed()
        if s.startswith("type "):
            text = s[5:]
            _enforce_cross_call_rhythm("type")
            _type_native_no_adb_keyboard(text)
            _human_sleep(random.uniform(0.32, 0.72) if _HUMANIZE else 0.15)
            print(f"TYPED {len(text)} chars")
            continue
        parts = shlex.split(s)
        op = parts[0].lower()
        if op == "tap" and len(parts) >= 3:
            tx, ty, dwell = _human_tap(parts[1], parts[2], 9, 9)
            print(f"TAPPED {tx},{ty} ({dwell}ms)")
        elif op == "swipe" and len(parts) >= 5:
            x1, y1, x2, y2, dur = _human_swipe(
                parts[1], parts[2], parts[3], parts[4], parts[5] if len(parts) >= 6 else None
            )
            print(f"SWIPED {x1},{y1}->{x2},{y2} ({dur}ms)")
        elif op == "key" and len(parts) >= 2:
            _enforce_cross_call_rhythm("key")
            if _use_a11y_fallback():
                res = _a11y_exec({"op": "key", "keycode": int(parts[1]) if parts[1].isdigit() else 0})
                print(res.get("output") or f"KEY {parts[1]}")
            else:
                shell(f"input keyevent {parts[1]}", timeout=8)
                print(f"KEY {parts[1]}")
        elif op == "sleep" and len(parts) >= 2:
            _human_sleep(_jitter_sleep_sec(parts[1]))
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
