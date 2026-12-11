package com.quanquan.phoneaiwindow;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.content.res.AssetFileDescriptor;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.MediaPlayer;
import android.media.MediaRecorder;
import android.media.audiofx.AcousticEchoCanceler;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.speech.tts.TextToSpeech;
import android.util.Log;

import com.k2fsa.sherpa.onnx.FeatureConfig;
import com.k2fsa.sherpa.onnx.KeywordSpotter;
import com.k2fsa.sherpa.onnx.KeywordSpotterConfig;
import com.k2fsa.sherpa.onnx.KeywordSpotterResult;
import com.k2fsa.sherpa.onnx.OnlineModelConfig;
import com.k2fsa.sherpa.onnx.OnlineStream;
import com.k2fsa.sherpa.onnx.OnlineTransducerModelConfig;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;

/**
 * 手机端语音核心控制器：
 * 1. 离线「大白大白」唤醒词常驻监听（sherpa-onnx 中文 WeNetSpeech int8 KWS + Mac SenseVoice 双引擎，通话/微信语音自动让麦）
 * 2. 0ms 本地「在呢」应答 + 自适应静音检测（VAD）录音
 * 3. 上传 WAV 至 Mac 极速识别（SenseVoice ~120ms），即时语音确认并派发 AI 干活
 * 4. 任务完成后自动播放自然人声汇报，若 AI 发起反问则自动连麦听下一句
 */
public class VoiceController {
    public enum State {
        IDLE,
        WAKE_LISTENING,
        RECORDING,
        PROCESSING,
        SPEAKING
    }

    public interface Callback {
        void onVoiceStateChanged(State state, String hint);
        void onCommandSubmitted(String transcript, String ackText);
        void onHoldVoiceEvent(String event, String message);
        String getPrimaryBaseUrl();
        String getFallbackBaseUrl();
        String getToken();
        String getActiveSessionId();
    }

    private static final String TAG = "HiGeminiVoice";
    private static final int SAMPLE_RATE = 16000;
    private static final int CHUNK_SAMPLES = 1600; // 100ms
    private static final int HOLD_CHUNK_SAMPLES = 800; // 50ms，按住说话松手零延迟

    private final Context ctx;
    private final Callback callback;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService netExecutor = Executors.newSingleThreadExecutor();
    private final AudioManager audioManager;
    private final PowerManager.WakeLock cpuWakeLock;

    private volatile State state = State.IDLE;
    private volatile boolean wakeDesired = false;
    private volatile boolean isSpeaking = false;
    private volatile boolean allowBargeIn = false;
    private volatile String currentSpokenText = "";
    private final AtomicLong speakSeq = new AtomicLong(0L);
    private final Object playerLock = new Object();
    private volatile boolean recordingCancelled = false;
    private volatile long holdSeq = 0L;
    private volatile boolean holdActive = false;
    private volatile boolean holdCancelled = false;
    private volatile boolean destroyed = false;
    private volatile double lastAmbientRms = 180.0;

    private static final class PendingWakeChunk {
        final byte[] wav;
        final boolean bargeIn;
        PendingWakeChunk(byte[] wav, boolean bargeIn) {
            this.wav = wav;
            this.bargeIn = bargeIn;
        }
    }

    private final AtomicBoolean kwsLoopRunning = new AtomicBoolean(false);
    private final AtomicBoolean captureRunning = new AtomicBoolean(false);
    private final AtomicBoolean wakeCheckInFlight = new AtomicBoolean(false);
    private final AtomicReference<PendingWakeChunk> pendingWakeWav = new AtomicReference<>(null);
    private final ExecutorService wakeNetExecutor = Executors.newSingleThreadExecutor();
    private Thread kwsThread;
    private KeywordSpotter kws;
    private OnlineStream kwsStream;
    private volatile String loadedKwsFile = "";

    private MediaPlayer activePlayer;
    private AudioFocusRequest focusRequest;
    private TextToSpeech fallbackTts;
    private boolean fallbackTtsReady = false;

    public VoiceController(Context ctx, Callback callback) {
        this.ctx = ctx.getApplicationContext();
        this.callback = callback;
        this.audioManager = (AudioManager) this.ctx.getSystemService(Context.AUDIO_SERVICE);
        PowerManager pm = (PowerManager) this.ctx.getSystemService(Context.POWER_SERVICE);
        PowerManager.WakeLock wl = null;
        if (pm != null) {
            wl = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "PhoneAIWindow:HiGeminiWake");
            wl.setReferenceCounted(false);
        }
        this.cpuWakeLock = wl;
    }

    private void syncWakeLock() {
        if (cpuWakeLock == null) return;
        boolean needCpu = !destroyed && (wakeDesired || captureRunning.get() || isSpeaking || state == State.PROCESSING);
        try {
            if (needCpu) {
                if (!cpuWakeLock.isHeld()) {
                    // 仅保持 CPU 不深度休眠（屏幕保持熄灭），用于锁屏/息屏持续监听「Hi Gemini」
                    cpuWakeLock.acquire();
                }
            } else {
                if (cpuWakeLock.isHeld()) {
                    cpuWakeLock.release();
                }
            }
        } catch (Throwable ignored) {}
    }

    public State getState() {
        return state;
    }

    public boolean isWakeEnabled() {
        return wakeDesired;
    }

    public boolean hasMicPermission() {
        return ctx.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
    }

    private void setState(State next, String hint) {
        state = next;
        syncWakeLock();
        mainHandler.post(() -> {
            if (!destroyed && callback != null) {
                callback.onVoiceStateChanged(next, hint);
            }
        });
    }

    public synchronized boolean setWakeWordEnabled(boolean enabled) {
        if (enabled && !hasMicPermission()) {
            return false;
        }
        wakeDesired = enabled;
        syncWakeLock();
        if (enabled) {
            if (!captureRunning.get() && (!isSpeaking || allowBargeIn)) {
                startWakeLoop();
            }
        } else {
            stopWakeLoop();
            if (!captureRunning.get() && !isSpeaking) {
                setState(State.IDLE, "");
            }
        }
        return true;
    }

    /** 主动触发一次语音指令（长按小圆点触发） */
    public void triggerPushToTalk() {
        if (!hasMicPermission()) return;
        allowBargeIn = false;
        currentSpokenText = "";
        speakSeq.incrementAndGet();
        stopPlayback();
        stopWakeLoop();
        vibrateBrief(30);
        playWakeAckThenRecord(false);
    }

    private void emitHoldEvent(String event, String msg) {
        mainHandler.post(() -> {
            if (!destroyed && callback != null) {
                callback.onHoldVoiceEvent(event, msg == null ? "" : msg);
            }
        });
    }

    public void vibrateTick() {
        vibrateBrief(14);
    }

    /** 按住输入栏说话：零延迟开麦、持续录音不早截断，松手即发，上滑取消 */
    public void startHoldToTalk(String sessionId) {
        if (destroyed) return;
        if (!hasMicPermission()) {
            emitHoldEvent("permission", "请先授予麦克风权限");
            return;
        }
        final long mySeq = ++holdSeq;
        holdActive = true;
        holdCancelled = false;
        recordingCancelled = true; // 若有旧录音在进行，立刻让位
        allowBargeIn = false;
        currentSpokenText = "";
        speakSeq.incrementAndGet();
        stopPlayback();
        stopWakeLoop();
        vibrateBrief(25);
        final String targetSid = (sessionId != null && !sessionId.trim().isEmpty())
            ? sessionId.trim()
            : (callback != null ? callback.getActiveSessionId() : "main");

        new Thread(() -> {
            long waitDeadline = System.currentTimeMillis() + 260L;
            while (!captureRunning.compareAndSet(false, true)) {
                if (destroyed || !holdActive || holdSeq != mySeq || System.currentTimeMillis() > waitDeadline) {
                    emitHoldEvent(holdCancelled ? "cancelled" : "too_short", holdCancelled ? "已取消" : "请稍后再试");
                    resumeWakeIfNeeded();
                    return;
                }
                try { Thread.sleep(20); } catch (InterruptedException ignored) { break; }
            }

            recordingCancelled = false;
            AudioRecord rec = null;
            byte[] wavBytes = null;
            int totalFrames = 0;
            double maxRms = 0.0;
            boolean initError = false;

            try {
                if (destroyed || !holdActive || holdSeq != mySeq) {
                    return;
                }
                setState(State.RECORDING, "正在说话…");
                emitHoldEvent("recording", "正在说话…");

                int minBuf = AudioRecord.getMinBufferSize(
                    SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT
                );
                int bufSize = Math.max(minBuf * 2, CHUNK_SAMPLES * 4);
                rec = openBestAudioRecord(bufSize);
                if (rec == null) {
                    initError = true;
                    throw new IllegalStateException("AudioRecord init failed");
                }
                rec.startRecording();

                ByteArrayOutputStream pcmOut = new ByteArrayOutputStream(SAMPLE_RATE * 2 * 8);
                short[] buf = new short[HOLD_CHUNK_SAMPLES]; // 50ms per frame
                int maxFrames = 1200; // 最长支持连续按住 60 秒

                while (holdActive && holdSeq == mySeq && !recordingCancelled && !destroyed && totalFrames < maxFrames) {
                    int n = rec.read(buf, 0, buf.length);
                    if (n <= 0) break;
                    totalFrames++;

                    double sumSq = 0;
                    for (int i = 0; i < n; i++) {
                        int v = buf[i];
                        sumSq += (double) v * v;
                        pcmOut.write(v & 0xFF);
                        pcmOut.write((v >> 8) & 0xFF);
                    }
                    double rms = Math.sqrt(sumSq / n);
                    if (rms > maxRms) maxRms = rms;
                }

                safeReleaseRecord(rec);
                rec = null;

                Log.i(TAG, "Hold rec done: frames=" + totalFrames + " maxRms=" + (int) maxRms + " cancelled=" + holdCancelled);
                if (!holdCancelled && !recordingCancelled && totalFrames >= 6 && maxRms >= 80.0) {
                    wavBytes = wrapPcmAsWav(normalizePcm16(pcmOut.toByteArray()), SAMPLE_RATE);
                }
            } catch (Throwable err) {
                err.printStackTrace();
                initError = true;
            } finally {
                safeReleaseRecord(rec);
                captureRunning.set(false);
                syncWakeLock();
            }

            if (destroyed || holdSeq != mySeq) return;

            if (initError) {
                emitHoldEvent("error", "麦克风启动失败");
                resumeWakeIfNeeded();
                return;
            }
            if (holdCancelled || recordingCancelled) {
                vibrateBrief(15);
                emitHoldEvent("cancelled", "已取消");
                resumeWakeIfNeeded();
                return;
            }
            if (totalFrames < 6) {
                emitHoldEvent("too_short", "说话时间太短");
                resumeWakeIfNeeded();
                return;
            }
            if (wavBytes == null) {
                emitHoldEvent("empty", "未听到声音，请重试");
                resumeWakeIfNeeded();
                return;
            }
            emitHoldEvent("processing", "识别中…");
            submitVoiceWav(wavBytes, targetSid, true, false);
        }, "dabai-hold-record").start();
    }

    /** 松开输入栏或上滑取消时结束按住录音 */
    public void finishHoldToTalk(boolean cancel) {
        holdCancelled = cancel;
        holdActive = false;
    }

    /** 录入声纹期间临时暂停/恢复唤醒词占用麦克风 */
    public void setPausedForEnroll(boolean paused) {
        if (paused) {
            stopWakeLoop();
        } else {
            mainHandler.postDelayed(this::resumeWakeIfNeeded, 200);
        }
    }

    /** 取消正在进行的录音或播报 */
    public void cancelActiveVoice() {
        recordingCancelled = true;
        holdCancelled = true;
        holdActive = false;
        allowBargeIn = false;
        currentSpokenText = "";
        speakSeq.incrementAndGet();
        stopPlayback();
        if (wakeDesired) {
            mainHandler.postDelayed(this::resumeWakeIfNeeded, 250);
        } else {
            setState(State.IDLE, "");
        }
    }

    /** 仅停止当前语音播报，不打断正在进行的录音 */
    public void stopSpeaking() {
        allowBargeIn = false;
        currentSpokenText = "";
        speakSeq.incrementAndGet();
        stopPlayback();
        if (!captureRunning.get()) {
            if (wakeDesired) {
                mainHandler.postDelayed(this::resumeWakeIfNeeded, 180);
            } else {
                setState(State.IDLE, "");
            }
        }
    }

    /** 播放后端推来的 AI 任务结果语音；播报期间保持 AEC 唤醒监听，随时喊「大白大白」可立刻打断播报并回「在呢」 */
    public void speakRemoteReply(String audioUrlPath, String fallbackText, boolean expectFollowUp) {
        if (destroyed) return;
        if (captureRunning.get()) return; // 正在录音时不打断用户说话
        final long mySeq = speakSeq.incrementAndGet();
        allowBargeIn = true;
        currentSpokenText = fallbackText == null ? "" : fallbackText;
        setState(State.SPEAKING, AppConfig.getWakeShortName(ctx) + "播报中…");
        // 播报期间保持唤醒常驻监听（自动切换 VOICE_COMMUNICATION 硬件 AEC），绝不因为播报而“耳聋”
        if (wakeDesired && hasMicPermission() && !kwsLoopRunning.get()) {
            startWakeLoop();
        }
        netExecutor.execute(() -> {
            File mp3 = downloadVoiceAudio(audioUrlPath);
            if (destroyed || speakSeq.get() != mySeq || captureRunning.get()) {
                if (mp3 != null) {
                    try { mp3.delete(); } catch (Throwable ignored) {}
                }
                return;
            }
            Runnable afterSpeak = () -> {
                if (destroyed || speakSeq.get() != mySeq) return;
                allowBargeIn = false;
                currentSpokenText = "";
                if (expectFollowUp && wakeDesired && hasMicPermission()) {
                    mainHandler.postDelayed(() -> {
                        if (!destroyed && speakSeq.get() == mySeq) {
                            startCommandRecording(true);
                        }
                    }, 360);
                } else {
                    mainHandler.postDelayed(() -> {
                        if (destroyed || speakSeq.get() != mySeq || captureRunning.get() || isSpeaking) return;
                        if (wakeDesired && hasMicPermission()) {
                            if (kwsLoopRunning.get()) {
                                setState(State.WAKE_LISTENING, "喊「" + AppConfig.getActiveWakeWord(ctx) + "」唤醒");
                            } else {
                                startWakeLoop();
                            }
                        } else {
                            setState(State.IDLE, "");
                        }
                    }, 260);
                }
            };
            if (mp3 != null) {
                playFileMp3(mp3, mySeq, afterSpeak);
            } else if (fallbackText != null && !fallbackText.isEmpty()) {
                speakLocalFallbackTts(fallbackText, mySeq, afterSpeak);
            } else {
                afterSpeak.run();
            }
        });
    }

    public void reloadWakeWordIfChanged() {
        String wanted = AppConfig.isXiaobaiMode(ctx) ? "kws/keywords_xiaobai.txt" : "kws/keywords.txt";
        if (kws == null || wanted.equals(loadedKwsFile)) return;
        boolean wasRunning = wakeDesired;
        stopWakeLoop();
        try {
            if (kwsStream != null) {
                kwsStream.release();
                kwsStream = null;
            }
            if (kws != null) {
                kws.release();
                kws = null;
            }
        } catch (Throwable ignored) {
            kwsStream = null;
            kws = null;
        }
        loadedKwsFile = "";
        if (wasRunning && !destroyed && hasMicPermission()) {
            startWakeLoop();
        }
    }

    private void resumeWakeIfNeeded() {
        if (destroyed || captureRunning.get() || (isSpeaking && !allowBargeIn)) return;
        if (wakeDesired && hasMicPermission()) {
            if (!kwsLoopRunning.get()) {
                startWakeLoop();
            } else if (!isSpeaking) {
                setState(State.WAKE_LISTENING, "喊「" + AppConfig.getActiveWakeWord(ctx) + "」唤醒");
            }
        } else if (!isSpeaking) {
            setState(State.IDLE, "");
        }
    }

    private boolean ensureKwsInitialized() {
        String wantedFile = AppConfig.isXiaobaiMode(ctx) ? "kws/keywords_xiaobai.txt" : "kws/keywords.txt";
        if (kws != null && wantedFile.equals(loadedKwsFile)) return true;
        if (kws != null) {
            try {
                if (kwsStream != null) { kwsStream.release(); kwsStream = null; }
                kws.release();
            } catch (Throwable ignored) {}
            kws = null;
            loadedKwsFile = "";
        }
        try {
            FeatureConfig feat = new FeatureConfig();
            feat.setSampleRate(SAMPLE_RATE);
            feat.setFeatureDim(80);

            OnlineTransducerModelConfig trans = new OnlineTransducerModelConfig();
            trans.setEncoder("kws/encoder.int8.onnx");
            trans.setDecoder("kws/decoder.onnx");
            trans.setJoiner("kws/joiner.int8.onnx");

            OnlineModelConfig model = new OnlineModelConfig();
            model.setTransducer(trans);
            model.setTokens("kws/tokens.txt");
            model.setNumThreads(1);
            model.setProvider("cpu");
            model.setDebug(false);

            KeywordSpotterConfig cfg = new KeywordSpotterConfig();
            cfg.setFeatConfig(feat);
            cfg.setModelConfig(model);
            cfg.setMaxActivePaths(4);
            cfg.setKeywordsFile(wantedFile);
            cfg.setKeywordsScore(2.2f);
            cfg.setKeywordsThreshold(0.20f);
            cfg.setNumTrailingBlanks(1);

            kws = new KeywordSpotter(ctx.getAssets(), cfg);
            kwsStream = kws.createStream("");
            loadedKwsFile = wantedFile;
            Log.i(TAG, "KWS initialized cleanly (" + AppConfig.getActiveWakeWord(ctx) + ", file=" + wantedFile + ", continuous AGC, score=2.2, threshold=0.20, threads=1)");
            return true;
        } catch (Throwable err) {
            err.printStackTrace();
            return false;
        }
    }

    private boolean isCallOrCommsActive() {
        if (audioManager == null) return false;
        try {
            int mode = audioManager.getMode();
            return mode == AudioManager.MODE_IN_CALL
                || mode == AudioManager.MODE_IN_COMMUNICATION
                || mode == AudioManager.MODE_RINGTONE;
        } catch (Throwable ignored) {
            return false;
        }
    }

    private void startWakeLoop() {
        if (destroyed || !wakeDesired || !hasMicPermission()) return;
        if (!kwsLoopRunning.compareAndSet(false, true)) return;

        kwsThread = new Thread(() -> {
            if (!ensureKwsInitialized()) {
                kwsLoopRunning.set(false);
                setState(State.IDLE, "唤醒模型加载失败");
                return;
            }
            if (!isSpeaking && !allowBargeIn) {
                setState(State.WAKE_LISTENING, "喊「" + AppConfig.getActiveWakeWord(ctx) + "」唤醒");
            }

            AudioRecord rec = null;
            AcousticEchoCanceler aec = null;
            boolean recIsBargeInMode = false;
            short[] pcm = new short[CHUNK_SAMPLES];
            float[] floats = new float[CHUNK_SAMPLES];
            ArrayDeque<byte[]> preRoll = new ArrayDeque<>(6);
            ArrayDeque<short[]> kwsPreRoll = new ArrayDeque<>(4);
            ByteArrayOutputStream utterancePcm = new ByteArrayOutputStream(SAMPLE_RATE * 2 * 6);
            boolean inUtterance = false;
            int speechFrames = 0;
            int quietFrames = 0;
            int uttTotalFrames = 0;
            int kwsQuietFrames = 0;
            boolean kwsStreaming = false;
            float kwsSmoothGain = 3.0f;
            double ambientRms = 120.0;
            long lastRmsLogMs = 0L;

            try {
                while (kwsLoopRunning.get() && wakeDesired && !destroyed) {
                    // 通话/微信语音、非打断播报（如「在呢」应答）、或正在录指令时释放麦克风；
                    // AI 长播报期间 (isSpeaking && allowBargeIn) 保持硬件 AEC 监听，支持随时喊「大白大白」打断！
                    if (isCallOrCommsActive() || (isSpeaking && !allowBargeIn) || captureRunning.get()) {
                        if (aec != null) {
                            try { aec.release(); } catch (Throwable ignored) {}
                            aec = null;
                        }
                        if (rec != null) {
                            safeReleaseRecord(rec);
                            rec = null;
                        }
                        recIsBargeInMode = false;
                        preRoll.clear();
                        kwsPreRoll.clear();
                        utterancePcm.reset();
                        inUtterance = false;
                        speechFrames = 0;
                        quietFrames = 0;
                        uttTotalFrames = 0;
                        kwsStreaming = false;
                        kwsQuietFrames = 0;
                        try { Thread.sleep(250); } catch (InterruptedException ignored) { break; }
                        continue;
                    }

                    boolean wantBargeInMode = isSpeaking && allowBargeIn;
                    if (rec != null && recIsBargeInMode != wantBargeInMode) {
                        // 在普通待机 (MIC) 与播报打断 (VOICE_COMMUNICATION + 硬件 AEC) 之间无缝切换
                        if (aec != null) {
                            try { aec.release(); } catch (Throwable ignored) {}
                            aec = null;
                        }
                        safeReleaseRecord(rec);
                        rec = null;
                        recIsBargeInMode = false;
                    }

                    if (rec == null) {
                        int minBuf = AudioRecord.getMinBufferSize(
                            SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT
                        );
                        int bufSize = Math.max(minBuf * 2, CHUNK_SAMPLES * 4);
                        rec = wantBargeInMode ? openBargeInAudioRecord(bufSize) : openBestAudioRecord(bufSize);
                        if (rec == null) {
                            Log.w(TAG, "AudioRecord init failed, retrying...");
                            try { Thread.sleep(1000); } catch (InterruptedException ignored) { break; }
                            continue;
                        }
                        recIsBargeInMode = wantBargeInMode;
                        if (wantBargeInMode) {
                            aec = attachAecQuietly(rec.getAudioSessionId());
                        }
                        rec.startRecording();
                        Log.i(TAG, "AudioRecord started (src=" + rec.getAudioSource() + " bargeIn=" + wantBargeInMode + " aec=" + (aec != null) + ") for 大白大白 wake-word");
                        preRoll.clear();
                        kwsPreRoll.clear();
                        utterancePcm.reset();
                        inUtterance = false;
                        speechFrames = 0;
                        quietFrames = 0;
                        uttTotalFrames = 0;
                        kwsStreaming = false;
                        kwsQuietFrames = 0;
                        kwsSmoothGain = 3.0f;
                        if (kws != null && kwsStream != null) {
                            kws.reset(kwsStream);
                        }
                    }

                    int read = rec.read(pcm, 0, pcm.length);
                    if (read <= 0) {
                        if (read < 0) {
                            if (aec != null) {
                                try { aec.release(); } catch (Throwable ignored) {}
                                aec = null;
                            }
                            safeReleaseRecord(rec);
                            rec = null;
                            recIsBargeInMode = false;
                            try { Thread.sleep(500); } catch (InterruptedException ignored) { break; }
                        }
                        continue;
                    }

                    if ((isSpeaking && !allowBargeIn) || captureRunning.get()) continue;
                    boolean speakingBargeIn = isSpeaking && allowBargeIn;

                    byte[] frameBytes = new byte[read * 2];
                    double sumSq = 0;
                    for (int i = 0; i < read; i++) {
                        int v = pcm[i];
                        sumSq += (double) v * v;
                        frameBytes[i * 2] = (byte) (v & 0xFF);
                        frameBytes[i * 2 + 1] = (byte) ((v >> 8) & 0xFF);
                    }
                    double rms = Math.sqrt(sumSq / read);
                    // 上限收紧到 340，防止电视/旁人说话把触发阈值顶高导致叫不醒；同时避免静室误发「嗯」
                    double speechThresh = Math.max(260.0, Math.min(680.0, ambientRms * 2.0));

                    // 1. 本地离线 KWS 连续流式喂帧 + 平滑 AGC + 相对底噪定时复位（防长时间噪声漂移，同时保留 1.5s 尾帧冲刷出「白」字）
                    if (rms > 30.0) {
                        float targetGain = (float) Math.max(1.0, Math.min(6.0, 2600.0 / rms));
                        float alpha = targetGain < kwsSmoothGain ? 0.35f : 0.12f;
                        kwsSmoothGain = kwsSmoothGain * (1.0f - alpha) + targetGain * alpha;
                    }
                    double kwsOnsetThresh = speakingBargeIn ? 45.0 : Math.max(50.0, ambientRms * 1.25);
                    double kwsQuietThresh = speakingBargeIn ? 55.0 : Math.max(65.0, ambientRms * 1.25);
                    if (!kwsStreaming) {
                        if (rms >= kwsOnsetThresh) {
                            kwsStreaming = true;
                            kwsQuietFrames = 0;
                            for (short[] prev : kwsPreRoll) {
                                feedShortChunkToKws(prev, prev.length, kwsSmoothGain, floats);
                            }
                            kwsPreRoll.clear();
                        } else {
                            if (kwsPreRoll.size() >= 4) kwsPreRoll.removeFirst();
                            kwsPreRoll.addLast(java.util.Arrays.copyOf(pcm, read));
                        }
                    }
                    if (kwsStreaming) {
                        feedShortChunkToKws(pcm, read, kwsSmoothGain, floats);
                        String detected = "";
                        while (kws.isReady(kwsStream)) {
                            kws.decode(kwsStream);
                            KeywordSpotterResult res = kws.getResult(kwsStream);
                            if (res != null && res.getKeyword() != null && !res.getKeyword().trim().isEmpty()) {
                                detected = res.getKeyword().trim();
                                kws.reset(kwsStream);
                                break;
                            }
                        }
                        if (!detected.isEmpty()) {
                            boolean replyMentionsWake = speakingBargeIn
                                && currentSpokenText != null
                                && currentSpokenText.contains(AppConfig.getWakeShortName(ctx));
                            if (!replyMentionsWake) {
                                Log.i(TAG, "Local KWS wake hit (bargeIn=" + speakingBargeIn + "): " + detected + " rms=" + (int) rms + " gain=" + String.format(Locale.US, "%.1f", kwsSmoothGain));
                                allowBargeIn = false;
                                currentSpokenText = "";
                                speakSeq.incrementAndGet();
                                stopPlayback();
                                pendingWakeWav.set(null);
                                if (aec != null) {
                                    try { aec.release(); } catch (Throwable ignored) {}
                                    aec = null;
                                }
                                safeReleaseRecord(rec);
                                rec = null;
                                kwsLoopRunning.set(false);
                                vibrateBrief(40);
                                playWakeAckThenRecord(false);
                                return;
                            } else {
                                // AI 播报文本自身包含「大白」：交由远程 SenseVoice + 主人声纹核验后再决定是否打断，0 自触发
                                Log.i(TAG, "Local KWS hit during self-mention reply; delegating to voiceprint bargeIn check");
                                if (utterancePcm.size() > 0) {
                                    byte[] wavVerify = wrapPcmAsWav(normalizePcm16(utterancePcm.toByteArray()), SAMPLE_RATE);
                                    dispatchRemoteWakeCheck(wavVerify, true);
                                }
                            }
                        }
                        if (rms < kwsQuietThresh) {
                            kwsQuietFrames++;
                            // 相对环境底噪安静满 1.5 秒才重置流：既保证 Zipformer 彻底冲刷完尾音，又防止几小时不重置导致解码漂移
                            if (kwsQuietFrames >= 15) {
                                kws.reset(kwsStream);
                                kwsStreaming = false;
                                kwsQuietFrames = 0;
                            }
                        } else {
                            kwsQuietFrames = 0;
                        }
                    }

                    // 2. 远程 SenseVoice 复核窗口（待机 3.6s / 播报打断 2.0s 滚动窗口带 0.5s 重叠，嘈杂/播报场景双保险）
                    if (!inUtterance) {
                        double startGate = speakingBargeIn ? 140.0 : speechThresh;
                        if (rms >= startGate) {
                            inUtterance = true;
                            speechFrames = 1;
                            quietFrames = 0;
                            uttTotalFrames = 0;
                            utterancePcm.reset();
                            for (byte[] prev : preRoll) {
                                utterancePcm.write(prev, 0, prev.length);
                            }
                            preRoll.clear();
                            utterancePcm.write(frameBytes, 0, frameBytes.length);
                            uttTotalFrames++;
                            long nowMs = System.currentTimeMillis();
                            if (!speakingBargeIn && nowMs - lastRmsLogMs > 1200L) {
                                lastRmsLogMs = nowMs;
                                Log.i(TAG, "Speech start rms=" + (int) rms + " thresh=" + (int) speechThresh);
                            }
                        } else {
                            if (!speakingBargeIn) {
                                ambientRms = Math.max(90.0, Math.min(340.0, ambientRms * 0.92 + rms * 0.08));
                                lastAmbientRms = ambientRms;
                            }
                            if (preRoll.size() >= 5) preRoll.removeFirst();
                            preRoll.addLast(frameBytes);
                            continue;
                        }
                    } else {
                        utterancePcm.write(frameBytes, 0, frameBytes.length);
                        uttTotalFrames++;
                        if (speakingBargeIn) {
                            // 滚动保留最后 5 帧 (0.5s) 作为下一窗口的 preRoll，防止「大白大白」正好被切在 2s 边界
                            if (preRoll.size() >= 5) preRoll.removeFirst();
                            preRoll.addLast(frameBytes);
                        }
                        double contThresh = speakingBargeIn ? 120.0 : Math.max(140.0, Math.min(520.0, ambientRms * 1.35));
                        if (rms >= contThresh) {
                            speechFrames++;
                            quietFrames = 0;
                        } else {
                            quietFrames++;
                        }
                    }

                    int maxUttFrames = speakingBargeIn ? 20 : 36;
                    if (quietFrames >= 5 || uttTotalFrames >= maxUttFrames) {
                        byte[] wavToCheck = (speechFrames >= 3)
                            ? wrapPcmAsWav(normalizePcm16(utterancePcm.toByteArray()), SAMPLE_RATE)
                            : null;
                        utterancePcm.reset();
                        inUtterance = false;
                        speechFrames = 0;
                        quietFrames = 0;
                        uttTotalFrames = 0;
                        if (wavToCheck != null) {
                            dispatchRemoteWakeCheck(wavToCheck, speakingBargeIn);
                        }
                    }
                }
            } catch (Throwable err) {
                err.printStackTrace();
            } finally {
                if (aec != null) {
                    try { aec.release(); } catch (Throwable ignored) {}
                }
                safeReleaseRecord(rec);
                kwsLoopRunning.set(false);
            }
        }, "dabai-kws");
        kwsThread.setPriority(Thread.NORM_PRIORITY - 1);
        kwsThread.start();
    }

    private AudioRecord openBargeInAudioRecord(int bufSize) {
        // 播报期间优先使用 VOICE_COMMUNICATION 通道激活 Moto X40 硬件 AEC + NS 回声消除
        int[] sources = new int[] {
            MediaRecorder.AudioSource.VOICE_COMMUNICATION,
            MediaRecorder.AudioSource.VOICE_RECOGNITION,
            MediaRecorder.AudioSource.MIC
        };
        for (int src : sources) {
            AudioRecord cand = null;
            try {
                cand = new AudioRecord(
                    src,
                    SAMPLE_RATE,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    bufSize
                );
                if (cand.getState() == AudioRecord.STATE_INITIALIZED) {
                    return cand;
                }
            } catch (Throwable ignored) {}
            safeReleaseRecord(cand);
        }
        return null;
    }

    private AcousticEchoCanceler attachAecQuietly(int audioSessionId) {
        try {
            if (!AcousticEchoCanceler.isAvailable()) return null;
            AcousticEchoCanceler aec = AcousticEchoCanceler.create(audioSessionId);
            if (aec != null) {
                aec.setEnabled(true);
            }
            return aec;
        } catch (Throwable ignored) {
            return null;
        }
    }

    private AudioRecord openBestAudioRecord(int bufSize) {
        // 使用 MIC 通道：与声纹录入通道一致、不放大低频房间轰鸣，远场音量由本地连续 AGC + 归一化安全拉升
        int[] sources = new int[] {
            MediaRecorder.AudioSource.MIC,
            MediaRecorder.AudioSource.VOICE_RECOGNITION
        };
        for (int src : sources) {
            AudioRecord cand = null;
            try {
                cand = new AudioRecord(
                    src,
                    SAMPLE_RATE,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    bufSize
                );
                if (cand.getState() == AudioRecord.STATE_INITIALIZED) {
                    return cand;
                }
            } catch (Throwable ignored) {}
            safeReleaseRecord(cand);
        }
        return null;
    }

    private void feedShortChunkToKws(short[] src, int len, float gain, float[] scratch) {
        if (kws == null || kwsStream == null || src == null || len <= 0) return;
        float[] dst = (len == scratch.length) ? scratch : new float[len];
        for (int i = 0; i < len; i++) {
            float sample = (src[i] / 32768.0f) * gain;
            if (sample > 1.0f) sample = 1.0f;
            else if (sample < -1.0f) sample = -1.0f;
            dst[i] = sample;
        }
        kwsStream.acceptWaveform(dst, SAMPLE_RATE);
    }

    private boolean isBridgeIdentityMismatch(JSONObject json) {
        if (json == null) return false;
        String expected = AppConfig.getExpectedWakeWord(ctx);
        if (expected == null || expected.isEmpty()) return false;
        String actual = "";
        JSONObject bridge = json.optJSONObject("bridge");
        if (bridge != null) {
            actual = bridge.optString("wakeWord", "").trim();
        }
        if (actual.isEmpty()) {
            actual = json.optString("wakeWord", "").trim();
        }
        return !actual.isEmpty() && !expected.equals(actual);
    }

    private void dispatchRemoteWakeCheck(byte[] wavBytes, boolean bargeIn) {
        if (destroyed || !wakeDesired || captureRunning.get() || (isSpeaking && !allowBargeIn)) return;
        PendingWakeChunk chunk = new PendingWakeChunk(wavBytes, bargeIn);
        // 若上一条语音正在校验中，保留最新一句到待检槽，绝不丢掉用户的「大白大白」
        if (!wakeCheckInFlight.compareAndSet(false, true)) {
            pendingWakeWav.set(chunk);
            return;
        }
        wakeNetExecutor.execute(() -> {
            PendingWakeChunk current = chunk;
            try {
                while (current != null && !destroyed && wakeDesired && !captureRunning.get() && (!isSpeaking || allowBargeIn)) {
                    boolean woke = runSingleRemoteWakeCheck(current.wav, current.bargeIn);
                    if (woke) {
                        pendingWakeWav.set(null);
                        return;
                    }
                    current = pendingWakeWav.getAndSet(null);
                }
            } finally {
                wakeCheckInFlight.set(false);
                PendingWakeChunk leftover = pendingWakeWav.getAndSet(null);
                if (leftover != null && !destroyed && wakeDesired && !captureRunning.get() && (!isSpeaking || allowBargeIn)) {
                    dispatchRemoteWakeCheck(leftover.wav, leftover.bargeIn);
                }
            }
        });
    }

    private boolean runSingleRemoteWakeCheck(byte[] wavBytes, boolean bargeIn) {
        try {
            String sessionId = callback != null ? callback.getActiveSessionId() : "main";
            if (sessionId == null || sessionId.isEmpty()) sessionId = "main";
            String primary = callback != null ? callback.getPrimaryBaseUrl() : "http://127.0.0.1:4372";
            String fallback = callback != null ? callback.getFallbackBaseUrl() : "";
            String tok = callback != null ? callback.getToken() : "";
            String path = "/api/console/voice/wake-check?sessionId=" + android.net.Uri.encode(sessionId)
                + (bargeIn ? "&bargeIn=1" : "");

            JSONObject json = null;
            String respStr = postBinary(primary + path, wavBytes, tok);
            if (respStr != null) {
                try {
                    JSONObject cand = new JSONObject(respStr);
                    if (!isBridgeIdentityMismatch(cand)) {
                        json = cand;
                    } else {
                        Log.w(TAG, "Primary wake-check bridge mismatch, failing over to fallback");
                    }
                } catch (Throwable ignored) {}
            }
            if (json == null && fallback != null && !fallback.isEmpty() && !fallback.equals(primary)) {
                String fbStr = postBinary(fallback + path, wavBytes, tok);
                if (fbStr != null) {
                    JSONObject cand = new JSONObject(fbStr);
                    if (!isBridgeIdentityMismatch(cand)) {
                        json = cand;
                    }
                }
            }
            if (json == null || destroyed || !wakeDesired || captureRunning.get() || (isSpeaking && !allowBargeIn)) return false;

            boolean wake = json.optBoolean("wake", false);
            String rawText = json.optString("rawText", "");
            if (wake || !bargeIn) {
                Log.i(TAG, "Remote wake-check bargeIn=" + bargeIn + " wake=" + wake + " raw=" + rawText);
            }
            if (!wake) return false;

            String command = json.optString("command", "").trim();
            String ackText = json.optString("ackText", "").trim();
            String ackAudioUrl = json.optString("ackAudioUrl", "").trim();

            // 命中唤醒：若是播报期间打断，立刻静音并停止原播报，再回「在呢」或执行一句直达指令
            allowBargeIn = false;
            currentSpokenText = "";
            final long mySeq = speakSeq.incrementAndGet();
            stopPlayback();
            stopWakeLoop();
            vibrateBrief(40);

            if (command.isEmpty()) {
                // 纯喊了 "大白大白" -> 立即回复「在呢」并开麦听完整指令
                playWakeAckThenRecord(false);
            } else {
                // 一口气说了 "大白大白，帮我..." -> 若通过声纹锁，后端已开始执行；若被拒，只播报拒绝语音
                boolean rejected = json.optBoolean("rejected", false);
                if (!rejected) {
                    mainHandler.post(() -> {
                        if (!destroyed && callback != null) {
                            callback.onCommandSubmitted(command, ackText);
                        }
                    });
                }
                if (!ackAudioUrl.isEmpty()) {
                    setState(State.SPEAKING, ackText.isEmpty() ? "收到" : ackText);
                    File mp3 = downloadVoiceAudio(ackAudioUrl);
                    if (mp3 != null && speakSeq.get() == mySeq) {
                        playFileMp3(mp3, mySeq, () -> mainHandler.postDelayed(this::resumeWakeIfNeeded, 320));
                        return true;
                    }
                }
                if (!ackText.isEmpty()) {
                    speakLocalFallbackTts(ackText, mySeq, () -> mainHandler.postDelayed(this::resumeWakeIfNeeded, 320));
                } else {
                    mainHandler.postDelayed(this::resumeWakeIfNeeded, 320);
                }
            }
            return true;
        } catch (Throwable err) {
            Log.w(TAG, "Remote wake-check error: " + err.getMessage());
            return false;
        }
    }

    private void stopWakeLoop() {
        kwsLoopRunning.set(false);
        pendingWakeWav.set(null);
        Thread t = kwsThread;
        if (t != null && t != Thread.currentThread()) {
            t.interrupt();
            try { t.join(350); } catch (InterruptedException ignored) {}
        }
        kwsThread = null;
    }

    private void playWakeAckThenRecord(boolean isFollowUp) {
        if (destroyed) return;
        allowBargeIn = false;
        currentSpokenText = "";
        final long mySeq = speakSeq.incrementAndGet();
        setState(State.SPEAKING, "在呢");
        playAssetMp3("wake_ack.mp3", mySeq, () -> {
            if (destroyed || speakSeq.get() != mySeq) return;
            mainHandler.postDelayed(() -> {
                if (!destroyed && speakSeq.get() == mySeq) {
                    startCommandRecording(isFollowUp);
                }
            }, 80);
        });
    }

    private void startCommandRecording(boolean isFollowUp) {
        if (destroyed || !hasMicPermission()) return;
        if (!captureRunning.compareAndSet(false, true)) return;
        recordingCancelled = false;
        allowBargeIn = false;
        currentSpokenText = "";
        speakSeq.incrementAndGet();
        stopPlayback();
        stopWakeLoop();
        setState(State.RECORDING, isFollowUp ? "继续听你说…" : (AppConfig.getWakeShortName(ctx) + "正在听…"));

        new Thread(() -> {
            AudioRecord rec = null;
            byte[] wavBytes = null;
            try {
                int minBuf = AudioRecord.getMinBufferSize(
                    SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT
                );
                int bufSize = Math.max(minBuf * 2, CHUNK_SAMPLES * 4);
                rec = openBestAudioRecord(bufSize);
                if (rec == null) {
                    throw new IllegalStateException("AudioRecord init failed");
                }
                rec.startRecording();

                ByteArrayOutputStream pcmOut = new ByteArrayOutputStream(SAMPLE_RATE * 2 * 6);
                short[] buf = new short[CHUNK_SAMPLES]; // 100ms per frame

                // 直接复用静音待机阶段测得的真实底噪，绝不在用户刚开口的前 300ms 把人声误算成底噪！
                double baseNoise = Math.max(100.0, Math.min(450.0, lastAmbientRms));
                double startThresh = Math.max(260.0, Math.min(800.0, baseNoise * 1.8));
                double contThresh = Math.max(150.0, Math.min(550.0, baseNoise * 1.3));
                boolean speechStarted = false;
                int speechFrames = 0;
                int silenceFrames = 0;
                int totalFrames = 0;
                double maxRms = 0.0;

                int maxWaitStartFrames = isFollowUp ? 60 : 55; // 5.5~6.0s
                int silenceStopFrames = 12; // 1.2s pause after speech
                int maxTotalFrames = 180;   // 18s cap

                while (!recordingCancelled && !destroyed && totalFrames < maxTotalFrames) {
                    int n = rec.read(buf, 0, buf.length);
                    if (n <= 0) break;
                    totalFrames++;

                    double sumSq = 0;
                    for (int i = 0; i < n; i++) {
                        int v = buf[i];
                        sumSq += (double) v * v;
                        pcmOut.write(v & 0xFF);
                        pcmOut.write((v >> 8) & 0xFF);
                    }
                    double rms = Math.sqrt(sumSq / n);
                    if (rms > maxRms) maxRms = rms;

                    double activeThresh = speechStarted ? contThresh : startThresh;
                    if (rms >= activeThresh) {
                        speechFrames++;
                        silenceFrames = 0;
                        if (speechFrames >= 2) {
                            speechStarted = true;
                        }
                    } else {
                        if (speechStarted) {
                            silenceFrames++;
                            if (silenceFrames >= silenceStopFrames) {
                                break;
                            }
                        } else if (totalFrames >= maxWaitStartFrames) {
                            break;
                        }
                    }
                }

                safeReleaseRecord(rec);
                rec = null;

                Log.i(TAG, "Command rec done: frames=" + totalFrames + " speechFrames=" + speechFrames + " maxRms=" + (int) maxRms + " startThresh=" + (int) startThresh);
                // 只要检测到有效人声（或兜底峰值达标），归一化后送 Mac SenseVoice 识别
                if (!recordingCancelled && ((speechStarted && speechFrames >= 2) || (maxRms >= 240.0 && totalFrames >= 6))) {
                    wavBytes = wrapPcmAsWav(normalizePcm16(pcmOut.toByteArray()), SAMPLE_RATE);
                }
            } catch (Throwable err) {
                err.printStackTrace();
            } finally {
                safeReleaseRecord(rec);
                captureRunning.set(false);
                syncWakeLock();
            }

            if (wavBytes == null || destroyed) {
                resumeWakeIfNeeded();
                return;
            }
            submitVoiceWav(wavBytes, null, false, isFollowUp);
        }, "dabai-record").start();
    }

    private void submitVoiceWav(byte[] wavBytes, String overrideSessionId, boolean notifyHold, boolean isFollowUp) {
        setState(State.PROCESSING, "识别中…");
        final long mySeq = speakSeq.incrementAndGet();
        netExecutor.execute(() -> {
            try {
                String sessionId = (overrideSessionId != null && !overrideSessionId.isEmpty())
                    ? overrideSessionId
                    : (callback != null ? callback.getActiveSessionId() : "main");
                if (sessionId == null || sessionId.isEmpty()) sessionId = "main";
                String respStr = postVoiceWavWithFallback(wavBytes, sessionId, notifyHold, isFollowUp);
                if (respStr == null) {
                    if (notifyHold) emitHoldEvent("error", "连接 Mac 失败，请稍后重试");
                    resumeWakeIfNeeded();
                    return;
                }
                JSONObject json = new JSONObject(respStr);
                if (!json.optBoolean("ok", false) || json.optBoolean("empty", false)) {
                    if (notifyHold) emitHoldEvent("empty", "未听清，请重试");
                    resumeWakeIfNeeded();
                    return;
                }
                String text = json.optString("text", "").trim();
                String ackText = json.optString("ackText", "").trim();
                String ackAudioUrl = json.optString("ackAudioUrl", "").trim();
                boolean rejected = json.optBoolean("rejected", false);

                if (rejected) {
                    if (notifyHold) emitHoldEvent("rejected", "未识别为主人声音");
                } else {
                    if (notifyHold) emitHoldEvent("submitted", text);
                    mainHandler.post(() -> {
                        if (!destroyed && callback != null) {
                            callback.onCommandSubmitted(text, ackText);
                        }
                    });
                }

                if (!ackAudioUrl.isEmpty()) {
                    setState(State.SPEAKING, ackText.isEmpty() ? "收到" : ackText);
                    File mp3 = downloadVoiceAudio(ackAudioUrl);
                    if (mp3 != null && speakSeq.get() == mySeq) {
                        playFileMp3(mp3, mySeq, () -> mainHandler.postDelayed(this::resumeWakeIfNeeded, 320));
                        return;
                    }
                }
                if (!ackText.isEmpty()) {
                    speakLocalFallbackTts(ackText, mySeq, () -> mainHandler.postDelayed(this::resumeWakeIfNeeded, 320));
                    return;
                }
            } catch (Throwable err) {
                err.printStackTrace();
                if (notifyHold) emitHoldEvent("error", "语音识别异常");
            }
            resumeWakeIfNeeded();
        });
    }

    private String postVoiceWavWithFallback(byte[] wavBytes, String sessionId, boolean isHold, boolean isFollowUp) {
        String primary = callback != null ? callback.getPrimaryBaseUrl() : "http://127.0.0.1:4372";
        String fallback = callback != null ? callback.getFallbackBaseUrl() : "";
        String tok = callback != null ? callback.getToken() : "";
        String path = "/api/console/voice/command?sessionId=" + android.net.Uri.encode(sessionId)
            + (isHold ? "&source=hold" : "")
            + (isFollowUp ? "&followUp=1" : "");

        String out = postBinary(primary + path, wavBytes, tok);
        if (out != null) {
            try {
                if (!isBridgeIdentityMismatch(new JSONObject(out))) return out;
                Log.w(TAG, "Primary voice command bridge mismatch, failing over to fallback");
            } catch (Throwable ignored) {}
        }
        if (fallback != null && !fallback.isEmpty() && !fallback.equals(primary)) {
            String fb = postBinary(fallback + path, wavBytes, tok);
            if (fb != null) {
                try {
                    if (!isBridgeIdentityMismatch(new JSONObject(fb))) return fb;
                } catch (Throwable ignored) {}
            }
        }
        return null;
    }

    private String postBinary(String fullUrl, byte[] data, String tok) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(fullUrl).openConnection();
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(2500);
            conn.setReadTimeout(20000);
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "audio/wav");
            if (tok != null && !tok.isEmpty()) {
                conn.setRequestProperty("X-Console-Token", tok);
            }
            conn.setFixedLengthStreamingMode(data.length);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(data);
            }
            if (conn.getResponseCode() != 200) return null;
            StringBuilder sb = new StringBuilder();
            try (BufferedReader br = new BufferedReader(
                new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8)
            )) {
                String line;
                while ((line = br.readLine()) != null) sb.append(line);
            }
            return sb.toString();
        } catch (Throwable ignored) {
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private File downloadVoiceAudio(String audioUrlPath) {
        if (audioUrlPath == null || audioUrlPath.isEmpty()) return null;
        String primary = callback != null ? callback.getPrimaryBaseUrl() : "http://127.0.0.1:4372";
        String fallback = callback != null ? callback.getFallbackBaseUrl() : "";
        String tok = callback != null ? callback.getToken() : "";

        File f = downloadToCache(primary + audioUrlPath, tok);
        if (f != null) return f;
        if (fallback != null && !fallback.isEmpty() && !fallback.equals(primary)) {
            return downloadToCache(fallback + audioUrlPath, tok);
        }
        return null;
    }

    private File downloadToCache(String fullUrl, String tok) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(fullUrl).openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(2500);
            conn.setReadTimeout(12000);
            if (tok != null && !tok.isEmpty()) {
                conn.setRequestProperty("X-Console-Token", tok);
            }
            if (conn.getResponseCode() != 200) return null;
            File outFile = new File(ctx.getCacheDir(), "dabai_tts_" + System.currentTimeMillis() + ".mp3");
            try (InputStream is = conn.getInputStream(); FileOutputStream fos = new FileOutputStream(outFile)) {
                byte[] buf = new byte[4096];
                int r;
                while ((r = is.read(buf)) != -1) fos.write(buf, 0, r);
            }
            return outFile.length() > 100 ? outFile : null;
        } catch (Throwable ignored) {
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private void playAssetMp3(String assetName, long expectedSeq, Runnable onDone) {
        mainHandler.post(() -> {
            if (destroyed || speakSeq.get() != expectedSeq) return;
            stopPlayback();
            if (destroyed || speakSeq.get() != expectedSeq) return;
            isSpeaking = true;
            requestAudioFocus();
            try {
                AssetFileDescriptor afd = ctx.getAssets().openFd(assetName);
                MediaPlayer mp = new MediaPlayer();
                mp.setWakeMode(ctx, PowerManager.PARTIAL_WAKE_LOCK);
                mp.setAudioAttributes(buildSpeechAudioAttrs());
                mp.setDataSource(afd.getFileDescriptor(), afd.getStartOffset(), afd.getLength());
                afd.close();
                wirePlayerCallbacks(mp, null, expectedSeq, onDone);
                mp.prepare();
                synchronized (playerLock) {
                    if (destroyed || speakSeq.get() != expectedSeq) {
                        try { mp.release(); } catch (Throwable ignored) {}
                        isSpeaking = false;
                        abandonAudioFocus();
                        return;
                    }
                    activePlayer = mp;
                    mp.start();
                }
            } catch (Throwable err) {
                isSpeaking = false;
                abandonAudioFocus();
                if (speakSeq.get() == expectedSeq && onDone != null) onDone.run();
            }
        });
    }

    private void playFileMp3(File file, long expectedSeq, Runnable onDone) {
        mainHandler.post(() -> {
            if (destroyed || speakSeq.get() != expectedSeq) {
                try { file.delete(); } catch (Throwable ignored) {}
                return;
            }
            stopPlayback();
            if (destroyed || speakSeq.get() != expectedSeq) {
                try { file.delete(); } catch (Throwable ignored) {}
                return;
            }
            isSpeaking = true;
            requestAudioFocus();
            try {
                MediaPlayer mp = new MediaPlayer();
                mp.setWakeMode(ctx, PowerManager.PARTIAL_WAKE_LOCK);
                mp.setAudioAttributes(buildSpeechAudioAttrs());
                mp.setDataSource(file.getAbsolutePath());
                wirePlayerCallbacks(mp, file, expectedSeq, onDone);
                mp.prepare();
                synchronized (playerLock) {
                    if (destroyed || speakSeq.get() != expectedSeq) {
                        try { mp.release(); } catch (Throwable ignored) {}
                        try { file.delete(); } catch (Throwable ignored) {}
                        isSpeaking = false;
                        abandonAudioFocus();
                        return;
                    }
                    activePlayer = mp;
                    mp.start();
                }
            } catch (Throwable err) {
                try { file.delete(); } catch (Throwable ignored) {}
                isSpeaking = false;
                abandonAudioFocus();
                if (speakSeq.get() == expectedSeq && onDone != null) onDone.run();
            }
        });
    }

    private void wirePlayerCallbacks(MediaPlayer mp, File tempFile, long expectedSeq, Runnable onDone) {
        final AtomicBoolean finished = new AtomicBoolean(false);
        Runnable finish = () -> {
            if (!finished.compareAndSet(false, true)) return;
            boolean stillOwned;
            synchronized (playerLock) {
                stillOwned = (activePlayer == mp);
                if (stillOwned) activePlayer = null;
            }
            try { mp.release(); } catch (Throwable ignored) {}
            if (tempFile != null) {
                try { tempFile.delete(); } catch (Throwable ignored) {}
            }
            if (stillOwned) {
                isSpeaking = false;
                abandonAudioFocus();
                syncWakeLock();
            }
            if (stillOwned && speakSeq.get() == expectedSeq && onDone != null) {
                onDone.run();
            }
        };
        mp.setOnCompletionListener(p -> finish.run());
        mp.setOnErrorListener((p, w, e) -> {
            finish.run();
            return true;
        });
    }

    private void speakLocalFallbackTts(String text, long expectedSeq, Runnable onDone) {
        mainHandler.post(() -> {
            if (destroyed || speakSeq.get() != expectedSeq) return;
            isSpeaking = true;
            if (fallbackTts == null) {
                fallbackTts = new TextToSpeech(ctx, status -> {
                    fallbackTtsReady = (status == TextToSpeech.SUCCESS);
                    if (destroyed || speakSeq.get() != expectedSeq) return;
                    if (fallbackTtsReady) {
                        fallbackTts.setLanguage(Locale.SIMPLIFIED_CHINESE);
                        fallbackTts.speak(text, TextToSpeech.QUEUE_FLUSH, null, "dabai_fb");
                    }
                    mainHandler.postDelayed(() -> {
                        if (speakSeq.get() != expectedSeq) return;
                        isSpeaking = false;
                        if (onDone != null) onDone.run();
                    }, Math.min(4500, Math.max(1200, text.length() * 190L)));
                });
            } else if (fallbackTtsReady) {
                fallbackTts.speak(text, TextToSpeech.QUEUE_FLUSH, null, "dabai_fb");
                mainHandler.postDelayed(() -> {
                    if (speakSeq.get() != expectedSeq) return;
                    isSpeaking = false;
                    if (onDone != null) onDone.run();
                }, Math.min(4500, Math.max(1200, text.length() * 190L)));
            } else {
                isSpeaking = false;
                if (speakSeq.get() == expectedSeq && onDone != null) onDone.run();
            }
        });
    }

    private void stopPlayback() {
        MediaPlayer mp;
        synchronized (playerLock) {
            mp = activePlayer;
            activePlayer = null;
        }
        if (mp != null) {
            try { mp.stop(); } catch (Throwable ignored) {}
            try { mp.release(); } catch (Throwable ignored) {}
        }
        if (fallbackTts != null) {
            try { fallbackTts.stop(); } catch (Throwable ignored) {}
        }
        isSpeaking = false;
        abandonAudioFocus();
        syncWakeLock();
    }

    private AudioAttributes buildSpeechAudioAttrs() {
        return new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_ASSISTANT)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
            .build();
    }

    private void requestAudioFocus() {
        if (audioManager == null) return;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                focusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
                    .setAudioAttributes(buildSpeechAudioAttrs())
                    .build();
                audioManager.requestAudioFocus(focusRequest);
            }
        } catch (Throwable ignored) {}
    }

    private void abandonAudioFocus() {
        if (audioManager == null) return;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && focusRequest != null) {
                audioManager.abandonAudioFocusRequest(focusRequest);
                focusRequest = null;
            }
        } catch (Throwable ignored) {}
    }

    private void vibrateBrief(int ms) {
        try {
            Vibrator vib = (Vibrator) ctx.getSystemService(Context.VIBRATOR_SERVICE);
            if (vib == null || !vib.hasVibrator()) return;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                vib.vibrate(VibrationEffect.createOneShot(ms, VibrationEffect.DEFAULT_AMPLITUDE));
            } else {
                vib.vibrate(ms);
            }
        } catch (Throwable ignored) {}
    }

    private static void safeReleaseRecord(AudioRecord rec) {
        if (rec == null) return;
        try { rec.stop(); } catch (Throwable ignored) {}
        try { rec.release(); } catch (Throwable ignored) {}
    }

    public static byte[] normalizePcm16(byte[] pcm) {
        if (pcm == null || pcm.length < 4) return pcm;
        int n = pcm.length / 2;
        int maxAbs = 0;
        for (int i = 0; i < n; i++) {
            short s = (short) (((pcm[i * 2 + 1]) << 8) | (pcm[i * 2] & 0xFF));
            int a = s < 0 ? -s : s;
            if (a > maxAbs) maxAbs = a;
        }
        // 远场语音偏轻时自动把峰值拉升到 ~23000（最多放大 6 倍），让 SenseVoice 清晰听到轻尾音 "-mini"
        if (maxAbs < 200 || maxAbs >= 20000) return pcm;
        float gain = Math.min(6.0f, 23000.0f / maxAbs);
        byte[] out = new byte[pcm.length];
        for (int i = 0; i < n; i++) {
            short s = (short) (((pcm[i * 2 + 1]) << 8) | (pcm[i * 2] & 0xFF));
            int scaled = Math.round(s * gain);
            if (scaled > 32767) scaled = 32767;
            else if (scaled < -32768) scaled = -32768;
            out[i * 2] = (byte) (scaled & 0xFF);
            out[i * 2 + 1] = (byte) ((scaled >> 8) & 0xFF);
        }
        return out;
    }

    public static byte[] wrapPcmAsWav(byte[] pcm, int sampleRate) {
        int channels = 1;
        int bitsPerSample = 16;
        int byteRate = sampleRate * channels * bitsPerSample / 8;
        int totalDataLen = pcm.length + 36;
        byte[] header = new byte[44];
        header[0] = 'R'; header[1] = 'I'; header[2] = 'F'; header[3] = 'F';
        header[4] = (byte) (totalDataLen & 0xff);
        header[5] = (byte) ((totalDataLen >> 8) & 0xff);
        header[6] = (byte) ((totalDataLen >> 16) & 0xff);
        header[7] = (byte) ((totalDataLen >> 24) & 0xff);
        header[8] = 'W'; header[9] = 'A'; header[10] = 'V'; header[11] = 'E';
        header[12] = 'f'; header[13] = 'm'; header[14] = 't'; header[15] = ' ';
        header[16] = 16; header[17] = 0; header[18] = 0; header[19] = 0;
        header[20] = 1; header[21] = 0; // PCM
        header[22] = (byte) channels; header[23] = 0;
        header[24] = (byte) (sampleRate & 0xff);
        header[25] = (byte) ((sampleRate >> 8) & 0xff);
        header[26] = (byte) ((sampleRate >> 16) & 0xff);
        header[27] = (byte) ((sampleRate >> 24) & 0xff);
        header[28] = (byte) (byteRate & 0xff);
        header[29] = (byte) ((byteRate >> 8) & 0xff);
        header[30] = (byte) ((byteRate >> 16) & 0xff);
        header[31] = (byte) ((byteRate >> 24) & 0xff);
        header[32] = (byte) (channels * bitsPerSample / 8); header[33] = 0;
        header[34] = (byte) bitsPerSample; header[35] = 0;
        header[36] = 'd'; header[37] = 'a'; header[38] = 't'; header[39] = 'a';
        header[40] = (byte) (pcm.length & 0xff);
        header[41] = (byte) ((pcm.length >> 8) & 0xff);
        header[42] = (byte) ((pcm.length >> 16) & 0xff);
        header[43] = (byte) ((pcm.length >> 24) & 0xff);

        byte[] wav = new byte[44 + pcm.length];
        System.arraycopy(header, 0, wav, 0, 44);
        System.arraycopy(pcm, 0, wav, 44, pcm.length);
        return wav;
    }

    public void destroy() {
        destroyed = true;
        wakeDesired = false;
        recordingCancelled = true;
        holdCancelled = true;
        holdActive = false;
        stopWakeLoop();
        stopPlayback();
        syncWakeLock();
        try {
            if (kwsStream != null) { kwsStream.release(); kwsStream = null; }
            if (kws != null) { kws.release(); kws = null; }
        } catch (Throwable ignored) {}
        try {
            if (fallbackTts != null) { fallbackTts.shutdown(); fallbackTts = null; }
        } catch (Throwable ignored) {}
        netExecutor.shutdownNow();
        wakeNetExecutor.shutdownNow();
    }
}
