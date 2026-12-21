package com.quanquan.phoneaiwindow;

import android.accessibilityservice.AccessibilityService;
import android.annotation.SuppressLint;
import android.app.KeyguardManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.graphics.Color;
import android.graphics.PixelFormat;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.DisplayMetrics;
import android.util.Log;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.HapticFeedbackConstants;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowManager;
import android.view.accessibility.AccessibilityEvent;

/**
 * 极轻量无障碍服务：
 * 1) 仅监听窗口切换事件（不读取任何屏幕内容），回到桌面或进入最近任务时自动收起 AI 控制窗。
 * 2) 仅在 AI 控制窗处于展开态时，于屏幕底部小白条正上方挂载一条完全透明的窄感应条，
 *    无论当前在桌面还是任意 App、无论输入法是否弹出，从底部白杠上滑均能立刻收起 AI 控制窗。
 *    AI 控制窗一旦收起为悬浮球，感应条立即隐藏，零干扰正常系统手势。
 */
public class HomeCollapseAccessibilityService extends AccessibilityService {
    private static final String TAG = "HomeCollapse";
    private static final long LAUNCHER_CACHE_MS = 60_000L;

    private static volatile HomeCollapseAccessibilityService activeInstance;

    private Handler mainHandler;
    private WindowManager wm;
    private View bottomStripView;
    private boolean stripAdded = false;
    private boolean stripVisible = false;

    private String cachedLauncherPkg = "";
    private long lastLauncherLookupMs = 0L;
    private boolean screenReceiverRegistered = false;
    private final BroadcastReceiver screenReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (intent == null || intent.getAction() == null) return;
            String act = intent.getAction();
            if (Intent.ACTION_SCREEN_OFF.equals(act)) {
                hideBottomStrip();
            } else if (Intent.ACTION_USER_PRESENT.equals(act)) {
                if (mainHandler != null) {
                    mainHandler.postDelayed(
                            () -> updateBottomStripState(FloatingWindowService.isCurrentlyExpanded()),
                            300L
                    );
                }
            }
        }
    };

    @Override
    protected void onServiceConnected() {
        super.onServiceConnected();
        activeInstance = this;
        mainHandler = new Handler(Looper.getMainLooper());
        wm = (WindowManager) getSystemService(WINDOW_SERVICE);
        if (!screenReceiverRegistered) {
            IntentFilter f = new IntentFilter();
            f.addAction(Intent.ACTION_SCREEN_OFF);
            f.addAction(Intent.ACTION_USER_PRESENT);
            try {
                if (Build.VERSION.SDK_INT >= 33) {
                    registerReceiver(screenReceiver, f, Context.RECEIVER_EXPORTED);
                } else {
                    registerReceiver(screenReceiver, f);
                }
                screenReceiverRegistered = true;
            } catch (Throwable ignored) {}
        }
        Log.i(TAG, "onServiceConnected");
        updateBottomStripState(FloatingWindowService.isCurrentlyExpanded());
    }

    @Override
    public boolean onUnbind(Intent intent) {
        unregisterScreenReceiver();
        removeBottomStrip();
        if (activeInstance == this) activeInstance = null;
        return super.onUnbind(intent);
    }

    @Override
    public void onDestroy() {
        unregisterScreenReceiver();
        removeBottomStrip();
        if (activeInstance == this) activeInstance = null;
        super.onDestroy();
    }

    private void unregisterScreenReceiver() {
        if (!screenReceiverRegistered) return;
        try {
            unregisterReceiver(screenReceiver);
        } catch (Throwable ignored) {}
        screenReceiverRegistered = false;
    }

    public static void syncExpandedState(boolean expanded) {
        HomeCollapseAccessibilityService svc = activeInstance;
        if (svc != null) {
            svc.updateBottomStripState(expanded);
        }
    }

    private void updateBottomStripState(boolean expanded) {
        if (mainHandler == null) return;
        mainHandler.post(() -> {
            if (expanded) {
                showBottomStrip();
            } else {
                hideBottomStrip();
            }
        });
    }

    @SuppressLint("ClickableViewAccessibility")
    private void showBottomStrip() {
        if (wm == null) return;
        try {
            KeyguardManager km = (KeyguardManager) getSystemService(Context.KEYGUARD_SERVICE);
            if (km != null && km.isKeyguardLocked()) {
                hideBottomStrip();
                return;
            }
        } catch (Throwable ignored) {}
        if (bottomStripView == null) {
            View v = new View(this);
            v.setBackgroundColor(Color.TRANSPARENT);
            v.setOnTouchListener(new View.OnTouchListener() {
                float downX = 0f;
                float downY = 0f;
                float lastY = 0f;
                boolean triggered = false;

                @Override
                public boolean onTouch(View view, MotionEvent e) {
                    int action = e.getActionMasked();
                    if (action == MotionEvent.ACTION_DOWN) {
                        downX = e.getRawX();
                        downY = e.getRawY();
                        lastY = downY;
                        triggered = false;
                        return true;
                    } else if (action == MotionEvent.ACTION_MOVE) {
                        lastY = e.getRawY();
                        float dy = lastY - downY;
                        float dx = e.getRawX() - downX;
                        if (!triggered && dy < -dp(14) && Math.abs(dy) > Math.abs(dx) * 1.05f) {
                            triggered = true;
                            Log.i(TAG, "bottomStrip swipe-up trigger dy=" + dy);
                            view.performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY);
                            FloatingWindowService.minimizeIfExpandedFromBottomBar("strip_move");
                        }
                        return true;
                    } else if (action == MotionEvent.ACTION_CANCEL) {
                        float dy = lastY - downY;
                        if (!triggered && dy < -dp(6)) {
                            triggered = true;
                            Log.i(TAG, "bottomStrip cancel-as-swipe trigger dy=" + dy);
                            FloatingWindowService.minimizeIfExpandedFromBottomBar("strip_cancel");
                        }
                        return true;
                    } else if (action == MotionEvent.ACTION_UP) {
                        float dy = e.getRawY() - downY;
                        if (!triggered && dy < -dp(10)) {
                            triggered = true;
                            Log.i(TAG, "bottomStrip up trigger dy=" + dy);
                            FloatingWindowService.minimizeIfExpandedFromBottomBar("strip_up");
                        }
                        return true;
                    }
                    return false;
                }
            });
            bottomStripView = v;
        }

        DisplayMetrics dm = getResources().getDisplayMetrics();
        int width = (int) (Math.min(dm.widthPixels, dm.heightPixels) * 0.50f);
        int height = dp(28); // 约 78px，严格位于底部黑条白杠区内，绝不碰键盘和左右按钮

        WindowManager.LayoutParams lp = new WindowManager.LayoutParams(
                width,
                height,
                WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                        | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL
                        | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN
                        | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS,
                PixelFormat.TRANSLUCENT
        );
        lp.gravity = Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL;
        lp.x = 0;
        lp.y = 0;
        if (Build.VERSION.SDK_INT >= 28) {
            lp.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
        }

        try {
            if (!stripAdded) {
                bottomStripView.setVisibility(View.VISIBLE);
                wm.addView(bottomStripView, lp);
                stripAdded = true;
                stripVisible = true;
                Log.i(TAG, "bottomStrip added " + width + "x" + height);
            } else if (!stripVisible) {
                bottomStripView.setVisibility(View.VISIBLE);
                wm.updateViewLayout(bottomStripView, lp);
                stripVisible = true;
                Log.i(TAG, "bottomStrip shown " + width + "x" + height);
            }
        } catch (Throwable t) {
            Log.w(TAG, "bottomStrip show failed: " + t.getMessage());
        }
    }

    private void hideBottomStrip() {
        if (bottomStripView == null || !stripAdded || !stripVisible) return;
        try {
            bottomStripView.setVisibility(View.GONE);
            stripVisible = false;
            Log.i(TAG, "bottomStrip hidden");
        } catch (Throwable ignored) {}
    }

    private void removeBottomStrip() {
        if (wm != null && bottomStripView != null && stripAdded) {
            try {
                wm.removeView(bottomStripView);
            } catch (Throwable ignored) {}
        }
        stripAdded = false;
        stripVisible = false;
        bottomStripView = null;
    }

    private int dp(int v) {
        return (int) TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics()
        );
    }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {
        if (event == null || event.getEventType() != AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) {
            return;
        }
        CharSequence pkgCs = event.getPackageName();
        if (pkgCs == null || pkgCs.length() == 0) return;
        String pkg = pkgCs.toString();

        if (getPackageName().equals(pkg)) return;

        CharSequence clsCs = event.getClassName();
        String cls = clsCs != null ? clsCs.toString() : "";

        if (cls.contains("Dialog") || cls.contains("Popup") || cls.contains("Toast")
                || cls.contains("Alert") || cls.contains("Menu") || cls.contains("Sheet")) {
            return;
        }

        String launcherPkg = resolveDefaultLauncherPkg();
        boolean isLauncherPkg = !launcherPkg.isEmpty() && launcherPkg.equals(pkg);
        boolean isKnownLauncherClass = cls.contains("RecentsActivity")
                || cls.contains("OverviewActivity")
                || cls.contains("QuickstepLauncher")
                || cls.contains("CustomizationPanelLauncher");

        if (isLauncherPkg || isKnownLauncherClass) {
            boolean isRecents = cls.contains("Recents") || cls.contains("Overview");
            boolean ok = FloatingWindowService.minimizeIfExpandedFromHome(isRecents ? "recents" : "home");
            if (ok) Log.i(TAG, "windowState trigger: " + pkg + "/" + cls);
        }
    }

    @Override
    public void onInterrupt() {
        // No-op
    }

    private String resolveDefaultLauncherPkg() {
        long now = System.currentTimeMillis();
        if (!cachedLauncherPkg.isEmpty() && (now - lastLauncherLookupMs) < LAUNCHER_CACHE_MS) {
            return cachedLauncherPkg;
        }
        lastLauncherLookupMs = now;
        try {
            PackageManager pm = getPackageManager();
            Intent intent = new Intent(Intent.ACTION_MAIN);
            intent.addCategory(Intent.CATEGORY_HOME);
            ResolveInfo info = pm.resolveActivity(intent, PackageManager.MATCH_DEFAULT_ONLY);
            if (info != null && info.activityInfo != null && info.activityInfo.packageName != null) {
                String p = info.activityInfo.packageName;
                if (!"android".equals(p)) {
                    cachedLauncherPkg = p;
                }
            }
        } catch (Throwable ignored) {}
        return cachedLauncherPkg;
    }
}
