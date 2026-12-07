#!/usr/bin/env python3
"""
Persistent stdin/stdout JSONL voice worker for feishu-codex-bridge.
- STT: local sherpa-onnx SenseVoice (int8, zh/en/ja/ko/yue), ~120ms per command
- TTS: edge-tts neural Chinese voice (with macOS `say` + ffmpeg offline fallback)
"""
import asyncio
import concurrent.futures
import json
import math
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
_spk = None
_pool = concurrent.futures.ThreadPoolExecutor(max_workers=2)


def find_speaker_model() -> Path | None:
    env_p = os.environ.get("VOICE_SPEAKER_MODEL", "").strip()
    if env_p and Path(env_p).exists():
        return Path(env_p)
    if MODELS_ROOT.exists():
        for pat in ("3dspeaker_speech_campplus_*.onnx", "3dspeaker_speech_eres2net*.onnx", "*speaker*.onnx"):
            for cand in sorted(MODELS_ROOT.glob(pat), reverse=True):
                if cand.is_file():
                    return cand
    return None


def get_speaker_extractor():
    global _spk
    if _spk is not None:
        return _spk
    model_path = find_speaker_model()
    if model_path is None:
        return None
    cfg = sherpa_onnx.SpeakerEmbeddingExtractorConfig(
        model=str(model_path),
        num_threads=2,
        debug=False,
        provider="cpu",
    )
    _spk = sherpa_onnx.SpeakerEmbeddingExtractor(cfg)
    return _spk


def select_foreground_speech(samples, sr: int):
    """Keep only louder foreground speech frames so trailing silence / softer background TV don't dilute voiceprint."""
    frame_len = max(160, int(sr * 0.05))  # 50ms
    if len(samples) < frame_len * 12:
        return samples
    frames = []
    peak_rms = 0.0
    for i in range(0, len(samples), frame_len):
        chunk = samples[i : i + frame_len]
        if len(chunk) < frame_len // 2:
            continue
        rms = math.sqrt(sum(x * x for x in chunk) / len(chunk))
        if rms > peak_rms:
            peak_rms = rms
        frames.append((rms, chunk))
    if peak_rms <= 0.01:
        return samples
    thresh = max(peak_rms * 0.25, 0.015)
    selected = []
    for rms, chunk in frames:
        if rms >= thresh:
            selected.extend(chunk)
    # 至少保留 0.45 秒有效人声，否则退回完整音频
    return selected if len(selected) >= int(sr * 0.45) else samples


def extract_embedding_from_samples(samples, sr):
    ext = get_speaker_extractor()
    if ext is None or len(samples) < int(sr * 0.45):
        return None, 0
    t0 = time.time()
    fg = select_foreground_speech(samples, sr)
    st = ext.create_stream()
    st.accept_waveform(sr, fg)
    st.input_finished()
    emb = list(ext.compute(st))
    norm = math.sqrt(sum(x * x for x in emb)) or 1.0
    unit = [round(x / norm, 6) for x in emb]
    return unit, int((time.time() - t0) * 1000)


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
    # Strip leading wake word if user spoke "大白大白，帮我..." in one breath
    txt = re.sub(r"^(?:大白大白|大白[，,\s]+大白|大白)[，,、。.\s]*", "", txt).strip()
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
    duration_sec = round(len(samples) / float(sr or 16000), 2)
    if len(samples) < int(sr * 0.15):
        return {"ok": True, "text": "", "durationSec": duration_sec, "elapsedMs": int((time.time() - t0) * 1000)}

    want_emb = bool(req.get("withEmbedding")) and find_speaker_model() is not None
    asr = get_asr()

    def run_asr():
        st = asr.create_stream()
        st.accept_waveform(sr, samples)
        asr.decode_stream(st)
        return st.result.text

    if want_emb:
        # 并行跑 SenseVoice + 3D-Speaker 声纹提取，耗时被 STT 完全盖住（额外延迟几乎为 0ms）
        f_asr = _pool.submit(run_asr)
        f_emb = _pool.submit(extract_embedding_from_samples, samples, sr)
        raw_text = f_asr.result()
        embedding, embed_ms = f_emb.result()
    else:
        raw_text = run_asr()
        embedding, embed_ms = None, 0

    text = clean_transcript(raw_text)
    resp = {
        "ok": True,
        "text": text,
        "rawText": raw_text,
        "durationSec": duration_sec,
        "elapsedMs": int((time.time() - t0) * 1000),
    }
    if embedding is not None:
        resp["embedding"] = embedding
        resp["embedMs"] = embed_ms
    return resp


def handle_embed_only(req: dict) -> dict:
    t0 = time.time()
    audio_path = Path(req["audioPath"])
    if not audio_path.exists():
        return {"ok": False, "error": "audio_file_missing"}
    samples, sr = read_wav_16k_mono(audio_path)
    embedding, embed_ms = extract_embedding_from_samples(samples, sr)
    if not embedding:
        return {"ok": False, "error": "embedding_failed"}
    return {
        "ok": True,
        "embedding": embedding,
        "embedMs": embed_ms,
        "elapsedMs": int((time.time() - t0) * 1000),
    }


def handle_embed(req: dict) -> dict:
    t0 = time.time()
    audio_path = Path(req["audioPath"])
    if not audio_path.exists():
        return {"ok": False, "error": "audio_file_missing"}
    samples, sr = read_wav_16k_mono(audio_path)
    duration_sec = round(len(samples) / float(sr or 16000), 2)
    if len(samples) < int(sr * 0.8):
        return {"ok": False, "error": "audio_too_short", "durationSec": duration_sec}
    if find_speaker_model() is None:
        return {"ok": False, "error": "speaker_model_missing"}

    asr = get_asr()
    def run_asr():
        st = asr.create_stream()
        st.accept_waveform(sr, samples)
        asr.decode_stream(st)
        return clean_transcript(st.result.text)

    f_asr = _pool.submit(run_asr)
    f_emb = _pool.submit(extract_embedding_from_samples, samples, sr)
    text = f_asr.result()
    embedding, embed_ms = f_emb.result()
    if not embedding:
        return {"ok": False, "error": "embedding_failed", "durationSec": duration_sec}
    return {
        "ok": True,
        "embedding": embedding,
        "text": text,
        "durationSec": duration_sec,
        "embedMs": embed_ms,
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
    sys.stdout.write(json.dumps({
        "ready": True,
        "hasSenseVoice": find_sense_voice_dir() is not None,
        "hasSpeakerModel": find_speaker_model() is not None,
    }) + "\n")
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
                resp = {
                    "ok": True,
                    "hasSenseVoice": find_sense_voice_dir() is not None,
                    "hasSpeakerModel": find_speaker_model() is not None,
                }
            elif op == "warm":
                get_asr()
                get_speaker_extractor()
                resp = {"ok": True, "warmed": True, "hasSpeakerModel": find_speaker_model() is not None}
            elif op == "stt":
                resp = handle_stt(req)
            elif op == "embed":
                resp = handle_embed(req)
            elif op == "embed_only":
                resp = handle_embed_only(req)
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
