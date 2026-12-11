package com.quanquan.phoneaiwindow;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.os.Bundle;
import android.widget.Toast;

/**
 * 透明关闭确认弹窗（用于通知栏点击「关闭」时收起通知栏并弹出二次确认，防止误关软件）。
 */
public class CloseConfirmActivity extends Activity {
    private AlertDialog dialog;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        boolean wakeOn = AppConfig.isWakeWordEnabled(this);
        String wakeWord = AppConfig.getActiveWakeWord(this);
        String msg = wakeOn
            ? "确定关闭 AI 悬浮控制窗吗？\n关闭后悬浮球和「" + wakeWord + "」语音唤醒都将停止。"
            : "确定关闭 AI 悬浮控制窗并停止后台服务吗？";

        dialog = new AlertDialog.Builder(this, android.R.style.Theme_Material_Dialog_Alert)
            .setTitle("关闭确认")
            .setMessage(msg)
            .setPositiveButton("确定关闭", (d, which) -> {
                Intent stopIntent = new Intent(this, FloatingWindowService.class);
                stopIntent.setAction(FloatingWindowService.ACTION_STOP);
                try { startService(stopIntent); } catch (Throwable ignored) {}
                Toast.makeText(this, "已关闭悬浮控制窗", Toast.LENGTH_SHORT).show();
                finish();
            })
            .setNegativeButton("取消", (d, which) -> finish())
            .setOnCancelListener(d -> finish())
            .create();
        dialog.show();
    }

    @Override
    protected void onDestroy() {
        super.onDestroy();
        if (dialog != null) {
            try { dialog.dismiss(); } catch (Throwable ignored) {}
            dialog = null;
        }
    }
}
