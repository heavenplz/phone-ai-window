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
    public static final String EXTRA_MINIMIZED = "minimized";
    public static final String EXTRA_STOP_SPEAK = "stop_speak";
    private boolean configUpdatedFromIntent = false;
    private boolean launchMinimized = false;

    private TextView overlayStatusText;
    private Button btnOverlayPerm;
    private TextView a11yStatusText;
    private Button btnOpenA11y;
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
    private TextView fontSizeLabel;
    private TextView fontSizeValueText;
    private TextView fontSizePreview;
    private Button btnFontMinus;
    private Button btnFontPlus;
    private TextView btnFontReset;
    private final java.util.Map<String, LinearLayout> themeRowViews = new java.util.HashMap<>();
    private final java.util.Map<String, TextView> themeCheckViews = new java.util.HashMap<>();
    private TextView themeStatusLabel;
    private static final String[][] UI_THEMES = {
        {"midnight", "深海蓝曜", "经典深蓝高对比，全天通用", "#0B101B", "#131B2E", "#3B82F6"},
        {"obsidian", "纯黑极简", "OLED 真黑省电，紧凑高密度无干扰", "#000000", "#111217", "#38BDF8"},
        {"terminal", "暗绿极客", "深松护眼暗绿，微方角高效终端风", "#09130E", "#102018", "#10B981"},
        {"eyecare",  "护眼豆沙绿", "经典柔和浅绿护眼，久看不累眼", "#E6F2EA", "#F4FBF6", "#2F855A"},
        {"frosted",  "极简日光白", "清爽高对比浅色，户外强光清晰", "#F3F5F9", "#FFFFFF", "#2563EB"}
    };
    private EditText inputUrl;
    private EditText inputToken;
    private boolean openSettingsOnly = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        Intent in = getIntent();
        openSettingsOnly = in != null && in.getBooleanExtra(EXTRA_OPEN_SETTINGS, false);
        launchMinimized = in != null && in.getBooleanExtra(EXTRA_MINIMIZED, false);
        if (in != null) {
            if (in.getBooleanExtra(EXTRA_STOP_SPEAK, false)) {
                if (Settings.canDrawOverlays(this)) {
                    Intent svc = new Intent(this, FloatingWindowService.class);
                    svc.setAction(FloatingWindowService.ACTION_STOP_SPEAK);
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                        startForegroundService(svc);
                    } else {
                        startService(svc);
                    }
                }
                finish();
                return;
            }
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

        // 外地重启 / 不好用应急指引卡片（置顶可见，拿手机的人一眼看懂怎么救活）
        LinearLayout rescueCard = new LinearLayout(this);
        rescueCard.setOrientation(LinearLayout.VERTICAL);
        rescueCard.setBackground(roundedBg(Color.parseColor("#161F36"), 14, Color.parseColor("#3B82F6")));
        rescueCard.setPadding(dp(16), dp(14), dp(16), dp(14));
        LinearLayout.LayoutParams rescueLp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        );
        rescueLp.topMargin = dp(14);
        root.addView(rescueCard, rescueLp);

        TextView rescueTitle = new TextView(this);
        rescueTitle.setText("🆘 外地重启 / 不好用怎么办（点按钮直达）");
        rescueTitle.setTextColor(Color.parseColor("#F8FAFC"));
        rescueTitle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        rescueTitle.setTypeface(Typeface.DEFAULT_BOLD);
        rescueCard.addView(rescueTitle);

        a11yStatusText = new TextView(this);
        a11yStatusText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        a11yStatusText.setPadding(0, dp(8), 0, dp(8));
        rescueCard.addView(a11yStatusText);

        LinearLayout rescueBtnRow = new LinearLayout(this);
        rescueBtnRow.setOrientation(LinearLayout.HORIZONTAL);
        rescueCard.addView(rescueBtnRow, new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        ));

        btnOpenA11y = new Button(this);
        btnOpenA11y.setText("打开「无障碍」救急");
        btnOpenA11y.setTextColor(Color.WHITE);
        btnOpenA11y.setAllCaps(false);
        btnOpenA11y.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        btnOpenA11y.setTypeface(Typeface.DEFAULT_BOLD);
        btnOpenA11y.setBackground(roundedBg(Color.parseColor("#2563EB"), 10, 0));
        LinearLayout.LayoutParams a11yBtnLp = new LinearLayout.LayoutParams(0, dp(42), 1.15f);
        a11yBtnLp.rightMargin = dp(8);
        btnOpenA11y.setOnClickListener(v -> {
            try {
                startActivity(new Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS));
            } catch (Throwable err) {
                Toast.makeText(this, "请手动进入：设置 → 辅助功能 → 无障碍", Toast.LENGTH_LONG).show();
            }
        });
        rescueBtnRow.addView(btnOpenA11y, a11yBtnLp);

        Button btnOpenVpn = new Button(this);
        btnOpenVpn.setText("打开「VPN 设置」");
        btnOpenVpn.setTextColor(Color.parseColor("#7DD3FC"));
        btnOpenVpn.setAllCaps(false);
        btnOpenVpn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        btnOpenVpn.setTypeface(Typeface.DEFAULT_BOLD);
        btnOpenVpn.setBackground(roundedBg(Color.parseColor("#0F2942"), 10, Color.parseColor("#38BDF8")));
        btnOpenVpn.setOnClickListener(v -> {
            try {
                startActivity(new Intent(Settings.ACTION_VPN_SETTINGS));
            } catch (Throwable err) {
                try {
                    startActivity(new Intent(Settings.ACTION_WIRELESS_SETTINGS));
                } catch (Throwable ignored) {
                    Toast.makeText(this, "请手动进入：设置 → 更多连接 → VPN", Toast.LENGTH_LONG).show();
                }
            }
        });
        rescueBtnRow.addView(btnOpenVpn, new LinearLayout.LayoutParams(0, dp(42), 1f));

        TextView rescueGuide = new TextView(this);
        rescueGuide.setText(
            "① 窗口显示「未连接」或发不出消息：\n"
            + "   点下方「一键启动 Tailscale」，确认顶部开关是蓝色 Connected，再回窗口点右上角 ⟳ 刷新。\n\n"
            + "② 能聊天，但提示「手机未连接 / 不能控屏」（通常是手机重启了）：\n"
            + "   • 在外地没电脑：点上方「打开『无障碍』救急」→ 已安装的服务 → 开启「AI 控制窗（外地重启备用控屏）」，3 秒即可免线恢复控屏；\n"
            + "   • 回家插电脑恢复 ADB 后，建议再点同一入口把它关掉（平时关闭 0 风控特征）。\n\n"
            + "③ 防外地重启失联（只需设一次）：\n"
            + "   点上方「打开『VPN 设置』」→ 点 Tailscale 右侧齿轮 → 打开「始终开启的 VPN」（注意：下面「阻断不通过 VPN 的连接」保持关闭）。\n\n"
            + "④ 窗口偶发卡住没反应：\n"
            + "   点右上角 ⟳ 刷新；华为手机确认「应用启动管理」里 AI 控制窗 与 Tailscale 均为「手动管理（3 项全开）」。"
        );
        rescueGuide.setTextColor(Color.parseColor("#CBD5E1"));
        rescueGuide.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.2f);
        rescueGuide.setLineSpacing(dp(2), 1.15f);
        rescueGuide.setBackground(roundedBg(Color.parseColor("#0B101B"), 10, Color.parseColor("#334155")));
        rescueGuide.setPadding(dp(12), dp(10), dp(12), dp(10));
        LinearLayout.LayoutParams guideLp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        );
        guideLp.topMargin = dp(10);
        rescueCard.addView(rescueGuide, guideLp);

        // 界面主题设置卡片（5 套可选）
        LinearLayout themeCard = new LinearLayout(this);
        themeCard.setOrientation(LinearLayout.VERTICAL);
        themeCard.setBackground(roundedBg(Color.parseColor("#131B2E"), 14, Color.parseColor("#263450")));
        themeCard.setPadding(dp(16), dp(14), dp(16), dp(14));
        LinearLayout.LayoutParams themeCardLp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        );
        themeCardLp.topMargin = dp(14);
        root.addView(themeCard, themeCardLp);

        themeStatusLabel = new TextView(this);
        themeStatusLabel.setText("控制窗界面主题（5 套可选，点击实时生效）");
        themeStatusLabel.setTextColor(Color.parseColor("#E2E8F0"));
        themeStatusLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        themeStatusLabel.setTypeface(Typeface.DEFAULT_BOLD);
        themeCard.addView(themeStatusLabel);

        themeRowViews.clear();
        themeCheckViews.clear();
        for (int i = 0; i < UI_THEMES.length; i++) {
            final String tid = UI_THEMES[i][0];
            final String tName = UI_THEMES[i][1];
            final String tDesc = UI_THEMES[i][2];
            final String swBg = UI_THEMES[i][3];
            final String swCard = UI_THEMES[i][4];
            final String swAccent = UI_THEMES[i][5];

            LinearLayout row = new LinearLayout(this);
            row.setOrientation(LinearLayout.HORIZONTAL);
            row.setGravity(Gravity.CENTER_VERTICAL);
            row.setPadding(dp(11), dp(9), dp(11), dp(9));
            LinearLayout.LayoutParams rLp = new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
            );
            rLp.topMargin = dp(8);

            // 迷你三色色块预览
            LinearLayout swatch = new LinearLayout(this);
            swatch.setOrientation(LinearLayout.HORIZONTAL);
            swatch.setGravity(Gravity.CENTER_VERTICAL);
            swatch.setPadding(dp(3), dp(3), dp(3), dp(3));
            swatch.setBackground(roundedBg(Color.parseColor(swBg), 7, Color.parseColor("#475569")));
            LinearLayout.LayoutParams swLp = new LinearLayout.LayoutParams(dp(44), dp(28));
            swLp.rightMargin = dp(10);

            View c1 = new View(this);
            c1.setBackground(roundedBg(Color.parseColor(swCard), 4, 0));
            LinearLayout.LayoutParams c1Lp = new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, 1.3f);
            c1Lp.rightMargin = dp(2);
            swatch.addView(c1, c1Lp);

            View c2 = new View(this);
            c2.setBackground(roundedBg(Color.parseColor(swAccent), 4, 0));
            swatch.addView(c2, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, 1f));
            row.addView(swatch, swLp);

            LinearLayout textCol = new LinearLayout(this);
            textCol.setOrientation(LinearLayout.VERTICAL);
            TextView tvName = new TextView(this);
            tvName.setText(tName);
            tvName.setTextColor(Color.parseColor("#F1F5F9"));
            tvName.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
            tvName.setTypeface(Typeface.DEFAULT_BOLD);
            textCol.addView(tvName);

            TextView tvDesc = new TextView(this);
            tvDesc.setText(tDesc);
            tvDesc.setTextColor(Color.parseColor("#94A3B8"));
            tvDesc.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f);
            textCol.addView(tvDesc);
            row.addView(textCol, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));

            TextView chk = new TextView(this);
            chk.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
            chk.setTypeface(Typeface.DEFAULT_BOLD);
            chk.setPadding(dp(8), dp(3), dp(8), dp(3));
            row.addView(chk);

            row.setOnClickListener(v -> applyThemeSelection(tid, true));
            themeRowViews.put(tid, row);
            themeCheckViews.put(tid, chk);
            themeCard.addView(row, rLp);
        }

        // 字体加减设置卡片
        LinearLayout fontCard = new LinearLayout(this);
        fontCard.setOrientation(LinearLayout.VERTICAL);
        fontCard.setBackground(roundedBg(Color.parseColor("#131B2E"), 14, Color.parseColor("#263450")));
        fontCard.setPadding(dp(16), dp(14), dp(16), dp(14));
        LinearLayout.LayoutParams fontCardLp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        );
        fontCardLp.topMargin = dp(14);
        root.addView(fontCard, fontCardLp);

        LinearLayout fontHeaderRow = new LinearLayout(this);
        fontHeaderRow.setOrientation(LinearLayout.HORIZONTAL);
        fontHeaderRow.setGravity(Gravity.CENTER_VERTICAL);
        fontCard.addView(fontHeaderRow, new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        ));

        fontSizeLabel = new TextView(this);
        fontSizeLabel.setText("内容字体");
        fontSizeLabel.setTextColor(Color.parseColor("#E2E8F0"));
        fontSizeLabel.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14);
        fontSizeLabel.setTypeface(Typeface.DEFAULT_BOLD);
        fontHeaderRow.addView(fontSizeLabel, new LinearLayout.LayoutParams(
            0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f
        ));

        btnFontReset = new TextView(this);
        btnFontReset.setText("重置");
        btnFontReset.setTextColor(Color.parseColor("#93C5FD"));
        btnFontReset.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
        btnFontReset.setPadding(dp(10), dp(4), dp(10), dp(4));
        btnFontReset.setBackground(roundedBg(Color.parseColor("#1E293B"), 999, Color.parseColor("#334155")));
        btnFontReset.setOnClickListener(v -> applyFontSizeSelection(AppConfig.DEFAULT_CONTENT_FONT_SIZE, true));
        fontHeaderRow.addView(btnFontReset);

        LinearLayout stepperRow = new LinearLayout(this);
        stepperRow.setOrientation(LinearLayout.HORIZONTAL);
        stepperRow.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams stepRowLp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        );
        stepRowLp.topMargin = dp(10);
        fontCard.addView(stepperRow, stepRowLp);

        btnFontMinus = new Button(this);
        btnFontMinus.setText("A−");
        btnFontMinus.setAllCaps(false);
        btnFontMinus.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        btnFontMinus.setTypeface(Typeface.DEFAULT_BOLD);
        btnFontMinus.setTextColor(Color.parseColor("#F1F5F9"));
        btnFontMinus.setBackground(roundedBg(Color.parseColor("#1E293B"), 10, Color.parseColor("#475569")));
        btnFontMinus.setOnClickListener(v -> {
            float cur = AppConfig.getContentFontSize(this);
            applyFontSizeSelection(cur - 1.0f, true);
        });
        stepperRow.addView(btnFontMinus, new LinearLayout.LayoutParams(0, dp(42), 1f));

        fontSizeValueText = new TextView(this);
        fontSizeValueText.setTextColor(Color.parseColor("#F8FAFC"));
        fontSizeValueText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        fontSizeValueText.setTypeface(Typeface.DEFAULT_BOLD);
        fontSizeValueText.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams valLp = new LinearLayout.LayoutParams(0, dp(42), 1.1f);
        valLp.leftMargin = dp(8);
        valLp.rightMargin = dp(8);
        stepperRow.addView(fontSizeValueText, valLp);

        btnFontPlus = new Button(this);
        btnFontPlus.setText("A+");
        btnFontPlus.setAllCaps(false);
        btnFontPlus.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        btnFontPlus.setTypeface(Typeface.DEFAULT_BOLD);
        btnFontPlus.setTextColor(Color.parseColor("#F1F5F9"));
        btnFontPlus.setBackground(roundedBg(Color.parseColor("#1E293B"), 10, Color.parseColor("#475569")));
        btnFontPlus.setOnClickListener(v -> {
            float cur = AppConfig.getContentFontSize(this);
            applyFontSizeSelection(cur + 1.0f, true);
        });
        stepperRow.addView(btnFontPlus, new LinearLayout.LayoutParams(0, dp(42), 1f));

        fontSizePreview = new TextView(this);
        fontSizePreview.setText("预览：重点内容会以红字醒目标出，点上方 A− / A+ 实时缩放。");
        fontSizePreview.setTextColor(Color.parseColor("#CBD5E1"));
        fontSizePreview.setBackground(roundedBg(Color.parseColor("#0B101B"), 8, Color.parseColor("#334155")));
        fontSizePreview.setPadding(dp(10), dp(8), dp(10), dp(8));
        LinearLayout.LayoutParams prevLp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        );
        prevLp.topMargin = dp(10);
        fontCard.addView(fontSizePreview, prevLp);

        float curFontSize = AppConfig.getContentFontSize(this);
        applyFontSizeSelection(curFontSize, false);
        applyThemeSelection(AppConfig.getUiTheme(this), false);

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
        refreshA11yFallbackStatus();
        fetchVoiceprintStatus();
    }

    private void applyFontSizeSelection(float sizePx, boolean pushToService) {
        float clamped = Math.max(AppConfig.MIN_CONTENT_FONT_SIZE, Math.min(AppConfig.MAX_CONTENT_FONT_SIZE, Math.round(sizePx * 2f) / 2f));
        String sizeStr = (clamped % 1f == 0f) ? String.valueOf((int) clamped) : String.valueOf(clamped);
        if (fontSizeValueText != null) {
            fontSizeValueText.setText(sizeStr + "px");
        }
        if (fontSizePreview != null) {
            fontSizePreview.setTextSize(TypedValue.COMPLEX_UNIT_SP, clamped);
        }
        if (btnFontMinus != null) {
            boolean canMinus = clamped > AppConfig.MIN_CONTENT_FONT_SIZE + 0.01f;
            btnFontMinus.setEnabled(canMinus);
            btnFontMinus.setAlpha(canMinus ? 1.0f : 0.42f);
        }
        if (btnFontPlus != null) {
            boolean canPlus = clamped < AppConfig.MAX_CONTENT_FONT_SIZE - 0.01f;
            btnFontPlus.setEnabled(canPlus);
            btnFontPlus.setAlpha(canPlus ? 1.0f : 0.42f);
        }
        if (btnFontReset != null) {
            boolean isDefault = Math.abs(clamped - AppConfig.DEFAULT_CONTENT_FONT_SIZE) < 0.01f;
            btnFontReset.setAlpha(isDefault ? 0.45f : 1.0f);
            btnFontReset.setEnabled(!isDefault);
        }
        AppConfig.setContentFontSize(this, clamped);
        if (pushToService) {
            Intent svc = new Intent(this, FloatingWindowService.class);
            svc.setAction(FloatingWindowService.ACTION_APPLY_FONT_SIZE);
            try { startService(svc); } catch (Throwable ignored) {}
        }
    }

    private void applyThemeSelection(String themeId, boolean pushToService) {
        String clean = AppConfig.setUiTheme(this, themeId);
        String activeName = "深海蓝曜";
        for (String[] item : UI_THEMES) {
            String tid = item[0];
            boolean selected = tid.equals(clean);
            if (selected) activeName = item[1];
            LinearLayout row = themeRowViews.get(tid);
            TextView chk = themeCheckViews.get(tid);
            if (row != null) {
                row.setBackground(roundedBg(
                    Color.parseColor(selected ? "#1B2A4A" : "#0E1627"),
                    10,
                    Color.parseColor(selected ? item[5] : "#24324A")
                ));
            }
            if (chk != null) {
                if (selected) {
                    chk.setText("✓ 当前");
                    chk.setTextColor(Color.parseColor("#FFFFFF"));
                    chk.setBackground(roundedBg(Color.parseColor(item[5]), 999, 0));
                } else {
                    chk.setText("选用");
                    chk.setTextColor(Color.parseColor("#94A3B8"));
                    chk.setBackground(roundedBg(Color.parseColor("#1E293B"), 999, Color.parseColor("#334155")));
                }
            }
        }
        if (themeStatusLabel != null) {
            themeStatusLabel.setText("控制窗界面主题 · 当前：" + activeName);
        }
        if (fontSizePreview != null) {
            if ("eyecare".equals(clean)) {
                fontSizePreview.setBackground(roundedBg(Color.parseColor("#F4FBF6"), 8, Color.parseColor("#2F855A")));
                fontSizePreview.setTextColor(Color.parseColor("#14261D"));
            } else if ("frosted".equals(clean)) {
                fontSizePreview.setBackground(roundedBg(Color.parseColor("#FFFFFF"), 8, Color.parseColor("#94A3B8")));
                fontSizePreview.setTextColor(Color.parseColor("#0F172A"));
            } else if ("obsidian".equals(clean)) {
                fontSizePreview.setBackground(roundedBg(Color.parseColor("#000000"), 8, Color.parseColor("#3F3F46")));
                fontSizePreview.setTextColor(Color.parseColor("#F4F4F5"));
            } else if ("terminal".equals(clean)) {
                fontSizePreview.setBackground(roundedBg(Color.parseColor("#09130E"), 8, Color.parseColor("#10B981")));
                fontSizePreview.setTextColor(Color.parseColor("#DCFCE7"));
            } else {
                fontSizePreview.setBackground(roundedBg(Color.parseColor("#0B101B"), 8, Color.parseColor("#334155")));
                fontSizePreview.setTextColor(Color.parseColor("#CBD5E1"));
            }
        }
        if (pushToService) {
            Intent svc = new Intent(this, FloatingWindowService.class);
            svc.setAction(FloatingWindowService.ACTION_APPLY_THEME);
            try { startService(svc); } catch (Throwable ignored) {}
            Toast.makeText(this, "已切换主题：" + activeName, Toast.LENGTH_SHORT).show();
        }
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

    private void refreshA11yFallbackStatus() {
        if (a11yStatusText == null) return;
        boolean on = FallbackControlAccessibilityService.isRunning();
        if (on) {
            a11yStatusText.setText("🟠 备用免线控屏（无障碍）：已开启（外地免 ADB 救急中；恢复 ADB 后建议关闭）");
            a11yStatusText.setTextColor(Color.parseColor("#FDE68A"));
            if (btnOpenA11y != null) {
                btnOpenA11y.setText("管理/关闭「无障碍」");
                btnOpenA11y.setBackground(roundedBg(Color.parseColor("#B45309"), 10, 0));
            }
        } else {
            a11yStatusText.setText("🟢 备用免线控屏（无障碍）：已关闭（平时推荐，零风控特征）");
            a11yStatusText.setTextColor(Color.parseColor("#6EE7B7"));
            if (btnOpenA11y != null) {
                btnOpenA11y.setText("打开「无障碍」救急");
                btnOpenA11y.setBackground(roundedBg(Color.parseColor("#2563EB"), 10, 0));
            }
        }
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
        svc.setAction(launchMinimized ? FloatingWindowService.ACTION_MINIMIZE : FloatingWindowService.ACTION_RESTORE);
        svc.putExtra("reload", openSettingsOnly || configUpdatedFromIntent);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            startForegroundService(svc);
        } else {
            startService(svc);
        }
    }
}
