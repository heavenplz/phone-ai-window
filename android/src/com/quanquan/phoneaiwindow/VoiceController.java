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
import android.media.AudioTrack;
import android.media.MediaPlayer;
import android.media.MediaRecorder;
import android.media.ToneGenerator;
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
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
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

    public enum ChimeType {
        WAKE,
        START,
        DONE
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
    private static final int CHIME_SAMPLE_RATE = 48000; // 精确匹配硬件 PRIMARY|FAST 混音器采样率，零重采样、低延迟直出
    private static final int CHUNK_SAMPLES = 1600; // 100ms
    private static final int HOLD_CHUNK_SAMPLES = 800; // 50ms，按住说话松手零延迟
    private static final short[] WAKE_CHIME_SPK_PCM = buildWakeChimeStereoPcm(50);
    private static final short[] WAKE_CHIME_BT_PCM = buildWakeChimeStereoPcm(120);
    private static final short[] START_CHIME_SPK_PCM = buildStartChimeStereoPcm(50);
    private static final short[] START_CHIME_BT_PCM = buildStartChimeStereoPcm(120);
    private static final short[] DONE_CHIME_SPK_PCM = buildDoneChimeStereoPcm(50);
    private static final short[] DONE_CHIME_BT_PCM = buildDoneChimeStereoPcm(120);

    private final Context ctx;
    private final Callback callback;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService netExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService chimeExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService playbackExecutor = Executors.newSingleThreadExecutor();
    private final AudioManager audioManager;
    private final PowerManager.WakeLock cpuWakeLock;

    private volatile State state = State.IDLE;
    private volatile boolean wakeDesired = false;
    private volatile boolean isSpeaking = false;
    private volatile boolean allowBargeIn = false;
    private volatile boolean chimeActive = false;
    private volatile long lastStartChimeAtMs = 0L;
    private volatile long muteKwsUntilMs = 0L;
    private volatile String currentSpokenText = "";
    private final AtomicLong speakSeq = new AtomicLong(0L);
    private final AtomicBoolean wakeTransitioning = new AtomicBoolean(false);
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

    public boolean isSpeakingActive() {
        return isSpeaking || state == State.SPEAKING;
    }

    private void syncWakeLock() {
        if (cpuWakeLock == null) return;
        boolean needCpu = !destroyed && (wakeDesired || captureRunning.get() || isSpeaking || chimeActive || wakeTransitioning.get() || state == State.PROCESSING);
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
        if (!hasMicPermission() || destroyed) return;
        wakeTransitioning.set(true);
        isSpeaking = true;
        allowBargeIn = false;
        currentSpokenText = "";
        speakSeq.incrementAndGet();
        stopPlaybackInternal(false);
        stopWakeLoop();
        playWakeChimeThenRecordLocked(false);
    }

    /** 是否在最近 windowMs 毫秒内已响过「开始执行提示音」（用于语音提交与状态推送去重） */
    public boolean wasStartChimePlayedRecently(long windowMs) {
        long ts = lastStartChimeAtMs;
        return ts > 0L && (System.currentTimeMillis() - ts) < windowMs;
    }

    /** 声音 #2：AI 任务开始执行提示音（中低音干脆双拍锁扣「嗒-哒」+ 轻脆短震，与唤醒/完成音完全区分） */
    public void playTaskStartChime() {
        playTaskStartChimeThen(null);
    }

    private void playTaskStartChimeThen(Runnable onDone) {
        if (destroyed) return;
        lastStartChimeAtMs = System.currentTimeMillis();
        if (captureRunning.get() || wakeTransitioning.get()) {
            Log.i(TAG, "Task start chime -> vibrate only (mic active)");
            chimeExecutor.execute(this::vibrateStartPattern);
            if (onDone != null) mainHandler.post(onDone);
            return;
        }
        chimeActive = true;
        muteKwsUntilMs = System.currentTimeMillis() + 3000L;
        syncWakeLock();
        chimeExecutor.execute(() -> {
            try {
                if (isCallOrCommsActive()) {
                    Log.i(TAG, "Task start chime -> vibrate only (call active)");
                    vibrateStartPattern();
                    return;
                }
                vibrateStartPattern();
                playTonePcmBlocking(0L, false, ChimeType.START);
            } finally {
                muteKwsUntilMs = System.currentTimeMillis() + 260L;
                chimeActive = false;
                syncWakeLock();
                if (onDone != null && !destroyed) {
                    mainHandler.post(onDone);
                }
            }
        });
    }

    /** 声音 #3：AI 任务执行完毕提示音（与唤醒/开始音明显区分：浑厚三音下落和弦「叮-咚-当↓」+ 双短震） */
    public void playTaskDoneChime() {
        if (destroyed) return;
        if (captureRunning.get() || wakeTransitioning.get()) {
            Log.i(TAG, "Task done chime -> vibrate only (mic active)");
            chimeExecutor.execute(this::vibrateDonePattern);
            return;
        }
        chimeActive = true;
        muteKwsUntilMs = System.currentTimeMillis() + 3500L;
        syncWakeLock();
        chimeExecutor.execute(() -> {
            try {
                if (isCallOrCommsActive()) {
                    Log.i(TAG, "Task done chime -> vibrate only (call active)");
                    vibrateDonePattern();
                    return;
                }
                vibrateDonePattern();
                playTonePcmBlocking(0L, false, ChimeType.DONE);
            } finally {
                muteKwsUntilMs = System.currentTimeMillis() + 260L;
                chimeActive = false;
                syncWakeLock();
            }
        });
    }

    /** 调试/验收触发单个提示音（不启动录音），用于真机实测发声链路 */
    public void playTestChime(ChimeType type) {
        if (destroyed || type == null) return;
        chimeActive = true;
        muteKwsUntilMs = System.currentTimeMillis() + 3500L;
        syncWakeLock();
        chimeExecutor.execute(() -> {
            try {
                if (type == ChimeType.WAKE) {
                    vibrateBrief(45);
                } else if (type == ChimeType.START) {
                    vibrateStartPattern();
                } else {
                    vibrateDonePattern();
                }
                playTonePcmBlocking(0L, false, type);
            } finally {
                muteKwsUntilMs = System.currentTimeMillis() + 260L;
                chimeActive = false;
                syncWakeLock();
            }
        });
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
        wakeTransitioning.set(false);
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
            if (wakeDesired && hasMicPermission()) {
                setState(State.WAKE_LISTENING, "喊「" + AppConfig.getActiveWakeWord(ctx) + "」唤醒");
                mainHandler.postDelayed(this::resumeWakeIfNeeded, 180);
            } else {
                setState(State.IDLE, "");
            }
        }
    }

    /** 播放后端推来的 AI 任务结果语音；播报期间保持 AEC 唤醒监听，随时喊唤醒词或点停止按钮可立刻打断 */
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
            // 若提示音（开始执行/执行完毕）正在播，先等它完整响完再留 150ms 停顿，避免重叠或截断
            boolean waitedChime = false;
            long waitDeadline = System.currentTimeMillis() + 3200L;
            while (chimeActive && !destroyed && speakSeq.get() == mySeq && !captureRunning.get()
                && System.currentTimeMillis() < waitDeadline) {
                waitedChime = true;
                try { Thread.sleep(30); } catch (InterruptedException ignored) { break; }
            }
            if (waitedChime && !destroyed && speakSeq.get() == mySeq && !captureRunning.get()) {
                try { Thread.sleep(150); } catch (InterruptedException ignored) {}
            }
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
                        if (!destroyed && speakSeq.get() == mySeq && !captureRunning.get() && wakeTransitioning.compareAndSet(false, true)) {
                            isSpeaking = true;
                            stopWakeLoop();
                            playWakeChimeThenRecordLocked(true);
                        }
                    }, 300);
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

    private String resolveKwsKeywordsFile() {
        if (AppConfig.isHuajuanMode(ctx)) return "kws/keywords_huajuan.txt";
        if (AppConfig.isNuonuoMode(ctx)) return "kws/keywords_nuonuo.txt";
        if (AppConfig.isDatouMode(ctx)) return "kws/keywords_datou.txt";
        if (AppConfig.isXiaobaiMode(ctx)) return "kws/keywords_xiaobai.txt";
        return "kws/keywords.txt";
    }

    public void reloadWakeWordIfChanged() {
        String wanted = resolveKwsKeywordsFile();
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
        String wantedFile = resolveKwsKeywordsFile();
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

    private static boolean isCallOrCommsMode(int mode) {
        return mode == AudioManager.MODE_IN_CALL
            || mode == AudioManager.MODE_IN_COMMUNICATION
            || mode == AudioManager.MODE_RINGTONE;
    }

    private boolean isCallOrCommsActive() {
        if (audioManager == null) return false;
        try {
            return isCallOrCommsMode(audioManager.getMode());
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

                    if ((isSpeaking && !allowBargeIn) || captureRunning.get() || wakeTransitioning.get()) continue;
                    if (chimeActive || System.currentTimeMillis() < muteKwsUntilMs) {
                        kwsQuietFrames = 0;
                        continue;
                    }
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
                                if (!wakeTransitioning.compareAndSet(false, true)) {
                                    continue;
                                }
                                Log.i(TAG, "Local KWS wake hit (bargeIn=" + speakingBargeIn + "): " + detected + " rms=" + (int) rms + " gain=" + String.format(Locale.US, "%.1f", kwsSmoothGain));
                                isSpeaking = true;
                                allowBargeIn = false;
                                currentSpokenText = "";
                                speakSeq.incrementAndGet();
                                stopPlaybackInternal(false);
                                pendingWakeWav.set(null);
                                if (aec != null) {
                                    try { aec.release(); } catch (Throwable ignored) {}
                                    aec = null;
                                }
                                safeReleaseRecord(rec);
                                rec = null;
                                kwsLoopRunning.set(false);
                                playWakeChimeThenRecordLocked(false);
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

                    int maxUttFrames = speakingBargeIn ? 26 : 36;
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
                + "&deferCommand=1"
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
            if (json == null || destroyed || !wakeDesired || captureRunning.get() || wakeTransitioning.get() || (isSpeaking && !allowBargeIn)) return false;

            boolean wake = json.optBoolean("wake", false);
            String rawText = json.optString("rawText", "");
            if (wake || !bargeIn) {
                Log.i(TAG, "Remote wake-check bargeIn=" + bargeIn + " wake=" + wake + " raw=" + rawText);
            }
            if (!wake) return false;

            if (!wakeTransitioning.compareAndSet(false, true)) {
                Log.i(TAG, "Remote wake-check deduplicated (local KWS already waking)");
                return true;
            }

            String command = json.optString("command", "").trim();
            String deferredCommand = json.optString("deferredCommand", "").trim();
            String ackText = json.optString("ackText", "").trim();
            String ackAudioUrl = json.optString("ackAudioUrl", "").trim();

            // 命中唤醒：同步锁住状态防重入，立刻静音原播报、停麦并响唤醒提示音
            isSpeaking = true;
            allowBargeIn = false;
            currentSpokenText = "";
            final long mySeq = speakSeq.incrementAndGet();
            stopPlaybackInternal(false);
            stopWakeLoop();

            if (command.isEmpty()) {
                // 纯喊了 "大白大白"（或一口气带了半句未说完的前缀）-> 立即响清脆唤醒音并继续听完整指令，绝不抢跑开工
                playWakeChimeThenRecordLocked(false, deferredCommand);
            } else {
                // 急停/暂停等即时控制指令（或旧版服务端直发指令）
                boolean rejected = json.optBoolean("rejected", false);
                boolean isInstant = json.optBoolean("instant", false);
                boolean taskStarted = json.optBoolean("taskStarted", !isInstant);
                if (!rejected) {
                    mainHandler.post(() -> {
                        if (!destroyed && callback != null) {
                            callback.onCommandSubmitted(command, ackText);
                        }
                    });
                }
                if (!rejected && taskStarted && !isInstant) {
                    // 直接开始执行任务 -> 播放声音 #2（开始执行提示音），不啰嗦播报「收到，我这就开始处理」
                    lastStartChimeAtMs = System.currentTimeMillis();
                    setState(State.PROCESSING, "开始执行…");
                    try {
                        vibrateStartPattern();
                        playTonePcmBlocking(mySeq, true, ChimeType.START);
                    } finally {
                        isSpeaking = false;
                        wakeTransitioning.set(false);
                        syncWakeLock();
                    }
                    mainHandler.postDelayed(this::resumeWakeIfNeeded, 240);
                    return true;
                }
                setState(State.SPEAKING, ackText.isEmpty() ? "已唤醒" : ackText);
                try {
                    vibrateBrief(45);
                    playTonePcmBlocking(mySeq, true, ChimeType.WAKE);
                } finally {
                    wakeTransitioning.set(false);
                }
                if (destroyed || speakSeq.get() != mySeq) {
                    isSpeaking = false;
                    return true;
                }
                if (!ackAudioUrl.isEmpty()) {
                    File mp3 = downloadVoiceAudio(ackAudioUrl);
                    if (mp3 != null && speakSeq.get() == mySeq) {
                        playFileMp3(mp3, mySeq, () -> mainHandler.postDelayed(this::resumeWakeIfNeeded, 320));
                        return true;
                    }
                }
                if (!ackText.isEmpty()) {
                    speakLocalFallbackTts(ackText, mySeq, () -> mainHandler.postDelayed(this::resumeWakeIfNeeded, 320));
                } else {
                    isSpeaking = false;
                    mainHandler.postDelayed(this::resumeWakeIfNeeded, 240);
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
        kwsThread = null;
        if (t != null && t != Thread.currentThread()) {
            t.interrupt();
            // 严禁在主线程 join 后台录音线程，防止 AudioRecord/KWS 释放慢引发 ANR
            if (Looper.myLooper() != Looper.getMainLooper()) {
                try { t.join(350); } catch (InterruptedException ignored) {}
            }
        }
    }

    /** 唤醒成功提示音（清脆上扬双音「滴-叮↑」）：48kHz 立体声 MODE_STATIC + LOW_LATENCY 直出，真等待播完不丢帧 */
    private void playWakeChimeThenRecordLocked(boolean isFollowUp) {
        playWakeChimeThenRecordLocked(isFollowUp, "");
    }

    private void playWakeChimeThenRecordLocked(boolean isFollowUp, String prefixCommand) {
        if (destroyed) {
            isSpeaking = false;
            wakeTransitioning.set(false);
            return;
        }
        allowBargeIn = false;
        currentSpokenText = "";
        isSpeaking = true;
        final long mySeq = speakSeq.incrementAndGet();
        stopPlaybackInternal(false);
        setState(State.SPEAKING, "已唤醒");
        syncWakeLock();
        chimeExecutor.execute(() -> {
            try {
                vibrateBrief(45);
                playTonePcmBlocking(mySeq, true, ChimeType.WAKE);
                if (!destroyed && speakSeq.get() == mySeq) {
                    // 提示音硬件尾部已在 playTonePcmBlocking 内排空，再留 40ms 余音散尽后开麦
                    try { Thread.sleep(40); } catch (InterruptedException ignored) {}
                }
            } finally {
                isSpeaking = false;
                wakeTransitioning.set(false);
                syncWakeLock();
            }
            if (!destroyed && speakSeq.get() == mySeq) {
                startCommandRecording(isFollowUp, prefixCommand);
            } else {
                resumeWakeIfNeeded();
            }
        });
    }

    private void startCommandRecording(boolean isFollowUp, String prefixCommand) {
        if (destroyed || !hasMicPermission()) return;
        if (!captureRunning.compareAndSet(false, true)) return;
        final String cleanPrefix = prefixCommand == null ? "" : prefixCommand.trim();
        final boolean hasPrefix = !cleanPrefix.isEmpty();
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

                ByteArrayOutputStream pcmOut = new ByteArrayOutputStream(SAMPLE_RATE * 2 * 10);
                short[] buf = new short[CHUNK_SAMPLES]; // 100ms per frame

                // 动态底噪基准（只向安静环境平滑下修，防止从嘈杂车内切回静室后阈值虚高把轻声误判成静音）
                double noiseFloor = Math.max(90.0, Math.min(300.0, lastAmbientRms));
                boolean speechStarted = false;
                int speechFrames = 0;
                int silenceFrames = 0;
                int totalFrames = 0;
                double maxRms = 0.0;

                // 耐心收音策略：唤醒后最多等 8.5s 开口；开头短句(<1.5s)容忍 3.0s 停顿，正常句容忍 2.5s 停顿；最长连续说 60s 不截断！
                int maxWaitStartFrames = hasPrefix ? 26 : (isFollowUp ? 75 : 85);
                int maxTotalFrames = 600; // 60s cap，彻底消除 18s 硬切半句话问题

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
                    if (totalFrames > 1 && rms > maxRms) {
                        maxRms = rms;
                    }

                    // 跳过首帧 100ms，避免提示音残余回声被误当成人声开口导致提前结算
                    if (totalFrames == 1) {
                        continue;
                    }

                    double startThresh = Math.max(220.0, Math.min(580.0, noiseFloor * 1.75));
                    double contThresh = Math.max(120.0, Math.min(320.0, noiseFloor * 1.18));

                    if (!speechStarted) {
                        if (rms >= startThresh) {
                            speechFrames++;
                            silenceFrames = 0;
                            if (speechFrames >= 3 || (speechFrames >= 2 && rms >= startThresh * 1.4)) {
                                speechStarted = true;
                            }
                        } else {
                            // 开口前若只是短暂单帧杂音（如咳嗽/按键声），立即清零不误触发
                            if (rms < contThresh) {
                                speechFrames = 0;
                            }
                            if (rms < noiseFloor * 1.35) {
                                noiseFloor = Math.max(70.0, Math.min(300.0, noiseFloor * 0.85 + rms * 0.15));
                            }
                            if (totalFrames >= maxWaitStartFrames) {
                                break;
                            }
                        }
                    } else {
                        if (rms >= contThresh) {
                            speechFrames++;
                            silenceFrames = 0;
                        } else {
                            silenceFrames++;
                            // 刚开口(<1.5s 有效语音，如「呃、帮我…」)给足 3.0s 思考停顿；成句后仍给足 2.5s 停顿
                            int silenceStopFrames = (speechFrames < 15) ? 30 : 25;
                            if (silenceFrames >= silenceStopFrames) {
                                break;
                            }
                        }
                    }
                }

                safeReleaseRecord(rec);
                rec = null;

                Log.i(TAG, "Command rec done: frames=" + totalFrames + " speechFrames=" + speechFrames + " silenceFrames=" + silenceFrames + " maxRms=" + (int) maxRms + " noiseFloor=" + (int) noiseFloor + " prefix=" + hasPrefix);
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

            if (destroyed || recordingCancelled) {
                resumeWakeIfNeeded();
                return;
            }
            if (wavBytes == null) {
                if (hasPrefix) {
                    // 用户一口气说完了整句话且停顿 2.6s 无续说：直接提交已识别前缀
                    submitVoiceWav(wrapPcmAsWav(new byte[SAMPLE_RATE], SAMPLE_RATE), null, false, isFollowUp, cleanPrefix);
                } else {
                    resumeWakeIfNeeded();
                }
                return;
            }
            submitVoiceWav(wavBytes, null, false, isFollowUp, cleanPrefix);
        }, "dabai-record").start();
    }

    private void submitVoiceWav(byte[] wavBytes, String overrideSessionId, boolean notifyHold, boolean isFollowUp) {
        submitVoiceWav(wavBytes, overrideSessionId, notifyHold, isFollowUp, "");
    }

    private void submitVoiceWav(byte[] wavBytes, String overrideSessionId, boolean notifyHold, boolean isFollowUp, String prefixCommand) {
        setState(State.PROCESSING, "识别中…");
        final long mySeq = speakSeq.incrementAndGet();
        netExecutor.execute(() -> {
            try {
                String sessionId = (overrideSessionId != null && !overrideSessionId.isEmpty())
                    ? overrideSessionId
                    : (callback != null ? callback.getActiveSessionId() : "main");
                if (sessionId == null || sessionId.isEmpty()) sessionId = "main";
                String respStr = postVoiceWavWithFallback(wavBytes, sessionId, notifyHold, isFollowUp, prefixCommand);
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
                boolean isInstant = json.optBoolean("instant", false);
                boolean taskStarted = json.optBoolean("taskStarted", !isInstant);

                if (rejected) {
                    if (notifyHold) emitHoldEvent("rejected", "未识别为主人声音");
                } else {
                    if (notifyHold) emitHoldEvent("submitted", text);
                    mainHandler.post(() -> {
                        if (!destroyed && callback != null) {
                            callback.onCommandSubmitted(text, ackText);
                        }
                    });
                    if (taskStarted && !isInstant) {
                        // 正常指令已受理开干 -> 播放声音 #2（开始执行提示音「嗒-哒」），不播冗长口语「收到，我这就开始处理」
                        setState(State.PROCESSING, "开始执行…");
                        playTaskStartChimeThen(this::resumeWakeIfNeeded);
                        return;
                    }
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

    private String postVoiceWavWithFallback(byte[] wavBytes, String sessionId, boolean isHold, boolean isFollowUp, String prefixCommand) {
        String primary = callback != null ? callback.getPrimaryBaseUrl() : "http://127.0.0.1:4372";
        String fallback = callback != null ? callback.getFallbackBaseUrl() : "";
        String tok = callback != null ? callback.getToken() : "";
        String path = "/api/console/voice/command?sessionId=" + android.net.Uri.encode(sessionId)
            + (isHold ? "&source=hold" : "")
            + (isFollowUp ? "&followUp=1" : "")
            + (prefixCommand != null && !prefixCommand.isEmpty() ? "&prefix=" + android.net.Uri.encode(prefixCommand) : "");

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
        playbackExecutor.execute(() -> {
            if (destroyed || speakSeq.get() != expectedSeq) return;
            stopPlaybackBlockingOnExecutor(false);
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
                if (speakSeq.get() == expectedSeq && onDone != null) {
                    mainHandler.post(onDone);
                }
            }
        });
    }

    private void playFileMp3(File file, long expectedSeq, Runnable onDone) {
        playbackExecutor.execute(() -> {
            if (destroyed || speakSeq.get() != expectedSeq) {
                try { file.delete(); } catch (Throwable ignored) {}
                return;
            }
            stopPlaybackBlockingOnExecutor(false);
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
                if (speakSeq.get() == expectedSeq && onDone != null) {
                    mainHandler.post(onDone);
                }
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
            if (stillOwned) {
                isSpeaking = false;
                syncWakeLock();
            }
            final boolean shouldAbandon = stillOwned;
            playbackExecutor.execute(() -> {
                try { mp.release(); } catch (Throwable ignored) {}
                if (tempFile != null) {
                    try { tempFile.delete(); } catch (Throwable ignored) {}
                }
                if (shouldAbandon) {
                    abandonAudioFocus();
                }
            });
            if (stillOwned && speakSeq.get() == expectedSeq && onDone != null) {
                mainHandler.post(onDone);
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
            playbackExecutor.execute(this::requestAudioFocus);
            if (fallbackTts == null) {
                fallbackTts = new TextToSpeech(ctx, status -> {
                    fallbackTtsReady = (status == TextToSpeech.SUCCESS);
                    if (destroyed || speakSeq.get() != expectedSeq) return;
                    if (fallbackTtsReady) {
                        fallbackTts.setAudioAttributes(buildSpeechAudioAttrs());
                        fallbackTts.setLanguage(Locale.SIMPLIFIED_CHINESE);
                        fallbackTts.speak(text, TextToSpeech.QUEUE_FLUSH, null, "dabai_fb");
                    }
                    mainHandler.postDelayed(() -> {
                        if (speakSeq.get() != expectedSeq) return;
                        isSpeaking = false;
                        playbackExecutor.execute(this::abandonAudioFocus);
                        syncWakeLock();
                        if (onDone != null) onDone.run();
                    }, Math.min(4500, Math.max(1200, text.length() * 190L)));
                });
            } else if (fallbackTtsReady) {
                fallbackTts.setAudioAttributes(buildSpeechAudioAttrs());
                fallbackTts.speak(text, TextToSpeech.QUEUE_FLUSH, null, "dabai_fb");
                mainHandler.postDelayed(() -> {
                    if (speakSeq.get() != expectedSeq) return;
                    isSpeaking = false;
                    playbackExecutor.execute(this::abandonAudioFocus);
                    syncWakeLock();
                    if (onDone != null) onDone.run();
                }, Math.min(4500, Math.max(1200, text.length() * 190L)));
            } else {
                isSpeaking = false;
                playbackExecutor.execute(this::abandonAudioFocus);
                syncWakeLock();
                if (speakSeq.get() == expectedSeq && onDone != null) onDone.run();
            }
        });
    }

    private void stopPlayback() {
        stopPlaybackInternal(true);
    }

    private void stopPlaybackBlockingOnExecutor(boolean clearSpeakingFlag) {
        MediaPlayer mp;
        synchronized (playerLock) {
            mp = activePlayer;
            activePlayer = null;
        }
        if (clearSpeakingFlag) {
            isSpeaking = false;
        }
        if (mp != null) {
            try { mp.stop(); } catch (Throwable ignored) {}
            try { mp.release(); } catch (Throwable ignored) {}
        }
        TextToSpeech tts = fallbackTts;
        if (tts != null) {
            try { tts.stop(); } catch (Throwable ignored) {}
        }
        abandonAudioFocus();
        syncWakeLock();
    }

    private void stopPlaybackInternal(boolean clearSpeakingFlag) {
        final MediaPlayer mp;
        synchronized (playerLock) {
            mp = activePlayer;
            activePlayer = null;
        }
        if (clearSpeakingFlag) {
            isSpeaking = false;
        }
        syncWakeLock();
        final TextToSpeech tts = fallbackTts;
        // 将 MediaPlayer.stop/release 与 abandonAudioFocus 全部放到单线程后台执行器，主线程 0ms 零阻塞
        playbackExecutor.execute(() -> {
            if (mp != null) {
                try { mp.stop(); } catch (Throwable ignored) {}
                try { mp.release(); } catch (Throwable ignored) {}
            }
            if (tts != null) {
                try { tts.stop(); } catch (Throwable ignored) {}
            }
            abandonAudioFocus();
        });
    }

    private AudioAttributes buildSpeechAudioAttrs() {
        return new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_ASSISTANT)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
            .build();
    }

    private AudioAttributes buildChimeAudioAttrs() {
        // 使用 USAGE_ALARM（系统原生同时路由至手机扬声器 speaker(2) + 蓝牙 bt_a2dp(80)），
        // 彻底解决连着车载蓝牙（如 Audi_MMI）但车机未切到蓝牙音源时 STREAM_MUSIC 进黑洞导致完全无声的问题！
        return new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_ALARM)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build();
    }

    private android.media.AudioDeviceInfo findBuiltinSpeaker() {
        if (audioManager == null) return null;
        try {
            android.media.AudioDeviceInfo[] devs = audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS);
            for (android.media.AudioDeviceInfo d : devs) {
                if (d.getType() == android.media.AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) {
                    return d;
                }
            }
        } catch (Throwable ignored) {}
        return null;
    }

    private boolean isCarBluetoothConnected() {
        if (audioManager == null) return false;
        try {
            android.media.AudioDeviceInfo[] devs = audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS);
            for (android.media.AudioDeviceInfo d : devs) {
                int t = d.getType();
                if (t == android.media.AudioDeviceInfo.TYPE_BLUETOOTH_A2DP
                    || t == android.media.AudioDeviceInfo.TYPE_BLUETOOTH_SCO) {
                    CharSequence pn = d.getProductName();
                    String name = pn == null ? "" : pn.toString().toLowerCase(Locale.US);
                    if (name.contains("audi") || name.contains("mmi") || name.contains("tesla")
                        || name.contains("car") || name.contains("bmw") || name.contains("benz")
                        || name.contains("mercedes") || name.contains("vw") || name.contains("volkswagen")
                        || name.contains("mib") || name.contains("svw") || name.contains("saic")
                        || name.contains("tiguan") || name.contains("cns") || name.contains("byd")
                        || name.contains("buick") || name.contains("honda") || name.contains("toyota")
                        || name.contains("nissan") || name.contains("ford") || name.contains("sync")
                        || name.contains("geely") || name.contains("changan") || name.contains("nio")
                        || name.contains("xpeng") || name.contains("zeekr") || name.contains("aito")
                        || name.contains("handsfree") || name.contains("multimedia")) {
                        return true;
                    }
                }
            }
        } catch (Throwable ignored) {}
        return false;
    }

    private boolean isBluetoothAudioConnected() {
        if (audioManager == null) return false;
        try {
            android.media.AudioDeviceInfo[] devs = audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS);
            for (android.media.AudioDeviceInfo d : devs) {
                int t = d.getType();
                if (t == android.media.AudioDeviceInfo.TYPE_BLUETOOTH_A2DP
                    || t == android.media.AudioDeviceInfo.TYPE_BLE_HEADSET
                    || t == android.media.AudioDeviceInfo.TYPE_BLE_SPEAKER
                    || t == android.media.AudioDeviceInfo.TYPE_HEARING_AID) {
                    return true;
                }
            }
        } catch (Throwable ignored) {}
        return false;
    }

    private static String chimeLogName(ChimeType type) {
        if (type == ChimeType.WAKE) return "WakeChime";
        if (type == ChimeType.START) return "StartChime";
        return "DoneChime";
    }

    private static String chimeFilePrefix(ChimeType type) {
        if (type == ChimeType.WAKE) return "chime_wake_";
        if (type == ChimeType.START) return "chime_start_";
        return "chime_done_";
    }

    private void playTonePcmBlocking(long expectedSeq, boolean cancellableBySeq, ChimeType type) {
        if (destroyed || type == null) return;
        if (cancellableBySeq && speakSeq.get() != expectedSeq) return;

        final boolean bt = isBluetoothAudioConnected();
        final boolean forceSpeaker = isCarBluetoothConnected();
        final boolean useBtTiming = bt && !forceSpeaker;
        final short[] pcm;
        if (type == ChimeType.WAKE) {
            pcm = useBtTiming ? WAKE_CHIME_BT_PCM : WAKE_CHIME_SPK_PCM;
        } else if (type == ChimeType.START) {
            pcm = useBtTiming ? START_CHIME_BT_PCM : START_CHIME_SPK_PCM;
        } else {
            pcm = useBtTiming ? DONE_CHIME_BT_PCM : DONE_CHIME_SPK_PCM;
        }
        if (pcm == null || pcm.length < 4) return;
        final String label = chimeLogName(type);
        final int totalFrames = pcm.length / 2; // 立体声：每帧 2 个 short
        final int pcmBytes = pcm.length * 2;
        final long pcmDurationMs = (totalFrames * 1000L) / CHIME_SAMPLE_RATE;

        AudioFocusRequest localFocus = null;
        if (audioManager != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            try {
                localFocus = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK)
                    .setAudioAttributes(buildChimeAudioAttrs())
                    .build();
                audioManager.requestAudioFocus(localFocus);
            } catch (Throwable ignored) {
                localFocus = null;
            }
        }

        AudioTrack track = null;
        boolean playedOk = false;
        long startMs = System.currentTimeMillis();
        try {
            AudioTrack.Builder tb = new AudioTrack.Builder()
                .setAudioAttributes(buildChimeAudioAttrs())
                .setAudioFormat(new AudioFormat.Builder()
                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .setSampleRate(CHIME_SAMPLE_RATE)
                    .setChannelMask(AudioFormat.CHANNEL_OUT_STEREO)
                    .build())
                .setBufferSizeInBytes(pcmBytes)
                .setTransferMode(AudioTrack.MODE_STATIC);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                tb.setPerformanceMode(AudioTrack.PERFORMANCE_MODE_LOW_LATENCY);
            }
            track = tb.build();

            if (track.getState() == AudioTrack.STATE_UNINITIALIZED) {
                throw new IllegalStateException("AudioTrack STATIC uninitialized");
            }
            int written = track.write(pcm, 0, pcm.length);
            if (written != pcm.length || track.getState() != AudioTrack.STATE_INITIALIZED) {
                throw new IllegalStateException("AudioTrack static write=" + written + "/" + pcm.length + " state=" + track.getState());
            }
            // 连车载蓝牙时强制优先走手机本机扬声器（21ms 直出，不被未切音源的车机吞音）；
            // 连耳机（如 Shokz）时保持 USAGE_ALARM 原生双路由（扬声器+耳机同时响）
            if (forceSpeaker) {
                android.media.AudioDeviceInfo spk = findBuiltinSpeaker();
                if (spk != null) {
                    track.setPreferredDevice(spk);
                }
            }
            track.setVolume(1.0f);
            track.play();

            long playStartMs = System.currentTimeMillis();
            long maxWaitMs = pcmDurationMs + (useBtTiming ? 2600L : 1800L);
            int lastHead = 0;
            boolean headMoved = false;
            while (!destroyed && (!cancellableBySeq || speakSeq.get() == expectedSeq)) {
                int head = 0;
                try { head = track.getPlaybackHeadPosition(); } catch (Throwable ignored) {}
                if (head > 0) headMoved = true;
                lastHead = head;
                if (head >= totalFrames - 128) break;
                long elapsed = System.currentTimeMillis() - playStartMs;
                if (elapsed > maxWaitMs) break;
                if (!headMoved && elapsed > 1100L) break;
                try { Thread.sleep(16); } catch (InterruptedException ignored) { break; }
            }

            if (lastHead >= totalFrames / 2 && !destroyed && (!cancellableBySeq || speakSeq.get() == expectedSeq)) {
                // 等待硬件 DAC / 蓝牙 A2DP 缓冲区彻底播完尾音，绝不提前 stop() 截断
                try { Thread.sleep(bt && !forceSpeaker ? 200L : 95L); } catch (InterruptedException ignored) {}
                playedOk = true;
            }
            int perfMode = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O ? track.getPerformanceMode() : -1;
            android.media.AudioDeviceInfo routed = null;
            try { routed = track.getRoutedDevice(); } catch (Throwable ignored) {}
            String routedStr = routed == null ? "null" : (routed.getType() + ":" + routed.getProductName());
            Log.i(TAG, label
                + " AudioTrack(STATIC) ok=" + playedOk
                + " bt=" + bt
                + " forceSpk=" + forceSpeaker
                + " routed=" + routedStr
                + " elapsed=" + (System.currentTimeMillis() - startMs) + "ms"
                + " head=" + lastHead + "/" + totalFrames
                + " perfMode=" + perfMode);
        } catch (Throwable err) {
            Log.w(TAG, label + " AudioTrack(STATIC) error: " + err.getMessage());
        } finally {
            if (track != null) {
                try { track.stop(); } catch (Throwable ignored) {}
                try { track.release(); } catch (Throwable ignored) {}
            }
            if (!playedOk && !destroyed && (!cancellableBySeq || speakSeq.get() == expectedSeq)) {
                playedOk = playWavViaMediaPlayerBlocking(pcm, expectedSeq, cancellableBySeq, type, bt);
            }
            if (!playedOk && !destroyed && (!cancellableBySeq || speakSeq.get() == expectedSeq)) {
                playToneGeneratorFallback(type);
            }
            if (audioManager != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && localFocus != null) {
                try { audioManager.abandonAudioFocusRequest(localFocus); } catch (Throwable ignored) {}
            }
        }
    }

    /** 二级兜底：用 MediaPlayer 播临时 WAV 并等系统 onCompletion 回调，100% 保证硬件排空 */
    private boolean playWavViaMediaPlayerBlocking(short[] stereoPcm, long expectedSeq, boolean cancellableBySeq, ChimeType type, boolean bt) {
        File wavFile = null;
        MediaPlayer mp = null;
        final String label = chimeLogName(type);
        try {
            byte[] wavBytes = wrapStereoPcm16AsWav(stereoPcm, CHIME_SAMPLE_RATE);
            wavFile = new File(ctx.getCacheDir(), chimeFilePrefix(type) + System.currentTimeMillis() + ".wav");
            try (FileOutputStream fos = new FileOutputStream(wavFile)) {
                fos.write(wavBytes);
            }
            final CountDownLatch latch = new CountDownLatch(1);
            final AtomicBoolean ok = new AtomicBoolean(false);
            mp = new MediaPlayer();
            mp.setWakeMode(ctx, PowerManager.PARTIAL_WAKE_LOCK);
            mp.setAudioAttributes(buildChimeAudioAttrs());
            mp.setDataSource(wavFile.getAbsolutePath());
            mp.setOnCompletionListener(p -> {
                ok.set(true);
                latch.countDown();
            });
            mp.setOnErrorListener((p, what, extra) -> {
                latch.countDown();
                return true;
            });
            mp.prepare();
            if (destroyed || (cancellableBySeq && speakSeq.get() != expectedSeq)) {
                return false;
            }
            mp.start();
            long durationMs = (stereoPcm.length / 2L) * 1000L / CHIME_SAMPLE_RATE;
            latch.await(durationMs + (bt ? 3000L : 2000L), TimeUnit.MILLISECONDS);
            Log.i(TAG, label + " played via MediaPlayer WAV fallback ok=" + ok.get());
            return ok.get();
        } catch (Throwable err) {
            Log.w(TAG, label + " MediaPlayer fallback error: " + err.getMessage());
            return false;
        } finally {
            if (mp != null) {
                try { mp.stop(); } catch (Throwable ignored) {}
                try { mp.release(); } catch (Throwable ignored) {}
            }
            if (wavFile != null) {
                try { wavFile.delete(); } catch (Throwable ignored) {}
            }
        }
    }

    private void playToneGeneratorFallback(ChimeType type) {
        ToneGenerator tg = null;
        final String label = chimeLogName(type);
        try {
            tg = new ToneGenerator(AudioManager.STREAM_ALARM, 90);
            if (type == ChimeType.WAKE) {
                tg.startTone(ToneGenerator.TONE_PROP_BEEP2, 240);
                try { Thread.sleep(280); } catch (InterruptedException ignored) {}
            } else if (type == ChimeType.START) {
                tg.startTone(ToneGenerator.TONE_PROP_PROMPT, 220);
                try { Thread.sleep(260); } catch (InterruptedException ignored) {}
            } else {
                tg.startTone(ToneGenerator.TONE_PROP_ACK, 360);
                try { Thread.sleep(400); } catch (InterruptedException ignored) {}
            }
            Log.i(TAG, label + " played via ToneGenerator fallback");
        } catch (Throwable err) {
            Log.w(TAG, "ToneGenerator fallback error: " + err.getMessage());
        } finally {
            if (tg != null) {
                try { tg.release(); } catch (Throwable ignored) {}
            }
        }
    }

    /** 声音 #1（唤醒提示音，48kHz 立体声）：预热 + 清脆上扬五度双音「滴-叮↑」(A5 880Hz -> E6 1318.5Hz) */
    private static short[] buildWakeChimeStereoPcm(int primerMs) {
        int sr = CHIME_SAMPLE_RATE;
        int primer = (sr * primerMs) / 1000;
        int note1 = (int) (sr * 0.095);
        int gap = (int) (sr * 0.018);
        int note2 = (int) (sr * 0.220);
        int tail = (int) (sr * 0.060);
        int totalFrames = primer + note1 + gap + note2 + tail;
        short[] out = new short[totalFrames * 2];

        fillWakePrimerStereo(out, 0, primer);
        int pos = primer;
        mixBellNoteStereo(out, pos, note1, 880.0, 0.78, 0.17, 0.05, 0.0, 0.004, 0.075, 0.88);
        pos += note1 + gap;
        mixBellNoteStereo(out, pos, note2, 1318.51, 0.80, 0.16, 0.04, 0.0, 0.004, 0.115, 0.94);
        return out;
    }

    /** 声音 #2（开始执行提示音，48kHz 立体声）：预热 + 中低音干脆木琴双拍锁扣「嗒-哒」(A4 440Hz -> A4+E5 稳重五度确认) */
    private static short[] buildStartChimeStereoPcm(int primerMs) {
        int sr = CHIME_SAMPLE_RATE;
        int primer = (sr * primerMs) / 1000;
        int tap1 = (int) (sr * 0.072);
        int gap = (int) (sr * 0.078);
        int tap2 = (int) (sr * 0.135);
        int tail = (int) (sr * 0.055);
        int totalFrames = primer + tap1 + gap + tap2 + tail;
        short[] out = new short[totalFrames * 2];

        fillWakePrimerStereo(out, 0, primer);
        int pos = primer;
        // 第一拍：短促有弹性的中低音木琴轻敲 (A4 440Hz + A3 220Hz 厚底)
        mixBellNoteStereo(out, pos, tap1, 440.0, 0.72, 0.16, 0.0, 0.18, 0.002, 0.038, 0.86);
        pos += tap1 + gap;
        // 第二拍：干脆五度落锁确认 (A4 440Hz + E5 659.25Hz，短促利落不拖长尾)
        mixBellNoteStereo(out, pos, tap2, 440.0, 0.68, 0.14, 0.0, 0.22, 0.002, 0.058, 0.72);
        mixBellNoteStereo(out, pos, tap2, 659.25, 0.78, 0.12, 0.0, 0.0, 0.002, 0.050, 0.42);
        return out;
    }

    /** 声音 #3（执行完毕提示音，48kHz 立体声）：预热 + 浑厚圆润三音下落和弦「叮-咚-当↓」(G5 -> E5 -> C5大三和弦) */
    private static short[] buildDoneChimeStereoPcm(int primerMs) {
        int sr = CHIME_SAMPLE_RATE;
        int primer = (sr * primerMs) / 1000;
        int n1 = (int) (sr * 0.135);
        int n2 = (int) (sr * 0.135);
        int n3 = (int) (sr * 0.380);
        int tail = (int) (sr * 0.080);
        int totalFrames = primer + n1 + n2 + n3 + tail;
        short[] out = new short[totalFrames * 2];

        fillWakePrimerStereo(out, 0, primer);
        int pos = primer;
        mixBellNoteStereo(out, pos, n1, 783.99, 0.72, 0.12, 0.0, 0.24, 0.006, 0.110, 0.76);
        pos += n1;
        mixBellNoteStereo(out, pos, n2, 659.25, 0.72, 0.12, 0.0, 0.24, 0.006, 0.110, 0.76);
        pos += n2;
        // 尾音温暖 C 大三和弦 (C5 + E5 + G5 + C4 低音衬托)
        mixBellNoteStereo(out, pos, n3, 523.25, 0.75, 0.10, 0.0, 0.22, 0.008, 0.205, 0.60);
        mixBellNoteStereo(out, pos, n3, 659.25, 0.85, 0.10, 0.0, 0.0, 0.008, 0.190, 0.28);
        mixBellNoteStereo(out, pos, n3, 783.99, 0.85, 0.10, 0.0, 0.0, 0.008, 0.175, 0.22);
        return out;
    }

    /** 极低电平非零预热（约 -66 dBFS，人耳不可闻，用于提前唤醒蓝牙 A2DP 与手机功放防吞首音） */
    private static void fillWakePrimerStereo(short[] out, int startFrame, int numFrames) {
        int maxFrames = out.length / 2;
        for (int i = 0; i < numFrames && (startFrame + i) < maxFrames; i++) {
            short v = (short) Math.round(Math.sin(2.0 * Math.PI * 24.0 * i / CHIME_SAMPLE_RATE) * 14.0);
            int idx = (startFrame + i) * 2;
            out[idx] = v;
            out[idx + 1] = v;
        }
    }

    private static void mixBellNoteStereo(
        short[] out,
        int startFrame,
        int numFrames,
        double freq,
        double w1,
        double w2,
        double w3,
        double wSub,
        double attackSec,
        double decaySec,
        double gain
    ) {
        int sr = CHIME_SAMPLE_RATE;
        int maxFrames = out.length / 2;
        int attackSamples = Math.max(1, (int) (sr * attackSec));
        int releaseSamples = Math.max(1, (int) (sr * 0.015));
        for (int i = 0; i < numFrames && (startFrame + i) < maxFrames; i++) {
            double t = (double) i / sr;
            double env = Math.exp(-t / decaySec);
            if (i < attackSamples) {
                double r = (double) i / attackSamples;
                env *= 0.5 * (1.0 - Math.cos(Math.PI * r));
            }
            int remain = numFrames - 1 - i;
            if (remain < releaseSamples) {
                env *= (double) remain / releaseSamples;
            }
            double phase = 2.0 * Math.PI * freq * t;
            double wave = w1 * Math.sin(phase)
                + (w2 > 0 ? w2 * Math.sin(2.0 * phase) : 0.0)
                + (w3 > 0 ? w3 * Math.sin(3.0 * phase) : 0.0)
                + (wSub > 0 ? wSub * Math.sin(0.5 * phase) : 0.0);
            int idx = (startFrame + i) * 2;
            int sample = out[idx] + (int) Math.round(wave * env * gain * 32767.0);
            if (sample > 32767) sample = 32767;
            else if (sample < -32768) sample = -32768;
            short s = (short) sample;
            out[idx] = s;
            out[idx + 1] = s;
        }
    }

    private static byte[] wrapStereoPcm16AsWav(short[] pcm, int sampleRate) {
        int channels = 2;
        int bitsPerSample = 16;
        int dataBytes = pcm.length * 2;
        int byteRate = sampleRate * channels * bitsPerSample / 8;
        int totalDataLen = dataBytes + 36;
        byte[] wav = new byte[44 + dataBytes];
        wav[0] = 'R'; wav[1] = 'I'; wav[2] = 'F'; wav[3] = 'F';
        wav[4] = (byte) (totalDataLen & 0xff);
        wav[5] = (byte) ((totalDataLen >> 8) & 0xff);
        wav[6] = (byte) ((totalDataLen >> 16) & 0xff);
        wav[7] = (byte) ((totalDataLen >> 24) & 0xff);
        wav[8] = 'W'; wav[9] = 'A'; wav[10] = 'V'; wav[11] = 'E';
        wav[12] = 'f'; wav[13] = 'm'; wav[14] = 't'; wav[15] = ' ';
        wav[16] = 16; wav[17] = 0; wav[18] = 0; wav[19] = 0;
        wav[20] = 1; wav[21] = 0;
        wav[22] = (byte) channels; wav[23] = 0;
        wav[24] = (byte) (sampleRate & 0xff);
        wav[25] = (byte) ((sampleRate >> 8) & 0xff);
        wav[26] = (byte) ((sampleRate >> 16) & 0xff);
        wav[27] = (byte) ((sampleRate >> 24) & 0xff);
        wav[28] = (byte) (byteRate & 0xff);
        wav[29] = (byte) ((byteRate >> 8) & 0xff);
        wav[30] = (byte) ((byteRate >> 16) & 0xff);
        wav[31] = (byte) ((byteRate >> 24) & 0xff);
        wav[32] = (byte) (channels * bitsPerSample / 8); wav[33] = 0;
        wav[34] = (byte) bitsPerSample; wav[35] = 0;
        wav[36] = 'd'; wav[37] = 'a'; wav[38] = 't'; wav[39] = 'a';
        wav[40] = (byte) (dataBytes & 0xff);
        wav[41] = (byte) ((dataBytes >> 8) & 0xff);
        wav[42] = (byte) ((dataBytes >> 16) & 0xff);
        wav[43] = (byte) ((dataBytes >> 24) & 0xff);
        for (int i = 0; i < pcm.length; i++) {
            int s = pcm[i];
            wav[44 + i * 2] = (byte) (s & 0xff);
            wav[44 + i * 2 + 1] = (byte) ((s >> 8) & 0xff);
        }
        return wav;
    }

    private void vibrateStartPattern() {
        vibrateBrief(28);
    }

    private void vibrateDonePattern() {
        try {
            Vibrator vib = (Vibrator) ctx.getSystemService(Context.VIBRATOR_SERVICE);
            if (vib == null || !vib.hasVibrator()) return;
            long[] timings = new long[] { 0, 35, 70, 55 };
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                vib.vibrate(VibrationEffect.createWaveform(timings, -1));
            } else {
                vib.vibrate(timings, -1);
            }
        } catch (Throwable ignored) {}
    }

    private void requestAudioFocus() {
        if (audioManager == null) return;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                abandonAudioFocus();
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
        chimeExecutor.shutdownNow();
        playbackExecutor.shutdownNow();
    }
}
