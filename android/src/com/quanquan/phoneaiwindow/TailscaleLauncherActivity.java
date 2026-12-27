package com.quanquan.phoneaiwindow;

import android.app.Activity;
import android.content.ComponentName;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.widget.Toast;

/**
 * 桌面独立「一键连TS」快捷入口：
 * 点击后直接通过 Termux 官方 RUN_COMMAND 接口在后台执行 ~/restart_ts.sh --force，
 * 无需手动输入任何命令。首次使用时会由系统弹出一次标准授权确认。
 */
public class TailscaleLauncherActivity extends Activity {
    private static final String PERM_TERMUX_RUN = "com.termux.permission.RUN_COMMAND";
    private static final int REQ_CODE = 201;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        // 若未装 Termux 但安装了官方独立版 Tailscale（如诺诺/华为手机），直接打开 Tailscale
        if (!isPackageInstalled("com.termux") && isPackageInstalled("com.tailscale.ipn")) {
            openOfficialTailscale();
            finish();
            return;
        }
        if (checkSelfPermission(PERM_TERMUX_RUN) == PackageManager.PERMISSION_GRANTED) {
            triggerTermuxTailscale();
            finish();
        } else {
            requestPermissions(new String[]{PERM_TERMUX_RUN}, REQ_CODE);
        }
    }

    private boolean isPackageInstalled(String pkg) {
        try {
            getPackageManager().getPackageInfo(pkg, 0);
            return true;
        } catch (Throwable ignored) {
            return false;
        }
    }

    private void openOfficialTailscale() {
        try {
            Intent launch = getPackageManager().getLaunchIntentForPackage("com.tailscale.ipn");
            if (launch != null) {
                launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(launch);
                Toast.makeText(this, "已打开 Tailscale，点开启开关即可远程连上 Mac", Toast.LENGTH_LONG).show();
                return;
            }
        } catch (Throwable ignored) {}
        Toast.makeText(this, "未检测到 Tailscale，请先安装", Toast.LENGTH_SHORT).show();
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_CODE && grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
            triggerTermuxTailscale();
        } else {
            openTermuxFallback("未授后台运行权限，已为你直接打开 Termux（将自动启动）");
        }
        finish();
    }

    private void triggerTermuxTailscale() {
        try {
            Intent i = new Intent();
            i.setClassName("com.termux", "com.termux.app.RunCommandService");
            i.setAction("com.termux.RUN_COMMAND");
            i.putExtra("com.termux.RUN_COMMAND_PATH", "/data/data/com.termux/files/home/restart_ts.sh");
            i.putExtra("com.termux.RUN_COMMAND_ARGUMENTS", new String[]{"--force"});
            i.putExtra("com.termux.RUN_COMMAND_WORKDIR", "/data/data/com.termux/files/home");
            i.putExtra("com.termux.RUN_COMMAND_BACKGROUND", true);
            ComponentName started;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                started = startForegroundService(i);
            } else {
                started = startService(i);
            }
            if (started == null) {
                // 手机重启后若 Termux 未在运行，Moto 后台自启动策略会拦截 startService 并返回 null（不抛异常），直接打开 Termux 自动触发 .bashrc 启动
                openTermuxFallback("已打开 Termux 自动启动 Tailscale");
                return;
            }
            Toast.makeText(this, "正在后台启动 Tailscale，约 10 秒自动连上 Mac", Toast.LENGTH_LONG).show();
        } catch (Throwable err) {
            openTermuxFallback("已打开 Termux 自动启动 Tailscale");
        }
    }

    private void openTermuxFallback(String msg) {
        try {
            Intent launch = getPackageManager().getLaunchIntentForPackage("com.termux");
            if (launch != null) {
                launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(launch);
            }
            Toast.makeText(this, msg, Toast.LENGTH_LONG).show();
        } catch (Throwable ignored) {
            Toast.makeText(this, "未检测到 Termux，请先安装 Termux", Toast.LENGTH_SHORT).show();
        }
    }
}
