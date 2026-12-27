package com.quanquan.phoneaiwindow;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.GestureDescription;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.Path;
import android.graphics.Rect;
import android.hardware.HardwareBuffer;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.util.DisplayMetrics;
import android.util.Log;
import android.view.Display;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Random;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

/**
 * 可选备用免 ADB 控屏引擎（默认关闭 = 零运行、零网络、零风控特征）：
 * 仅当手机在外地重启导致 ADB 5555 失效、用户在系统「无障碍」手动开启本服务时才激活。
 * 通过现有加密 Tailscale/LAN 桥接长轮询（不新增任何端口）接收控屏指令，
 * 全链路支持拟人化高斯落点、48–138ms 真人按压时长、二次贝塞尔弧线变速滑动、免 ADBKeyboard 输入与原生截屏。
 */
public class FallbackControlAccessibilityService extends AccessibilityService {
    private static final String TAG = "PhoneAIFallbackA11y";
    private static volatile FallbackControlAccessibilityService activeInstance;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final Random rng = new Random();
    private final AtomicBoolean running = new AtomicBoolean(false);
    private Thread pollThread;
    private volatile String activeBaseUrl = "";
    private volatile int lastTapX = -1;
    private volatile int lastTapY = -1;
    private volatile long lastTapAtMs = 0L;

    public static boolean isRunning() {
        return activeInstance != null && activeInstance.running.get();
    }

    @Override
    protected void onServiceConnected() {
        super.onServiceConnected();
        activeInstance = this;
        running.set(true);
        startPollLoop();
        Log.i(TAG, "FallbackControlAccessibilityService connected and listening");
    }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {
        // 按需被动读取控件树，不监听/不上报任何常规输入事件
    }

    @Override
    public void onInterrupt() {}

    @Override
    public boolean onUnbind(Intent intent) {
        stopPollLoop();
        if (activeInstance == this) activeInstance = null;
        return super.onUnbind(intent);
    }

    @Override
    public void onDestroy() {
        stopPollLoop();
        if (activeInstance == this) activeInstance = null;
        super.onDestroy();
    }

    private void stopPollLoop() {
        running.set(false);
        Thread t = pollThread;
        pollThread = null;
        if (t != null) {
            t.interrupt();
        }
    }

    private List<String> buildBaseCandidates() {
        List<String> list = new ArrayList<>(4);
        String cur = activeBaseUrl;
        String primary = AppConfig.getServerUrl(this);
        if (cur != null && !cur.isEmpty()) list.add(cur);
        if (primary != null && !primary.isEmpty() && !list.contains(primary)) list.add(primary);
        String fb = fallbackOf(primary);
        if (!fb.isEmpty() && !list.contains(fb)) list.add(fb);
        if ("http://100.71.50.98:4376".equals(primary) || "http://192.168.2.7:4376".equals(primary)) {
            if (!list.contains("http://127.0.0.1:4376")) list.add("http://127.0.0.1:4376");
        }
        return list;
    }

    private static String fallbackOf(String primary) {
        if ("http://100.71.50.98:4376".equals(primary)) return "http://192.168.2.7:4376";
        if ("http://192.168.2.7:4376".equals(primary)) return "http://100.71.50.98:4376";
        if ("http://127.0.0.1:4376".equals(primary)) return "http://100.71.50.98:4376";
        if ("http://192.168.2.7:4374".equals(primary)) return "http://127.0.0.1:4374";
        if ("http://127.0.0.1:4374".equals(primary)) return "http://192.168.2.7:4374";
        if ("http://127.0.0.1:4372".equals(primary) || "http://127.0.0.1:4370".equals(primary)) {
            return primary.replace(":4372", ":4371").replace(":4370", ":4371");
        }
        return "";
    }

    private void startPollLoop() {
        stopPollLoop();
        running.set(true);
        pollThread = new Thread(() -> {
            while (running.get()) {
                boolean anyOk = false;
                String tok = AppConfig.getToken(this);
                for (String base : buildBaseCandidates()) {
                    if (!running.get()) break;
                    try {
                        String resp = httpGet(base + "/api/console/a11y/poll", tok, 30000);
                        if (resp == null) continue;
                        anyOk = true;
                        activeBaseUrl = base;
                        if (resp.trim().isEmpty()) break;
                        JSONObject cmd = new JSONObject(resp);
                        if (cmd.optBoolean("noop", false)) break;
                        String id = cmd.optString("id", "").trim();
                        if (id.isEmpty()) break;
                        JSONObject result = executeCommand(cmd);
                        result.put("id", id);
                        httpPostJson(base + "/api/console/a11y/result", tok, result.toString());
                        break;
                    } catch (Throwable err) {
                        Log.w(TAG, "poll error on " + base + ": " + err.getMessage());
                    }
                }
                if (!running.get()) break;
                try {
                    Thread.sleep(anyOk ? 120L : 2500L);
                } catch (InterruptedException ignored) {
                    break;
                }
            }
        }, "a11y-bridge-poll");
        pollThread.setDaemon(true);
        pollThread.start();
    }

    private String httpGet(String fullUrl, String tok, int readTimeoutMs) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(fullUrl).openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(3000);
            conn.setReadTimeout(readTimeoutMs);
            if (tok != null && !tok.isEmpty()) {
                conn.setRequestProperty("X-Console-Token", tok);
            }
            int code = conn.getResponseCode();
            if (code == 204) return "";
            if (code != 200) return null;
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

    private void httpPostJson(String fullUrl, String tok, String jsonBody) {
        HttpURLConnection conn = null;
        try {
            byte[] bytes = jsonBody.getBytes(StandardCharsets.UTF_8);
            conn = (HttpURLConnection) new URL(fullUrl).openConnection();
            conn.setRequestMethod("POST");
            conn.setConnectTimeout(3000);
            conn.setReadTimeout(12000);
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            if (tok != null && !tok.isEmpty()) {
                conn.setRequestProperty("X-Console-Token", tok);
            }
            conn.setFixedLengthStreamingMode(bytes.length);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(bytes);
            }
            conn.getResponseCode();
        } catch (Throwable ignored) {
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private JSONObject executeCommand(JSONObject cmd) {
        JSONObject out = new JSONObject();
        try {
            String op = cmd.optString("op", "").trim().toLowerCase();
            if ("ui".equals(op)) {
                int limit = cmd.optInt("limit", 120);
                out.put("ok", true);
                out.put("output", dumpCompactUi(limit));
            } else if ("shot".equals(op)) {
                int maxPx = cmd.optInt("maxPx", 540);
                int quality = cmd.optInt("quality", 72);
                String b64 = takeScreenshotBase64(maxPx, quality);
                if (b64 == null || b64.isEmpty()) {
                    out.put("ok", false);
                    out.put("error", "takeScreenshot failed or unsupported");
                } else {
                    out.put("ok", true);
                    out.put("imageBase64", b64);
                }
            } else if ("tap".equals(op)) {
                int cx = cmd.optInt("x", 0);
                int cy = cmd.optInt("y", 0);
                int dx = cmd.optInt("dx", 9);
                int dy = cmd.optInt("dy", 9);
                String msg = performHumanTap(cx, cy, dx, dy);
                out.put("ok", msg != null);
                out.put("output", msg != null ? msg : "TAP_FAILED");
            } else if ("find-tap".equals(op)) {
                String query = cmd.optString("query", "").trim();
                String msg = performFindTap(query);
                out.put("ok", msg != null && !msg.startsWith("NOT_FOUND"));
                out.put("output", msg != null ? msg : ("NOT_FOUND " + query));
            } else if ("swipe".equals(op)) {
                int x1 = cmd.optInt("x1", 500);
                int y1 = cmd.optInt("y1", 1500);
                int x2 = cmd.optInt("x2", 500);
                int y2 = cmd.optInt("y2", 700);
                int dur = cmd.optInt("dur", 0);
                String msg = performHumanBezierSwipe(x1, y1, x2, y2, dur);
                out.put("ok", msg != null);
                out.put("output", msg != null ? msg : "SWIPE_FAILED");
            } else if ("type".equals(op)) {
                String text = cmd.optString("text", "");
                boolean ok = performNativeType(text);
                out.put("ok", ok);
                out.put("output", ok ? ("TYPED " + text.length() + " chars") : "TYPE_FAILED_NO_FOCUS");
            } else if ("key".equals(op)) {
                int code = cmd.optInt("keycode", 0);
                boolean ok = performKeyCode(code);
                out.put("ok", ok);
                out.put("output", "KEY " + code);
            } else if ("open".equals(op)) {
                String target = cmd.optString("target", "").trim();
                boolean ok = performOpenTarget(target);
                out.put("ok", ok);
                out.put("output", "OPENED " + target);
            } else {
                out.put("ok", false);
                out.put("error", "unknown_op:" + op);
            }
        } catch (Throwable err) {
            try {
                out.put("ok", false);
                out.put("error", err.getMessage() == null ? err.getClass().getSimpleName() : err.getMessage());
            } catch (Throwable ignored) {}
        }
        return out;
    }

    private List<AccessibilityNodeInfo> getTargetRoots() {
        List<AccessibilityNodeInfo> roots = new ArrayList<>();
        try {
            List<AccessibilityWindowInfo> wins = getWindows();
            if (wins != null) {
                for (AccessibilityWindowInfo w : wins) {
                    if (w == null) continue;
                    AccessibilityNodeInfo root = w.getRoot();
                    if (root == null) continue;
                    CharSequence pkg = root.getPackageName();
                    if (pkg != null && getPackageName().equals(pkg.toString())) {
                        root.recycle();
                        continue;
                    }
                    if (w.getType() == AccessibilityWindowInfo.TYPE_APPLICATION
                        || w.getType() == AccessibilityWindowInfo.TYPE_SYSTEM) {
                        roots.add(root);
                    } else {
                        root.recycle();
                    }
                }
            }
        } catch (Throwable ignored) {}
        if (roots.isEmpty()) {
            AccessibilityNodeInfo active = getRootInActiveWindow();
            if (active != null) roots.add(active);
        }
        return roots;
    }

    private static final class UiItem {
        int cx, cy, w, h;
        String text, desc, rid;
        boolean clickable, editable;
    }

    private List<UiItem> collectUiItems() {
        List<UiItem> items = new ArrayList<>();
        List<AccessibilityNodeInfo> roots = getTargetRoots();
        try {
            for (AccessibilityNodeInfo root : roots) {
                walkNode(root, items, 0);
            }
        } finally {
            for (AccessibilityNodeInfo root : roots) {
                try { root.recycle(); } catch (Throwable ignored) {}
            }
        }
        return items;
    }

    private void walkNode(AccessibilityNodeInfo node, List<UiItem> out, int depth) {
        if (node == null || depth > 40 || out.size() > 600) return;
        if (!node.isVisibleToUser()) return;
        String txt = node.getText() == null ? "" : node.getText().toString().trim();
        String desc = node.getContentDescription() == null ? "" : node.getContentDescription().toString().trim();
        String cls = node.getClassName() == null ? "" : node.getClassName().toString();
        String rid = node.getViewIdResourceName() == null ? "" : node.getViewIdResourceName();
        int slash = rid.lastIndexOf('/');
        if (slash >= 0) rid = rid.substring(slash + 1);
        boolean editable = node.isEditable() || cls.contains("EditText");
        boolean clickable = node.isClickable();

        if (!txt.isEmpty() || !desc.isEmpty() || editable) {
            Rect r = new Rect();
            node.getBoundsInScreen(r);
            if (r.width() > 0 && r.height() > 0) {
                UiItem item = new UiItem();
                item.cx = r.centerX();
                item.cy = r.centerY();
                item.w = r.width();
                item.h = r.height();
                item.text = txt;
                item.desc = desc;
                item.rid = rid;
                item.clickable = clickable;
                item.editable = editable;
                out.add(item);
            }
        }
        int childCount = node.getChildCount();
        for (int i = 0; i < childCount; i++) {
            AccessibilityNodeInfo child = null;
            try {
                child = node.getChild(i);
                if (child != null) walkNode(child, out, depth + 1);
            } finally {
                if (child != null) {
                    try { child.recycle(); } catch (Throwable ignored) {}
                }
            }
        }
    }

    private String dumpCompactUi(int limit) {
        List<UiItem> items = collectUiItems();
        if (items.isEmpty()) return "UI_EMPTY";
        Set<String> seen = new HashSet<>();
        StringBuilder sb = new StringBuilder();
        int count = 0;
        for (UiItem n : items) {
            String label = n.text;
            if (!n.desc.isEmpty() && !n.desc.equals(label)) {
                label = label.isEmpty() ? n.desc : (label + " | " + n.desc);
            }
            if (label.isEmpty() && n.editable) {
                label = "[输入框:" + (n.rid.isEmpty() ? "EditText" : n.rid) + "]";
            }
            String key = n.cx + "," + n.cy + "|" + label;
            if (!seen.add(key)) continue;
            String flags = (n.editable ? "E" : "") + (n.clickable ? "C" : "");
            String tag = flags.isEmpty() ? "" : (" [" + flags + "]");
            String trimmed = label.length() > 100 ? label.substring(0, 100) : label;
            if (sb.length() > 0) sb.append('\n');
            sb.append(n.cx).append(',').append(n.cy).append(tag).append(' ').append(trimmed);
            count++;
            if (count >= limit) break;
        }
        return sb.length() == 0 ? "UI_EMPTY" : sb.toString();
    }

    private int gaussOffset(int maxDelta) {
        if (maxDelta <= 0) return 0;
        double sigma = Math.max(1.0, maxDelta / 2.2);
        int off = (int) Math.round(rng.nextGaussian() * sigma);
        return Math.max(-maxDelta, Math.min(maxDelta, off));
    }

    private boolean dispatchGestureBlocking(GestureDescription gd) {
        CountDownLatch latch = new CountDownLatch(1);
        AtomicBoolean ok = new AtomicBoolean(false);
        mainHandler.post(() -> {
            boolean dispatched = dispatchGesture(gd, new GestureResultCallback() {
                @Override
                public void onCompleted(GestureDescription gestureDescription) {
                    ok.set(true);
                    latch.countDown();
                }

                @Override
                public void onCancelled(GestureDescription gestureDescription) {
                    latch.countDown();
                }
            }, mainHandler);
            if (!dispatched) latch.countDown();
        });
        try {
            latch.await(4500, TimeUnit.MILLISECONDS);
        } catch (InterruptedException ignored) {}
        return ok.get();
    }

    private String performHumanTap(int cx, int cy, int maxDx, int maxDy) {
        int x1 = Math.max(2, cx + gaussOffset(maxDx));
        int y1 = Math.max(2, cy + gaussOffset(maxDy));
        long now = System.currentTimeMillis();
        if (lastTapX >= 0 && (now - lastTapAtMs) < 8000L
            && Math.abs(x1 - lastTapX) <= 2 && Math.abs(y1 - lastTapY) <= 2) {
            int sx = rng.nextBoolean() ? 1 : -1;
            int sy = rng.nextBoolean() ? 1 : -1;
            x1 = Math.max(2, x1 + sx * (3 + rng.nextInt(Math.max(2, Math.min(6, maxDx)))));
            y1 = Math.max(2, y1 + sy * (3 + rng.nextInt(Math.max(2, Math.min(6, maxDy)))));
        }
        int[] micro = new int[] { -2, -1, -1, 0, 0, 0, 1, 1, 2 };
        int x2 = Math.max(2, x1 + micro[rng.nextInt(micro.length)]);
        int y2 = Math.max(2, y1 + micro[rng.nextInt(micro.length)]);
        long dwellMs = Math.round(Math.max(48.0, Math.min(138.0, 84.0 + rng.nextGaussian() * 21.0)));

        Path p = new Path();
        p.moveTo(x1, y1);
        p.lineTo(x2, y2);
        GestureDescription gd = new GestureDescription.Builder()
            .addStroke(new GestureDescription.StrokeDescription(p, 0, dwellMs))
            .build();
        if (!dispatchGestureBlocking(gd)) return null;
        lastTapX = x1;
        lastTapY = y1;
        lastTapAtMs = System.currentTimeMillis();
        return "TAPPED " + x1 + "," + y1 + " (" + dwellMs + "ms,a11y)";
    }

    private String performFindTap(String query) {
        if (query.isEmpty()) return "NOT_FOUND ";
        List<UiItem> items = collectUiItems();
        UiItem hit = null;
        for (UiItem n : items) {
            if ((!n.text.isEmpty() && n.text.contains(query))
                || (!n.desc.isEmpty() && n.desc.contains(query))) {
                hit = n;
                break;
            }
        }
        if (hit == null) return "NOT_FOUND " + query;
        int dx = Math.min(22, Math.max(3, (int) (hit.w * 0.26f)));
        int dy = Math.min(16, Math.max(3, (int) (hit.h * 0.26f)));
        String res = performHumanTap(hit.cx, hit.cy, dx, dy);
        return res == null ? ("NOT_FOUND " + query) : ("TAPPED " + query + " @ " + lastTapX + "," + lastTapY + " (a11y)");
    }

    private String performHumanBezierSwipe(int bx1, int by1, int bx2, int by2, int rawDur) {
        double dx = bx2 - bx1;
        double dy = by2 - by1;
        double scale = 0.92 + rng.nextDouble() * 0.16;
        double midX = (bx1 + bx2) / 2.0;
        double midY = (by1 + by2) / 2.0;

        double sx1 = midX - (dx * scale) / 2.0;
        double sy1 = midY - (dy * scale) / 2.0;
        double sx2 = midX + (dx * scale) / 2.0;
        double sy2 = midY + (dy * scale) / 2.0;

        // 真正人手弧线：垂直滑带自然横向拇指弯弧，水平滑带轻微纵弧
        double bowX = 0.0;
        double bowY = 0.0;
        if (Math.abs(dy) > 2.0 * Math.abs(dx) && Math.abs(dy) >= 120) {
            double dir = rng.nextBoolean() ? 1.0 : -1.0;
            double drift = dir * (16 + rng.nextInt(34));
            sx1 -= drift * 0.35;
            sx2 += drift * 0.65;
            bowX = dir * (22 + rng.nextInt(45));
        } else if (Math.abs(dx) > 2.0 * Math.abs(dy) && Math.abs(dx) >= 120) {
            double dir = rng.nextBoolean() ? 1.0 : -1.0;
            bowY = dir * (16 + rng.nextInt(32));
        }

        int x1 = Math.max(2, (int) Math.round(sx1) + gaussOffset(18));
        int y1 = Math.max(2, (int) Math.round(sy1) + gaussOffset(22));
        int x2 = Math.max(2, (int) Math.round(sx2) + gaussOffset(20));
        int y2 = Math.max(2, (int) Math.round(sy2) + gaussOffset(24));
        float ctrlX = Math.max(2f, (float) ((x1 + x2) / 2.0 + bowX));
        float ctrlY = Math.max(2f, (float) ((y1 + y2) / 2.0 + bowY));

        long durMs;
        if (rawDur > 0) {
            durMs = Math.round(Math.max(260.0, Math.min(1450.0, rawDur * (0.86 + rng.nextDouble() * 0.50))));
        } else {
            double logDur = Math.exp(Math.log(465.0) + rng.nextGaussian() * 0.22);
            durMs = Math.round(Math.max(330.0, Math.min(740.0, logDur)));
        }

        Path p = new Path();
        p.moveTo(x1, y1);
        p.quadTo(ctrlX, ctrlY, x2, y2);
        GestureDescription gd = new GestureDescription.Builder()
            .addStroke(new GestureDescription.StrokeDescription(p, 0, durMs))
            .build();
        if (!dispatchGestureBlocking(gd)) return null;
        return "SWIPED " + x1 + "," + y1 + "->" + x2 + "," + y2 + " (" + durMs + "ms,bezier-a11y)";
    }

    private AccessibilityNodeInfo findFocusedEditable(AccessibilityNodeInfo root) {
        if (root == null) return null;
        AccessibilityNodeInfo focused = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
        if (focused != null && (focused.isEditable() || (focused.getClassName() != null && focused.getClassName().toString().contains("EditText")))) {
            return focused;
        }
        if (focused != null) {
            try { focused.recycle(); } catch (Throwable ignored) {}
        }
        return findFirstEditable(root, 0);
    }

    private AccessibilityNodeInfo findFirstEditable(AccessibilityNodeInfo node, int depth) {
        if (node == null || depth > 30) return null;
        if (node.isVisibleToUser() && (node.isEditable() || (node.getClassName() != null && node.getClassName().toString().contains("EditText")))) {
            return AccessibilityNodeInfo.obtain(node);
        }
        int c = node.getChildCount();
        for (int i = 0; i < c; i++) {
            AccessibilityNodeInfo ch = node.getChild(i);
            if (ch != null) {
                AccessibilityNodeInfo found = findFirstEditable(ch, depth + 1);
                ch.recycle();
                if (found != null) return found;
            }
        }
        return null;
    }

    private boolean performNativeType(String text) {
        if (text == null) return false;
        List<AccessibilityNodeInfo> roots = getTargetRoots();
        AccessibilityNodeInfo target = null;
        try {
            for (AccessibilityNodeInfo r : roots) {
                target = findFocusedEditable(r);
                if (target != null) break;
            }
            if (target == null) return false;
            CharSequence existingCs = target.getText();
            String existing = existingCs == null ? "" : existingCs.toString();
            // 优先使用原生 ACTION_SET_TEXT，失败时自动降级为原生剪贴板 + ACTION_PASTE（零 ADBKeyboard）
            Bundle args = new Bundle();
            args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, existing + text);
            boolean ok = target.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args);
            if (!ok) {
                ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                if (cm != null) {
                    cm.setPrimaryClip(ClipData.newPlainText("text", text));
                    try { Thread.sleep(160); } catch (InterruptedException ignored) {}
                    ok = target.performAction(AccessibilityNodeInfo.ACTION_PASTE);
                    try {
                        Thread.sleep(200);
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) cm.clearPrimaryClip();
                    } catch (Throwable ignored) {}
                }
            }
            return ok;
        } finally {
            if (target != null) {
                try { target.recycle(); } catch (Throwable ignored) {}
            }
            for (AccessibilityNodeInfo r : roots) {
                try { r.recycle(); } catch (Throwable ignored) {}
            }
        }
    }

    private boolean performKeyCode(int code) {
        if (code == 4) return performGlobalAction(GLOBAL_ACTION_BACK);
        if (code == 3) return performGlobalAction(GLOBAL_ACTION_HOME);
        if (code == 187) return performGlobalAction(GLOBAL_ACTION_RECENTS);
        if (code == 26 && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            return performGlobalAction(GLOBAL_ACTION_LOCK_SCREEN);
        }
        if (code == 82) return performGlobalAction(GLOBAL_ACTION_NOTIFICATIONS);
        return false;
    }

    private boolean performOpenTarget(String target) {
        if (target.isEmpty()) return false;
        try {
            Intent intent;
            if (target.contains("/")) {
                String[] parts = target.split("/", 2);
                String pkg = parts[0];
                String cls = parts[1].startsWith(".") ? (pkg + parts[1]) : parts[1];
                intent = new Intent();
                intent.setComponent(new ComponentName(pkg, cls));
            } else {
                intent = getPackageManager().getLaunchIntentForPackage(target);
            }
            if (intent == null) return false;
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(intent);
            return true;
        } catch (Throwable ignored) {
            return false;
        }
    }

    private String takeScreenshotBase64(int maxPx, int quality) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return null;
        CountDownLatch latch = new CountDownLatch(1);
        AtomicReference<String> b64Ref = new AtomicReference<>(null);
        try {
            takeScreenshot(Display.DEFAULT_DISPLAY, getMainExecutor(), new TakeScreenshotCallback() {
                @Override
                public void onSuccess(ScreenshotResult screenshot) {
                    HardwareBuffer hb = null;
                    Bitmap hwBmp = null;
                    Bitmap softBmp = null;
                    Bitmap scaled = null;
                    try {
                        hb = screenshot.getHardwareBuffer();
                        hwBmp = Bitmap.wrapHardwareBuffer(hb, screenshot.getColorSpace());
                        if (hwBmp == null) return;
                        softBmp = hwBmp.copy(Bitmap.Config.ARGB_8888, false);
                        if (softBmp == null) return;
                        int w = softBmp.getWidth();
                        int h = softBmp.getHeight();
                        Bitmap outBmp = softBmp;
                        int longest = Math.max(w, h);
                        if (maxPx > 0 && longest > maxPx) {
                            float ratio = (float) maxPx / (float) longest;
                            scaled = Bitmap.createScaledBitmap(
                                softBmp,
                                Math.max(1, Math.round(w * ratio)),
                                Math.max(1, Math.round(h * ratio)),
                                true
                            );
                            outBmp = scaled;
                        }
                        ByteArrayOutputStream baos = new ByteArrayOutputStream();
                        outBmp.compress(Bitmap.CompressFormat.JPEG, Math.max(30, Math.min(95, quality)), baos);
                        b64Ref.set(Base64.encodeToString(baos.toByteArray(), Base64.NO_WRAP));
                    } catch (Throwable err) {
                        Log.w(TAG, "Screenshot encode failed: " + err.getMessage());
                    } finally {
                        if (scaled != null && !scaled.isRecycled()) scaled.recycle();
                        if (softBmp != null && !softBmp.isRecycled()) softBmp.recycle();
                        if (hwBmp != null && !hwBmp.isRecycled()) hwBmp.recycle();
                        if (hb != null) {
                            try { hb.close(); } catch (Throwable ignored) {}
                        }
                        latch.countDown();
                    }
                }

                @Override
                public void onFailure(int errorCode) {
                    Log.w(TAG, "takeScreenshot failed code=" + errorCode);
                    latch.countDown();
                }
            });
            latch.await(6000, TimeUnit.MILLISECONDS);
        } catch (Throwable err) {
            Log.w(TAG, "takeScreenshot error: " + err.getMessage());
        }
        return b64Ref.get();
    }
}
