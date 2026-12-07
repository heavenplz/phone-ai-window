package com.quanquan.phoneaiwindow;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.widget.Toast;

/**
 * 透明权限请求页：按 Android 标准流程向用户请求麦克风权限（RECORD_AUDIO），
 * 授权后立即回调 FloatingWindowService 启动语音对话或「Hi Gemini」免提唤醒。
 */
public class VoicePermissionActivity extends Activity {
    public static final String EXTRA_MODE = "voice_mode";
    public static final String MODE_TALK = "talk";
    public static final String MODE_WAKE = "wake";
    private static final int REQ_RECORD_AUDIO = 301;

    private String mode = MODE_TALK;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        String m = getIntent() != null ? getIntent().getStringExtra(EXTRA_MODE) : null;
        if (MODE_WAKE.equals(m)) {
            mode = MODE_WAKE;
        }
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            dispatchGranted();
            finish();
        } else {
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQ_RECORD_AUDIO);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_RECORD_AUDIO && grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
            dispatchGranted();
        } else {
            Toast.makeText(this, "未授麦克风权限，无法使用语音对话或「Hi Gemini」唤醒", Toast.LENGTH_LONG).show();
        }
        finish();
    }

    private void dispatchGranted() {
        Intent svc = new Intent(this, FloatingWindowService.class);
        svc.setAction(MODE_WAKE.equals(mode)
            ? FloatingWindowService.ACTION_ENABLE_WAKE
            : FloatingWindowService.ACTION_VOICE_TALK);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(svc);
            } else {
                startService(svc);
            }
        } catch (Throwable ignored) {}
    }
}
