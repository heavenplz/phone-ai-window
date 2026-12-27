package com.quanquan.phoneaiwindow;

import android.animation.ObjectAnimator;
import android.animation.ValueAnimator;
import android.annotation.SuppressLint;
import android.app.AlertDialog;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.provider.MediaStore;
import android.provider.Settings;
import android.text.TextUtils;
import android.util.Base64;
import android.util.DisplayMetrics;
import android.util.TypedValue;
import android.view.ActionMode;
import android.view.ContextThemeWrapper;
import android.view.Display;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.Menu;
import android.view.MenuInflater;
import android.view.MenuItem;
import android.view.MotionEvent;
import android.view.Surface;
import android.view.ViewConfiguration;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.view.WindowMetrics;
import android.view.inputmethod.InputMethodManager;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;
import android.webkit.JavascriptInterface;
import android.webkit.JsPromptResult;
import android.webkit.JsResult;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.WebViewRenderProcess;
import android.webkit.WebViewRenderProcessClient;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageButton;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.PopupMenu;
import android.widget.TextView;
import android.widget.Toast;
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
import java.text.SimpleDateFormat;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;

public class FloatingWindowService extends Service {
    public static final String ACTION_RESTORE = "com.quanquan.phoneaiwindow.RESTORE";
    public static final String ACTION_MINIMIZE = "com.quanquan.phoneaiwindow.MINIMIZE";
    public static final String ACTION_STOP = "com.quanquan.phoneaiwindow.STOP";
    public static final String ACTION_STOP_SPEAK = "com.quanquan.phoneaiwindow.STOP_SPEAK";
    public static final String ACTION_VOICE_TALK = "com.quanquan.phoneaiwindow.VOICE_TALK";
    public static final String ACTION_ENABLE_WAKE = "com.quanquan.phoneaiwindow.ENABLE_WAKE";
    public static final String ACTION_DISABLE_WAKE = "com.quanquan.phoneaiwindow.DISABLE_WAKE";
    public static final String ACTION_TEST_WAKE_CHIME = "com.quanquan.phoneaiwindow.TEST_WAKE_CHIME";
    public static final String ACTION_TEST_START_CHIME = "com.quanquan.phoneaiwindow.TEST_START_CHIME";
    public static final String ACTION_TEST_DONE_CHIME = "com.quanquan.phoneaiwindow.TEST_DONE_CHIME";
    public static final String ACTION_APPLY_FONT_SIZE = "com.quanquan.phoneaiwindow.APPLY_FONT_SIZE";
    public static final String ACTION_APPLY_THEME = "com.quanquan.phoneaiwindow.APPLY_THEME";

    private static final String CHANNEL_ID = "phone_ai_window_channel";
    private static final int NOTIF_ID = 4370;
    private static volatile FloatingWindowService activeInstance;

    private WindowManager windowManager;
    private Handler mainHandler;

    private static final int EDGE_PAD_H_DP = 10;
    private static final int EDGE_PAD_TOP_DP = 16;
    private static final int EDGE_PAD_BOTTOM_DP = 16;

    private FrameLayout expandedContainer;
    private FrameLayout expandedCard;
    private LinearLayout titleBar;
    private FrameLayout bottomBar;
    private WindowManager.LayoutParams expandedParams;
    private TextView headerDot;
    private TextView headerTitle;
    private TextView headerSub;
    private TextView btnStopSpeak;
    private TextView btnWakeToggle;
    private TextView btnReload;
    private TextView btnSettings;
    private final List<ImageButton> minimizeButtons = new ArrayList<>(4);
    private TextView btnClose;
    private Context themedWebContext;
    private FrameLayout webWrap;
    private LinearLayout actionModeBar;
    private WebView webView;
    private AlertDialog closeConfirmDialog;

    private FrameLayout bubbleContainer;
    private WindowManager.LayoutParams bubbleParams;
    private View bubbleHalo;
    private View bubbleCore;
    private ObjectAnimator bubblePulseAnimator;

    private boolean isMinimized = true;
    private boolean isWindowFocusable = true;
    private volatile boolean isImeOpen = false;
    private volatile long imeLastClosedAtMs = 0L;
    private volatile boolean isWebSelectionActive = false;
    private volatile long selectionLastEndedAtMs = 0L;
    private volatile ActionMode activeActionMode = null;
    private long lastBackMinimizeAtMs = 0L;
    private Object backInvokedCallbackObj = null;
    private int effectiveImeBottomPx = 0;
    private int statusBarTopPx = 0;
    private int savedWindowY = -1;
    private int screenW = 1080;
    private int screenH = 2400;

    private String currentStatus = "idle";
    private String currentShortLabel = "待机中";
    private int currentUnread = 0;
    private boolean currentBlackScreen = false;
    private boolean currentPhoneConnected = true;
    private volatile boolean serverReachable = true;
    private volatile boolean webViewOnErrorPage = false;
    private volatile boolean webViewPageFinished = false;
    private volatile String activeBaseUrl = "";
    private volatile String cachedConsoleSnapshotJson = "";
    private int baseSwitchPendingCount = 0;
    private String baseSwitchPendingUrl = "";
    private String currentQuotaShort = "";
    private String currentQuotaReset = "";
    private String latestFinishedAt = "";
    private String seenFinishedAt = "";
    private String lastNotifText = "";
    private boolean lastNotifSpeaking = false;
    private String lastSpokenReplyId = "";
    private String lastChimedStartedAt = "";
    private String lastChimedFinishedAt = "";
    private String lastPolledStatus = "";
    private boolean voiceReplyBaselineReady = false;
    private boolean startChimeBaselineReady = false;
    private boolean doneChimeBaselineReady = false;
    private volatile boolean pendingVoiceReply = false;
    private volatile VoiceController.State voiceState = VoiceController.State.IDLE;
    private volatile String voiceHint = "";
    private volatile String activeSessionId = "main";
    private volatile boolean fgHasMic = false;
    private volatile boolean fgStarted = false;
    private volatile String lastFgNotifText = "";
    private VoiceController voiceController;
    private ScheduledExecutorService statusPoller;
    private final ExecutorService imageSaveExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService notifExecutor = Executors.newSingleThreadExecutor();
    private final Runnable applyBoundsRunnable = this::applyExpandedWindowBounds;
    private Runnable pendingRenderRecovery = null;
    private BroadcastReceiver usbReconnectReceiver;

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        activeInstance = this;
        windowManager = (WindowManager) getSystemService(WINDOW_SERVICE);
        mainHandler = new Handler(Looper.getMainLooper());
        refreshScreenSize();
        createNotificationChannel();
        initVoiceController();
        boolean restoreWake = AppConfig.isWakeWordEnabled(this) && voiceController.hasMicPermission();
        startAsForeground("待机中 · 点击恢复窗口", restoreWake);

        if (Settings.canDrawOverlays(this)) {
            initExpandedWindow();
            initFloatingBubble();
        }
        if (restoreWake) {
            voiceController.setWakeWordEnabled(true);
            refreshVoiceButtons();
        }
        startNativeStatusPoller();
        registerUsbReconnectReceiver();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (!Settings.canDrawOverlays(this)) {
            stopSelf();
            return START_NOT_STICKY;
        }
        // 系统低内存重启 START_STICKY 服务时 intent==null，保持最小化悬浮球，绝不突然弹出挡屏
        String action = (intent != null && intent.getAction() != null)
            ? intent.getAction()
            : (intent == null ? ACTION_MINIMIZE : ACTION_RESTORE);
        boolean reload = intent != null && intent.getBooleanExtra("reload", false);

        if (ACTION_STOP.equals(action)) {
            stopSelf();
            return START_NOT_STICKY;
        }
        if (ACTION_STOP_SPEAK.equals(action)) {
            stopVoiceSpeaking(true);
            return START_STICKY;
        }
        if (expandedContainer == null) {
            initExpandedWindow();
            initFloatingBubble();
        }
        if (ACTION_VOICE_TALK.equals(action)) {
            startVoiceTalkWithPermission();
            return START_STICKY;
        }
        if (ACTION_ENABLE_WAKE.equals(action)) {
            setWakeWordMode(true);
            return START_STICKY;
        }
        if (ACTION_DISABLE_WAKE.equals(action)) {
            setWakeWordMode(false);
            return START_STICKY;
        }
        if (ACTION_TEST_WAKE_CHIME.equals(action)) {
            if (voiceController != null) voiceController.playTestChime(VoiceController.ChimeType.WAKE);
            return START_STICKY;
        }
        if (ACTION_TEST_START_CHIME.equals(action)) {
            if (voiceController != null) voiceController.playTestChime(VoiceController.ChimeType.START);
            return START_STICKY;
        }
        if (ACTION_TEST_DONE_CHIME.equals(action)) {
            if (voiceController != null) voiceController.playTestChime(VoiceController.ChimeType.DONE);
            return START_STICKY;
        }
        if (ACTION_APPLY_FONT_SIZE.equals(action)) {
            applyContentFontSizeToWebView();
            return START_STICKY;
        }
        if (ACTION_APPLY_THEME.equals(action)) {
            applyThemeToWindowAndWebView();
            return START_STICKY;
        }
        if (reload) {
            if (webView != null) {
                activeBaseUrl = "";
                webView.loadUrl(buildEffectiveConsoleUrl());
            }
            refreshVoiceButtons();
            if (voiceController != null) {
                voiceController.reloadWakeWordIfChanged();
            }
        }
        if (ACTION_MINIMIZE.equals(action)) {
            minimizeWindow();
        } else {
            restoreWindow();
        }
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        super.onDestroy();
        if (activeInstance == this) activeInstance = null;
        if (closeConfirmDialog != null) {
            try { closeConfirmDialog.dismiss(); } catch (Throwable ignored) {}
            closeConfirmDialog = null;
        }
        stopBubblePulse();
        if (voiceController != null) {
            try { voiceController.destroy(); } catch (Throwable ignored) {}
            voiceController = null;
        }
        if (statusPoller != null) {
            try { statusPoller.shutdownNow(); } catch (Throwable ignored) {}
            statusPoller = null;
        }
        try { imageSaveExecutor.shutdownNow(); } catch (Throwable ignored) {}
        try { notifExecutor.shutdownNow(); } catch (Throwable ignored) {}
        if (mainHandler != null) {
            mainHandler.removeCallbacks(applyBoundsRunnable);
            if (pendingRenderRecovery != null) {
                mainHandler.removeCallbacks(pendingRenderRecovery);
                pendingRenderRecovery = null;
            }
        }
        if (usbReconnectReceiver != null) {
            try { unregisterReceiver(usbReconnectReceiver); } catch (Throwable ignored) {}
            usbReconnectReceiver = null;
        }
        try {
            if (webView != null) {
                webView.loadUrl("about:blank");
                webView.destroy();
                webView = null;
            }
        } catch (Throwable ignored) {}
        removeOverlayQuietly(expandedContainer);
        removeOverlayQuietly(bubbleContainer);
        expandedContainer = null;
        expandedCard = null;
        bubbleContainer = null;
    }

    private void removeOverlayQuietly(View v) {
        if (v != null && windowManager != null) {
            try { windowManager.removeView(v); } catch (Throwable ignored) {}
        }
    }

    private void refreshScreenSize() {
        int bw = 0;
        int bh = 0;
        if (Build.VERSION.SDK_INT >= 30 && windowManager != null) {
            try {
                WindowMetrics wm = windowManager.getCurrentWindowMetrics();
                Rect b = wm.getBounds();
                if (b.width() > 0 && b.height() > 0) {
                    bw = b.width();
                    bh = b.height();
                }
            } catch (Throwable ignored) {}
        }
        if (bw <= 0 || bh <= 0) {
            DisplayMetrics dm = getResources().getDisplayMetrics();
            bw = dm.widthPixels;
            bh = dm.heightPixels;
        }
        // Guard against transient landscape WindowMetrics when the screen is actually portrait (0/180)
        int shortSide = Math.min(bw, bh);
        int longSide = Math.max(bw, bh);
        boolean portraitDisplay = true;
        try {
            Display d = windowManager != null ? windowManager.getDefaultDisplay() : null;
            if (d != null) {
                int rot = d.getRotation();
                portraitDisplay = (rot == Surface.ROTATION_0 || rot == Surface.ROTATION_180);
            }
        } catch (Throwable ignored) {}
        if (portraitDisplay) {
            screenW = Math.max(720, shortSide);
            screenH = Math.max(1280, longSide);
        } else {
            screenW = Math.max(1280, longSide);
            screenH = Math.max(720, shortSide);
        }
    }

    private int dp(int v) {
        return (int) TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics());
    }

    private GradientDrawable roundedBg(int color, int radiusDp, int strokeColor, int strokeDp) {
        GradientDrawable d = new GradientDrawable();
        d.setColor(color);
        d.setCornerRadius(dp(radiusDp));
        if (strokeColor != 0 && strokeDp > 0) {
            d.setStroke(dp(strokeDp), strokeColor);
        }
        return d;
    }

    private int overlayWindowType() {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
            ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
            : WindowManager.LayoutParams.TYPE_PHONE;
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(
                CHANNEL_ID, "手机 AI 悬浮控制窗", NotificationManager.IMPORTANCE_LOW
            );
            ch.setDescription("保持 AI 控制窗在后台实时运行，点击通知可随时恢复窗口");
            ch.setShowBadge(false);
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm != null) nm.createNotificationChannel(ch);
        }
    }

    private Notification buildNotification(String statusText, boolean isSpeaking) {
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;

        Intent restoreIntent = new Intent(this, FloatingWindowService.class);
        restoreIntent.setAction(ACTION_RESTORE);
        PendingIntent piRestore = PendingIntent.getService(this, 1, restoreIntent, piFlags);

        Intent minIntent = new Intent(this, FloatingWindowService.class);
        minIntent.setAction(ACTION_MINIMIZE);
        PendingIntent piMin = PendingIntent.getService(this, 2, minIntent, piFlags);

        Intent stopIntent = new Intent(this, CloseConfirmActivity.class);
        stopIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        PendingIntent piStop = PendingIntent.getActivity(this, 3, stopIntent, piFlags);

        Intent stopSpeakIntent = new Intent(this, FloatingWindowService.class);
        stopSpeakIntent.setAction(ACTION_STOP_SPEAK);
        PendingIntent piStopSpeak = PendingIntent.getService(this, 4, stopSpeakIntent, piFlags);

        Notification.Builder b = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
            ? new Notification.Builder(this, CHANNEL_ID)
            : new Notification.Builder(this);

        b.setSmallIcon(R.drawable.ic_stat_ai)
            .setContentTitle("AI 悬浮控制窗")
            .setContentText(statusText)
            .setOngoing(true)
            .setContentIntent(piRestore);
        if (isSpeaking) {
            b.addAction(new Notification.Action.Builder(null, "⏹ 停止播报", piStopSpeak).build())
                .addAction(new Notification.Action.Builder(null, "恢复窗口", piRestore).build())
                .addAction(new Notification.Action.Builder(null, "关闭", piStop).build());
        } else {
            b.addAction(new Notification.Action.Builder(null, "恢复窗口", piRestore).build())
                .addAction(new Notification.Action.Builder(null, "最小化", piMin).build())
                .addAction(new Notification.Action.Builder(null, "关闭", piStop).build());
        }
        return b.build();
    }

    private void startAsForeground(String text, boolean withMic) {
        boolean wantMic = withMic && (Build.VERSION.SDK_INT < 34 || (voiceController != null && voiceController.hasMicPermission()));
        String safeText = text == null ? "" : text;
        if (fgStarted && fgHasMic == wantMic && safeText.equals(lastFgNotifText)) {
            return;
        }
        Notification notif = buildNotification(safeText, voiceState == VoiceController.State.SPEAKING);
        if (Build.VERSION.SDK_INT >= 34) {
            int fgsType = ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE;
            if (wantMic) {
                fgsType |= ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE;
            }
            try {
                startForeground(NOTIF_ID, notif, fgsType);
                fgHasMic = wantMic;
            } catch (SecurityException err) {
                startForeground(NOTIF_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
                fgHasMic = false;
            }
        } else {
            startForeground(NOTIF_ID, notif);
            fgHasMic = wantMic;
        }
        fgStarted = true;
        lastFgNotifText = safeText;
    }

    private void initVoiceController() {
        voiceController = new VoiceController(this, new VoiceController.Callback() {
            @Override
            public void onVoiceStateChanged(VoiceController.State state, String hint) {
                boolean wasSpeaking = (voiceState == VoiceController.State.SPEAKING);
                voiceState = state;
                voiceHint = hint == null ? "" : hint;
                if (webView != null && !webViewOnErrorPage) {
                    String js = "window.__onVoiceStateChanged && window.__onVoiceStateChanged("
                        + JSONObject.quote(state == null ? "IDLE" : state.name()) + ", "
                        + JSONObject.quote(voiceHint) + ")";
                    webView.evaluateJavascript(js, null);
                    if (wasSpeaking && state != VoiceController.State.SPEAKING) {
                        webView.evaluateJavascript("window.__onVoicePlaybackDone && window.__onVoicePlaybackDone()", null);
                    }
                }
                if (state == VoiceController.State.IDLE
                    && fgHasMic
                    && (voiceController == null || !voiceController.isWakeEnabled())) {
                    startAsForeground(lastNotifText.isEmpty() ? "待机中 · 点击恢复窗口" : lastNotifText, false);
                }
                refreshVoiceButtons();
                refreshVisualBadges();
            }

            @Override
            public void onCommandSubmitted(String transcript, String ackText) {
                pendingVoiceReply = true;
                if (webView != null && !webViewOnErrorPage) {
                    webView.evaluateJavascript("window.__autoReconnectNow && window.__autoReconnectNow()", null);
                }
            }

            @Override
            public void onHoldVoiceEvent(String event, String message) {
                if (webView != null && !webViewOnErrorPage) {
                    String js = "window.__onHoldVoiceState && window.__onHoldVoiceState("
                        + JSONObject.quote(event == null ? "" : event) + ", "
                        + JSONObject.quote(message == null ? "" : message) + ")";
                    webView.evaluateJavascript(js, null);
                }
            }

            @Override
            public String getPrimaryBaseUrl() {
                return getEffectiveBaseUrl();
            }

            @Override
            public String getFallbackBaseUrl() {
                String eff = getEffectiveBaseUrl();
                String primary = AppConfig.getServerUrl(FloatingWindowService.this);
                if (eff != null && eff.equals(primary)) {
                    return FloatingWindowService.this.getFallbackBaseUrl(primary);
                }
                return primary;
            }

            @Override
            public String getToken() {
                return AppConfig.getToken(FloatingWindowService.this);
            }

            @Override
            public String getActiveSessionId() {
                String sid = activeSessionId;
                return (sid == null || sid.isEmpty()) ? "main" : sid;
            }
        });
    }

    private void requestMicPermissionAndRun(String mode) {
        Intent i = new Intent(this, VoicePermissionActivity.class);
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        i.putExtra(VoicePermissionActivity.EXTRA_MODE, mode);
        startActivity(i);
    }

    private void startVoiceTalkWithPermission() {
        if (voiceController == null) return;
        if (!voiceController.hasMicPermission()) {
            requestMicPermissionAndRun(VoicePermissionActivity.MODE_TALK);
            return;
        }
        if (voiceState == VoiceController.State.RECORDING || voiceState == VoiceController.State.SPEAKING) {
            voiceController.cancelActiveVoice();
            return;
        }
        startAsForeground(lastNotifText.isEmpty() ? (AppConfig.getWakeShortName(this) + "正在听…") : lastNotifText, true);
        voiceController.triggerPushToTalk();
    }

    private void setWakeWordMode(boolean enabled) {
        setWakeWordMode(enabled, false);
    }

    private void setWakeWordMode(boolean enabled, boolean showToast) {
        if (voiceController == null) return;
        if (enabled && !voiceController.hasMicPermission()) {
            requestMicPermissionAndRun(VoicePermissionActivity.MODE_WAKE);
            return;
        }
        AppConfig.setWakeWordEnabled(this, enabled);
        String wakeWord = AppConfig.getActiveWakeWord(this);
        String shortName = AppConfig.getWakeShortName(this);
        startAsForeground(
            enabled ? (shortName + "待命中 · 喊「" + wakeWord + "」唤醒") : "待机中 · 点击恢复窗口",
            enabled
        );
        voiceController.setWakeWordEnabled(enabled);
        refreshVoiceButtons();
        refreshVisualBadges();
        if (showToast) {
            Toast.makeText(
                this,
                enabled ? ("已开启「" + wakeWord + "」免提唤醒") : "已关闭语音唤醒，不再监听省电",
                Toast.LENGTH_SHORT
            ).show();
        }
    }

    private void stopVoiceSpeaking(boolean showToast) {
        Runnable run = () -> {
            if (voiceController != null) {
                voiceController.vibrateTick();
                voiceController.stopSpeaking();
            }
            if (webView != null && !webViewOnErrorPage) {
                webView.evaluateJavascript("window.__onVoicePlaybackDone && window.__onVoicePlaybackDone()", null);
                webView.evaluateJavascript("window.__onVoiceStateChanged && window.__onVoiceStateChanged(\"IDLE\", \"\")", null);
            }
            refreshVoiceButtons();
            refreshVisualBadges();
            if (showToast) {
                Toast.makeText(FloatingWindowService.this, "已停止语音播报", Toast.LENGTH_SHORT).show();
            }
        };
        if (Looper.myLooper() == Looper.getMainLooper()) {
            run.run();
        } else {
            mainHandler.post(run);
        }
    }

    private void refreshVoiceButtons() {
        boolean speaking = (voiceState == VoiceController.State.SPEAKING);
        if (btnStopSpeak != null) {
            btnStopSpeak.setVisibility(speaking ? View.VISIBLE : View.GONE);
            btnStopSpeak.setBackground(roundedBg(Color.parseColor("#DC2626"), 7, Color.parseColor("#FCA5A5"), 1));
            btnStopSpeak.setTextColor(Color.WHITE);
        }
        if (btnReload != null) {
            btnReload.setVisibility(speaking ? View.GONE : View.VISIBLE);
        }
        if (btnSettings != null) {
            btnSettings.setVisibility(speaking ? View.GONE : View.VISIBLE);
        }
        if (btnWakeToggle != null) {
            boolean on = voiceController != null && voiceController.isWakeEnabled();
            String theme = AppConfig.getUiTheme(this);
            boolean isLight = "eyecare".equals(theme) || "frosted".equals(theme);
            String offBg = "obsidian".equals(theme) ? "#18181B"
                : ("terminal".equals(theme) ? "#162C21"
                : ("eyecare".equals(theme) ? "#C1DFC9"
                : ("frosted".equals(theme) ? "#E2E8F0" : "#1E293B")));
            String offFg = isLight ? "#334155" : ("terminal".equals(theme) ? "#86EFAC" : "#94A3B8");
            String onBg = "obsidian".equals(theme) ? "#27272A"
                : ("terminal".equals(theme) ? "#047857"
                : ("eyecare".equals(theme) ? "#1F6F4C"
                : ("frosted".equals(theme) ? "#0284C7" : "#0E7490")));
            String onFg = "obsidian".equals(theme) ? "#38BDF8" : "#ECFEFF";
            int onStroke = "obsidian".equals(theme) ? Color.parseColor("#38BDF8") : 0;
            btnWakeToggle.setText(AppConfig.getWakeShortName(this));
            btnWakeToggle.setTextColor(Color.parseColor(on ? onFg : offFg));
            btnWakeToggle.setBackground(roundedBg(Color.parseColor(on ? onBg : offBg), 7, on ? onStroke : 0, on && onStroke != 0 ? 1 : 0));
        }
    }

    private void confirmStopService() {
        mainHandler.post(() -> {
            if (closeConfirmDialog != null && closeConfirmDialog.isShowing()) {
                return;
            }
            boolean wakeOn = voiceController != null && voiceController.isWakeEnabled();
            String wakeWord = AppConfig.getActiveWakeWord(this);
            String msg = wakeOn
                ? "确定关闭 AI 悬浮控制窗吗？\n关闭后悬浮球和「" + wakeWord + "」语音唤醒都将停止。"
                : "确定关闭 AI 悬浮控制窗并停止后台服务吗？";
            AlertDialog d = new AlertDialog.Builder(
                FloatingWindowService.this,
                android.R.style.Theme_Material_Dialog_Alert
            )
                .setTitle("关闭确认")
                .setMessage(msg)
                .setPositiveButton("确定关闭", (dialog, which) -> stopSelf())
                .setNegativeButton("取消", null)
                .setOnDismissListener(dialog -> closeConfirmDialog = null)
                .create();
            if (d.getWindow() != null) {
                d.getWindow().setType(overlayWindowType());
            }
            closeConfirmDialog = d;
            d.show();
        });
    }

    private boolean isBridgeIdentityMismatch(JSONObject json) {
        if (json == null) return false;
        String expected = AppConfig.getExpectedWakeWord(this);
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

    private void handleIncomingVoiceReply(String replyId, String audioUrl, String spokenText, boolean expectFollowUp, long createdAtMs) {
        if (replyId == null || replyId.trim().isEmpty()) return;
        String cleanId = replyId.trim();
        // 持久化去重集合（最近 32 条）：防进程重启、SSE+轮询竞态或主备切换导致的任何重复播报
        if (cleanId.equals(lastSpokenReplyId) || AppConfig.hasSpokenReplyId(this, cleanId)) {
            lastSpokenReplyId = cleanId;
            return;
        }
        lastSpokenReplyId = cleanId;
        AppConfig.markSpokenReplyId(this, cleanId);
        pendingVoiceReply = false;
        // 超过 90 秒的历史语音不再自动重播（手动点「朗读」走 speakMessage 不受此限）
        if (createdAtMs > 0L && Math.abs(System.currentTimeMillis() - createdAtMs) > 90_000L) {
            return;
        }
        if (!AppConfig.isAutoSpeakEnabled(this) || voiceController == null) return;
        voiceController.speakRemoteReply(audioUrl, spokenText, expectFollowUp);
    }

    private boolean isScreenInteractive() {
        try {
            PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
            return pm == null || pm.isInteractive();
        } catch (Throwable ignored) {
            return true;
        }
    }

    private long parseIsoTimeMs(String iso) {
        if (iso == null || iso.trim().isEmpty()) return 0L;
        try {
            return Instant.parse(iso.trim()).toEpochMilli();
        } catch (Throwable ignored) {
            return 0L;
        }
    }

    private void syncTaskStartedBaseline(String startAt) {
        startChimeBaselineReady = true;
        if (startAt != null && !startAt.trim().isEmpty()) {
            String clean = startAt.trim();
            lastChimedStartedAt = clean;
            AppConfig.markChimedStartedAt(this, clean);
        }
    }

    private void handleTaskStarted(String startAt, boolean allowChime) {
        if (startAt == null || startAt.trim().isEmpty()) return;
        String clean = startAt.trim();
        if (!startChimeBaselineReady) {
            startChimeBaselineReady = true;
            lastChimedStartedAt = clean;
            AppConfig.markChimedStartedAt(this, clean);
            return;
        }
        if (clean.equals(lastChimedStartedAt) || AppConfig.hasChimedStartedAt(this, clean)) {
            lastChimedStartedAt = clean;
            return;
        }
        lastChimedStartedAt = clean;
        AppConfig.markChimedStartedAt(this, clean);
        if (!allowChime || voiceController == null) return;
        // 若刚通过语音指令提交已响过「开始执行音」，跳过重复提示
        if (voiceController.wasStartChimePlayedRecently(6500L)) return;
        long startMs = parseIsoTimeMs(clean);
        if (startMs > 0L && Math.abs(System.currentTimeMillis() - startMs) > 90_000L) {
            return;
        }
        voiceController.playTaskStartChime();
    }

    private void syncTaskFinishedBaseline(String finAt) {
        doneChimeBaselineReady = true;
        if (finAt != null && !finAt.trim().isEmpty()) {
            String clean = finAt.trim();
            lastChimedFinishedAt = clean;
            AppConfig.markChimedFinishedAt(this, clean);
        }
    }

    private void handleTaskFinished(String finAt, boolean allowChime) {
        if (finAt == null || finAt.trim().isEmpty()) return;
        String clean = finAt.trim();
        if (!doneChimeBaselineReady) {
            doneChimeBaselineReady = true;
            lastChimedFinishedAt = clean;
            AppConfig.markChimedFinishedAt(this, clean);
            return;
        }
        if (clean.equals(lastChimedFinishedAt) || AppConfig.hasChimedFinishedAt(this, clean)) {
            lastChimedFinishedAt = clean;
            return;
        }
        lastChimedFinishedAt = clean;
        AppConfig.markChimedFinishedAt(this, clean);
        if (!allowChime || voiceController == null) return;
        long finMs = parseIsoTimeMs(clean);
        if (finMs > 0L && Math.abs(System.currentTimeMillis() - finMs) > 90_000L) {
            return;
        }
        voiceController.playTaskDoneChime();
    }

    private void updateNotification(String text) {
        final String safeText = text == null ? "" : text;
        final boolean speakingSnapshot = (voiceState == VoiceController.State.SPEAKING);
        notifExecutor.execute(() -> {
            try {
                NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
                if (nm != null) {
                    nm.notify(NOTIF_ID, buildNotification(safeText, speakingSnapshot));
                }
            } catch (Throwable ignored) {}
        });
    }

    @SuppressLint({"SetJavaScriptEnabled", "ClickableViewAccessibility"})
    private void initExpandedWindow() {
        expandedContainer = new FrameLayout(this) {
            @Override
            public boolean onInterceptTouchEvent(MotionEvent ev) {
                if (ev.getAction() == MotionEvent.ACTION_DOWN) {
                    setWindowFocusable(true);
                }
                return super.onInterceptTouchEvent(ev);
            }

            @Override
            public boolean onTouchEvent(MotionEvent event) {
                int action = event.getActionMasked();
                if ((action == MotionEvent.ACTION_OUTSIDE || action == MotionEvent.ACTION_DOWN) && !isMinimized) {
                    long now = System.currentTimeMillis();
                    if (isImeCurrentlyOpen()
                        || (now - imeLastClosedAtMs) < 250L
                        || isWebSelectionActive
                        || activeActionMode != null
                        || (now - selectionLastEndedAtMs) < 400L) {
                        // 软键盘弹出、或正在选字/弹出复制粘贴菜单期间，绝不误最小化
                        return false;
                    }
                    minimizeWindow();
                    return true;
                }
                return super.onTouchEvent(event);
            }

            @Override
            public boolean dispatchKeyEvent(KeyEvent event) {
                if (event != null && event.getKeyCode() == KeyEvent.KEYCODE_BACK && !isMinimized) {
                    if (event.getAction() == KeyEvent.ACTION_DOWN) {
                        return true;
                    }
                    if (event.getAction() == KeyEvent.ACTION_UP && !event.isCanceled()) {
                        return handleBackPressed();
                    }
                }
                return super.dispatchKeyEvent(event);
            }

            @Override
            public ActionMode startActionModeForChild(View originalView, ActionMode.Callback callback) {
                return startActionModeForChild(originalView, callback, ActionMode.TYPE_FLOATING);
            }

            @Override
            public ActionMode startActionModeForChild(View originalView, ActionMode.Callback callback, int type) {
                if (callback == null) return null;
                return startOverlayActionMode(originalView, callback, type);
            }
        };
        if (Build.VERSION.SDK_INT >= 33) {
            final OnBackInvokedCallback backCb = () -> {
                if (!isMinimized) {
                    handleBackPressed();
                }
            };
            backInvokedCallbackObj = backCb;
            expandedContainer.addOnAttachStateChangeListener(new View.OnAttachStateChangeListener() {
                @Override
                public void onViewAttachedToWindow(View v) {
                    try {
                        OnBackInvokedDispatcher disp = v.findOnBackInvokedDispatcher();
                        if (disp != null) {
                            disp.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, backCb);
                        }
                    } catch (Throwable ignored) {}
                }

                @Override
                public void onViewDetachedFromWindow(View v) {
                    try {
                        OnBackInvokedDispatcher disp = v.findOnBackInvokedDispatcher();
                        if (disp != null) {
                            disp.unregisterOnBackInvokedCallback(backCb);
                        }
                    } catch (Throwable ignored) {}
                }
            });
        }
        expandedContainer.setOnApplyWindowInsetsListener((v, insets) -> {
            if (Build.VERSION.SDK_INT >= 30) {
                syncImeFromInsets(insets);
            }
            return v.onApplyWindowInsets(insets);
        });
        expandedContainer.setBackgroundColor(Color.TRANSPARENT);
        expandedContainer.setClipChildren(false);
        expandedContainer.setClipToPadding(false);

        final int padH = dp(EDGE_PAD_H_DP);
        final int padTop = dp(EDGE_PAD_TOP_DP);
        final int padBottom = dp(EDGE_PAD_BOTTOM_DP);

        expandedCard = new FrameLayout(this);
        expandedCard.setBackground(roundedBg(Color.parseColor("#0B101B"), 16, 0, 0));
        expandedCard.setClipToOutline(true);
        expandedCard.setElevation(dp(14));
        expandedCard.setClickable(true);
        FrameLayout.LayoutParams cardLp = new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT
        );
        cardLp.setMargins(padH, padTop, padH, padBottom);
        expandedContainer.addView(expandedCard, cardLp);

        // Top native drag & control title bar
        titleBar = new LinearLayout(this);
        titleBar.setOrientation(LinearLayout.HORIZONTAL);
        titleBar.setGravity(Gravity.CENTER_VERTICAL);
        titleBar.setBackgroundColor(Color.parseColor("#162036"));
        titleBar.setPadding(dp(6), 0, dp(6), 0);
        final int titleHeight = dp(46);
        final int footerHeight = dp(5);
        expandedCard.addView(titleBar, new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT, titleHeight, Gravity.TOP
        ));

        LinearLayout status = new LinearLayout(this);
        status.setGravity(Gravity.CENTER_VERTICAL);
        titleBar.addView(status, new LinearLayout.LayoutParams(0, titleHeight, 1f));
        LinearLayout actions = new LinearLayout(this);
        actions.setGravity(Gravity.END | Gravity.CENTER_VERTICAL);
        titleBar.addView(actions, new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT, titleHeight
        ));

        headerDot = new TextView(this);
        headerDot.setText("●");
        headerDot.setTextColor(Color.parseColor("#10B981"));
        headerDot.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11);
        headerDot.setPadding(0, 0, dp(5), 0);
        status.addView(headerDot);

        LinearLayout headerTextCol = new LinearLayout(this);
        headerTextCol.setOrientation(LinearLayout.VERTICAL);
        headerTextCol.setGravity(Gravity.CENTER_VERTICAL);
        LinearLayout.LayoutParams titleLp = new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f);
        status.addView(headerTextCol, titleLp);

        headerTitle = new TextView(this);
        headerTitle.setText("已连接");
        headerTitle.setTextColor(Color.parseColor("#F1F5F9"));
        headerTitle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        headerTitle.setTypeface(Typeface.DEFAULT_BOLD);
        headerTitle.setSingleLine(true);
        headerTitle.setEllipsize(TextUtils.TruncateAt.END);
        headerTitle.setIncludeFontPadding(false);
        headerTextCol.addView(headerTitle);

        headerSub = new TextView(this);
        headerSub.setText("");
        headerSub.setTextColor(Color.parseColor("#93C5FD"));
        headerSub.setTextSize(TypedValue.COMPLEX_UNIT_SP, 10f);
        headerSub.setSingleLine(true);
        headerSub.setEllipsize(TextUtils.TruncateAt.END);
        headerSub.setIncludeFontPadding(false);
        headerSub.setVisibility(View.GONE);
        LinearLayout.LayoutParams subLp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
        );
        subLp.topMargin = dp(2);
        headerTextCol.addView(headerSub, subLp);

        btnStopSpeak = makeBarBtn("⏹ 停播", "#DC2626", "#FFFFFF");
        btnStopSpeak.setVisibility(View.GONE);
        btnStopSpeak.setOnClickListener(v -> stopVoiceSpeaking(true));
        actions.addView(btnStopSpeak, barBtnLp());

        btnWakeToggle = makeBarBtn(AppConfig.getWakeShortName(this), "#1E293B", "#94A3B8");
        btnWakeToggle.setOnClickListener(v -> {
            boolean next = !(voiceController != null && voiceController.isWakeEnabled());
            setWakeWordMode(next, true);
        });
        actions.addView(btnWakeToggle, barBtnLp());

        btnReload = makeBarBtn("⟳", "#1E293B", "#CBD5E1");
        btnReload.setOnClickListener(v -> {
            if (webView != null) {
                if (webViewOnErrorPage) {
                    activeBaseUrl = "";
                }
                baseSwitchPendingCount = 0;
                baseSwitchPendingUrl = "";
                webView.loadUrl(buildEffectiveConsoleUrl());
            }
        });
        actions.addView(btnReload, barBtnLp());

        btnSettings = makeBarBtn("⚙", "#1E293B", "#CBD5E1");
        btnSettings.setOnClickListener(v -> openSettingsActivity());
        actions.addView(btnSettings, barBtnLp());

        btnClose = makeBarBtn("✕", "#7F1D1D", "#FCA5A5");
        btnClose.setOnClickListener(v -> confirmStopService());
        actions.addView(btnClose, barBtnLp());

        // Drag to reposition, tap the status area to refresh quota.
        titleBar.setOnTouchListener(new View.OnTouchListener() {
            int initX, initY;
            float downX, downY;
            boolean moved;

            @Override
            public boolean onTouch(View v, MotionEvent e) {
                if (expandedParams == null) return false;
                switch (e.getActionMasked()) {
                    case MotionEvent.ACTION_DOWN:
                        initX = expandedParams.x;
                        initY = expandedParams.y;
                        downX = e.getRawX();
                        downY = e.getRawY();
                        moved = false;
                        return true;
                    case MotionEvent.ACTION_MOVE: {
                        float dx = e.getRawX() - downX;
                        float dy = e.getRawY() - downY;
                        if (Math.hypot(dx, dy) > dp(6)) {
                            moved = true;
                        }
                        if (moved) {
                            int nx = initX + (int) dx;
                            int ny = initY + (int) dy;
                            int minY = isImeOpen ? 0 : Math.max(0, dp(24) - padTop);
                            expandedParams.x = Math.max(0, Math.min(Math.max(0, screenW - expandedParams.width), nx));
                            expandedParams.y = Math.max(minY, Math.min(screenH - dp(120), ny));
                            if (!isImeOpen) savedWindowY = expandedParams.y;
                            windowManager.updateViewLayout(expandedContainer, expandedParams);
                        }
                        return true;
                    }
                    case MotionEvent.ACTION_UP: {
                        if (!moved && webView != null && !webViewOnErrorPage) {
                            webView.evaluateJavascript("window.refreshQuota && window.refreshQuota(true)", null);
                            String info = currentQuotaShort;
                            if (!currentQuotaReset.isEmpty()) {
                                info = info.isEmpty() ? currentQuotaReset : (info + "\n" + currentQuotaReset);
                            }
                            if (!info.isEmpty()) {
                                Toast.makeText(FloatingWindowService.this, "刷新算力中…\n" + info, Toast.LENGTH_SHORT).show();
                            }
                        }
                        return true;
                    }
                    case MotionEvent.ACTION_CANCEL:
                        return true;
                }
                return false;
            }
        });

        // Embedded WebView
        webWrap = new FrameLayout(this);
        FrameLayout.LayoutParams content = new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT);
        content.topMargin = titleHeight;
        content.bottomMargin = footerHeight;
        expandedCard.addView(webWrap, content);

        themedWebContext = new ContextThemeWrapper(this, android.R.style.Theme_DeviceDefault_NoActionBar);
        attachFreshWebView(false);

        // Floating ActionMode toolbar hosted inside webWrap (fixes Copy/Paste menu in Service overlay WebView)
        actionModeBar = new LinearLayout(this);
        actionModeBar.setOrientation(LinearLayout.HORIZONTAL);
        actionModeBar.setGravity(Gravity.CENTER_VERTICAL);
        actionModeBar.setBackground(roundedBg(Color.parseColor("#F00F172A"), 12, Color.parseColor("#38BDF8"), 1));
        actionModeBar.setPadding(dp(5), dp(4), dp(5), dp(4));
        actionModeBar.setElevation(dp(14));
        actionModeBar.setVisibility(View.GONE);
        FrameLayout.LayoutParams ambLp = new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT
        );
        ambLp.gravity = Gravity.TOP | Gravity.START;
        webWrap.addView(actionModeBar, ambLp);

        bottomBar = new FrameLayout(this);
        bottomBar.setBackgroundColor(Color.parseColor("#131B2E"));
        expandedCard.addView(bottomBar, new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT, footerHeight, Gravity.BOTTOM));

        // Mount all 4 minimize handles in expandedContainer so their invisible touch targets extend
        // into the transparent outer apron without thickening any visual border or covering controls.
        ImageButton topMin = makeMinimizeButton(R.string.minimize_top, R.drawable.ic_minimize);
        topMin.setPadding(0, padTop + dp(2), 0, dp(6));
        expandedContainer.addView(topMin, new FrameLayout.LayoutParams(
            dp(92), padTop + dp(12), Gravity.TOP | Gravity.CENTER_HORIZONTAL));

        // Keep left line centered at 3dp inside card edge; right line centered at 5dp inside card edge.
        ImageButton left = makeMinimizeButton(R.string.minimize_left, R.drawable.ic_minimize_v);
        left.setPadding(padH + dp(1), 0, dp(19), 0);
        expandedContainer.addView(left, new FrameLayout.LayoutParams(
            padH + dp(24), dp(88), Gravity.LEFT | Gravity.CENTER_VERTICAL));
        excludeFromSystemGestures(left);

        ImageButton right = makeMinimizeButton(R.string.minimize_right, R.drawable.ic_minimize_v);
        right.setPadding(dp(17), 0, padH + dp(3), 0);
        expandedContainer.addView(right, new FrameLayout.LayoutParams(
            padH + dp(24), dp(88), Gravity.RIGHT | Gravity.CENTER_VERTICAL));
        excludeFromSystemGestures(right);

        ImageButton bottom = makeMinimizeButton(R.string.minimize_bottom, R.drawable.ic_minimize);
        bottom.setPadding(0, dp(4), 0, padBottom + dp(1));
        expandedContainer.addView(bottom, new FrameLayout.LayoutParams(
            dp(128), padBottom + footerHeight + dp(4), Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL));
        applyNativeThemeChrome();

        int cardW = Math.min((int) (screenW * 0.94f), dp(520));
        int cardH = screenW > screenH ? (int) (screenH * 0.80f) : Math.min((int) (screenH * 0.72f), dp(740));
        int w = Math.min(screenW, cardW + padH * 2);
        int h = cardH + padTop + padBottom;
        expandedParams = new WindowManager.LayoutParams(
            w, h,
            overlayWindowType(),
            WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED
                | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL
                | WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH,
            PixelFormat.TRANSLUCENT
        );
        expandedParams.gravity = Gravity.TOP | Gravity.START;
        expandedParams.x = Math.max(0, (screenW - w) / 2);
        savedWindowY = Math.max(0, dp(48) - padTop);
        expandedParams.y = savedWindowY;
        expandedParams.softInputMode = WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE;

        expandedContainer.setVisibility(View.GONE);
        windowManager.addView(expandedContainer, expandedParams);
        activeBaseUrl = AppConfig.getServerUrl(this);
        webView.loadUrl(buildEffectiveConsoleUrl());
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void attachFreshWebView(boolean loadImmediately) {
        if (webWrap == null) return;
        if (pendingRenderRecovery != null) {
            mainHandler.removeCallbacks(pendingRenderRecovery);
            pendingRenderRecovery = null;
        }
        if (webView != null) {
            try {
                webWrap.removeView(webView);
                webView.destroy();
            } catch (Throwable ignored) {}
            webView = null;
        }
        webViewPageFinished = false;
        webView = new WebView(themedWebContext);
        webView.setBackgroundColor(Color.parseColor("#0B101B"));
        WebSettings ws = webView.getSettings();
        ws.setJavaScriptEnabled(true);
        ws.setDomStorageEnabled(true);
        ws.setDatabaseEnabled(true);
        ws.setCacheMode(WebSettings.LOAD_NO_CACHE);
        ws.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        ws.setUseWideViewPort(true);
        ws.setLoadWithOverviewMode(true);

        webView.addJavascriptInterface(new FloatJsBridge(), "AndroidFloat");
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                webViewPageFinished = false;
                if (url != null && (url.startsWith("http://") || url.startsWith("https://"))) {
                    webViewOnErrorPage = false;
                }
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                if (url != null && (url.startsWith("http://") || url.startsWith("https://"))) {
                    webViewPageFinished = true;
                    applyContentFontSizeToWebView();
                    applyThemeToWebViewOnly();
                    if (voiceState == VoiceController.State.SPEAKING) {
                        String js = "window.__onVoiceStateChanged && window.__onVoiceStateChanged(\"SPEAKING\", "
                            + JSONObject.quote(voiceHint == null ? "" : voiceHint) + ")";
                        view.evaluateJavascript(js, null);
                    }
                }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (request != null && !request.isForMainFrame()) {
                    // 子资源（图片、图标、SSE等）偶发失败绝不整页重载或覆盖聊天界面
                    return;
                }
                String failingUrl = request != null && request.getUrl() != null ? request.getUrl().toString() : null;
                String desc = error != null && error.getDescription() != null ? error.getDescription().toString() : "network_error";
                handleMainFrameLoadError(view, desc, failingUrl);
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                // 系统低内存回收 WebView 渲染进程时，自动重建并恢复，避免永久白屏/空欢迎页
                mainHandler.post(() -> {
                    if (webWrap == null) return;
                    attachFreshWebView(true);
                });
                return true;
            }
        });
        webView.setWebChromeClient(new OverlayWebChromeClient());
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            webView.setWebViewRenderProcessClient(new WebViewRenderProcessClient() {
                @Override
                public void onRenderProcessUnresponsive(WebView view, WebViewRenderProcess renderer) {
                    if (pendingRenderRecovery != null) {
                        mainHandler.removeCallbacks(pendingRenderRecovery);
                    }
                    pendingRenderRecovery = () -> {
                        pendingRenderRecovery = null;
                        if (webWrap == null || view != webView) return;
                        try {
                            if (renderer != null) renderer.terminate();
                        } catch (Throwable ignored) {}
                        attachFreshWebView(true);
                    };
                    // 渲染进程在鸿蒙/高负载下卡死超 3.2 秒时自动终止并重建，彻底避免触发 5 秒 MotionEvent ANR
                    mainHandler.postDelayed(pendingRenderRecovery, 3200L);
                }

                @Override
                public void onRenderProcessResponsive(WebView view, WebViewRenderProcess renderer) {
                    if (pendingRenderRecovery != null) {
                        mainHandler.removeCallbacks(pendingRenderRecovery);
                        pendingRenderRecovery = null;
                    }
                }
            });
        }
        webWrap.addView(webView, 0, new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT
        ));
        if (loadImmediately) {
            webView.loadUrl(buildEffectiveConsoleUrl());
        }
    }

    private void handleMainFrameLoadError(WebView view, String description, String failingUrl) {
        String primary = AppConfig.getServerUrl(FloatingWindowService.this);
        String fallback = getFallbackBaseUrl(primary);
        String extraFallback = getExtraFallbackBaseUrl(primary);
        boolean isPrimary = failingUrl != null && failingUrl.startsWith(primary);
        boolean isFallback = !fallback.isEmpty() && failingUrl != null && failingUrl.startsWith(fallback);
        boolean isExtraFallback = !extraFallback.isEmpty() && failingUrl != null && failingUrl.startsWith(extraFallback);
        if (failingUrl != null && !isPrimary && !isFallback && !isExtraFallback) {
            return;
        }
        // 主地址主文档加载失败时，依次切换主备与本地 USB 隧道兜底
        if (isPrimary && !fallback.isEmpty()) {
            activeBaseUrl = fallback;
            baseSwitchPendingCount = 0;
            baseSwitchPendingUrl = "";
            view.loadUrl(buildConsoleUrlFor(fallback));
            return;
        }
        if (isFallback && !extraFallback.isEmpty()) {
            activeBaseUrl = extraFallback;
            baseSwitchPendingCount = 0;
            baseSwitchPendingUrl = "";
            view.loadUrl(buildConsoleUrlFor(extraFallback));
            return;
        }
        webViewOnErrorPage = true;
        webViewPageFinished = false;
        serverReachable = false;
        currentPhoneConnected = false;
        refreshVisualBadges();
        String html = "<html><body style='background:#0b101b;color:#f1f5f9;font-family:sans-serif;padding:24px'>"
            + "<h3 style='color:#93c5fd'>连接已断开，正在自动重连…</h3>"
            + "<p style='color:#94a3b8;font-size:13px'>插上 USB 线或点下方「一键连TS」后，约 3–10 秒会自动恢复，无需手动刷新。</p>"
            + "<p style='color:#64748b;font-size:12px'>地址: " + primary + " (" + description + ")</p>"
            + "<button onclick=\"AndroidFloat.startTailscale()\" style='margin-top:12px;background:#0284c7;color:#fff;border:none;border-radius:10px;padding:10px 18px;font-size:14px;font-weight:600'>无线外出时：一键连TS</button>"
            + "</body></html>";
        view.loadDataWithBaseURL(null, html, "text/html", "utf-8", null);
    }

    private String getFallbackBaseUrl(String primary) {
        if (primary == null) return "";
        if ("http://192.168.2.7:4374".equals(primary)) {
            return "http://127.0.0.1:4374";
        }
        if ("http://127.0.0.1:4374".equals(primary) || "http://localhost:4374".equals(primary)) {
            return "http://192.168.2.7:4374";
        }
        if ("http://100.71.50.98:4376".equals(primary)) {
            return "http://192.168.2.7:4376";
        }
        if ("http://192.168.2.7:4376".equals(primary)) {
            return "http://100.71.50.98:4376";
        }
        if ("http://127.0.0.1:4376".equals(primary) || "http://localhost:4376".equals(primary)) {
            return "http://100.71.50.98:4376";
        }
        if ("http://127.0.0.1:4372".equals(primary) || "http://localhost:4372".equals(primary)) {
            return primary.replace(":4372", ":4371");
        }
        if ("http://127.0.0.1:4370".equals(primary) || "http://localhost:4370".equals(primary)) {
            return primary.replace(":4370", ":4371");
        }
        return "";
    }

    private String getExtraFallbackBaseUrl(String primary) {
        if ("http://100.71.50.98:4376".equals(primary) || "http://192.168.2.7:4376".equals(primary)) {
            return "http://127.0.0.1:4376";
        }
        return "";
    }

    private String getEffectiveBaseUrl() {
        String cur = activeBaseUrl;
        if (cur != null && !cur.isEmpty()) return cur;
        return AppConfig.getServerUrl(this);
    }

    private String buildConsoleUrlFor(String base) {
        String tok = AppConfig.getToken(this);
        String sid = activeSessionId;
        StringBuilder sb = new StringBuilder(base).append("/console");
        String sep = "?";
        if (tok != null && !tok.isEmpty()) {
            sb.append(sep).append("token=").append(android.net.Uri.encode(tok));
            sep = "&";
        }
        if (sid != null && !sid.isEmpty()) {
            sb.append(sep).append("sessionId=").append(android.net.Uri.encode(sid));
        }
        return sb.toString();
    }

    private String buildEffectiveConsoleUrl() {
        return buildConsoleUrlFor(getEffectiveBaseUrl());
    }

    private void excludeFromSystemGestures(View v) {
        if (Build.VERSION.SDK_INT < 29 || v == null) return;
        v.addOnLayoutChangeListener((view, left, top, right, bottom, oldLeft, oldTop, oldRight, oldBottom) -> {
            int w = right - left;
            int h = bottom - top;
            if (w > 0 && h > 0) {
                view.setSystemGestureExclusionRects(
                    java.util.Collections.singletonList(new Rect(0, 0, w, h))
                );
            }
        });
    }

    @SuppressLint("ClickableViewAccessibility")
    private ImageButton makeMinimizeButton(int label, int iconRes) {
        ImageButton button = new ImageButton(this);
        button.setImageResource(iconRes);
        button.setScaleType(ImageView.ScaleType.CENTER);
        button.setContentDescription(getString(label));
        button.setPadding(0, 0, 0, 0);
        button.setElevation(dp(16));
        button.setOutlineProvider(null);
        button.setOnClickListener(v -> {
            if (voiceController != null) voiceController.vibrateTick();
            minimizeWindow();
        });
        // Generous tap slop tolerates natural thumb-pad roll on curved/edge handles while rejecting swipes.
        final int tapSlop = Math.max(ViewConfiguration.get(this).getScaledTouchSlop() * 3, dp(26));
        button.setOnTouchListener(new View.OnTouchListener() {
            float downRawX, downRawY;
            boolean tracking;

            @Override
            public boolean onTouch(View v, MotionEvent e) {
                int action = e.getActionMasked();
                if (action == MotionEvent.ACTION_DOWN) {
                    if (v.getParent() != null) {
                        v.getParent().requestDisallowInterceptTouchEvent(true);
                    }
                    downRawX = e.getRawX();
                    downRawY = e.getRawY();
                    tracking = true;
                    v.drawableHotspotChanged(e.getX(), e.getY());
                    v.setPressed(true);
                } else if (action == MotionEvent.ACTION_MOVE) {
                    if (tracking && Math.hypot(e.getRawX() - downRawX, e.getRawY() - downRawY) > tapSlop) {
                        tracking = false;
                        v.setPressed(false);
                    }
                } else if (action == MotionEvent.ACTION_CANCEL || action == MotionEvent.ACTION_POINTER_DOWN) {
                    tracking = false;
                    v.setPressed(false);
                } else if (action == MotionEvent.ACTION_UP) {
                    boolean shouldClick = tracking
                        && Math.hypot(e.getRawX() - downRawX, e.getRawY() - downRawY) <= tapSlop;
                    tracking = false;
                    v.setPressed(false);
                    if (shouldClick) {
                        v.performClick();
                    }
                }
                return true;
            }
        });
        minimizeButtons.add(button);
        return button;
    }

    private TextView makeBarBtn(String text, String bgHex, String fgHex) {
        TextView tv = new TextView(this);
        tv.setText(text);
        tv.setTextColor(Color.parseColor(fgHex));
        tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f);
        tv.setTypeface(Typeface.DEFAULT_BOLD);
        tv.setGravity(Gravity.CENTER);
        tv.setBackground(roundedBg(Color.parseColor(bgHex), 7, 0, 0));
        tv.setPadding(dp(6), dp(3), dp(6), dp(3));
        return tv;
    }

    private LinearLayout.LayoutParams barBtnLp() {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT, dp(26)
        );
        lp.leftMargin = dp(4);
        return lp;
    }

    private GradientDrawable ovalBg(int color, int strokeColor, int strokePx) {
        GradientDrawable d = new GradientDrawable();
        d.setShape(GradientDrawable.OVAL);
        d.setColor(color);
        if (strokeColor != 0 && strokePx > 0) {
            d.setStroke(strokePx, strokeColor);
        }
        return d;
    }

    private void updateBubblePulse(boolean shouldPulse) {
        if (shouldPulse && isMinimized && bubbleCore != null) {
            if (bubblePulseAnimator == null) {
                bubblePulseAnimator = ObjectAnimator.ofFloat(bubbleCore, "alpha", 1.0f, 0.28f);
                bubblePulseAnimator.setDuration(680);
                bubblePulseAnimator.setRepeatMode(ValueAnimator.REVERSE);
                bubblePulseAnimator.setRepeatCount(ValueAnimator.INFINITE);
                bubblePulseAnimator.start();
            } else if (!bubblePulseAnimator.isRunning()) {
                bubblePulseAnimator.start();
            }
        } else {
            stopBubblePulse();
        }
    }

    private void stopBubblePulse() {
        if (bubblePulseAnimator != null) {
            try { bubblePulseAnimator.cancel(); } catch (Throwable ignored) {}
            bubblePulseAnimator = null;
        }
        if (bubbleCore != null) {
            bubbleCore.setAlpha(1.0f);
        }
    }

    @SuppressLint("ClickableViewAccessibility")
    private void initFloatingBubble() {
        int hitSize = dp(30);
        int haloSize = dp(14);
        int coreSize = dp(7);
        int ringPx = Math.max(1, dp(1));

        bubbleContainer = new FrameLayout(this);

        bubbleHalo = new View(this);
        bubbleHalo.setBackground(ovalBg(Color.parseColor("#660B101B"), Color.parseColor("#6664748B"), ringPx));
        bubbleHalo.setElevation(dp(2));
        FrameLayout.LayoutParams haloLp = new FrameLayout.LayoutParams(haloSize, haloSize, Gravity.CENTER);
        bubbleContainer.addView(bubbleHalo, haloLp);

        bubbleCore = new View(this);
        bubbleCore.setBackground(ovalBg(Color.parseColor("#94A3B8"), 0, 0));
        bubbleCore.setElevation(dp(3));
        FrameLayout.LayoutParams coreLp = new FrameLayout.LayoutParams(coreSize, coreSize, Gravity.CENTER);
        bubbleContainer.addView(bubbleCore, coreLp);

        bubbleParams = new WindowManager.LayoutParams(
            hitSize,
            hitSize,
            overlayWindowType(),
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
            PixelFormat.TRANSLUCENT
        );
        bubbleParams.gravity = Gravity.TOP | Gravity.START;
        bubbleParams.x = Math.max(0, screenW - hitSize);
        bubbleParams.y = (int) (screenH * 0.38f);

        bubbleContainer.setOnTouchListener(new View.OnTouchListener() {
            int initX, initY;
            float downX, downY;
            boolean moved;
            boolean longPressed;
            final Runnable longPressTask = () -> {
                if (!moved) {
                    longPressed = true;
                    startVoiceTalkWithPermission();
                }
            };

            @Override
            public boolean onTouch(View v, MotionEvent e) {
                switch (e.getAction()) {
                    case MotionEvent.ACTION_DOWN:
                        initX = bubbleParams.x;
                        initY = bubbleParams.y;
                        downX = e.getRawX();
                        downY = e.getRawY();
                        moved = false;
                        longPressed = false;
                        mainHandler.postDelayed(longPressTask, 420);
                        return true;
                    case MotionEvent.ACTION_MOVE:
                        float dx = e.getRawX() - downX;
                        float dy = e.getRawY() - downY;
                        if (Math.hypot(dx, dy) > dp(6)) {
                            moved = true;
                            mainHandler.removeCallbacks(longPressTask);
                        }
                        if (!longPressed) {
                            bubbleParams.x = Math.max(0, Math.min(screenW - hitSize, initX + (int) dx));
                            bubbleParams.y = Math.max(dp(36), Math.min(screenH - dp(96), initY + (int) dy));
                            windowManager.updateViewLayout(bubbleContainer, bubbleParams);
                        }
                        return true;
                    case MotionEvent.ACTION_UP:
                    case MotionEvent.ACTION_CANCEL:
                        mainHandler.removeCallbacks(longPressTask);
                        if (longPressed) {
                            return true;
                        }
                        if (!moved) {
                            restoreWindow();
                        } else {
                            // 自动吸附到较近的左/右屏幕边缘
                            int center = bubbleParams.x + hitSize / 2;
                            bubbleParams.x = (center < screenW / 2)
                                ? 0
                                : Math.max(0, screenW - hitSize);
                            windowManager.updateViewLayout(bubbleContainer, bubbleParams);
                        }
                        return true;
                }
                return false;
            }
        });

        bubbleContainer.setVisibility(View.GONE);
        windowManager.addView(bubbleContainer, bubbleParams);
    }

    private void setWindowFocusable(boolean focusable) {
        if (expandedContainer == null || expandedParams == null || isMinimized) return;
        if (isWindowFocusable == focusable) return;
        isWindowFocusable = focusable;
        if (focusable) {
            expandedParams.flags = WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED
                | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL
                | WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH;
        } else {
            expandedParams.flags = WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED
                | WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL
                | WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH;
        }
        try {
            windowManager.updateViewLayout(expandedContainer, expandedParams);
        } catch (Throwable ignored) {}
    }

    private boolean isImeCurrentlyOpen() {
        if (Build.VERSION.SDK_INT >= 30 && expandedContainer != null) {
            try {
                WindowInsets wi = expandedContainer.getRootWindowInsets();
                if (wi != null) {
                    boolean open = wi.isVisible(WindowInsets.Type.ime());
                    if (isImeOpen && !open) {
                        imeLastClosedAtMs = System.currentTimeMillis();
                    }
                    isImeOpen = open;
                    if (!open && effectiveImeBottomPx != 0) {
                        effectiveImeBottomPx = 0;
                        mainHandler.removeCallbacks(applyBoundsRunnable);
                        mainHandler.postDelayed(applyBoundsRunnable, 40L);
                    }
                    return open;
                }
            } catch (Throwable ignored) {}
        }
        return isImeOpen;
    }

    private void hideKeyboard() {
        try {
            InputMethodManager imm = (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
            if (imm != null && webView != null) {
                imm.hideSoftInputFromWindow(webView.getWindowToken(), 0);
            }
        } catch (Throwable ignored) {}
    }

    private void syncImeFromInsets(WindowInsets viewInsets) {
        if (Build.VERSION.SDK_INT < 30 || expandedContainer == null) return;
        refreshScreenSize();
        int viewImeBottom = viewInsets != null ? viewInsets.getInsets(WindowInsets.Type.ime()).bottom : 0;
        int stTop = viewInsets != null ? viewInsets.getInsets(WindowInsets.Type.statusBars()).top : 0;
        if (stTop <= 0) {
            try {
                WindowInsets wmInsets = windowManager.getCurrentWindowMetrics().getWindowInsets();
                stTop = wmInsets.getInsets(WindowInsets.Type.statusBars()).top;
            } catch (Throwable ignored) {}
        }
        if (stTop > 0) statusBarTopPx = stTop;

        // 仅以当前悬浮窗自身的实时 IME 可见性为准，绝不被 Service WindowMetrics 的陈旧值锁死
        boolean open = viewInsets != null && (viewInsets.isVisible(WindowInsets.Type.ime()) || viewImeBottom > 0);
        boolean wasOpen = isImeOpen;
        isImeOpen = open;
        if (open) {
            int wmImeBottom = 0;
            try {
                wmImeBottom = windowManager.getCurrentWindowMetrics().getWindowInsets()
                    .getInsets(WindowInsets.Type.ime()).bottom;
            } catch (Throwable ignored) {}
            if (wmImeBottom > 0) {
                effectiveImeBottomPx = wmImeBottom;
            } else if (viewImeBottom > 0) {
                int[] loc = new int[2];
                expandedContainer.getLocationOnScreen(loc);
                int realWinBottom = loc[1] + expandedContainer.getHeight();
                int fromScreenBottom = Math.max(viewImeBottom, screenH - (realWinBottom - viewImeBottom));
                effectiveImeBottomPx = Math.max(effectiveImeBottomPx, fromScreenBottom);
            } else if (effectiveImeBottomPx <= 0) {
                effectiveImeBottomPx = (int) (screenH * 0.42f);
            }
        } else {
            if (wasOpen) imeLastClosedAtMs = System.currentTimeMillis();
            effectiveImeBottomPx = 0;
        }
        mainHandler.removeCallbacks(applyBoundsRunnable);
        mainHandler.postDelayed(applyBoundsRunnable, 40L);
    }

    private void applyExpandedWindowBounds() {
        if (expandedContainer == null || expandedParams == null || isMinimized) return;
        int padH = dp(EDGE_PAD_H_DP);
        int padTop = dp(EDGE_PAD_TOP_DP);
        int padBottom = dp(EDGE_PAD_BOTTOM_DP);
        int cardW = Math.min((int) (screenW * 0.94f), dp(520));
        int cardH = screenW > screenH ? (int) (screenH * 0.80f) : Math.min((int) (screenH * 0.72f), dp(740));
        int normalW = Math.min(screenW, cardW + padH * 2);
        int normalH = cardH + padTop + padBottom;
        int baseY = savedWindowY >= 0 ? savedWindowY : Math.max(0, dp(20) - padTop);

        int targetY = baseY;
        int targetH = normalH;

        if (isImeOpen && effectiveImeBottomPx > 0) {
            // expandedParams.y 在无 FLAG_LAYOUT_IN_SCREEN 时以状态栏底部 (stTop) 为原点
            int stTop = statusBarTopPx > 0 ? statusBarTopPx : dp(36);
            int minParamsY = 0;
            // Transparent bottom apron sits in the gap above IME so the visible card clears IME cleanly.
            int availBottomScreen = screenH - effectiveImeBottomPx;
            int maxH = Math.max(dp(180) + padTop + padBottom, availBottomScreen - (stTop + minParamsY));
            targetH = Math.min(normalH, maxH);
            int maxParamsY = Math.max(minParamsY, availBottomScreen - stTop - targetH);
            targetY = Math.max(minParamsY, Math.min(baseY, maxParamsY));
        }

        int targetX = Math.max(0, Math.min(Math.max(0, screenW - normalW), expandedParams.x));
        boolean changed = Math.abs(expandedParams.width - normalW) > 4
            || Math.abs(expandedParams.height - targetH) > 4
            || Math.abs(expandedParams.y - targetY) > 4
            || Math.abs(expandedParams.x - targetX) > 4;
        if (!changed) return;

        expandedParams.width = normalW;
        expandedParams.height = targetH;
        expandedParams.x = targetX;
        expandedParams.y = targetY;
        try {
            windowManager.updateViewLayout(expandedContainer, expandedParams);
        } catch (Throwable ignored) {}
        if (isImeOpen && webView != null) {
            webView.postDelayed(() -> {
                if (webView != null && !isMinimized) {
                    webView.evaluateJavascript("window.scrollBottom && window.scrollBottom()", null);
                }
            }, 80);
        }
    }

    private boolean handleBackPressed() {
        if (isMinimized) return false;
        if (isImeCurrentlyOpen()) {
            hideKeyboard();
            return true;
        }
        if (activeActionMode != null) {
            try { activeActionMode.finish(); } catch (Throwable ignored) {}
            activeActionMode = null;
            return true;
        }
        long now = System.currentTimeMillis();
        if (now - lastBackMinimizeAtMs < 300L) return true;
        lastBackMinimizeAtMs = now;
        if (voiceController != null) voiceController.vibrateTick();
        minimizeWindow();
        return true;
    }

    public void minimizeWindow() {
        mainHandler.post(() -> {
            if (expandedContainer == null || bubbleContainer == null) return;
            if (activeActionMode != null) {
                try { activeActionMode.finish(); } catch (Throwable ignored) {}
                activeActionMode = null;
            }
            isMinimized = true;
            isImeOpen = false;
            isWebSelectionActive = false;
            effectiveImeBottomPx = 0;
            hideKeyboard();
            // 保持 WebView 挂载在 WindowManager 内（0x0 不可触控），SSE 后台持续保活，恢复瞬间 0ms 零重连
            expandedContainer.setVisibility(View.GONE);
            expandedParams.width = 0;
            expandedParams.height = 0;
            expandedParams.flags = WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED
                | WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                | WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE;
            isWindowFocusable = false;
            try { windowManager.updateViewLayout(expandedContainer, expandedParams); } catch (Throwable ignored) {}

            bubbleContainer.setVisibility(View.VISIBLE);
            try { windowManager.updateViewLayout(bubbleContainer, bubbleParams); } catch (Throwable ignored) {}

            if (webView != null) {
                webView.evaluateJavascript("window.__onWindowMinimized && window.__onWindowMinimized()", null);
            }
            refreshVisualBadges();
        });
    }

    public void restoreWindow() {
        mainHandler.post(() -> {
            if (expandedContainer == null || bubbleContainer == null) return;
            isMinimized = false;
            isImeOpen = false;
            effectiveImeBottomPx = 0;
            currentUnread = 0;
            seenFinishedAt = latestFinishedAt;
            bubbleContainer.setVisibility(View.GONE);

            refreshScreenSize();
            int padH = dp(EDGE_PAD_H_DP);
            int padTop = dp(EDGE_PAD_TOP_DP);
            int padBottom = dp(EDGE_PAD_BOTTOM_DP);
            int cardW = Math.min((int) (screenW * 0.94f), dp(520));
            int cardH = screenW > screenH ? (int) (screenH * 0.80f) : Math.min((int) (screenH * 0.72f), dp(740));
            int w = Math.min(screenW, cardW + padH * 2);
            int h = cardH + padTop + padBottom;
            expandedParams.width = w;
            expandedParams.height = h;
            expandedParams.x = Math.max(0, Math.min(Math.max(0, screenW - w), expandedParams.x));
            expandedParams.y = savedWindowY >= 0 ? savedWindowY : Math.max(0, dp(48) - padTop);
            expandedParams.flags = WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED
                | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL
                | WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH;
            isWindowFocusable = true;
            expandedContainer.setVisibility(View.VISIBLE);
            try { windowManager.updateViewLayout(expandedContainer, expandedParams); } catch (Throwable ignored) {}

            if (webView != null && webViewPageFinished && !webViewOnErrorPage) {
                webView.evaluateJavascript("window.__onWindowRestored && window.__onWindowRestored()", null);
            }
            refreshVisualBadges();
        });
    }

    private void applyContentFontSizeToWebView() {
        float px = AppConfig.getContentFontSize(this);
        mainHandler.post(() -> {
            if (webView == null) return;
            try {
                webView.evaluateJavascript(
                    "if(window.applyContentFontSize){window.applyContentFontSize(" + px + ");}",
                    null
                );
            } catch (Throwable ignored) {}
        });
    }

    private void applyNativeThemeChrome() {
        String theme = AppConfig.getUiTheme(this);
        String containerBg = "#0B101B";
        String barBg = "#162036";
        String footerBg = "#131B2E";
        String titleCol = "#F1F5F9";
        String subCol = "#93C5FD";
        String btnBg = "#1E293B";
        String btnFg = "#CBD5E1";
        String closeBg = "#7F1D1D";
        String closeFg = "#FCA5A5";
        int cornerDp = 16;

        if ("obsidian".equals(theme)) {
            containerBg = "#000000";
            barBg = "#09090B";
            footerBg = "#09090B";
            titleCol = "#FAFAFA";
            subCol = "#A1A1AA";
            btnBg = "#18181B";
            btnFg = "#E4E4E7";
            closeBg = "#450A0A";
            closeFg = "#FCA5A5";
            cornerDp = 12;
        } else if ("terminal".equals(theme)) {
            containerBg = "#09130E";
            barBg = "#0F1F17";
            footerBg = "#0F1F17";
            titleCol = "#DCFCE7";
            subCol = "#6EE7B7";
            btnBg = "#162C21";
            btnFg = "#A7F3D0";
            closeBg = "#450A0A";
            closeFg = "#FCA5A5";
            cornerDp = 10;
        } else if ("eyecare".equals(theme)) {
            containerBg = "#E6F2EA";
            barBg = "#D4E8D9";
            footerBg = "#D9ECDF";
            titleCol = "#132A1E";
            subCol = "#276749";
            btnBg = "#C1DFC9";
            btnFg = "#132A1E";
            closeBg = "#FEE2E2";
            closeFg = "#B91C1C";
            cornerDp = 16;
        } else if ("frosted".equals(theme)) {
            containerBg = "#F3F5F9";
            barBg = "#FFFFFF";
            footerBg = "#FFFFFF";
            titleCol = "#0F172A";
            subCol = "#2563EB";
            btnBg = "#E2E8F0";
            btnFg = "#1E293B";
            closeBg = "#FEE2E2";
            closeFg = "#DC2626";
            cornerDp = 16;
        }

        final String fContainerBg = containerBg;
        final String fBarBg = barBg;
        final String fFooterBg = footerBg;
        final String fTitleCol = titleCol;
        final String fSubCol = subCol;
        final String fBtnBg = btnBg;
        final String fBtnFg = btnFg;
        final String fCloseBg = closeBg;
        final String fCloseFg = closeFg;
        final int fCornerDp = cornerDp;

        Runnable apply = () -> {
            if (expandedCard != null) {
                expandedCard.setBackground(roundedBg(Color.parseColor(fContainerBg), fCornerDp, 0, 0));
            }
            if (titleBar != null) {
                titleBar.setBackgroundColor(Color.parseColor(fBarBg));
            }
            if (bottomBar != null) {
                bottomBar.setBackgroundColor(Color.parseColor(fFooterBg));
            }
            if (headerTitle != null) {
                headerTitle.setTextColor(Color.parseColor(fTitleCol));
            }
            if (headerSub != null) {
                headerSub.setTextColor(Color.parseColor(fSubCol));
            }
            if (btnReload != null) {
                btnReload.setBackground(roundedBg(Color.parseColor(fBtnBg), 7, 0, 0));
                btnReload.setTextColor(Color.parseColor(fBtnFg));
            }
            if (btnSettings != null) {
                btnSettings.setBackground(roundedBg(Color.parseColor(fBtnBg), 7, 0, 0));
                btnSettings.setTextColor(Color.parseColor(fBtnFg));
            }
            for (ImageButton btnMinimize : minimizeButtons) {
                int ink = Color.parseColor(fTitleCol);
                btnMinimize.setImageTintList(ColorStateList.valueOf((ink & 0x00FFFFFF) | 0xA6000000));
                btnMinimize.setBackground(new RippleDrawable(
                    ColorStateList.valueOf((ink & 0x00FFFFFF) | 0x26000000),
                    null, roundedBg(Color.WHITE, 7, 0, 0)));
            }
            if (btnClose != null) {
                btnClose.setBackground(roundedBg(Color.parseColor(fCloseBg), 7, 0, 0));
                btnClose.setTextColor(Color.parseColor(fCloseFg));
            }
            refreshVoiceButtons();
        };
        if (Looper.myLooper() == Looper.getMainLooper()) {
            apply.run();
        } else {
            mainHandler.post(apply);
        }
    }

    private void applyThemeToWebViewOnly() {
        String theme = AppConfig.getUiTheme(this);
        mainHandler.post(() -> {
            if (webView == null) return;
            try {
                webView.evaluateJavascript(
                    "if(window.applyConsoleTheme){window.applyConsoleTheme('" + theme + "', false);}",
                    null
                );
            } catch (Throwable ignored) {}
        });
    }

    private void applyThemeToWindowAndWebView() {
        applyNativeThemeChrome();
        applyThemeToWebViewOnly();
    }

    private void openSettingsActivity() {
        minimizeWindow();
        Intent i = new Intent(this, MainActivity.class);
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        i.putExtra(MainActivity.EXTRA_OPEN_SETTINGS, true);
        startActivity(i);
    }

    private void refreshVisualBadges() {
        int headerDotColor = Color.parseColor("#10B981");
        int bubbleCoreColor = Color.parseColor("#94A3B8");
        int bubbleRingColor = Color.parseColor("#6664748B");
        int bubbleHaloFill = Color.parseColor("#660B101B");
        boolean shouldPulse = false;
        String statusLabel = "AI 待机";
        String titleSuffix = "待机";

        boolean isRunning = "running".equals(currentStatus);
        boolean isPaused = "paused".equals(currentStatus);
        boolean hasCompletedUnread = isMinimized && (
            currentUnread > 0 || (!latestFinishedAt.isEmpty() && !latestFinishedAt.equals(seenFinishedAt))
        );

        boolean isVoiceRecording = (voiceState == VoiceController.State.RECORDING);
        boolean isVoiceSpeaking = (voiceState == VoiceController.State.SPEAKING);
        boolean isVoiceBusy = (voiceState == VoiceController.State.PROCESSING || isVoiceSpeaking);
        boolean isWakeStandby = (voiceController != null && voiceController.isWakeEnabled());
        String wakeShort = AppConfig.getWakeShortName(this);

        if (isVoiceRecording) {
            headerDotColor = Color.parseColor("#22D3EE");
            bubbleCoreColor = Color.parseColor("#22D3EE");
            bubbleRingColor = Color.parseColor("#9967E8F9");
            bubbleHaloFill = Color.parseColor("#88083344");
            shouldPulse = true;
            statusLabel = wakeShort + "正在听";
            titleSuffix = "正在听你说";
        } else if (isVoiceSpeaking) {
            headerDotColor = Color.parseColor("#EF4444");
            bubbleCoreColor = Color.parseColor("#EF4444");
            bubbleRingColor = Color.parseColor("#99FCA5A5");
            bubbleHaloFill = Color.parseColor("#887F1D1D");
            shouldPulse = true;
            statusLabel = voiceHint.isEmpty() ? (wakeShort + "播报中") : voiceHint;
            titleSuffix = statusLabel;
        } else if (isVoiceBusy) {
            headerDotColor = Color.parseColor("#38BDF8");
            bubbleCoreColor = Color.parseColor("#38BDF8");
            bubbleRingColor = Color.parseColor("#997DD3FC");
            bubbleHaloFill = Color.parseColor("#800C4A6E");
            shouldPulse = true;
            statusLabel = voiceHint.isEmpty() ? (wakeShort + "处理中") : voiceHint;
            titleSuffix = statusLabel;
        } else if (currentBlackScreen) {
            headerDotColor = Color.parseColor("#A78BFA");
            bubbleCoreColor = Color.parseColor("#A78BFA");
            bubbleRingColor = Color.parseColor("#997C3AED");
            shouldPulse = isRunning;
            statusLabel = "AI 黑屏中";
            titleSuffix = "黑屏运行中";
        } else if (isRunning) {
            headerDotColor = Color.parseColor("#60A5FA");
            bubbleCoreColor = Color.parseColor("#3B82F6");
            bubbleRingColor = Color.parseColor("#9960A5FA");
            bubbleHaloFill = Color.parseColor("#800F172A");
            shouldPulse = true;
            statusLabel = "AI 运行中";
            titleSuffix = currentShortLabel.isEmpty() ? "运行中" : currentShortLabel;
        } else if (isPaused) {
            headerDotColor = Color.parseColor("#FBBF24");
            bubbleCoreColor = Color.parseColor("#FBBF24");
            bubbleRingColor = Color.parseColor("#99D97706");
            statusLabel = "AI 已暂停";
            titleSuffix = "已暂停";
        } else if (!currentPhoneConnected) {
            headerDotColor = Color.parseColor("#F87171");
            bubbleCoreColor = Color.parseColor("#EF4444");
            bubbleRingColor = Color.parseColor("#99FCA5A5");
            statusLabel = "手机未连接";
            titleSuffix = "未连接";
        } else if (hasCompletedUnread) {
            headerDotColor = Color.parseColor("#34D399");
            bubbleCoreColor = Color.parseColor("#10B981");
            bubbleRingColor = Color.parseColor("#996EE7B7");
            bubbleHaloFill = Color.parseColor("#80064E3B");
            statusLabel = "AI 已完成";
            titleSuffix = "已完成";
        } else if (isWakeStandby) {
            bubbleRingColor = Color.parseColor("#9906B6D4");
            statusLabel = wakeShort + "待命中";
        }

        String quotaSuffix = currentQuotaShort.isEmpty() ? "" : (" · " + currentQuotaShort);
        String titleText = (currentPhoneConnected ? "已连接" : "未连接") + quotaSuffix;
        if (isVoiceRecording) {
            titleText = "正在听你说…";
        } else if (isVoiceSpeaking) {
            titleText = voiceHint.isEmpty() ? (wakeShort + "播报中…") : voiceHint;
        } else if (isVoiceBusy) {
            titleText = voiceHint.isEmpty() ? (wakeShort + "回复中…") : voiceHint;
        } else if (currentBlackScreen) {
            titleText = "黑屏中" + quotaSuffix;
        } else if (isRunning) {
            titleText = "运行中" + quotaSuffix;
        } else if (isPaused) {
            titleText = "已暂停" + quotaSuffix;
        }

        if (headerDot != null) headerDot.setTextColor(headerDotColor);
        if (headerTitle != null) {
            headerTitle.setText(titleText);
        }
        if (headerSub != null) {
            if (!currentQuotaReset.isEmpty()) {
                headerSub.setText(currentQuotaReset);
                headerSub.setVisibility(View.VISIBLE);
            } else {
                headerSub.setVisibility(View.GONE);
            }
        }
        if (bubbleHalo != null) {
            bubbleHalo.setBackground(ovalBg(bubbleHaloFill, bubbleRingColor, Math.max(1, dp(1))));
        }
        if (bubbleCore != null) {
            bubbleCore.setBackground(ovalBg(bubbleCoreColor, 0, 0));
        }
        updateBubblePulse(shouldPulse);

        String notifText = isVoiceSpeaking
            ? (statusLabel + " · 点开窗口或通知栏停止播报")
            : (isMinimized
                ? (statusLabel + " · 点击圆点恢复窗口")
                : (titleSuffix + " · 窗口已展开"));
        if (!notifText.equals(lastNotifText) || isVoiceSpeaking != lastNotifSpeaking) {
            lastNotifText = notifText;
            lastNotifSpeaking = isVoiceSpeaking;
            updateNotification(notifText);
        }
    }

    private void registerUsbReconnectReceiver() {
        try {
            usbReconnectReceiver = new BroadcastReceiver() {
                @Override
                public void onReceive(Context context, Intent intent) {
                    // 插上 USB 线后延迟 2s 和 5s 主动触发恢复检查
                    Runnable kick = () -> {
                        if (webView == null) return;
                        if (webViewOnErrorPage) {
                            activeBaseUrl = AppConfig.getServerUrl(FloatingWindowService.this);
                            webView.loadUrl(buildEffectiveConsoleUrl());
                        } else {
                            webView.evaluateJavascript("window.__autoReconnectNow && window.__autoReconnectNow()", null);
                        }
                    };
                    mainHandler.postDelayed(kick, 2000);
                    mainHandler.postDelayed(kick, 5000);
                }
            };
            IntentFilter filter = new IntentFilter();
            filter.addAction(Intent.ACTION_POWER_CONNECTED);
            filter.addAction("android.hardware.usb.action.USB_STATE");
            if (Build.VERSION.SDK_INT >= 33) {
                registerReceiver(usbReconnectReceiver, filter, Context.RECEIVER_EXPORTED);
            } else {
                registerReceiver(usbReconnectReceiver, filter);
            }
        } catch (Throwable ignored) {}
    }

    private String fetchStateJson(String baseUrl, String tok) throws Exception {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(baseUrl + "/api/console/state?messages=0");
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(2000);
            conn.setReadTimeout(3800);
            if (tok != null && !tok.isEmpty()) {
                conn.setRequestProperty("X-Console-Token", tok);
            }
            if (conn.getResponseCode() != 200) throw new RuntimeException("http_" + conn.getResponseCode());
            StringBuilder sb = new StringBuilder();
            try (BufferedReader br = new BufferedReader(
                new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8)
            )) {
                String line;
                while ((line = br.readLine()) != null) sb.append(line);
            }
            return sb.toString();
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private void startNativeStatusPoller() {
        if (statusPoller != null) return;
        statusPoller = Executors.newSingleThreadScheduledExecutor();
        statusPoller.scheduleWithFixedDelay(() -> {
            // 首次尚未同步基线、最小化、息屏、任务运行中、等待语音播报、或展开但断线/错误页时探测
            boolean needPoll = !voiceReplyBaselineReady
                || !startChimeBaselineReady
                || !doneChimeBaselineReady
                || isMinimized
                || !isScreenInteractive()
                || "running".equals(currentStatus)
                || pendingVoiceReply
                || webViewOnErrorPage
                || !currentPhoneConnected
                || !serverReachable;
            if (!needPoll) return;
            try {
                String primary = AppConfig.getServerUrl(FloatingWindowService.this);
                String fallback = getFallbackBaseUrl(primary);
                String extraFallback = getExtraFallbackBaseUrl(primary);
                String tok = AppConfig.getToken(FloatingWindowService.this);
                // 粘性探测：优先沿用当前正在工作的通道，依次尝试主、备及 USB 反向隧道
                String currentBase = (activeBaseUrl != null && !activeBaseUrl.isEmpty()) ? activeBaseUrl : primary;
                java.util.ArrayList<String> candidates = new java.util.ArrayList<>(3);
                candidates.add(currentBase);
                if (!primary.isEmpty() && !candidates.contains(primary)) candidates.add(primary);
                if (!fallback.isEmpty() && !candidates.contains(fallback)) candidates.add(fallback);
                if (!extraFallback.isEmpty() && !candidates.contains(extraFallback)) candidates.add(extraFallback);

                String chosenBase = currentBase;
                JSONObject json = null;
                Throwable lastErr = null;
                for (String candBase : candidates) {
                    try {
                        JSONObject cand = new JSONObject(fetchStateJson(candBase, tok));
                        if (isBridgeIdentityMismatch(cand)) {
                            throw new RuntimeException("bridge_identity_mismatch");
                        }
                        json = cand;
                        chosenBase = candBase;
                        break;
                    } catch (Throwable err) {
                        lastErr = err;
                    }
                }
                if (json == null) {
                    throw (lastErr instanceof Exception) ? (Exception) lastErr : new RuntimeException("all_bases_unreachable");
                }
                String st = json.optString("status", "idle");
                String startAt = json.optString("lastStartedAt", "");
                String finAt = json.optString("lastFinishedAt", "");
                JSONObject activeTask = json.optJSONObject("activeTask");
                if (startAt.isEmpty() && activeTask != null) {
                    startAt = activeTask.optString("startedAt", "");
                }
                String step = activeTask != null ? activeTask.optString("currentStep", "") : "";
                JSONObject bs = json.optJSONObject("blackScreen");
                boolean bsActive = bs != null && bs.optBoolean("active", false);
                JSONObject vr = json.optJSONObject("lastVoiceReply");
                final String vrId = vr != null ? vr.optString("id", "") : "";
                final String vrAudio = vr != null ? vr.optString("audioUrl", "") : "";
                final String vrText = vr != null ? vr.optString("spokenText", "") : "";
                final boolean vrFollow = vr != null && vr.optBoolean("expectFollowUp", false);
                final long vrCreatedAtMs = vr != null ? vr.optLong("createdAtMs", 0L) : 0L;
                final String targetBase = chosenBase;
                JSONObject bridgeObj = json.optJSONObject("bridge");
                final String remoteWakeWord = bridgeObj != null ? bridgeObj.optString("wakeWord", "").trim() : "";

                final String resolvedStartAt = startAt;
                mainHandler.post(() -> {
                    if (!remoteWakeWord.isEmpty() && AppConfig.setDetectedWakeWord(FloatingWindowService.this, remoteWakeWord)) {
                        refreshVoiceButtons();
                        if (voiceController != null) {
                            voiceController.reloadWakeWordIfChanged();
                        }
                    }
                    if (!startChimeBaselineReady) {
                        syncTaskStartedBaseline(resolvedStartAt);
                    } else if (!resolvedStartAt.isEmpty()) {
                        handleTaskStarted(resolvedStartAt, true);
                    } else if (("idle".equals(lastPolledStatus) || "paused".equals(lastPolledStatus)) && "running".equals(st)) {
                        handleTaskStarted("poll_" + (System.currentTimeMillis() / 4000L), true);
                    }
                    lastPolledStatus = st;
                    if (!doneChimeBaselineReady) {
                        syncTaskFinishedBaseline(finAt);
                    } else if (!finAt.isEmpty()) {
                        handleTaskFinished(finAt, true);
                    }
                    if (!voiceReplyBaselineReady) {
                        voiceReplyBaselineReady = true;
                        if (!vrId.isEmpty()) {
                            boolean isFresh = vrCreatedAtMs > 0L && Math.abs(System.currentTimeMillis() - vrCreatedAtMs) <= 15_000L;
                            if (!pendingVoiceReply || !isFresh) {
                                lastSpokenReplyId = vrId;
                                AppConfig.markSpokenReplyId(FloatingWindowService.this, vrId);
                            } else {
                                handleIncomingVoiceReply(vrId, vrAudio, vrText, vrFollow, vrCreatedAtMs);
                            }
                        }
                    } else if (!vrId.isEmpty() && !vrId.equals(lastSpokenReplyId) && !AppConfig.hasSpokenReplyId(FloatingWindowService.this, vrId)) {
                        handleIncomingVoiceReply(vrId, vrAudio, vrText, vrFollow, vrCreatedAtMs);
                    }
                    boolean wasServerDown = !serverReachable || webViewOnErrorPage;
                    boolean baseChanged = !targetBase.equals(activeBaseUrl);
                    serverReachable = true;
                    if (!baseChanged) {
                        baseSwitchPendingCount = 0;
                        baseSwitchPendingUrl = "";
                    }
                    if (webViewOnErrorPage && webView != null) {
                        webViewOnErrorPage = false;
                        activeBaseUrl = targetBase;
                        baseSwitchPendingCount = 0;
                        baseSwitchPendingUrl = "";
                        currentPhoneConnected = true;
                        webView.loadUrl(buildConsoleUrlFor(targetBase));
                    } else if (baseChanged && webView != null && (isMinimized || wasServerDown || !currentPhoneConnected)) {
                        // 连续 2 次探测确认当前通道不可用且备用通道可用时再切源重载，防单次抖动误刷屏
                        if (targetBase.equals(baseSwitchPendingUrl)) {
                            baseSwitchPendingCount++;
                        } else {
                            baseSwitchPendingUrl = targetBase;
                            baseSwitchPendingCount = 1;
                        }
                        if (baseSwitchPendingCount >= 2 || wasServerDown) {
                            activeBaseUrl = targetBase;
                            baseSwitchPendingCount = 0;
                            baseSwitchPendingUrl = "";
                            currentPhoneConnected = true;
                            webView.loadUrl(buildConsoleUrlFor(targetBase));
                        }
                    } else if (wasServerDown && webView != null && !isMinimized) {
                        currentPhoneConnected = true;
                        webView.evaluateJavascript("window.__autoReconnectNow && window.__autoReconnectNow()", null);
                    }
                    if (!isMinimized) {
                        if (!finAt.isEmpty()) {
                            latestFinishedAt = finAt;
                            seenFinishedAt = finAt;
                        }
                        if (wasServerDown || baseChanged) refreshVisualBadges();
                        return;
                    }
                    boolean wasDisconnected = !currentPhoneConnected || wasServerDown;
                    currentPhoneConnected = true;
                    boolean justFinished = ("running".equals(currentStatus) && "idle".equals(st))
                        || (!finAt.isEmpty() && !finAt.equals(latestFinishedAt) && !finAt.equals(seenFinishedAt));
                    boolean changed = wasDisconnected
                        || !st.equals(currentStatus)
                        || bsActive != currentBlackScreen
                        || !step.equals(currentShortLabel)
                        || !finAt.equals(latestFinishedAt)
                        || justFinished;
                    if (!finAt.isEmpty()) {
                        if (seenFinishedAt.isEmpty() && !"running".equals(currentStatus) && latestFinishedAt.isEmpty()) {
                            // 首次最小化初始化基线，不把历史旧消息误报成刚完成
                            seenFinishedAt = finAt;
                        }
                        latestFinishedAt = finAt;
                    }
                    if (justFinished) {
                        currentUnread = Math.max(1, currentUnread);
                    }
                    currentStatus = st;
                    currentShortLabel = step;
                    currentBlackScreen = bsActive;
                    if (changed) {
                        refreshVisualBadges();
                    }
                });
            } catch (Throwable ignored) {
                mainHandler.post(() -> {
                    boolean changed = serverReachable || currentPhoneConnected;
                    serverReachable = false;
                    currentPhoneConnected = false;
                    if (changed) {
                        refreshVisualBadges();
                    }
                });
            }
        }, 1200, 1500, TimeUnit.MILLISECONDS);
    }

    private class FloatJsBridge {
        @JavascriptInterface
        public void minimize() {
            minimizeWindow();
        }

        @JavascriptInterface
        public void restore() {
            restoreWindow();
        }

        @JavascriptInterface
        public void openSettings() {
            mainHandler.post(FloatingWindowService.this::openSettingsActivity);
        }

        @JavascriptInterface
        public float getContentFontSize() {
            return AppConfig.getContentFontSize(FloatingWindowService.this);
        }

        @JavascriptInterface
        public float setContentFontSize(float sizePx) {
            AppConfig.setContentFontSize(FloatingWindowService.this, sizePx);
            return AppConfig.getContentFontSize(FloatingWindowService.this);
        }

        @JavascriptInterface
        public String getUiTheme() {
            return AppConfig.getUiTheme(FloatingWindowService.this);
        }

        @JavascriptInterface
        public String setUiTheme(String themeId) {
            String saved = AppConfig.setUiTheme(FloatingWindowService.this, themeId);
            mainHandler.post(FloatingWindowService.this::applyNativeThemeChrome);
            return saved;
        }

        @JavascriptInterface
        public void updateStatus(String status, String shortLabel, int unreadCount, boolean blackScreen) {
            mainHandler.post(() -> {
                currentStatus = status == null ? "idle" : status;
                currentShortLabel = shortLabel == null ? "" : shortLabel;
                currentUnread = unreadCount;
                currentBlackScreen = blackScreen;
                refreshVisualBadges();
            });
        }

        @JavascriptInterface
        public void updatePhoneStatus(boolean connected) {
            mainHandler.post(() -> {
                if (currentPhoneConnected != connected) {
                    currentPhoneConnected = connected;
                    refreshVisualBadges();
                }
            });
        }

        @JavascriptInterface
        public void updateQuota(String quotaShort, int minPct) {
            updateQuotaV2(quotaShort, "", minPct);
        }

        @JavascriptInterface
        public void updateQuotaV2(String quotaShort, String resetShort, int minPct) {
            mainHandler.post(() -> {
                String clean = quotaShort == null ? "" : quotaShort.replace(" · ", " ").trim();
                String cleanReset = resetShort == null ? "" : resetShort.trim();
                if (!clean.equals(currentQuotaShort) || !cleanReset.equals(currentQuotaReset)) {
                    currentQuotaShort = clean;
                    currentQuotaReset = cleanReset;
                    refreshVisualBadges();
                }
            });
        }

        @JavascriptInterface
        public void pickImageFromGallery() {
            mainHandler.post(() -> launchImagePicker(ImagePickerActivity.MODE_GALLERY));
        }

        @JavascriptInterface
        public void capturePhoto() {
            mainHandler.post(() -> launchImagePicker(ImagePickerActivity.MODE_CAMERA));
        }

        @JavascriptInterface
        public void startTailscale() {
            mainHandler.post(() -> {
                Intent i = new Intent(FloatingWindowService.this, TailscaleLauncherActivity.class);
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(i);
                mainHandler.postDelayed(() -> {
                    if (webView != null && webViewOnErrorPage) {
                        activeBaseUrl = AppConfig.getServerUrl(FloatingWindowService.this);
                        webView.loadUrl(buildEffectiveConsoleUrl());
                    }
                }, 9000);
            });
        }

        @JavascriptInterface
        public void syncStartedBaseline(String startedAt) {
            mainHandler.post(() -> {
                if (!startChimeBaselineReady) {
                    syncTaskStartedBaseline(startedAt);
                }
            });
        }

        @JavascriptInterface
        public void onTaskStarted(String startedAt) {
            mainHandler.post(() -> {
                startChimeBaselineReady = true;
                handleTaskStarted(startedAt, true);
            });
        }

        @JavascriptInterface
        public void syncFinishedBaseline(String finishedAt) {
            mainHandler.post(() -> {
                if (!doneChimeBaselineReady) {
                    syncTaskFinishedBaseline(finishedAt);
                }
            });
        }

        @JavascriptInterface
        public void onTaskFinished(String finishedAt) {
            mainHandler.post(() -> {
                doneChimeBaselineReady = true;
                handleTaskFinished(finishedAt, true);
            });
        }

        @JavascriptInterface
        public void onVoiceReply(String replyId, String audioUrl, String spokenText, boolean expectFollowUp) {
            onVoiceReplyV2(replyId, audioUrl, spokenText, expectFollowUp, 0L);
        }

        @JavascriptInterface
        public void onVoiceReplyV2(String replyId, String audioUrl, String spokenText, boolean expectFollowUp, long createdAtMs) {
            mainHandler.post(() -> {
                voiceReplyBaselineReady = true;
                handleIncomingVoiceReply(replyId, audioUrl, spokenText, expectFollowUp, createdAtMs);
            });
        }

        @JavascriptInterface
        public void speakMessage(String replyId, String audioUrl, String spokenText) {
            mainHandler.post(() -> {
                if (voiceController == null) return;
                voiceController.speakRemoteReply(audioUrl, spokenText, false);
            });
        }

        @JavascriptInterface
        public boolean isSpeaking() {
            return voiceController != null && voiceController.isSpeakingActive();
        }

        @JavascriptInterface
        public void stopSpeaking() {
            stopVoiceSpeaking(false);
        }

        @JavascriptInterface
        public void onInputFocus() {
            Runnable probe = () -> {
                if (Build.VERSION.SDK_INT >= 30 && expandedContainer != null && !isMinimized) {
                    syncImeFromInsets(expandedContainer.getRootWindowInsets());
                }
            };
            mainHandler.postDelayed(probe, 220);
            mainHandler.postDelayed(probe, 520);
        }

        @JavascriptInterface
        public void setActiveSession(String sessionId) {
            if (sessionId != null && !sessionId.trim().isEmpty()) {
                activeSessionId = sessionId.trim();
            }
        }

        @JavascriptInterface
        public void saveConsoleCache(String json) {
            if (json == null || json.length() > 131072) return;
            cachedConsoleSnapshotJson = json;
        }

        @JavascriptInterface
        public String loadConsoleCache() {
            return cachedConsoleSnapshotJson == null ? "" : cachedConsoleSnapshotJson;
        }

        @JavascriptInterface
        public void showKeyboard() {
            mainHandler.post(() -> {
                if (webView == null || isMinimized) return;
                setWindowFocusable(true);
                webView.requestFocus();
                try {
                    InputMethodManager imm = (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
                    if (imm != null) {
                        imm.showSoftInput(webView, InputMethodManager.SHOW_IMPLICIT);
                    }
                } catch (Throwable ignored) {}
                onInputFocus();
            });
        }

        @JavascriptInterface
        public void startHoldVoice(String sessionId) {
            if (sessionId != null && !sessionId.trim().isEmpty()) {
                activeSessionId = sessionId.trim();
            }
            mainHandler.post(() -> {
                if (voiceController == null) return;
                if (!voiceController.hasMicPermission()) {
                    if (webView != null && !webViewOnErrorPage) {
                        webView.evaluateJavascript(
                            "window.__onHoldVoiceState && window.__onHoldVoiceState(\"permission\", \"请先授予麦克风权限\")",
                            null
                        );
                    }
                    requestMicPermissionAndRun(VoicePermissionActivity.MODE_HOLD);
                    return;
                }
                startAsForeground("正在按住语音输入…", true);
                voiceController.startHoldToTalk(activeSessionId);
            });
        }

        @JavascriptInterface
        public void stopHoldVoice(boolean cancel) {
            if (voiceController != null) {
                voiceController.finishHoldToTalk(cancel);
            }
        }

        @JavascriptInterface
        public void vibrateTick() {
            if (voiceController != null) {
                voiceController.vibrateTick();
            }
        }

        @JavascriptInterface
        public boolean copyToClipboard(String text) {
            if (text == null) return false;
            try {
                ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                if (cm == null) return false;
                cm.setPrimaryClip(ClipData.newPlainText("AI回复", text));
                return true;
            } catch (Throwable ignored) {
                return false;
            }
        }

        @JavascriptInterface
        public void setSelectionActive(boolean active) {
            isWebSelectionActive = active;
            if (!active) {
                selectionLastEndedAtMs = System.currentTimeMillis();
            }
        }

        @JavascriptInterface
        public void cancelVoice() {
            if (voiceController != null) {
                voiceController.cancelActiveVoice();
            }
        }

        @JavascriptInterface
        public void saveImage(String reqId, String src, String suggestedName) {
            saveImageToGalleryAsync(reqId, src, suggestedName);
        }
    }

    private static final class DownloadedImage {
        final byte[] bytes;
        final String contentType;
        DownloadedImage(byte[] bytes, String contentType) {
            this.bytes = bytes;
            this.contentType = contentType == null ? "" : contentType;
        }
    }

    private void notifyImageSaved(String reqId, boolean ok, String message) {
        mainHandler.post(() -> {
            if (ok && voiceController != null) {
                voiceController.vibrateTick();
            }
            Toast.makeText(
                FloatingWindowService.this,
                ok ? "已保存到相册 · AI控制窗" : ("保存图片失败：" + (message == null ? "未知错误" : message)),
                Toast.LENGTH_SHORT
            ).show();
            if (webView != null && !webViewOnErrorPage) {
                String js = "window.__onImageSaved && window.__onImageSaved("
                    + JSONObject.quote(reqId == null ? "" : reqId) + ", "
                    + (ok ? "true" : "false") + ", "
                    + JSONObject.quote(message == null ? "" : message) + ")";
                webView.evaluateJavascript(js, null);
            }
        });
    }

    private static String detectImageMime(byte[] bytes, String hintType, String suggestedName) {
        if (bytes != null && bytes.length >= 12) {
            if ((bytes[0] & 0xFF) == 0x89 && bytes[1] == 0x50 && bytes[2] == 0x4E && bytes[3] == 0x47) {
                return "image/png";
            }
            if ((bytes[0] & 0xFF) == 0xFF && (bytes[1] & 0xFF) == 0xD8 && (bytes[2] & 0xFF) == 0xFF) {
                return "image/jpeg";
            }
            if (bytes[0] == 'G' && bytes[1] == 'I' && bytes[2] == 'F' && bytes[3] == '8') {
                return "image/gif";
            }
            if (bytes[0] == 'R' && bytes[1] == 'I' && bytes[2] == 'F' && bytes[3] == 'F'
                && bytes[8] == 'W' && bytes[9] == 'E' && bytes[10] == 'B' && bytes[11] == 'P') {
                return "image/webp";
            }
        }
        String ct = hintType == null ? "" : hintType.toLowerCase(Locale.US);
        if (ct.contains("png")) return "image/png";
        if (ct.contains("webp")) return "image/webp";
        if (ct.contains("gif")) return "image/gif";
        if (ct.contains("jpeg") || ct.contains("jpg")) return "image/jpeg";
        String sn = suggestedName == null ? "" : suggestedName.toLowerCase(Locale.US);
        if (sn.endsWith(".png")) return "image/png";
        if (sn.endsWith(".webp")) return "image/webp";
        if (sn.endsWith(".gif")) return "image/gif";
        return "image/jpeg";
    }

    private static String extForImageMime(String mime) {
        if ("image/png".equals(mime)) return "png";
        if ("image/webp".equals(mime)) return "webp";
        if ("image/gif".equals(mime)) return "gif";
        return "jpg";
    }

    private DownloadedImage fetchImageBytesHttp(String fullUrl, String tok) {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(fullUrl);
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(5000);
            conn.setReadTimeout(20000);
            conn.setInstanceFollowRedirects(true);
            if (tok != null && !tok.isEmpty()) {
                String primary = AppConfig.getServerUrl(this);
                String fallback = getFallbackBaseUrl(primary);
                String eff = getEffectiveBaseUrl();
                if ((primary != null && !primary.isEmpty() && fullUrl.startsWith(primary))
                    || (fallback != null && !fallback.isEmpty() && fullUrl.startsWith(fallback))
                    || (eff != null && !eff.isEmpty() && fullUrl.startsWith(eff))) {
                    conn.setRequestProperty("X-Console-Token", tok);
                }
            }
            int code = conn.getResponseCode();
            if (code != 200) return null;
            String ct = conn.getContentType();
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int total = 0;
            try (InputStream is = conn.getInputStream()) {
                int r;
                while ((r = is.read(buf)) != -1) {
                    total += r;
                    if (total > 25 * 1024 * 1024) return null;
                    out.write(buf, 0, r);
                }
            }
            byte[] bytes = out.toByteArray();
            return bytes.length > 0 ? new DownloadedImage(bytes, ct) : null;
        } catch (Throwable ignored) {
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private void saveImageToGalleryAsync(String reqId, String rawSrc, String suggestedName) {
        imageSaveExecutor.execute(() -> {
            try {
                String src = rawSrc == null ? "" : rawSrc.trim();
                if (src.isEmpty()) {
                    notifyImageSaved(reqId, false, "图片地址为空");
                    return;
                }
                byte[] bytes;
                String hintMime = "";
                if (src.startsWith("data:")) {
                    int comma = src.indexOf(',');
                    if (comma <= 0) {
                        notifyImageSaved(reqId, false, "图片数据格式无效");
                        return;
                    }
                    String meta = src.substring(5, comma);
                    int semi = meta.indexOf(';');
                    hintMime = semi > 0 ? meta.substring(0, semi) : meta;
                    String b64 = src.substring(comma + 1).replaceAll("\\s+", "");
                    bytes = Base64.decode(b64, Base64.DEFAULT);
                } else {
                    String effBase = getEffectiveBaseUrl();
                    String primary = AppConfig.getServerUrl(this);
                    String fallback = getFallbackBaseUrl(primary);
                    String tok = AppConfig.getToken(this);
                    String targetUrl = src.startsWith("/") ? (effBase + src) : src;
                    DownloadedImage img = fetchImageBytesHttp(targetUrl, tok);
                    if (img == null && fallback != null && !fallback.isEmpty()) {
                        String altUrl = "";
                        if (src.startsWith("/")) {
                            String altBase = effBase.equals(primary) ? fallback : primary;
                            altUrl = altBase + src;
                        } else if (primary != null && !primary.isEmpty() && targetUrl.startsWith(primary)) {
                            altUrl = fallback + targetUrl.substring(primary.length());
                        } else if (targetUrl.startsWith(fallback) && primary != null && !primary.isEmpty()) {
                            altUrl = primary + targetUrl.substring(fallback.length());
                        }
                        if (!altUrl.isEmpty() && !altUrl.equals(targetUrl)) {
                            img = fetchImageBytesHttp(altUrl, tok);
                        }
                    }
                    if (img == null || img.bytes == null || img.bytes.length == 0) {
                        notifyImageSaved(reqId, false, "下载图片失败");
                        return;
                    }
                    bytes = img.bytes;
                    hintMime = img.contentType;
                }

                if (bytes == null || bytes.length == 0) {
                    notifyImageSaved(reqId, false, "图片内容为空");
                    return;
                }

                String mime = detectImageMime(bytes, hintMime, suggestedName);
                String ext = extForImageMime(mime);
                String ts = new SimpleDateFormat("yyyyMMdd_HHmmss_SSS", Locale.US).format(new Date());
                String fileName = "AI_" + ts + "." + ext;

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ContentResolver resolver = getContentResolver();
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Images.Media.DISPLAY_NAME, fileName);
                    values.put(MediaStore.Images.Media.MIME_TYPE, mime);
                    values.put(MediaStore.Images.Media.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/AI控制窗");
                    values.put(MediaStore.Images.Media.IS_PENDING, 1);
                    Uri uri = resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values);
                    if (uri == null) {
                        notifyImageSaved(reqId, false, "无法创建相册文件");
                        return;
                    }
                    try {
                        try (OutputStream os = resolver.openOutputStream(uri)) {
                            if (os == null) throw new IllegalStateException("openOutputStream null");
                            os.write(bytes);
                            os.flush();
                        }
                        ContentValues done = new ContentValues();
                        done.put(MediaStore.Images.Media.IS_PENDING, 0);
                        resolver.update(uri, done, null, null);
                    } catch (Throwable writeErr) {
                        try { resolver.delete(uri, null, null); } catch (Throwable ignored) {}
                        throw writeErr;
                    }
                } else {
                    File dir = new File(
                        Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_PICTURES),
                        "AI控制窗"
                    );
                    if (!dir.exists()) dir.mkdirs();
                    File outFile = new File(dir, fileName);
                    try (FileOutputStream fos = new FileOutputStream(outFile)) {
                        fos.write(bytes);
                        fos.flush();
                    }
                    MediaScannerConnection.scanFile(
                        FloatingWindowService.this,
                        new String[] { outFile.getAbsolutePath() },
                        new String[] { mime },
                        null
                    );
                }

                notifyImageSaved(reqId, true, "已保存到相册");
            } catch (Throwable err) {
                notifyImageSaved(reqId, false, err.getMessage() == null ? "写入相册异常" : err.getMessage());
            }
        });
    }

    private void launchImagePicker(String mode) {
        minimizeWindow();
        Intent i = new Intent(this, ImagePickerActivity.class);
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        i.putExtra(ImagePickerActivity.EXTRA_MODE, mode);
        startActivity(i);
    }

    public static void setMicPausedForEnroll(boolean paused) {
        FloatingWindowService svc = activeInstance;
        if (svc != null && svc.voiceController != null) {
            svc.voiceController.setPausedForEnroll(paused);
        }
    }

    public static void deliverPickedImages(List<String> dataUrls) {
        FloatingWindowService svc = activeInstance;
        if (svc == null) return;
        svc.mainHandler.post(() -> {
            svc.restoreWindow();
            if (dataUrls != null && !dataUrls.isEmpty() && svc.webView != null) {
                for (int i = 0; i < dataUrls.size(); i++) {
                    String url = dataUrls.get(i);
                    if (url == null || url.isEmpty()) continue;
                    String js = "window.__onNativeImagePicked && window.__onNativeImagePicked("
                        + JSONObject.quote(url) + ", \"photo_" + (i + 1) + ".jpg\")";
                    svc.webView.evaluateJavascript(js, null);
                }
            }
        });
    }

    private ActionMode startOverlayActionMode(View anchor, ActionMode.Callback callback, int type) {
        if (activeActionMode != null) {
            try { activeActionMode.finish(); } catch (Throwable ignored) {}
            activeActionMode = null;
        }
        View targetAnchor = anchor != null ? anchor : webView;
        if (targetAnchor == null || themedWebContext == null || actionModeBar == null) return null;
        OverlayActionMode mode = new OverlayActionMode(targetAnchor, callback, type);
        if (!callback.onCreateActionMode(mode, mode.getMenu())) {
            return null;
        }
        activeActionMode = mode;
        mode.invalidate();
        return mode;
    }

    private class OverlayActionMode extends ActionMode {
        private final View anchorView;
        private final ActionMode.Callback callback;
        private final Menu menu;
        private final MenuInflater menuInflater;
        private final Rect contentRect = new Rect();
        private boolean finished = false;
        private final Runnable unhideTask = () -> {
            if (!finished && actionModeBar != null && actionModeBar.getChildCount() > 0) {
                actionModeBar.setVisibility(View.VISIBLE);
                positionBar();
            }
        };

        OverlayActionMode(View anchorView, ActionMode.Callback callback, int type) {
            this.anchorView = anchorView;
            this.callback = callback;
            this.menu = new PopupMenu(themedWebContext, anchorView).getMenu();
            this.menuInflater = new MenuInflater(themedWebContext);
            if (Build.VERSION.SDK_INT >= 23) {
                setType(type);
            }
        }

        @Override
        public void setTitle(CharSequence title) {}

        @Override
        public void setTitle(int resId) {}

        @Override
        public void setSubtitle(CharSequence subtitle) {}

        @Override
        public void setSubtitle(int resId) {}

        @Override
        public void setCustomView(View view) {}

        @Override
        public CharSequence getTitle() { return null; }

        @Override
        public CharSequence getSubtitle() { return null; }

        @Override
        public View getCustomView() { return null; }

        @Override
        public Menu getMenu() { return menu; }

        @Override
        public MenuInflater getMenuInflater() { return menuInflater; }

        @Override
        public void invalidate() {
            if (finished) return;
            mainHandler.removeCallbacks(unhideTask);
            callback.onPrepareActionMode(this, menu);
            rebuildButtons();
            invalidateContentRect();
        }

        @Override
        public void invalidateContentRect() {
            if (finished) return;
            positionBar();
        }

        @Override
        public void hide(long duration) {
            if (finished || actionModeBar == null) return;
            mainHandler.removeCallbacks(unhideTask);
            if (duration <= 0) {
                if (actionModeBar.getChildCount() > 0) {
                    actionModeBar.setVisibility(View.VISIBLE);
                    positionBar();
                }
            } else {
                actionModeBar.setVisibility(View.INVISIBLE);
                mainHandler.postDelayed(unhideTask, Math.min(duration, 2000L));
            }
        }

        @Override
        public void finish() {
            if (finished) return;
            finished = true;
            mainHandler.removeCallbacks(unhideTask);
            if (actionModeBar != null) {
                actionModeBar.removeAllViews();
                actionModeBar.setVisibility(View.GONE);
            }
            if (activeActionMode == this) {
                activeActionMode = null;
                selectionLastEndedAtMs = System.currentTimeMillis();
            }
            try {
                callback.onDestroyActionMode(this);
            } catch (Throwable ignored) {}
        }

        private int priorityOf(MenuItem item) {
            int id = item.getItemId();
            if (id == android.R.id.paste) return 1;
            if (id == android.R.id.copy) return 2;
            if (id == android.R.id.cut) return 3;
            if (id == android.R.id.selectAll) return 4;
            if (id == android.R.id.pasteAsPlainText) return 5;
            CharSequence t = item.getTitle();
            if (t == null) return 99;
            String s = t.toString().trim().toLowerCase();
            if (s.equals("粘贴") || s.equals("paste")) return 1;
            if (s.equals("复制") || s.equals("copy")) return 2;
            if (s.equals("剪切") || s.equals("cut")) return 3;
            if (s.equals("全选") || s.equals("select all")) return 4;
            if (s.contains("粘贴") || s.contains("paste")) return 5;
            if (s.contains("复制") || s.contains("copy")) return 6;
            return 50;
        }

        private void rebuildButtons() {
            if (actionModeBar == null) return;
            actionModeBar.removeAllViews();
            java.util.ArrayList<MenuItem> core = new java.util.ArrayList<>();
            java.util.ArrayList<MenuItem> extra = new java.util.ArrayList<>();
            boolean hasNormalPaste = false;
            for (int i = 0; i < menu.size(); i++) {
                MenuItem item = menu.getItem(i);
                if (item == null || !item.isVisible() || !item.isEnabled()) continue;
                CharSequence title = item.getTitle();
                if (title == null || title.toString().trim().isEmpty()) continue;
                int p = priorityOf(item);
                if (p == 1) hasNormalPaste = true;
                if (p <= 6) {
                    core.add(item);
                } else {
                    extra.add(item);
                }
            }
            final boolean skipPlainPaste = hasNormalPaste;
            java.util.ArrayList<MenuItem> chosen = new java.util.ArrayList<>();
            core.sort((a, b) -> Integer.compare(priorityOf(a), priorityOf(b)));
            for (MenuItem item : core) {
                if (skipPlainPaste && priorityOf(item) == 5) continue;
                chosen.add(item);
            }
            if (chosen.isEmpty()) {
                for (int i = 0; i < Math.min(4, extra.size()); i++) {
                    chosen.add(extra.get(i));
                }
            }
            if (chosen.isEmpty()) {
                actionModeBar.setVisibility(View.GONE);
                return;
            }
            for (int i = 0; i < chosen.size(); i++) {
                final MenuItem item = chosen.get(i);
                int p = priorityOf(item);
                boolean primary = (p == 1 || p == 2);
                TextView tv = new TextView(FloatingWindowService.this);
                tv.setText(item.getTitle());
                tv.setTextColor(primary ? Color.WHITE : Color.parseColor("#E2E8F0"));
                tv.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f);
                tv.setTypeface(Typeface.DEFAULT_BOLD);
                tv.setGravity(Gravity.CENTER);
                tv.setBackground(roundedBg(
                    Color.parseColor(primary ? "#2563EB" : "#1E293B"), 8, 0, 0
                ));
                tv.setPadding(dp(12), dp(6), dp(12), dp(6));
                LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT
                );
                if (i > 0) lp.leftMargin = dp(5);
                tv.setOnClickListener(v -> {
                    if (finished) return;
                    try {
                        callback.onActionItemClicked(OverlayActionMode.this, item);
                    } catch (Throwable ignored) {}
                });
                actionModeBar.addView(tv, lp);
            }
            actionModeBar.setVisibility(View.VISIBLE);
        }

        private void positionBar() {
            if (finished || actionModeBar == null || webWrap == null || actionModeBar.getChildCount() == 0) return;
            contentRect.setEmpty();
            if (Build.VERSION.SDK_INT >= 23 && callback instanceof ActionMode.Callback2) {
                try {
                    ((ActionMode.Callback2) callback).onGetContentRect(this, anchorView, contentRect);
                } catch (Throwable ignored) {}
            }
            actionModeBar.measure(
                View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED),
                View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED)
            );
            int barW = actionModeBar.getMeasuredWidth();
            int barH = actionModeBar.getMeasuredHeight();
            int wrapW = webWrap.getWidth();
            int wrapH = webWrap.getHeight();
            if (wrapW <= 0 || wrapH <= 0) return;

            int left;
            int top;
            if (!contentRect.isEmpty()) {
                int cx = (contentRect.left + contentRect.right) / 2;
                left = cx - barW / 2;
                top = contentRect.top - barH - dp(12);
                if (top < dp(8)) {
                    top = contentRect.bottom + dp(14);
                }
            } else {
                left = (wrapW - barW) / 2;
                top = dp(10);
            }
            left = Math.max(dp(8), Math.min(Math.max(dp(8), wrapW - barW - dp(8)), left));
            top = Math.max(dp(8), Math.min(Math.max(dp(8), wrapH - barH - dp(8)), top));

            FrameLayout.LayoutParams lp = (FrameLayout.LayoutParams) actionModeBar.getLayoutParams();
            if (lp.leftMargin != left || lp.topMargin != top) {
                lp.leftMargin = left;
                lp.topMargin = top;
                actionModeBar.setLayoutParams(lp);
            }
            actionModeBar.bringToFront();
        }
    }

    private class OverlayWebChromeClient extends WebChromeClient {
        @Override
        public boolean onJsAlert(WebView view, String url, String message, JsResult result) {
            AlertDialog d = new AlertDialog.Builder(
                FloatingWindowService.this,
                android.R.style.Theme_Material_Dialog_Alert
            )
                .setMessage(message)
                .setPositiveButton("确定", (dialog, which) -> result.confirm())
                .setOnCancelListener(dialog -> result.cancel())
                .create();
            if (d.getWindow() != null) d.getWindow().setType(overlayWindowType());
            d.show();
            return true;
        }

        @Override
        public boolean onJsConfirm(WebView view, String url, String message, JsResult result) {
            AlertDialog d = new AlertDialog.Builder(
                FloatingWindowService.this,
                android.R.style.Theme_Material_Dialog_Alert
            )
                .setTitle("请确认")
                .setMessage(message)
                .setPositiveButton("确定", (dialog, which) -> result.confirm())
                .setNegativeButton("取消", (dialog, which) -> result.cancel())
                .setOnCancelListener(dialog -> result.cancel())
                .create();
            if (d.getWindow() != null) d.getWindow().setType(overlayWindowType());
            d.show();
            return true;
        }

        @Override
        public boolean onJsPrompt(WebView view, String url, String message, String defaultValue, JsPromptResult result) {
            EditText input = new EditText(FloatingWindowService.this);
            input.setText(defaultValue == null ? "" : defaultValue);
            input.setSingleLine(true);
            input.setSelectAllOnFocus(true);
            input.setSelection(input.getText().length());
            input.setTextColor(Color.WHITE);
            input.setPadding(dp(16), dp(12), dp(16), dp(12));
            AlertDialog d = new AlertDialog.Builder(
                FloatingWindowService.this,
                android.R.style.Theme_Material_Dialog_Alert
            )
                .setTitle(message)
                .setView(input)
                .setPositiveButton("确定", (dialog, which) -> result.confirm(input.getText().toString()))
                .setNegativeButton("取消", (dialog, which) -> result.cancel())
                .setOnCancelListener(dialog -> result.cancel())
                .create();
            if (d.getWindow() != null) d.getWindow().setType(overlayWindowType());
            d.show();
            return true;
        }
    }
}
