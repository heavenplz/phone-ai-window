package com.quanquan.phoneaiwindow;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;

import java.util.ArrayList;
import java.util.List;

public final class AppConfig {
    private static final String PREFS = "phone_ai_window_prefs";
    private static final String KEY_URL = "server_url";
    private static final String KEY_TOKEN = "console_token";
    private static final String KEY_WAKE_WORD = "wake_word_enabled";
    private static final String KEY_AUTO_SPEAK = "voice_auto_speak";
    private static final String KEY_CONTENT_FONT_SIZE = "content_font_size_px";
    private static final String KEY_UI_THEME = "ui_theme_id";
    public static final String DEFAULT_UI_THEME = "midnight";
    public static final float DEFAULT_CONTENT_FONT_SIZE = 13.5f;
    public static final float MIN_CONTENT_FONT_SIZE = 11.0f;
    public static final float MAX_CONTENT_FONT_SIZE = 22.0f;
    private static final String KEY_SPOKEN_IDS = "spoken_reply_ids_v1";
    private static final String KEY_CHIMED_STARTED_ATS = "chimed_started_ats_v1";
    private static final String KEY_CHIMED_FINISHED_ATS = "chimed_finished_ats_v1";
    private static final String KEY_EXPECTED_WAKE_WORD = "expected_wake_word";
    private static final String KEY_ACTIVE_WAKE_WORD = "active_wake_word";
    private static final int MAX_SPOKEN_IDS = 32;
    private static final int MAX_CHIMED_STARTED_ATS = 16;
    private static final int MAX_CHIMED_FINISHED_ATS = 16;

    private AppConfig() {}

    public static String getExpectedWakeWord(Context ctx) {
        String builtIn = BuildConfig.EXPECTED_WAKE_WORD;
        if (builtIn != null && !builtIn.trim().isEmpty()) {
            return builtIn.trim();
        }
        if (ctx == null) return "";
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String saved = sp.getString(KEY_EXPECTED_WAKE_WORD, "");
        return saved == null ? "" : saved.trim();
    }

    public static void setExpectedWakeWord(Context ctx, String wakeWord) {
        if (ctx == null) return;
        String clean = wakeWord == null ? "" : wakeWord.trim();
        if ("huajuan".equalsIgnoreCase(clean)) clean = "花卷花卷";
        else if ("nuonuo".equalsIgnoreCase(clean)) clean = "诺诺诺诺";
        else if ("datou".equalsIgnoreCase(clean)) clean = "大头大头";
        else if ("xiaobai".equalsIgnoreCase(clean)) clean = "小白小白";
        else if ("dabai".equalsIgnoreCase(clean)) clean = "大白大白";
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        SharedPreferences.Editor ed = sp.edit().putString(KEY_EXPECTED_WAKE_WORD, clean);
        if (!clean.isEmpty()) {
            ed.putString(KEY_ACTIVE_WAKE_WORD, clean);
        }
        ed.apply();
    }

    public static String getActiveWakeWord(Context ctx) {
        String expected = getExpectedWakeWord(ctx);
        if (!expected.isEmpty()) return expected;
        if (ctx != null) {
            SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            String detected = sp.getString(KEY_ACTIVE_WAKE_WORD, "");
            if (detected != null && !detected.trim().isEmpty()) {
                return detected.trim();
            }
        }
        return "大白大白";
    }

    public static boolean setDetectedWakeWord(Context ctx, String wakeWord) {
        if (ctx == null || wakeWord == null || wakeWord.trim().isEmpty()) return false;
        if (!getExpectedWakeWord(ctx).isEmpty()) return false;
        String clean = wakeWord.trim();
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String prev = sp.getString(KEY_ACTIVE_WAKE_WORD, "");
        if (clean.equals(prev)) return false;
        sp.edit().putString(KEY_ACTIVE_WAKE_WORD, clean).apply();
        return true;
    }

    public static boolean isDatouMode(Context ctx) {
        return getActiveWakeWord(ctx).contains("大头");
    }

    public static boolean isHuajuanMode(Context ctx) {
        return getActiveWakeWord(ctx).contains("花卷");
    }

    public static boolean isNuonuoMode(Context ctx) {
        return getActiveWakeWord(ctx).contains("诺诺");
    }

    public static boolean isXiaobaiMode(Context ctx) {
        return getActiveWakeWord(ctx).contains("小白");
    }

    public static String getWakeShortName(Context ctx) {
        if (isHuajuanMode(ctx)) return "花卷";
        if (isNuonuoMode(ctx)) return "诺诺";
        if (isDatouMode(ctx)) return "大头";
        return isXiaobaiMode(ctx) ? "小白" : "大白";
    }

    public static void setServerUrl(Context ctx, String url) {
        if (ctx == null || url == null || url.trim().isEmpty()) return;
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        sp.edit().putString(KEY_URL, stripTrailingSlash(url.trim())).apply();
    }

    public static synchronized boolean hasSpokenReplyId(Context ctx, String replyId) {
        if (ctx == null || replyId == null || replyId.trim().isEmpty()) return false;
        String id = replyId.trim();
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String raw = sp.getString(KEY_SPOKEN_IDS, "");
        if (raw == null || raw.isEmpty()) return false;
        for (String item : raw.split(",")) {
            if (id.equals(item)) return true;
        }
        return false;
    }

    public static synchronized void markSpokenReplyId(Context ctx, String replyId) {
        if (ctx == null || replyId == null || replyId.trim().isEmpty()) return;
        String id = replyId.trim().replace(",", "");
        if (id.isEmpty()) return;
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String raw = sp.getString(KEY_SPOKEN_IDS, "");
        List<String> list = new ArrayList<>();
        if (raw != null && !raw.isEmpty()) {
            for (String item : raw.split(",")) {
                if (!item.isEmpty() && !id.equals(item)) {
                    list.add(item);
                }
            }
        }
        list.add(id);
        while (list.size() > MAX_SPOKEN_IDS) {
            list.remove(0);
        }
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < list.size(); i++) {
            if (i > 0) sb.append(',');
            sb.append(list.get(i));
        }
        sp.edit().putString(KEY_SPOKEN_IDS, sb.toString()).apply();
    }

    public static synchronized boolean hasChimedStartedAt(Context ctx, String startedAt) {
        if (ctx == null || startedAt == null || startedAt.trim().isEmpty()) return false;
        String id = startedAt.trim();
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String raw = sp.getString(KEY_CHIMED_STARTED_ATS, "");
        if (raw == null || raw.isEmpty()) return false;
        for (String item : raw.split(",")) {
            if (id.equals(item)) return true;
        }
        return false;
    }

    public static synchronized void markChimedStartedAt(Context ctx, String startedAt) {
        if (ctx == null || startedAt == null || startedAt.trim().isEmpty()) return;
        String id = startedAt.trim().replace(",", "");
        if (id.isEmpty()) return;
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String raw = sp.getString(KEY_CHIMED_STARTED_ATS, "");
        List<String> list = new ArrayList<>();
        if (raw != null && !raw.isEmpty()) {
            for (String item : raw.split(",")) {
                if (!item.isEmpty() && !id.equals(item)) {
                    list.add(item);
                }
            }
        }
        list.add(id);
        while (list.size() > MAX_CHIMED_STARTED_ATS) {
            list.remove(0);
        }
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < list.size(); i++) {
            if (i > 0) sb.append(',');
            sb.append(list.get(i));
        }
        sp.edit().putString(KEY_CHIMED_STARTED_ATS, sb.toString()).apply();
    }

    public static synchronized boolean hasChimedFinishedAt(Context ctx, String finishedAt) {
        if (ctx == null || finishedAt == null || finishedAt.trim().isEmpty()) return false;
        String id = finishedAt.trim();
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String raw = sp.getString(KEY_CHIMED_FINISHED_ATS, "");
        if (raw == null || raw.isEmpty()) return false;
        for (String item : raw.split(",")) {
            if (id.equals(item)) return true;
        }
        return false;
    }

    public static synchronized void markChimedFinishedAt(Context ctx, String finishedAt) {
        if (ctx == null || finishedAt == null || finishedAt.trim().isEmpty()) return;
        String id = finishedAt.trim().replace(",", "");
        if (id.isEmpty()) return;
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String raw = sp.getString(KEY_CHIMED_FINISHED_ATS, "");
        List<String> list = new ArrayList<>();
        if (raw != null && !raw.isEmpty()) {
            for (String item : raw.split(",")) {
                if (!item.isEmpty() && !id.equals(item)) {
                    list.add(item);
                }
            }
        }
        list.add(id);
        while (list.size() > MAX_CHIMED_FINISHED_ATS) {
            list.remove(0);
        }
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < list.size(); i++) {
            if (i > 0) sb.append(',');
            sb.append(list.get(i));
        }
        sp.edit().putString(KEY_CHIMED_FINISHED_ATS, sb.toString()).apply();
    }

    public static boolean isWakeWordEnabled(Context ctx) {
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        return sp.getBoolean(KEY_WAKE_WORD, false);
    }

    public static void setWakeWordEnabled(Context ctx, boolean enabled) {
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        sp.edit().putBoolean(KEY_WAKE_WORD, enabled).apply();
    }

    public static boolean isAutoSpeakEnabled(Context ctx) {
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        return sp.getBoolean(KEY_AUTO_SPEAK, true);
    }

    public static void setAutoSpeakEnabled(Context ctx, boolean enabled) {
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        sp.edit().putBoolean(KEY_AUTO_SPEAK, enabled).apply();
    }

    public static float getContentFontSize(Context ctx) {
        if (ctx == null) return DEFAULT_CONTENT_FONT_SIZE;
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        float val = sp.getFloat(KEY_CONTENT_FONT_SIZE, DEFAULT_CONTENT_FONT_SIZE);
        if (Float.isNaN(val) || Float.isInfinite(val)) return DEFAULT_CONTENT_FONT_SIZE;
        return Math.max(MIN_CONTENT_FONT_SIZE, Math.min(MAX_CONTENT_FONT_SIZE, val));
    }

    public static void setContentFontSize(Context ctx, float sizePx) {
        if (ctx == null) return;
        float clamped = Math.max(MIN_CONTENT_FONT_SIZE, Math.min(MAX_CONTENT_FONT_SIZE, Math.round(sizePx * 2f) / 2f));
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        sp.edit().putFloat(KEY_CONTENT_FONT_SIZE, clamped).apply();
    }

    public static String normalizeThemeId(String raw) {
        if (raw == null) return DEFAULT_UI_THEME;
        String clean = raw.trim().toLowerCase();
        if ("obsidian".equals(clean) || "terminal".equals(clean) || "eyecare".equals(clean) || "frosted".equals(clean)) {
            return clean;
        }
        return DEFAULT_UI_THEME;
    }

    public static String getUiTheme(Context ctx) {
        if (ctx == null) return DEFAULT_UI_THEME;
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        return normalizeThemeId(sp.getString(KEY_UI_THEME, DEFAULT_UI_THEME));
    }

    public static String setUiTheme(Context ctx, String themeId) {
        String clean = normalizeThemeId(themeId);
        if (ctx == null) return clean;
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        sp.edit().putString(KEY_UI_THEME, clean).apply();
        return clean;
    }

    public static String getServerUrl(Context ctx) {
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String saved = sp.getString(KEY_URL, "");
        String defUrl = stripTrailingSlash(BuildConfig.DEFAULT_SERVER_URL);
        if (saved != null && !saved.trim().isEmpty()) {
            String clean = stripTrailingSlash(saved.trim());
            // 若新包启用了专用隔离端口（如 4372），自动把旧保存的共享 4370 迁移到专用端口，防止被另一台 Mac 串连
            if (("http://127.0.0.1:4370".equals(clean) || "http://localhost:4370".equals(clean))
                && defUrl.endsWith(":4372")) {
                sp.edit().putString(KEY_URL, defUrl).apply();
                return defUrl;
            }
            return clean;
        }
        return defUrl;
    }

    public static String getToken(Context ctx) {
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String saved = sp.getString(KEY_TOKEN, "");
        if (saved != null && !saved.trim().isEmpty()) {
            return saved.trim();
        }
        return BuildConfig.DEFAULT_TOKEN;
    }

    public static void save(Context ctx, String url, String token) {
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        sp.edit()
            .putString(KEY_URL, stripTrailingSlash(url == null ? "" : url.trim()))
            .putString(KEY_TOKEN, token == null ? "" : token.trim())
            .apply();
    }

    public static String buildConsoleUrl(Context ctx) {
        String base = getServerUrl(ctx);
        String tok = getToken(ctx);
        String url = base + "/console";
        if (tok != null && !tok.isEmpty()) {
            url += "?token=" + Uri.encode(tok);
        }
        return url;
    }

    private static String stripTrailingSlash(String s) {
        while (s.endsWith("/")) {
            s = s.substring(0, s.length() - 1);
        }
        return s;
    }
}
