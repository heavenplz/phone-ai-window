package com.quanquan.phoneaiwindow;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.provider.Settings;
import android.util.Log;

/**
 * 手机重启解锁或应用覆盖升级后，自动以最小化小圆点恢复 AI 控制窗前台服务（零无障碍权限）。
 */
public class BootReceiver extends BroadcastReceiver {
    private static final String TAG = "PhoneAIBoot";

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null) return;
        String action = intent.getAction();
        if (!Intent.ACTION_BOOT_COMPLETED.equals(action)
            && !Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)) {
            return;
        }
        if (!Settings.canDrawOverlays(context)) {
            return;
        }
        try {
            Intent svc = new Intent(context, FloatingWindowService.class);
            svc.setAction(FloatingWindowService.ACTION_MINIMIZE);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(svc);
            } else {
                context.startService(svc);
            }
            Log.i(TAG, "Auto-started FloatingWindowService (minimized) on " + action);
        } catch (Throwable err) {
            Log.w(TAG, "Auto-start skipped on " + action + ": " + err.getMessage());
        }
    }
}
