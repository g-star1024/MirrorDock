package com.mirrordock.companion

import android.view.Gravity
import android.view.View
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import androidx.appcompat.app.AlertDialog
import com.mirrordock.companion.Ui.margins
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/** 动态 Tab：本机连接/配对/传输/权限事件时间线。 */
class ActivityPage(
    private val activity: MainActivity,
    private val container: LinearLayout,
) {
    private var filter = "all"

    fun renderIfVisible() {
        if (activity.currentTab == MainActivity.TAB_ACTIVITY) render()
    }

    fun render() {
        container.removeAllViews()
        container.addView(buildNotice())
        container.addView(buildFilterChips())
        container.addView(buildTimeline())
    }

    private fun buildNotice(): View {
        val prefs = activity.getSharedPreferences(NotificationMirrorService.PREFS, android.content.Context.MODE_PRIVATE)
        val mirrorOn = prefs.getBoolean(NotificationMirrorService.KEY_NOTIFY_MIRROR, false)
        val granted = NotificationMirrorService.isListenerGranted(activity)
        if (mirrorOn && granted) return View(activity).apply {
            layoutParams = LinearLayout.LayoutParams(0, 0)
        }
        val card = Ui.card(activity)
        val title = when {
            !granted -> "通知镜像尚未授权"
            !mirrorOn -> "通知镜像已关闭"
            else -> "通知镜像待授权"
        }
        val desc = "开启后，新通知会经加密通道转发到电脑；通知正文不写入本机事件中心。"
        card.addView(Ui.text(activity, title, 15f, R.color.text_primary, true))
        card.addView(Ui.text(activity, desc, 12f, R.color.text_secondary).apply {
            setLineSpacing(0f, 1.3f)
            margins(topDp = 5)
        })
        val action = Ui.secondaryButton(activity, if (granted) "去开启" else "去授权").apply {
            margins(topDp = 12)
            setOnClickListener {
                activity.selectTab(MainActivity.TAB_SETTINGS)
                if (!granted) activity.onPermissionAction(PermissionHub.KEY_LISTENER)
            }
        }
        card.addView(action)
        card.margins(bottomDp = 14)
        return card
    }

    private fun buildFilterChips(): View {
        val filters = listOf(
            "all" to "全部",
            AppEvent.TYPE_CONNECTION to "连接",
            AppEvent.TYPE_TRANSFER to "传输",
            AppEvent.TYPE_PAIRING to "配对",
            AppEvent.TYPE_OTHER to "其他",
        )
        val scroll = HorizontalScrollView(activity).apply {
            isHorizontalScrollBarEnabled = false
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
        }
        val row = Ui.horizontal(activity).apply { margins(bottomDp = 10) }
        filters.forEach { (value, label) ->
            row.addView(Ui.chip(activity, label, filter == value).apply {
                setOnClickListener { filter = value; render() }
                margins(rightDp = 8)
            })
        }
        scroll.addView(row)
        return scroll
    }

    private fun buildTimeline(): View {
        val events = EventStore.list(activity)
            .filter { filter == "all" || it.type == filter || (filter == AppEvent.TYPE_OTHER && it.type == AppEvent.TYPE_PERMISSION) }
        val card = Ui.card(activity)
        val titleRow = Ui.horizontal(activity)
        titleRow.addView(Ui.text(activity, "事件时间线", 16f, R.color.text_primary, true))
        titleRow.addView(View(activity).apply { layoutParams = LinearLayout.LayoutParams(0, 1, 1f) })
        if (events.isNotEmpty()) {
            titleRow.addView(Ui.text(activity, "清空", 12.5f, R.color.danger).apply {
                minWidth = Ui.dp(activity, 48)
                minHeight = Ui.dp(activity, 44)
                gravity = Gravity.CENTER
                isClickable = true
                setOnClickListener { confirmClear() }
            })
        }
        card.addView(titleRow)
        card.addView(Ui.text(activity, "只记录连接、配对、文件结果与授权变化；不记录通知正文、剪贴板或配对码。", 11.5f, R.color.text_tertiary).apply {
            setLineSpacing(0f, 1.3f)
            margins(topDp = 3, bottomDp = 8)
        })

        if (events.isEmpty()) {
            val empty = Ui.vertical(activity).apply {
                gravity = Gravity.CENTER
                setPadding(0, Ui.dp(activity, 30), 0, Ui.dp(activity, 26))
            }
            empty.addView(Ui.icon(activity, R.drawable.ic_activity, 34, R.color.text_tertiary))
            empty.addView(Ui.text(activity, "暂无事件", 14f, R.color.text_primary, true).apply { margins(topDp = 10) })
            empty.addView(Ui.text(activity, "连接电脑、发送文件后的结果会出现在这里", 12f, R.color.text_secondary).apply {
                gravity = Gravity.CENTER
                margins(topDp = 4)
            })
            card.addView(empty)
            return card
        }

        var lastDay = ""
        events.take(100).forEach { event ->
            val day = dayLabel(event.at)
            if (day != lastDay) {
                lastDay = day
                card.addView(Ui.text(activity, day, 12f, R.color.text_tertiary, true).apply {
                    margins(topDp = 12, bottomDp = 4)
                })
            }
            card.addView(eventRow(event))
        }
        return card
    }

    private fun eventRow(event: AppEvent): View {
        val row = Ui.horizontal(activity).apply {
            minimumHeight = Ui.dp(activity, 58)
            setPadding(Ui.dp(activity, 4), Ui.dp(activity, 9), Ui.dp(activity, 4), Ui.dp(activity, 9))
            isClickable = true
            isFocusable = true
            setBackgroundResource(R.drawable.bg_clickable_row)
            setOnClickListener {
                AlertDialog.Builder(activity)
                    .setTitle(event.title)
                    .setMessage(buildString {
                        if (event.detail.isNotBlank()) append(event.detail).append("\n\n")
                        append(SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.getDefault()).format(Date(event.at)))
                    })
                    .setPositiveButton(android.R.string.ok, null)
                    .show()
            }
        }
        val dot = View(activity).apply {
            background = activity.getDrawable(R.drawable.bg_dot)
            backgroundTintList = android.content.res.ColorStateList.valueOf(
                Ui.color(activity, when (event.level) {
                    AppEvent.LEVEL_SUCCESS -> R.color.success
                    AppEvent.LEVEL_WARNING -> R.color.warn
                    AppEvent.LEVEL_DANGER -> R.color.danger
                    else -> R.color.accent
                }),
            )
            layoutParams = LinearLayout.LayoutParams(Ui.dp(activity, 9), Ui.dp(activity, 9))
        }
        row.addView(dot)
        val info = Ui.vertical(activity).apply { margins(leftDp = 12, rightDp = 8) }
        info.addView(Ui.text(activity, event.title, 14f, R.color.text_primary, true).apply { maxLines = 2 })
        if (event.detail.isNotBlank()) {
            info.addView(Ui.text(activity, event.detail, 12f, R.color.text_secondary).apply {
                maxLines = 2
                margins(topDp = 3)
            })
        }
        row.addView(info, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        row.addView(Ui.text(activity, timeLabel(event.at), 11f, R.color.text_tertiary))
        return row
    }

    private fun confirmClear() {
        AlertDialog.Builder(activity)
            .setTitle("清空本机事件？")
            .setMessage("只清除此手机上的事件展示，不影响电脑端记录，也不会删除已收到的文件。此操作不可撤销。")
            .setPositiveButton("清空") { _, _ ->
                EventStore.clear(activity)
                activity.updateEventBadges()
                render()
            }
            .setNegativeButton(android.R.string.cancel, null)
            .show()
    }

    private fun dayLabel(at: Long): String {
        val now = java.util.Calendar.getInstance()
        val then = java.util.Calendar.getInstance().apply { timeInMillis = at }
        val sameDay = now.get(java.util.Calendar.YEAR) == then.get(java.util.Calendar.YEAR) &&
            now.get(java.util.Calendar.DAY_OF_YEAR) == then.get(java.util.Calendar.DAY_OF_YEAR)
        if (sameDay) return "今天"
        now.add(java.util.Calendar.DAY_OF_YEAR, -1)
        val yesterday = now.get(java.util.Calendar.YEAR) == then.get(java.util.Calendar.YEAR) &&
            now.get(java.util.Calendar.DAY_OF_YEAR) == then.get(java.util.Calendar.DAY_OF_YEAR)
        return if (yesterday) "昨天" else SimpleDateFormat("MM月dd日", Locale.getDefault()).format(Date(at))
    }

    private fun timeLabel(at: Long): String =
        SimpleDateFormat("HH:mm", Locale.getDefault()).format(Date(at))
}
