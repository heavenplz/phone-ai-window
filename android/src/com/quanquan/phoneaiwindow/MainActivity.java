package com.quanquan.phoneaiwindow;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.provider.Settings;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

public class MainActivity extends Activity {
    public static final String EXTRA_OPEN_SETTINGS = "open_settings";
    public static final String EXTRA_SERVER_URL = "server_url";
    public static final String EXTRA_EXPECTED_WAKE_WORD = "expected_wake_word";
    public static final String EXTRA_TEST_CHIME = "test_chime";
    private boolean configUpdatedFromIntent = false;

    private TextView overlayStatusText;
    private Button btnOverlayPerm;
    private Button btnStart;
    private Button btnWakeToggle;
    private Button btnBatteryOpt;
    private TextView vpStatusText;
    private Button btnVpEnroll;
    private Button btnVpToggle;
    private Button btnVpClear;
    private volatile boolean vpEnabled = false;
    private volatile int vpSampleCount = 0;
    private volatile boolean vpRecording = false;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private EditText inputUrl;
    private EditText inputToken;
    private boolean openSettingsOnly = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        Intent in = getIntent();
        openSettingsOnly = in != null && in.getBooleanExtra(EXTRA_OPEN_SETTINGS, false);
        if (in != null) {
            String testChime = in.getStringExtra(EXTRA_TEST_CHIME);
            if ("wake".equalsIgnoreCase(testChime) || "start".equalsIgnoreCase(testChime) || "done".equalsIgnoreCase(testChime)) {
                if (Settings.canDrawOverlays(this)) {
                    Intent svc = new Intent(this, FloatingWindowService.class);
                    if ("wake".equalsIgnoreCase(testChime)) {
                        svc.setAction(FloatingWindowService.ACTION_TEST_WAKE_CHIME);
                    } else if ("start".equalsIgnoreCase(testChime)) {
                        svc.setAction(FloatingWindowService.ACTION_TEST_START_CHIME);
                    } else {
                        svc.setAction(FloatingWindowService.ACTION_TEST_DONE_CHIME);
                    }
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        startForegroundService(svc);
                    } else {
                        startService(svc);
                    }
                }
                finish();
                return;
            }
            String extraUrl = in.getStringExtra(EXTRA_SERVER_URL);
            if (extraUrl != null && !extraUrl.trim().isEmpty()) {
                AppConfig.setServerUrl(this, extraUrl.trim());
                configUpdatedFromIntent = true;
            }
            String extraWake = in.getStringExtra(EXTRA_EXPECTED_WAKE_WORD);
            if (extraWake != null && !extraWake.trim().isEmpty()) {
                AppConfig.setExpectedWakeWord(this, extraWake.trim());
                configUpdatedFromIntent = true;
            }
        }

        if (!openSettingsOnly && Settings.canDrawOverlays(this)) {
            requestNotifIfNeeded();
            launchFloatingWindow();
            finish();
            return;
        }

        buildUi();
        requestNotifIfNeeded();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (overlayStatusText != null) {
            refreshStatus();
        }
        if (!openSettingsOnly && Settings.canDrawOverlays(this)) {
            launchFloatingWindow();
            finish();
        }
    }

    private void requestNotifIfNeeded() {
        if (Build.VERSION.SDK_INT >= 33) {
            if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 1001);
            }
        }
    }

    private int dp(int v) {
        return (int) TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics());
    }

    private GradientDrawable roundedBg(int color, int radiusDp, int strokeColor) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(color);
        d.setCornerRadius(dp(radiusDp));
        if (strokeColor != 0) d.setStroke(dp(1), strokeColor);
        return d;
    }

    private void buildUi() {
        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(Color.parseColor("#0B101B"));
        scroll.setFillViewport(true);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(20), dp(48), dp(20), dp(32));
        scroll.addView(root);

        TextView title = new TextView(this);
        title.setText("手机 AI 悬浮控制窗");
        title.setTextColor(Color.parseColor("#F1F5F9"));
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 22);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        root.addView(title);

        TextView sub = new TextView(this);
        sub.setText("直连 Mac 的 Gemini / Codex / Claude 通用控制窗，支持操作微信/闲鱼/任意 App，随时最小化成悬浮球后台运行、点一下恢复窗口。");
        sub.setTextColor(Color.parseColor("#94A3B8"));
        sub.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        sub.setPadding(0, dp(8), 0, dp(20));
        root.addView(sub);

        // Permission card
        LinearLayout permCard = new LinearLayout(this);
        permCard.setOrientation(LinearLayout.VERTICAL);
        permCard.setBackground(roundedBg(Color.parseColor("#131B2E"), 14, Color.parseColor("#263450")));
        permCard.setPadding(dp(16), dp(14), dp(16), dp(14));
        root.addView(permCard);

        overlayStatusText = new TextView(this);
        overlayStatusText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        overlayStatusText.setPadding(0, 0, 0, dp(10));
        permCard.addView(overlayStatusText);

        btnOverlayPerm = new Button(this);
        btnOverlayPerm.setText("去开启「显示在其他应用上层」悬浮窗权限");
        btnOverlayPerm.setTextColor(Color.WHITE);
        btnOverlayPerm.setAllCaps(false);
        btnOverlayPerm.setBackground(roundedBg(Color.parseColor("#2563EB"), 10, 0));
        btnOverlayPerm.setOnClickListener(v -> {
            Intent intent = new Intent(
                Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                Uri.parse("package:" + getPackageName())
            );
            startActivity(intent);
        });
        permCard.addView(btnOverlayPerm);

        // Connection card
        LinearLayout connCard = new LinearLayout(this);
        connCard.setOrientation(LinearLayout.VERTICAL);
        connCard.setBackground(roundedBg(Color.parseColor("#131B2E"), 14, Color.parseColor("#263450")));
        connCard.setPadding(dp(16), dp(14), dp(16), dp(14));
        LinearLayout.LayoutParams connLp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        );
        connLp.topMargin = dp(14);
        root.addView(connCard, connLp);

        TextView lblUrl = new TextView(this);
        lblUrl.setText("Mac 控制服务地址（默认 127.0.0.1:4370 走 ADB 反向隧道）");
        lblUrl.setTextColor(Color.parseColor("#CBD5E1"));
        lblUrl.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        connCard.addView(lblUrl);

        inputUrl = new EditText(this);
        inputUrl.setText(AppConfig.getServerUrl(this));
        inputUrl.setTextColor(Color.WHITE);
        inputUrl.setHintTextColor(Color.parseColor("#64748B"));
        inputUrl.setBackground(roundedBg(Color.parseColor("#0B101B"), 8, Color.parseColor("#334155")));
        inputUrl.setPadding(dp(12), dp(10), dp(12), dp(10));
        inputUrl.setSingleLine(true);
        LinearLayout.LayoutParams fieldLp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        );
        fieldLp.topMargin = dp(6);
        fieldLp.bottomMargin = dp(12);
        connCard.addView(inputUrl, fieldLp);

        TextView lblTok = new TextView(this);
        lblTok.setText("访问密钥（走 ADB 反向隧道可留空）");
        lblTok.setTextColor(Color.parseColor("#CBD5E1"));
        lblTok.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        connCard.addView(lblTok);

        inputToken = new EditText(this);
        inputToken.setText(AppConfig.getToken(this));
        inputToken.setTextColor(Color.WHITE);
        inputToken.setHintTextColor(Color.parseColor("#64748B"));
        inputToken.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        inputToken.setBackground(roundedBg(Color.parseColor("#0B101B"), 8, Color.parseColor("#334155")));
        inputToken.setPadding(dp(12), dp(10), dp(12), dp(10));
        inputToken.setSingleLine(true);
        connCard.addView(inputToken, fieldLp);

        btnStart = new Button(this);
        btnStart.setText("保存并启动悬浮控制窗");
        btnStart.setTextColor(Color.WHITE);
        btnStart.setAllCaps(false);
        btnStart.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        btnStart.setTypeface(Typeface.DEFAULT_BOLD);
        btnStart.setBackground(roundedBg(Color.parseColor("#059669"), 12, 0));
        LinearLayout.LayoutParams startLp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, dp(48)
        );
        startLp.topMargin = dp(18);
        btnStart.setOnClickListener(v -> {
            AppConfig.save(this, inputUrl.getText().toString(), inputToken.getText().toString());
            if (!Settings.canDrawOverlays(this)) {
                Toast.makeText(this, "请先开启上方「显示在其他应用上层」权限", Toast.LENGTH_SHORT).show();
                return;
            }
            launchFloatingWindow();
            finish();
        });
        root.addView(btnStart, startLp);

        btnWakeToggle = new Button(this);
        btnWakeToggle.setAllCaps(false);
        btnWakeToggle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        btnWakeToggle.setTypeface(Typeface.DEFAULT_BOLD);
        LinearLayout.LayoutParams wakeLp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, dp(44)
        );
        wakeLp.topMargin = dp(10);
        btnWakeToggle.setOnClickListener(v -> {
            boolean next = !AppConfig.isWakeWordEnabled(this);
            if (next) {
                Intent perm = new Intent(this, VoicePermissionActivity.class);
                perm.putExtra(VoicePermissionActivity.EXTRA_MODE, VoicePermissionActivity.MODE_WAKE);
                startActivity(perm);
            } else {
                AppConfig.setWakeWordEnabled(this, false);
                Intent svc = new Intent(this, FloatingWindowService.class);
                svc.setAction(FloatingWindowService.ACTION_DISABLE_WAKE);
                try { startService(svc); } catch (Throwable ignored) {}
                refreshWakeButton();
            }
        });
        root.addView(btnWakeToggle, wakeLp);

        btnBatteryOpt = new Button(this);
        btnBatteryOpt.setText("关闭电池优化（锁屏/息屏保持「" + AppConfig.getActiveWakeWord(this) + "」唤醒）");
        btnBatteryOpt.setTextColor(Color.parseColor("#FDE68A"));
        btnBatteryOpt.setAllCaps(false);
        btnBatteryOpt.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        btnBatteryOpt.setBackground(roundedBg(Color.parseColor("#292524"), 10, Color.parseColor("#F59E0B")));
        LinearLayout.LayoutParams batLp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, dp(42)
        );
        batLp.topMargin = dp(8);
        btnBatteryOpt.setOnClickListener(v -> {
            try {
                Intent bi = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
                bi.setData(Uri.parse("package:" + getPackageName()));
                startActivity(bi);
            } catch (Throwable err) {
                try {
                    startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
                } catch (Throwable ignored) {}
            }
        });
        root.addView(btnBatteryOpt, batLp);

        // 主人声纹锁卡片（模式 A：指令阶段并行校验，零唤醒延迟）
        LinearLayout vpCard = new LinearLayout(this);
        vpCard.setOrientation(LinearLayout.VERTICAL);
        vpCard.setBackground(roundedBg(Color.parseColor("#111A2E"), 14, Color.parseColor("#1E3A5F")));
        vpCard.setPadding(dp(14), dp(12), dp(14), dp(12));
        LinearLayout.LayoutParams vpCardLp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        );
        vpCardLp.topMargin = dp(10);
        root.addView(vpCard, vpCardLp);

        vpStatusText = new TextView(this);
        vpStatusText.setText("主人声纹锁：读取状态中…");
        vpStatusText.setTextColor(Color.parseColor("#CBD5E1"));
        vpStatusText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        vpStatusText.setTypeface(Typeface.DEFAULT_BOLD);
        vpCard.addView(vpStatusText);

        btnVpEnroll = new Button(this);
        btnVpEnroll.setText("录入主人声纹（点一下说 3 秒，建议录 3 句）");
        btnVpEnroll.setTextColor(Color.WHITE);
        btnVpEnroll.setAllCaps(false);
        btnVpEnroll.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        btnVpEnroll.setBackground(roundedBg(Color.parseColor("#1D4ED8"), 10, 0));
        LinearLayout.LayoutParams enLp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, dp(42)
        );
        enLp.topMargin = dp(8);
        btnVpEnroll.setOnClickListener(v -> startVoiceprintEnroll());
        vpCard.addView(btnVpEnroll, enLp);

        LinearLayout vpRow = new LinearLayout(this);
        vpRow.setOrientation(LinearLayout.HORIZONTAL);
        LinearLayout.LayoutParams rowLp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        );
        rowLp.topMargin = dp(8);
        vpCard.addView(vpRow, rowLp);

        btnVpToggle = new Button(this);
        btnVpToggle.setText("声纹锁：已关闭");
        btnVpToggle.setTextColor(Color.parseColor("#CBD5E1"));
        btnVpToggle.setAllCaps(false);
        btnVpToggle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        btnVpToggle.setBackground(roundedBg(Color.parseColor("#1E293B"), 10, Color.parseColor("#475569")));
        LinearLayout.LayoutParams tgLp = new LinearLayout.LayoutParams(0, dp(38), 1.4f);
        tgLp.rightMargin = dp(8);
        btnVpToggle.setOnClickListener(v -> toggleVoiceprintLock());
        vpRow.addView(btnVpToggle, tgLp);

        btnVpClear = new Button(this);
        btnVpClear.setText("清空重录");
        btnVpClear.setTextColor(Color.parseColor("#FCA5A5"));
        btnVpClear.setAllCaps(false);
        btnVpClear.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        btnVpClear.setBackground(roundedBg(Color.parseColor("#1E293B"), 10, Color.parseColor("#475569")));
        LinearLayout.LayoutParams clLp = new LinearLayout.LayoutParams(0, dp(38), 0.8f);
        btnVpClear.setOnClickListener(v -> clearVoiceprintSamples());
        vpRow.addView(btnVpClear, clLp);

        Button btnStartTs = new Button(this);
        btnStartTs.setText("一键启动 / 重连 Tailscale（免输入）");
        btnStartTs.setTextColor(Color.parseColor("#7DD3FC"));
        btnStartTs.setAllCaps(false);
        btnStartTs.setBackground(roundedBg(Color.parseColor("#0F2942"), 10, Color.parseColor("#38BDF8")));
        LinearLayout.LayoutParams tsLp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, dp(44)
        );
        tsLp.topMargin = dp(10);
        btnStartTs.setOnClickListener(v -> {
            startActivity(new Intent(this, TailscaleLauncherActivity.class));
        });
        root.addView(btnStartTs, tsLp);

        Button btnStop = new Button(this);
        btnStop.setText("停止后台悬浮窗服务");
        btnStop.setTextColor(Color.parseColor("#FCA5A5"));
        btnStop.setAllCaps(false);
        btnStop.setBackground(roundedBg(Color.parseColor("#1E293B"), 10, Color.parseColor("#475569")));
        LinearLayout.LayoutParams stopLp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, dp(44)
        );
        stopLp.topMargin = dp(10);
        btnStop.setOnClickListener(v -> {
            new AlertDialog.Builder(this, android.R.style.Theme_Material_Dialog_Alert)
                .setTitle("关闭确认")
                .setMessage("确定关闭 AI 悬浮控制窗并停止后台服务吗？")
                .setPositiveButton("确定关闭", (dialog, which) -> {
                    Intent stopIntent = new Intent(this, FloatingWindowService.class);
                    stopIntent.setAction(FloatingWindowService.ACTION_STOP);
                    startService(stopIntent);
                    Toast.makeText(this, "已关闭悬浮控制窗", Toast.LENGTH_SHORT).show();
                })
                .setNegativeButton("取消", null)
                .show();
        });
        root.addView(btnStop, stopLp);

        TextView tip = new TextView(this);
        tip.setText("提示：长按悬浮圆点即可语音输入；开启「" + AppConfig.getActiveWakeWord(this) + "」唤醒可免提对话，关闭即停止监听不耗电。");
        tip.setTextColor(Color.parseColor("#64748B"));
        tip.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        tip.setGravity(Gravity.CENTER_HORIZONTAL);
        tip.setPadding(0, dp(16), 0, 0);
        root.addView(tip);

        setContentView(scroll);
        refreshStatus();
    }

    private void refreshStatus() {
        boolean granted = Settings.canDrawOverlays(this);
        if (granted) {
            overlayStatusText.setText("✅ 悬浮窗权限已开启");
            overlayStatusText.setTextColor(Color.parseColor("#6EE7B7"));
            btnOverlayPerm.setVisibility(View.GONE);
        } else {
            overlayStatusText.setText("⚠️ 尚未开启悬浮窗权限（开启后即可随时悬浮/最小化）");
            overlayStatusText.setTextColor(Color.parseColor("#FCD34D"));
            btnOverlayPerm.setVisibility(View.VISIBLE);
        }
        refreshWakeButton();
        refreshBatteryButton();
        fetchVoiceprintStatus();
    }

    private String getFallbackBaseUrl(String primary) {
        if ("http://127.0.0.1:4372".equals(primary) || "http://localhost:4372".equals(primary)) {
            return primary.replace(":4372", ":4371");
        }
        if ("http://127.0.0.1:4370".equals(primary) || "http://localhost:4370".equals(primary)) {
            return primary.replace(":4370", ":4371");
        }
        return "";
    }

    private String requestVoiceApi(String method, String path, byte[] bodyBytes, String contentType) {
        String primary = AppConfig.getServerUrl(this);
        String fallback = getFallbackBaseUrl(primary);
        String tok = AppConfig.getToken(this);
        String res = doHttp(method, primary + path, bodyBytes, contentType, tok);
        if (res != null) return res;
        if (!fallback.isEmpty()) {
            return doHttp(method, fallback + path, bodyBytes, contentType, tok);
        }
        return null;
    }

    private String doHttp(String method, String fullUrl, byte[] bodyBytes, String contentType, String tok) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(fullUrl).openConnection();
            conn.setRequestMethod(method);
            conn.setConnectTimeout(2500);
            conn.setReadTimeout(15000);
            if (tok != null && !tok.isEmpty()) {
                conn.setRequestProperty("X-Console-Token", tok);
            }
            if (bodyBytes != null) {
                conn.setDoOutput(true);
                if (contentType != null) conn.setRequestProperty("Content-Type", contentType);
                conn.setFixedLengthStreamingMode(bodyBytes.length);
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(bodyBytes);
                }
            }
            int code = conn.getResponseCode();
            java.io.InputStream is = (code >= 200 && code < 400) ? conn.getInputStream() : conn.getErrorStream();
            if (is == null) return null;
            StringBuilder sb = new StringBuilder();
            try (BufferedReader br = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8))) {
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

    private void applyVoiceprintStatusJson(JSONObject vp) {
        if (vp == null || vpStatusText == null) return;
        boolean avail = vp.optBoolean("modelAvailable", false);
        vpEnabled = vp.optBoolean("enabled", false);
        vpSampleCount = vp.optInt("sampleCount", 0);
        int rec = vp.optInt("recommendedSamples", 3);
        if (!avail) {
            vpStatusText.setText("主人声纹锁：Mac 端尚未安装声纹模型");
            vpStatusText.setTextColor(Color.parseColor("#94A3B8"));
        } else if (vpEnabled) {
            vpStatusText.setText("✅ 主人声纹锁已开启（已录 " + vpSampleCount + " 句，仅执行本人指令）");
            vpStatusText.setTextColor(Color.parseColor("#6EE7B7"));
        } else if (vpSampleCount > 0) {
            vpStatusText.setText("声纹锁已暂停（已录 " + vpSampleCount + "/" + rec + " 句）");
            vpStatusText.setTextColor(Color.parseColor("#FDE68A"));
        } else {
            vpStatusText.setText("主人声纹锁：未录入（录满 3 句自动开启，零唤醒延迟）");
            vpStatusText.setTextColor(Color.parseColor("#CBD5E1"));
        }
        if (btnVpToggle != null) {
            btnVpToggle.setText(vpEnabled ? "声纹锁：已开启" : "声纹锁：已关闭");
            btnVpToggle.setTextColor(Color.parseColor(vpEnabled ? "#ECFEFF" : "#CBD5E1"));
            btnVpToggle.setBackground(roundedBg(
                Color.parseColor(vpEnabled ? "#065F46" : "#1E293B"),
                10,
                Color.parseColor(vpEnabled ? "#10B981" : "#475569")
            ));
        }
    }

    private void fetchVoiceprintStatus() {
        new Thread(() -> {
            String raw = requestVoiceApi("GET", "/api/console/voice/voiceprint", null, null);
            if (raw == null) return;
            try {
                JSONObject j = new JSONObject(raw);
                JSONObject vp = j.optJSONObject("voiceprint");
                mainHandler.post(() -> applyVoiceprintStatusJson(vp));
            } catch (Throwable ignored) {}
        }).start();
    }

    private void startVoiceprintEnroll() {
        if (vpRecording) return;
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, 302);
            return;
        }
        vpRecording = true;
        FloatingWindowService.setMicPausedForEnroll(true);
        btnVpEnroll.setEnabled(false);
        btnVpEnroll.setText("正在录音 3 秒… 请说「" + AppConfig.getActiveWakeWord(this) + "，帮我看看消息」");
        btnVpEnroll.setBackground(roundedBg(Color.parseColor("#0891B2"), 10, 0));

        new Thread(() -> {
            AudioRecord rec = null;
            byte[] wav = null;
            try {
                Thread.sleep(180); // 等后台唤醒释放麦克风
                int sr = 16000;
                int minBuf = AudioRecord.getMinBufferSize(sr, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
                rec = new AudioRecord(
                    MediaRecorder.AudioSource.MIC, sr,
                    AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT,
                    Math.max(minBuf * 2, sr)
                );
                if (rec.getState() != AudioRecord.STATE_INITIALIZED) throw new IllegalStateException("mic_init_failed");
                rec.startRecording();
                ByteArrayOutputStream pcmOut = new ByteArrayOutputStream(sr * 2 * 4);
                short[] buf = new short[1600]; // 100ms
                for (int f = 0; f < 35; f++) {
                    int n = rec.read(buf, 0, buf.length);
                    if (n <= 0) break;
                    for (int i = 0; i < n; i++) {
                        pcmOut.write(buf[i] & 0xFF);
                        pcmOut.write((buf[i] >> 8) & 0xFF);
                    }
                    if (f == 12) mainHandler.post(() -> btnVpEnroll.setText("正在录音 2 秒… 继续自然说"));
                    if (f == 24) mainHandler.post(() -> btnVpEnroll.setText("正在录音 1 秒…"));
                }
                wav = VoiceController.wrapPcmAsWav(VoiceController.normalizePcm16(pcmOut.toByteArray()), sr);
            } catch (Throwable err) {
                mainHandler.post(() -> Toast.makeText(this, "录音失败: " + err.getMessage(), Toast.LENGTH_SHORT).show());
            } finally {
                if (rec != null) {
                    try { rec.stop(); } catch (Throwable ignored) {}
                    try { rec.release(); } catch (Throwable ignored) {}
                }
                FloatingWindowService.setMicPausedForEnroll(false);
            }

            if (wav != null) {
                mainHandler.post(() -> btnVpEnroll.setText("正在提取主人声纹…"));
                String resp = requestVoiceApi("POST", "/api/console/voice/voiceprint/enroll", wav, "audio/wav");
                mainHandler.post(() -> {
                    try {
                        if (resp == null) {
                            Toast.makeText(this, "无法连接 Mac 服务，请确认隧道在线", Toast.LENGTH_SHORT).show();
                        } else {
                            JSONObject j = new JSONObject(resp);
                            JSONObject st = j.optJSONObject("status");
                            applyVoiceprintStatusJson(st);
                            if (j.optBoolean("ok", false)) {
                                int cnt = st != null ? st.optInt("sampleCount", 0) : vpSampleCount;
                                String said = j.optString("text", "");
                                String msg = cnt >= 3
                                    ? "✅ 已录第 " + cnt + " 句（" + said + "），声纹锁已自动开启！"
                                    : "✅ 已录第 " + cnt + "/3 句（" + said + "），建议再录 " + (3 - cnt) + " 句";
                                Toast.makeText(this, msg, Toast.LENGTH_LONG).show();
                            } else {
                                Toast.makeText(this, j.optString("error", "录入失败"), Toast.LENGTH_LONG).show();
                            }
                        }
                    } catch (Throwable ignored) {}
                });
            }

            mainHandler.post(() -> {
                vpRecording = false;
                btnVpEnroll.setEnabled(true);
                btnVpEnroll.setText("录入主人声纹（点一下说 3 秒，建议录 3 句）");
                btnVpEnroll.setBackground(roundedBg(Color.parseColor("#1D4ED8"), 10, 0));
            });
        }).start();
    }

    private void toggleVoiceprintLock() {
        boolean next = !vpEnabled;
        new Thread(() -> {
            byte[] body = ("{\"enabled\":" + next + "}").getBytes(StandardCharsets.UTF_8);
            String resp = requestVoiceApi("POST", "/api/console/voice/voiceprint/config", body, "application/json");
            mainHandler.post(() -> {
                if (resp == null) {
                    Toast.makeText(this, "连接 Mac 失败", Toast.LENGTH_SHORT).show();
                    return;
                }
                try {
                    JSONObject j = new JSONObject(resp);
                    applyVoiceprintStatusJson(j.optJSONObject("status"));
                    if (!j.optBoolean("ok", false)) {
                        Toast.makeText(this, j.optString("error", "切换失败"), Toast.LENGTH_SHORT).show();
                    }
                } catch (Throwable ignored) {}
            });
        }).start();
    }

    private void clearVoiceprintSamples() {
        new Thread(() -> {
            String resp = requestVoiceApi("DELETE", "/api/console/voice/voiceprint", null, null);
            mainHandler.post(() -> {
                if (resp == null) return;
                try {
                    JSONObject j = new JSONObject(resp);
                    applyVoiceprintStatusJson(j.optJSONObject("status"));
                    Toast.makeText(this, "已清空声纹样本", Toast.LENGTH_SHORT).show();
                } catch (Throwable ignored) {}
            });
        }).start();
    }

    private void refreshBatteryButton() {
        if (btnBatteryOpt == null) return;
        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        boolean ignoring = pm != null && pm.isIgnoringBatteryOptimizations(getPackageName());
        if (ignoring) {
            btnBatteryOpt.setText("✅ 已关闭电池优化（锁屏息屏可保持唤醒）");
            btnBatteryOpt.setTextColor(Color.parseColor("#6EE7B7"));
            btnBatteryOpt.setBackground(roundedBg(Color.parseColor("#064E3B"), 10, Color.parseColor("#10B981")));
        } else {
            btnBatteryOpt.setText("关闭电池优化（锁屏/息屏保持「" + AppConfig.getActiveWakeWord(this) + "」唤醒）");
            btnBatteryOpt.setTextColor(Color.parseColor("#FDE68A"));
            btnBatteryOpt.setBackground(roundedBg(Color.parseColor("#292524"), 10, Color.parseColor("#F59E0B")));
        }
    }

    private void refreshWakeButton() {
        if (btnWakeToggle == null) return;
        boolean on = AppConfig.isWakeWordEnabled(this);
        String wakeWord = AppConfig.getActiveWakeWord(this);
        btnWakeToggle.setText(on ? "「" + wakeWord + "」免提语音唤醒：已开启（点击关闭）" : "开启「" + wakeWord + "」免提语音唤醒");
        btnWakeToggle.setTextColor(Color.parseColor(on ? "#ECFEFF" : "#CBD5E1"));
        btnWakeToggle.setBackground(roundedBg(
            Color.parseColor(on ? "#0E7490" : "#1E293B"),
            10,
            Color.parseColor(on ? "#22D3EE" : "#475569")
        ));
    }

    private void launchFloatingWindow() {
        Intent svc = new Intent(this, FloatingWindowService.class);
        svc.setAction(FloatingWindowService.ACTION_RESTORE);
        svc.putExtra("reload", openSettingsOnly || configUpdatedFromIntent);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            startForegroundService(svc);
        } else {
            startService(svc);
        }
    }
}
