package com.quanquan.phoneaiwindow;

import android.app.Activity;
import android.content.BroadcastReceiver;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.util.Base64;
import android.util.Log;

import java.nio.charset.StandardCharsets;

/**
 * 供本机 adb shell（持有 android.permission.DUMP 权限，第三方普通 App 无法调用）
 * 静默写入/清空系统剪贴板，配合系统原生 KEYCODE_PASTE (279) 实现免 ADBKeyboard 中文输入。
 * 全程不切换输入法、不弹界面、不抢焦点、不依赖无障碍服务。
 */
public class ClipboardCommandReceiver extends BroadcastReceiver {
    public static final String ACTION_SET_CLIPBOARD = "com.quanquan.phoneaiwindow.SET_CLIPBOARD";
    private static final String TAG = "PhoneAIClipboard";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) return;
        if (!ACTION_SET_CLIPBOARD.equals(intent.getAction())) return;

        ClipboardManager cm = (ClipboardManager) context.getSystemService(Context.CLIPBOARD_SERVICE);
        if (cm == null) {
            setResultCode(Activity.RESULT_CANCELED);
            setResultData("CLIP_ERR:no_service");
            return;
        }

        try {
            if (intent.getBooleanExtra("clear", false)) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    cm.clearPrimaryClip();
                } else {
                    cm.setPrimaryClip(ClipData.newPlainText("", ""));
                }
                setResultCode(Activity.RESULT_OK);
                setResultData("CLIP_CLEARED");
                return;
            }

            String text = null;
            String b64 = intent.getStringExtra("b64");
            if (b64 != null && !b64.isEmpty()) {
                byte[] raw = Base64.decode(b64, Base64.DEFAULT);
                text = new String(raw, StandardCharsets.UTF_8);
            } else {
                text = intent.getStringExtra("text");
            }
            if (text == null) {
                setResultCode(Activity.RESULT_CANCELED);
                setResultData("CLIP_ERR:empty");
                return;
            }

            cm.setPrimaryClip(ClipData.newPlainText("text", text));
            setResultCode(Activity.RESULT_OK);
            setResultData("CLIP_OK:" + text.length());
        } catch (Throwable err) {
            Log.w(TAG, "Clipboard write failed: " + err.getMessage());
            setResultCode(Activity.RESULT_CANCELED);
            setResultData("CLIP_ERR:" + err.getClass().getSimpleName());
        }
    }
}
