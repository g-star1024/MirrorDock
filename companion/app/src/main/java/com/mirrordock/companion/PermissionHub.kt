package com.mirrordock.companion

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import androidx.core.content.ContextCompat

/**
 * 权限体检：只报告能通过公开 API 核实的状态。
 *
 * 不做两件事：
 * - 不伪造国产 ROM 的「后台自启动」开关（没有可靠公开判定）；
 * - 不把 MediaProjection 当成一次性授权：它本来就必须在每次镜像前由用户确认，
 *   因此设置页只解释入口，不计入「缺失授权」。
 */
object PermissionHub {

    data class Item(
        val key: String,
        val name: String,
        val reason: String,
        val granted: Boolean,
        val actionLabel: String,
    )

    const val KEY_LISTENER = "listener"
    const val KEY_FILES = "files"
    const val KEY_INSTALL = "install"
    const val KEY_POST_NOTIFICATIONS = "post_notifications"
    const val KEY_CAMERA = "camera"
    const val KEY_BATTERY = "battery"

    fun items(context: Context): List<Item> = listOf(
        Item(
            KEY_LISTENER, "通知使用权", "把新通知镜像到电脑；关闭后停止读取",
            NotificationMirrorService.isListenerGranted(context),
            "去授权",
        ),
        Item(
            KEY_FILES, "文件访问", "查看电脑发来的文件，并把文件放入发送区",
            filesGranted(context), "去授权",
        ),
        Item(
            KEY_INSTALL, "安装未知应用", "再次安装电脑推送的 APK；每次仍需你确认",
            installGranted(context), "去允许",
        ),
        Item(
            KEY_POST_NOTIFICATIONS, "通知权限", "显示常驻连接与传输状态",
            postNotificationsGranted(context), "去允许",
        ),
        Item(
            KEY_CAMERA, "相机（扫码配对）", "扫描电脑端的配对二维码，不拍摄其他内容",
            cameraGranted(context), "去允许",
        ),
        Item(
            KEY_BATTERY, "后台运行", "减少系统省电策略断开常驻连接",
            batteryIgnoringOptimizations(context), "去设置",
        ),
    )

    fun grantedCount(context: Context): Int = items(context).count { it.granted }

    fun filesGranted(context: Context): Boolean = if (Build.VERSION.SDK_INT >= 30) {
        // Android 11–12 也接受 READ_EXTERNAL_STORAGE：此时通过 MediaStore 读下载集合，
        // 写入发送区由 Outbox 的 MediaStore 分支完成；不强迫用户授予「所有文件访问」。
        ReceivedFiles.hasAllFilesAccess() ||
            (Build.VERSION.SDK_INT <= 32 && ContextCompat.checkSelfPermission(
                context, Manifest.permission.READ_EXTERNAL_STORAGE,
            ) == PackageManager.PERMISSION_GRANTED)
    } else {
        ContextCompat.checkSelfPermission(context, Manifest.permission.READ_EXTERNAL_STORAGE) ==
            PackageManager.PERMISSION_GRANTED
    }

    fun installGranted(context: Context): Boolean =
        Build.VERSION.SDK_INT < 26 || context.packageManager.canRequestPackageInstalls()

    fun postNotificationsGranted(context: Context): Boolean =
        Build.VERSION.SDK_INT < 33 || ContextCompat.checkSelfPermission(
            context, Manifest.permission.POST_NOTIFICATIONS,
        ) == PackageManager.PERMISSION_GRANTED

    fun cameraGranted(context: Context): Boolean =
        ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) ==
            PackageManager.PERMISSION_GRANTED

    fun batteryIgnoringOptimizations(context: Context): Boolean {
        val pm = context.getSystemService(PowerManager::class.java) ?: return false
        return pm.isIgnoringBatteryOptimizations(context.packageName)
    }

    /**
     * 打开对应系统页面；运行时权限由 Activity 自行 requestPermissions。
     * 返回 false 表示没有可解析的系统页面，调用方应给出手动路径提示。
     */
    fun openSettings(activity: Activity, key: String): Boolean = runCatching {
        when (key) {
            KEY_LISTENER -> {
                runCatching {
                    NotificationMirrorService.openListenerSettings(activity)
                    true
                }.getOrElse { openAppDetails(activity) }
                true
            }
            KEY_FILES -> {
                if (Build.VERSION.SDK_INT <= 32) false
                else ReceivedFiles.allFilesAccessIntent(activity)?.let { activity.startActivity(it); true } == true
            }
            KEY_INSTALL -> {
                if (Build.VERSION.SDK_INT < 26) true
                else activity.startActivity(
                    Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:${activity.packageName}"),
                    ),
                ).let { true }
            }
            KEY_BATTERY -> {
                val intent = Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
                if (intent.resolveActivity(activity.packageManager) != null) {
                    activity.startActivity(intent)
                    true
                } else {
                    openAppDetails(activity)
                }
            }
            else -> false
        }
    }.getOrDefault(false)

    fun openAppDetails(activity: Activity): Boolean = runCatching {
        activity.startActivity(
            Intent(
                Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                Uri.parse("package:${activity.packageName}"),
            ),
        )
        true
    }.getOrDefault(false)
}
