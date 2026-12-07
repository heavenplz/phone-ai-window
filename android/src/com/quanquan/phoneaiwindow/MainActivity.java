package com.quanquan.phoneaiwindow;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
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

public class MainActivity extends Activity {
    public static final String EXTRA_OPEN_SETTINGS = "open_settings";

    private TextView overlayStatusText;
    private Button btnOverlayPerm;
    private Button btnStart;
    private Button btnWakeToggle;
    private Button btnBatteryOpt;
    private EditText inputUrl;
    private EditText inputToken;
    private boolean openSettingsOnly = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        openSettingsOnly = getIntent() != null && getIntent().getBooleanExtra(EXTRA_OPEN_SETTINGS, false);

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
        btnBatteryOpt.setText("关闭电池优化（锁屏/息屏保持「Hi Gemini」唤醒）");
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
            Intent stopIntent = new Intent(this, FloatingWindowService.class);
            stopIntent.setAction(FloatingWindowService.ACTION_STOP);
            startService(stopIntent);
            Toast.makeText(this, "已关闭悬浮控制窗", Toast.LENGTH_SHORT).show();
        });
        root.addView(btnStop, stopLp);

        TextView tip = new TextView(this);
        tip.setText("提示：长按悬浮圆点可随时语音下达指令；开启「Hi Gemini」唤醒后可免提喊名字对话并自动语音汇报。");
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
            btnBatteryOpt.setText("关闭电池优化（锁屏/息屏保持「Hi Gemini」唤醒）");
            btnBatteryOpt.setTextColor(Color.parseColor("#FDE68A"));
            btnBatteryOpt.setBackground(roundedBg(Color.parseColor("#292524"), 10, Color.parseColor("#F59E0B")));
        }
    }

    private void refreshWakeButton() {
        if (btnWakeToggle == null) return;
        boolean on = AppConfig.isWakeWordEnabled(this);
        btnWakeToggle.setText(on ? "「Hi Gemini」免提语音唤醒：已开启（点击关闭）" : "开启「Hi Gemini」免提语音唤醒");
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
        svc.putExtra("reload", openSettingsOnly);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            startForegroundService(svc);
        } else {
            startService(svc);
        }
    }
}
