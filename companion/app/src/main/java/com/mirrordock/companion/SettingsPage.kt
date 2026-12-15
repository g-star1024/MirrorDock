package com.mirrordock.companion

import android.content.Context
import android.content.res.Configuration
import android.view.Gravity
import android.view.View
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatDelegate
import com.mirrordock.companion.Ui.margins

/** 设置 Tab：常驻连接、通知、外观、权限、互信、隐私与诊断。 */
class SettingsPage(
    private val activity: MainActivity,
    private val container: LinearLayout,
) {
    private var logView: TextView? = null
    private var logVisible = false

    fun renderIfVisible() {
        if (activity.currentTab == MainActivity.TAB_SETTINGS) render()
    }

    fun appendLog(line: String) {
        val view = logView ?: return
        view.append(line + "\n")
        if (view.text.length > 24_000) {
            view.text = view.text.subSequence(view.text.length - 20_000, view.text.length)
        }
    }

    fun render() {
        container.removeAllViews()
        logView = null
        container.addView(connectionGroup())
        container.addView(notificationGroup())
        container.addView(generalGroup())
        container.addView(privacyGroup())
        container.addView(aboutGroup())
    }

    private fun group(title: String): LinearLayout {
        val wrapper = Ui.vertical(activity)
        wrapper.addView(Ui.text(activity, title, 12.5f, R.color.text_tertiary, true).apply {
            margins(leftDp = 4, topDp = 4, bottomDp = 7)
        })
        return wrapper
    }

    private fun groupCard(title: String): Pair<LinearLayout, LinearLayout> {
        val wrapper = group(title)
        val card = Ui.card(activity, 6)
        wrapper.addView(card)
        wrapper.margins(bottomDp = 14)
        return wrapper to card
    }

    private fun row(
        card: LinearLayout,
        title: String,
        subtitle: String? = null,
        value: String? = null,
        showChevron: Boolean = true,
        onClick: (() -> Unit)? = null,
        switchChecked: Boolean? = null,
        onToggle: (() -> Unit)? = null,
    ): View {
        val root = LinearLayout(activity).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            minimumHeight = Ui.dp(activity, if (subtitle.isNullOrBlank()) 54 else 66)
            setPadding(Ui.dp(activity, 10), Ui.dp(activity, 9), Ui.dp(activity, 10), Ui.dp(activity, 9))
            if (onClick != null || onToggle != null) {
                isClickable = true
                isFocusable = true
                background = activity.getDrawable(R.drawable.bg_clickable_row)
                setOnClickListener { onToggle?.invoke() ?: onClick?.invoke() }
            }
        }
        val texts = Ui.vertical(activity).apply {
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        texts.addView(Ui.text(activity, title, 14.5f, R.color.text_primary, true))
        if (!subtitle.isNullOrBlank()) {
            texts.addView(Ui.text(activity, subtitle, 12f, R.color.text_secondary).apply {
                setLineSpacing(0f, 1.25f)
                margins(topDp = 3)
            })
        }
        root.addView(texts)
        if (switchChecked != null) {
            root.addView(Ui.switchCompat(activity, switchChecked).apply {
                margins(leftDp = 12)
                contentDescription = title
            })
        } else {
            if (!value.isNullOrBlank()) {
                root.addView(Ui.text(activity, value, 12.5f, R.color.text_tertiary).apply {
                    maxLines = 1
                    margins(leftDp = 8)
                })
            }
            if (showChevron && onClick != null) {
                root.addView(Ui.icon(activity, R.drawable.ic_chevron, 19, R.color.text_tertiary).apply {
                    margins(leftDp = 4)
                })
            }
        }
        card.addView(root)
        return root
    }

    private fun connectionGroup(): View {
        val (wrapper, card) = groupCard("连接")
        val running = LinkState.phase != LinkPhase.IDLE ||
            activity.connState() == MainActivity.ConnState.CONNECTED ||
            activity.connState() == MainActivity.ConnState.CONNECTING
        row(
            card, "常驻连接",
            if (running) activity.connectionDetail().ifBlank { "保持后台加密连接与心跳" }
            else "开启后凭本机互信凭据自动重连；关闭后停止后台通道",
            switchChecked = running,
            onToggle = {
                if (running) activity.stopAllConnections() else activity.startPersistentLink()
                render()
            },
        )
        row(
            card, "当前电脑",
            activity.activeComputer()?.let { "${it.displayName()} · ${it.endpoint()}" } ?: "尚未配对",
            onClick = { activity.selectTab(MainActivity.TAB_DEVICES) },
        )
        return wrapper
    }

    private fun notificationGroup(): View {
        val (wrapper, card) = groupCard("通知")
        val prefs = activity.getSharedPreferences(NotificationMirrorService.PREFS, Context.MODE_PRIVATE)
        val mirror = prefs.getBoolean(NotificationMirrorService.KEY_NOTIFY_MIRROR, false)
        val listener = NotificationMirrorService.isListenerGranted(activity)
        row(
            card, "通知镜像",
            when {
                !listener -> "系统「通知使用权」未授予；点此前往授权，授权后再打开开关"
                mirror -> "新通知经加密通道转发；离线不排队、不补发"
                else -> "默认关闭。开启前需系统授权，可随时在此撤回"
            },
            switchChecked = mirror && listener,
            onToggle = {
                if (!listener) {
                    activity.onPermissionAction(PermissionHub.KEY_LISTENER)
                    activity.toast("在系统列表中找到 MirrorDock 并允许，然后返回打开开关")
                } else {
                    val next = !mirror
                    prefs.edit().putBoolean(NotificationMirrorService.KEY_NOTIFY_MIRROR, next).apply()
                    EventStore.add(
                        activity, AppEvent.TYPE_PERMISSION,
                        if (next) "通知镜像已开启" else "通知镜像已关闭",
                        if (next) "仅在连接在线时转发新通知" else "停止读取并转发新通知",
                        AppEvent.LEVEL_INFO,
                    )
                    activity.updateEventBadges()
                    render()
                }
            },
        )
        val eventNotify = prefs.getBoolean(PersistentConnectionService.KEY_NOTIFY_EVENTS, true)
        row(
            card, "连接与录制提醒",
            "连接中断、电脑开始/结束录制时发送系统通知；不包含通知正文",
            switchChecked = eventNotify,
            onToggle = {
                val next = !eventNotify
                prefs.edit().putBoolean(PersistentConnectionService.KEY_NOTIFY_EVENTS, next).apply()
                render()
            },
        )
        row(
            card, "通知使用权",
            if (listener) "已授权；可在系统设置中随时撤回" else "未授权",
            value = if (listener) "已允许" else "去授权",
            onClick = { activity.onPermissionAction(PermissionHub.KEY_LISTENER) },
        )
        return wrapper
    }

    private fun generalGroup(): View {
        val (wrapper, card) = groupCard("通用与权限")
        row(card, "权限体检", "6 项可核实授权与每次确认的屏幕捕获说明", value = "${PermissionHub.grantedCount(activity)}/6") {
            activity.showPermissionDialog()
        }
        row(card, "外观", "跟随系统、浅色或深色（Aurora v2）", value = appearanceLabel()) {
            showAppearanceDialog()
        }
        row(card, "文件发送区", "下载/MirrorDock；可在文件页查看、打开与安装", value = "固定目录") {
            activity.selectTab(MainActivity.TAB_FILES)
        }
        return wrapper
    }

    private fun privacyGroup(): View {
        val (wrapper, card) = groupCard("互信与隐私")
        val computers = ComputerStore.list(activity)
        row(card, "已信任的电脑", "解除互信需重新扫码；电脑端记录不会被自动删除", value = "${computers.size} 台") {
            showTrustDialog(computers)
        }
        row(card, "隐私与数据边界", "事件/传输记录存于本机；不记录通知正文、剪贴板、配对码或屏幕帧") {
            AlertDialog.Builder(activity)
                .setTitle("隐私与数据边界")
                .setMessage(
                    "• 配对码只用于建立一次性 TLS 互信，不写入日志。\n" +
                        "• 通知镜像默认关闭，可随时关闭或在系统设置撤回授权；离线通知不排队补发。\n" +
                        "• 事件中心只记录连接、配对、文件结果和授权变化；不保存通知正文、剪贴板或配对码。\n" +
                        "• 发送文件是复制到本机 下载/MirrorDock，由电脑端自取，不经过第三方云服务。\n" +
                        "• 崩溃摘要只保存在应用私有目录；只有你在连接后才会报给电脑。\n" +
                        "• 屏幕捕获每次都需要系统弹窗确认。",
                )
                .setPositiveButton(android.R.string.ok, null)
                .show()
        }
        row(card, "清空事件中心", "删除本机事件时间线，不影响电脑端台账") {
            AlertDialog.Builder(activity)
                .setTitle("清空本机事件？")
                .setMessage("此操作不可撤销，已收到的文件不受影响。")
                .setPositiveButton("清空") { _, _ ->
                    EventStore.clear(activity)
                    activity.updateEventBadges()
                    activity.toast("事件中心已清空")
                }
                .setNegativeButton(android.R.string.cancel, null)
                .show()
        }
        return wrapper
    }

    private fun aboutGroup(): View {
        val (wrapper, card) = groupCard("诊断与关于")
        row(
            card, "运行日志",
            if (logVisible) "仅记录连接阶段与错误，不含配对码/通知正文" else "排查连接问题；点击展开",
            value = if (logVisible) "收起" else "展开",
        ) {
            logVisible = !logVisible
            render()
        }
        if (logVisible) {
            val text = Ui.text(activity, activity.logText().ifBlank { "暂无日志" }, 10.5f, R.color.text_secondary).apply {
                setTypeface(android.graphics.Typeface.MONOSPACE)
                setPadding(Ui.dp(activity, 10), Ui.dp(activity, 8), Ui.dp(activity, 10), Ui.dp(activity, 10))
                background = activity.getDrawable(R.drawable.bg_input)
                setTextIsSelectable(true)
            }
            logView = text
            card.addView(text)
        }
        activity.crashText()?.let {
            row(card, "上次崩溃摘要", "保存在本机，可查看、清除或在连接后上报", value = "查看") {
                AlertDialog.Builder(activity)
                    .setTitle("上次崩溃摘要")
                    .setMessage(it.take(12_000))
                    .setPositiveButton(android.R.string.ok, null)
                    .setNegativeButton("清除") { _, _ -> activity.clearCrash(); render() }
                    .show()
            }
        }
        row(card, "版本", "经典 View · Aurora v2；APK 由电脑端发布，安装仍需你确认", value = activity.appVersionLabel(), showChevron = false, onClick = null)
        return wrapper
    }

    private fun showTrustDialog(computers: List<PairedComputer>) {
        if (computers.isEmpty()) {
            activity.toast("还没有已信任的电脑")
            return
        }
        val labels = computers.map { "${it.displayName()} · ${it.endpoint()}" }.toTypedArray()
        AlertDialog.Builder(activity)
            .setTitle("已信任的电脑")
            .setItems(labels) { _, which -> activity.showDeviceMenu(computers[which]) }
            .setNegativeButton(android.R.string.cancel, null)
            .show()
    }

    private fun appearanceLabel(): String = when (Ui.themeMode(activity)) {
        Ui.THEME_LIGHT -> "浅色"
        Ui.THEME_DARK -> "深色"
        else -> "跟随系统"
    }

    private fun showAppearanceDialog() {
        val labels = arrayOf("跟随系统", "浅色", "深色")
        val values = intArrayOf(Ui.THEME_SYSTEM, Ui.THEME_LIGHT, Ui.THEME_DARK)
        val checked = values.indexOf(Ui.themeMode(activity)).coerceAtLeast(0)
        AlertDialog.Builder(activity)
            .setTitle("外观")
            .setSingleChoiceItems(labels, checked) { dialog, which ->
                Ui.setThemeMode(activity, values[which])
                dialog.dismiss()
                activity.recreate()
            }
            .show()
    }
}
