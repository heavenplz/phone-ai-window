package com.quanquan.phoneaiwindow;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;

public final class AppConfig {
    private static final String PREFS = "phone_ai_window_prefs";
    private static final String KEY_URL = "server_url";
    private static final String KEY_TOKEN = "console_token";
    private static final String KEY_WAKE_WORD = "wake_word_enabled";
    private static final String KEY_AUTO_SPEAK = "voice_auto_speak";

    private AppConfig() {}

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

    public static String getServerUrl(Context ctx) {
        SharedPreferences sp = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String saved = sp.getString(KEY_URL, "");
        if (saved != null && !saved.trim().isEmpty()) {
            return stripTrailingSlash(saved.trim());
        }
        return stripTrailingSlash(BuildConfig.DEFAULT_SERVER_URL);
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
