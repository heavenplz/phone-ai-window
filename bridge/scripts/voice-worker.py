#!/usr/bin/env python3
"""
Persistent stdin/stdout JSONL voice worker for feishu-codex-bridge.
- STT: local sherpa-onnx SenseVoice (int8, zh/en/ja/ko/yue), ~120ms per command
- TTS: edge-tts neural Chinese voice (with macOS `say` + ffmpeg offline fallback)
"""
import asyncio
import json
import os
import re
import struct
import subprocess
import sys
import tempfile
import time
import wave
from pathlib import Path

import edge_tts
import sherpa_onnx

BRIDGE_DIR = Path(__file__).resolve().parent.parent
MODELS_ROOT = BRIDGE_DIR / "data" / "voice-models"
DEFAULT_VOICE = os.environ.get("VOICE_TTS_VOICE", "zh-CN-YunxiNeural")
DEFAULT_RATE = os.environ.get("VOICE_TTS_RATE", "+6%")

_asr = None
_asr_model_dir = None


def find_sense_voice_dir() -> Path | None:
    env_dir = os.environ.get("VOICE_STT_MODEL_DIR", "").strip()
    if env_dir:
        p = Path(env_dir)
        if (p / "model.int8.onnx").exists() or (p / "model.onnx").exists():
            return p
    if MODELS_ROOT.exists():
        for cand in sorted(MODELS_ROOT.glob("sherpa-onnx-sense-voice-*"), reverse=True):
            if (cand / "model.int8.onnx").exists() or (cand / "model.onnx").exists():
                return cand
    return None


def get_asr():
    global _asr, _asr_model_dir
    if _asr is not None:
        return _asr
    model_dir = find_sense_voice_dir()
    if model_dir is None:
        raise RuntimeError("SenseVoice model not found under data/voice-models")
    model_file = model_dir / "model.int8.onnx"
    if not model_file.exists():
        model_file = model_dir / "model.onnx"
    tokens_file = model_dir / "tokens.txt"
    _asr = sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=str(model_file),
        tokens=str(tokens_file),
        num_threads=4,
        use_itn=True,
        debug=False,
    )
    _asr_model_dir = model_dir
    return _asr


def read_wav_16k_mono(audio_path: Path):
    """Read 16kHz 16-bit mono WAV directly, or convert via ffmpeg if another format."""
    try:
        with wave.open(str(audio_path), "rb") as wf:
            if wf.getnchannels() == 1 and wf.getsampwidth() == 2 and wf.getframerate() == 16000:
                raw = wf.readframes(wf.getnframes())
                if not raw:
                    return [], 16000
                samples = struct.unpack(f"<{len(raw) // 2}h", raw)
                return [s / 32768.0 for s in samples], 16000
    except Exception:
        pass

    with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tf:
        tmp_wav = Path(tf.name)
    try:
        subprocess.run(
            [
                "ffmpeg", "-y", "-loglevel", "error",
                "-i", str(audio_path),
                "-ar", "16000", "-ac", "1", "-acodec", "pcm_s16le",
                "-f", "wav", str(tmp_wav),
            ],
            check=True,
            timeout=15,
        )
        with wave.open(str(tmp_wav), "rb") as wf:
            raw = wf.readframes(wf.getnframes())
            if not raw:
                return [], 16000
            samples = struct.unpack(f"<{len(raw) // 2}h", raw)
            return [s / 32768.0 for s in samples], 16000
    finally:
        try:
            tmp_wav.unlink(missing_ok=True)
        except Exception:
            pass


def clean_transcript(raw: str) -> str:
    txt = re.sub(r"<\|[^|]*\|>", "", str(raw or "")).strip()
    # Strip leading wake word if user spoke "Hi Gemini，帮我..." in one breath
    txt = re.sub(r"^(?:hi|hey|嗨|嘿|海)\s*gemini[，,、。.\s]*", "", txt, flags=re.IGNORECASE).strip()
    # Common phone-assistant homophone fix: 咸鱼 -> 闲鱼
    if "咸鱼" in txt and any(k in txt for k in ("消息", "回复", "买家", "卖", "问价", "打开", "看看", "帮我", "发", "聊", "砍价", "订单")):
        txt = txt.replace("咸鱼", "闲鱼")
    # Drop pure punctuation / meaningless 1-char filler
    if re.fullmatch(r"[，。！？、,.!?\s嗯啊哦呃呀呢]+", txt):
        return ""
    return txt


def handle_stt(req: dict) -> dict:
    t0 = time.time()
    audio_path = Path(req["audioPath"])
    if not audio_path.exists():
        return {"ok": False, "error": "audio_file_missing"}
    samples, sr = read_wav_16k_mono(audio_path)
    if len(samples) < int(sr * 0.15):
        return {"ok": True, "text": "", "elapsedMs": int((time.time() - t0) * 1000)}
    asr = get_asr()
    st = asr.create_stream()
    st.accept_waveform(sr, samples)
    asr.decode_stream(st)
    text = clean_transcript(st.result.text)
    return {
        "ok": True,
        "text": text,
        "rawText": st.result.text,
        "elapsedMs": int((time.time() - t0) * 1000),
    }


async def synth_edge_tts(text: str, voice: str, rate: str, out_path: Path):
    comm = edge_tts.Communicate(text, voice=voice, rate=rate)
    await asyncio.wait_for(comm.save(str(out_path)), timeout=10.0)


def synth_macos_fallback(text: str, out_path: Path):
    with tempfile.NamedTemporaryFile(suffix=".aiff", delete=False) as tf:
        aiff_path = Path(tf.name)
    try:
        subprocess.run(
            ["/usr/bin/say", "-v", "Tingting", "-r", "205", "-o", str(aiff_path), text],
            check=True,
            timeout=10,
        )
        subprocess.run(
            ["ffmpeg", "-y", "-loglevel", "error", "-i", str(aiff_path), "-b:a", "48k", str(out_path)],
            check=True,
            timeout=10,
        )
    finally:
        try:
            aiff_path.unlink(missing_ok=True)
        except Exception:
            pass


def handle_tts(req: dict) -> dict:
    t0 = time.time()
    text = str(req.get("text", "")).strip()
    if not text:
        return {"ok": False, "error": "empty_text"}
    voice = str(req.get("voice") or DEFAULT_VOICE).strip()
    rate = str(req.get("rate") or DEFAULT_RATE).strip()
    out_path = Path(req["outPath"])
    out_path.parent.mkdir(parents=True, exist_ok=True)

    engine = "edge-tts"
    try:
        asyncio.run(synth_edge_tts(text, voice, rate, out_path))
        if not out_path.exists() or out_path.stat().st_size < 100:
            raise RuntimeError("edge_tts_empty_output")
    except Exception:
        engine = "macos-say"
        synth_macos_fallback(text, out_path)

    return {
        "ok": True,
        "path": str(out_path),
        "bytes": out_path.stat().st_size,
        "engine": engine,
        "elapsedMs": int((time.time() - t0) * 1000),
    }


def main():
    # Pre-warm SenseVoice in background only when asked via warm op (keeps boot instant)
    sys.stdout.write(json.dumps({"ready": True, "hasSenseVoice": find_sense_voice_dir() is not None}) + "\n")
    sys.stdout.flush()

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            op = req.get("op")
            if op == "ping":
                resp = {"ok": True, "hasSenseVoice": find_sense_voice_dir() is not None}
            elif op == "warm":
                get_asr()
                resp = {"ok": True, "warmed": True}
            elif op == "stt":
                resp = handle_stt(req)
            elif op == "tts":
                resp = handle_tts(req)
            else:
                resp = {"ok": False, "error": f"unknown_op:{op}"}
        except Exception as exc:
            resp = {"ok": False, "error": str(exc)}
        resp["id"] = req_id
        sys.stdout.write(json.dumps(resp, ensure_ascii=False) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
