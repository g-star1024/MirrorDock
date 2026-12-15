package com.mirrordock.companion

import android.graphics.Typeface
import android.view.Gravity
import android.view.View
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import com.mirrordock.companion.Ui.margins

/** 设备 Tab：连接状态、快捷操作、权限体检与多电脑台账。 */
class HomePage(
    private val activity: MainActivity,
    private val container: LinearLayout,
) {
    private var groupFilter = ""

    fun render() {
        container.removeAllViews()
        container.addView(buildHero())
        container.addView(buildQuickActions())
        activity.lastCrash?.let { container.addView(buildCrashCard(it)) }
        container.addView(buildHealth())
        container.addView(buildComputers())
        activity.maybeReportLastCrash()
    }

    private fun buildHero(): View {
        val state = activity.connState()
        val hero = Ui.vertical(activity, 20).apply {
            background = activity.getDrawable(R.drawable.bg_hero_gradient)
        }
        val top = Ui.horizontal(activity)
        val statusDot = View(activity).apply {
            background = activity.getDrawable(R.drawable.bg_dot)
            backgroundTintList = android.content.res.ColorStateList.valueOf(
                Ui.color(activity, if (state == MainActivity.ConnState.CONNECTED) R.color.accent_teal else R.color.hero_text_secondary),
            )
            layoutParams = LinearLayout.LayoutParams(Ui.dp(activity, 8), Ui.dp(activity, 8))
        }
        top.addView(statusDot)
        top.addView(Ui.text(activity, stateLabel(state), 13f, R.color.hero_text, true).apply {
            margins(leftDp = 8)
        })
        top.addView(View(activity).apply {
            layoutParams = LinearLayout.LayoutParams(0, 1, 1f)
        })
        top.addView(Ui.text(activity, "端到端加密", 11f, R.color.hero_text_secondary))
        hero.addView(top)

        hero.addView(Ui.text(activity, activity.connectedComputerName(), 20f, R.color.hero_text, true).apply {
            margins(topDp = 16)
        })
        hero.addView(Ui.text(activity, activity.connectionDetail(), 13f, R.color.hero_text_secondary).apply {
            margins(topDp = 6)
            setLineSpacing(0f, 1.3f)
        })

        if (state == MainActivity.ConnState.CONNECTED) {
            val (rtt, duration, _) = activity.connectionMetrics()
            val metrics = Ui.horizontal(activity).apply { margins(topDp = 14) }
            metrics.addView(metric("最近延迟", rtt, 1.4f))
            metrics.addView(metric("本次连接", duration, 1f))
            metrics.addView(metric("通道", "助手通道", 1f))
            hero.addView(metrics)
        }

        val actionLabel = when (state) {
            MainActivity.ConnState.UNPAIRED -> "扫码配对"
            MainActivity.ConnState.OFFLINE -> "重新连接"
            MainActivity.ConnState.CONNECTING -> "正在连接…"
            MainActivity.ConnState.CONNECTED -> "断开连接"
            MainActivity.ConnState.RECONNECTING -> "立即重试"
            MainActivity.ConnState.FAILED -> "重试连接"
        }
        val primary = if (state == MainActivity.ConnState.CONNECTED) {
            Ui.secondaryButton(activity, actionLabel).apply {
                setTextColor(Ui.color(activity, R.color.hero_text))
                background = activity.getDrawable(R.drawable.bg_hero_secondary)
                setOnClickListener { activity.stopAllConnections() }
            }
        } else {
            Ui.primaryButton(activity, actionLabel).apply {
                background = activity.getDrawable(R.drawable.bg_hero_button)
                setTextColor(Ui.color(activity, R.color.hero_button_text))
                isEnabled = state != MainActivity.ConnState.CONNECTING
                alpha = if (state == MainActivity.ConnState.CONNECTING) 0.65f else 1f
                setOnClickListener {
                    when (state) {
                        MainActivity.ConnState.UNPAIRED -> activity.showPairingDialog()
                        MainActivity.ConnState.FAILED -> {
                            val detail = activity.connectionDetail()
                            val canRetrySaved = activity.activeComputer() != null &&
                                !detail.contains("拒绝") && !detail.contains("重新扫码")
                            if (canRetrySaved) activity.retryConnection() else activity.showPairingDialog()
                        }
                        else -> activity.retryConnection()
                    }
                }
            }
        }
        val lp = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
        lp.topMargin = Ui.dp(activity, 16)
        hero.addView(primary, lp)

        if (state == MainActivity.ConnState.FAILED) {
            hero.addView(Ui.text(activity, "重新扫码", 13f, R.color.hero_text).apply {
                gravity = Gravity.CENTER
                minHeight = Ui.dp(activity, 44)
                setOnClickListener { activity.showPairingDialog() }
            })
        }
        hero.margins(bottomDp = 14)
        return hero
    }

    private fun metric(label: String, value: String, weight: Float): View {
        val column = Ui.vertical(activity)
        column.addView(Ui.text(activity, value, 14f, R.color.hero_text, true))
        column.addView(Ui.text(activity, label, 11f, R.color.hero_text_secondary).apply { margins(topDp = 2) })
        val lp = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, weight)
        column.layoutParams = lp
        return column
    }

    private fun stateLabel(state: MainActivity.ConnState): String = when (state) {
        MainActivity.ConnState.UNPAIRED -> "尚未配对"
        MainActivity.ConnState.OFFLINE -> "电脑离线"
        MainActivity.ConnState.CONNECTING -> "正在连接"
        MainActivity.ConnState.CONNECTED -> "已连接"
        MainActivity.ConnState.RECONNECTING -> "自动重连中"
        MainActivity.ConnState.FAILED -> "需要处理"
    }

    private fun buildQuickActions(): View {
        val card = Ui.card(activity, 4)
        val row = Ui.horizontal(activity)
        row.weightSum = 4f
        row.addView(quickAction("发文件", R.drawable.ic_send) { activity.openSendPicker() }, actionLp())
        row.addView(quickAction("通知镜像", R.drawable.ic_bell) {
            activity.selectTab(MainActivity.TAB_SETTINGS)
            activity.toast("在设置中打开「通知镜像」；未授权时会引导前往系统设置")
        }, actionLp())
        row.addView(quickAction("屏幕捕获", R.drawable.ic_cast) { activity.startCaptureFlow() }, actionLp())
        row.addView(quickAction("发剪贴板", R.drawable.ic_clipboard) { activity.sendClipboardToPc() }, actionLp())
        card.addView(row)
        card.margins(bottomDp = 14)
        return card
    }

    private fun actionLp() = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)

    private fun quickAction(label: String, iconRes: Int, onClick: () -> Unit): View {
        val column = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            minimumHeight = Ui.dp(activity, 76)
            setPadding(Ui.dp(activity, 4), Ui.dp(activity, 10), Ui.dp(activity, 4), Ui.dp(activity, 8))
            background = activity.getDrawable(R.drawable.bg_clickable_row)
            isClickable = true
            isFocusable = true
            setOnClickListener { onClick() }
        }
        column.addView(Ui.icon(activity, iconRes, 23, R.color.accent).apply {
            layoutParams = LinearLayout.LayoutParams(Ui.dp(activity, 23), Ui.dp(activity, 23))
        })
        column.addView(Ui.text(activity, label, 11.5f, R.color.text_secondary).apply {
            margins(topDp = 7)
        })
        return column
    }

    private fun buildHealth(): View {
        val items = PermissionHub.items(activity)
        val granted = items.count { it.granted }
        val card = Ui.card(activity)
        val titleRow = Ui.horizontal(activity)
        titleRow.addView(Ui.icon(activity, R.drawable.ic_shield, 20, R.color.accent))
        titleRow.addView(Ui.text(activity, "权限体检", 16f, R.color.text_primary, true).apply {
            margins(leftDp = 8)
        })
        titleRow.addView(View(activity).apply { layoutParams = LinearLayout.LayoutParams(0, 1, 1f) })
        titleRow.addView(Ui.text(activity, "$granted/${items.size}", 15f, R.color.accent_on_tint, true))
        card.addView(titleRow)

        val bar = ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = items.size
            progress = granted
            progressTintList = android.content.res.ColorStateList.valueOf(Ui.color(activity, R.color.accent))
            progressBackgroundTintList = android.content.res.ColorStateList.valueOf(Ui.color(activity, R.color.track))
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, Ui.dp(activity, 6)).apply {
                topMargin = Ui.dp(activity, 12)
            }
        }
        card.addView(bar)

        val missing = items.filterNot { it.granted }
        if (missing.isEmpty()) {
            card.addView(Ui.text(activity, "可检查的权限均已就绪。屏幕捕获仍会在每次镜像前单独征得同意。", 12.5f, R.color.success).apply {
                margins(topDp = 10)
            })
        } else {
            // 最多展示两项，其余进入完整体检弹层。
            missing.take(2).forEach { item ->
                val row = Ui.horizontal(activity).apply {
                    minimumHeight = Ui.dp(activity, 48)
                    isClickable = true
                    isFocusable = true
                    setBackgroundResource(R.drawable.bg_clickable_row)
                    setOnClickListener { activity.onPermissionAction(item.key) }
                }
                row.addView(View(activity).apply {
                    background = activity.getDrawable(R.drawable.bg_perm_dot)
                    layoutParams = LinearLayout.LayoutParams(Ui.dp(activity, 7), Ui.dp(activity, 7))
                })
                row.addView(Ui.text(activity, item.name, 13.5f, R.color.text_primary).apply {
                    margins(leftDp = 10)
                })
                row.addView(View(activity).apply { layoutParams = LinearLayout.LayoutParams(0, 1, 1f) })
                row.addView(Ui.text(activity, item.actionLabel, 12.5f, R.color.accent_on_tint, true))
                card.addView(row)
            }
            if (missing.size > 2) {
                card.addView(Ui.text(activity, "查看全部 ${items.size} 项与授权说明 ›", 12.5f, R.color.text_secondary).apply {
                    minHeight = Ui.dp(activity, 40)
                    gravity = Gravity.CENTER_VERTICAL
                    isClickable = true
                    setOnClickListener { activity.showPermissionDialog() }
                })
            }
        }
        card.margins(bottomDp = 14)
        return card
    }

    private fun buildComputers(): View {
        val computers = ComputerStore.list(activity)
        val card = Ui.card(activity, 16)
        val titleRow = Ui.horizontal(activity)
        titleRow.addView(Ui.text(activity, "我的电脑", 16f, R.color.text_primary, true))
        titleRow.addView(View(activity).apply { layoutParams = LinearLayout.LayoutParams(0, 1, 1f) })
        titleRow.addView(Ui.text(activity, "＋ 配对新电脑", 12.5f, R.color.accent_on_tint, true).apply {
            minHeight = Ui.dp(activity, 44)
            gravity = Gravity.CENTER_VERTICAL
            isClickable = true
            isFocusable = true
            setOnClickListener { activity.showPairingDialog() }
        })
        card.addView(titleRow)

        if (computers.isNotEmpty()) {
            val groups = computers.map { it.group }.filter { it.isNotBlank() }.distinct().sorted()
            if (groups.isNotEmpty()) {
                val scroll = android.widget.HorizontalScrollView(activity).apply {
                    isHorizontalScrollBarEnabled = false
                    layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
                }
                val chips = Ui.horizontal(activity).apply { margins(topDp = 8) }
                chips.addView(Ui.chip(activity, "全部", groupFilter.isBlank()).apply {
                    setOnClickListener { groupFilter = ""; render() }
                    margins(rightDp = 8)
                })
                groups.forEach { group ->
                    chips.addView(Ui.chip(activity, group, groupFilter == group).apply {
                        setOnClickListener { groupFilter = if (groupFilter == group) "" else group; render() }
                        margins(rightDp = 8)
                    })
                }
                scroll.addView(chips)
                card.addView(scroll)
            }
        }

        val visible = if (groupFilter.isBlank()) computers else computers.filter { it.group == groupFilter }
        if (visible.isEmpty()) {
            val empty = Ui.vertical(activity).apply { gravity = Gravity.CENTER }
            empty.addView(Ui.icon(activity, R.drawable.ic_monitor, 34, R.color.text_tertiary).apply {
                layoutParams = LinearLayout.LayoutParams(Ui.dp(activity, 34), Ui.dp(activity, 34))
            })
            empty.addView(Ui.text(activity, if (computers.isEmpty()) "还没有配对的电脑" else "这个分组里还没有电脑", 14f, R.color.text_primary, true).apply {
                margins(topDp = 10)
            })
            empty.addView(Ui.text(activity, "配对后可凭本机互信凭据免扫码重连。", 12f, R.color.text_secondary).apply {
                gravity = Gravity.CENTER
                margins(topDp = 4)
            })
            val btn = Ui.secondaryButton(activity, "扫码配对").apply {
                margins(topDp = 14)
                setOnClickListener { activity.showPairingDialog() }
            }
            empty.addView(btn)
            card.addView(empty.apply { margins(topDp = 12, bottomDp = 8) })
        } else {
            val activeId = ComputerStore.active(activity)?.pairingId
            val connectedId = LinkQuality.currentPairingId
            val onlineNow = activity.connState() == MainActivity.ConnState.CONNECTED
            visible.forEach { computer ->
                card.addView(computerRow(computer, computer.pairingId == activeId, onlineNow && computer.pairingId == connectedId))
            }
        }
        return card
    }

    private fun computerRow(computer: PairedComputer, active: Boolean, online: Boolean): View {
        val row = LinearLayout(activity).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            minimumHeight = Ui.dp(activity, 72)
            setPadding(Ui.dp(activity, 12), Ui.dp(activity, 10), Ui.dp(activity, 6), Ui.dp(activity, 10))
            background = activity.getDrawable(if (active) R.drawable.bg_device_item else R.drawable.bg_clickable_row)
            isClickable = true
            isFocusable = true
            setOnClickListener {
                activity.selectComputer(computer)
                render()
            }
        }
        val iconBox = Ui.vertical(activity).apply {
            gravity = Gravity.CENTER
            background = activity.getDrawable(R.drawable.bg_file_badge)
        }
        iconBox.addView(Ui.icon(activity, R.drawable.ic_monitor, 22, R.color.accent))
        val iconLp = LinearLayout.LayoutParams(Ui.dp(activity, 42), Ui.dp(activity, 42))
        row.addView(iconBox, iconLp)

        val info = Ui.vertical(activity).apply { margins(leftDp = 12, rightDp = 8) }
        val nameRow = Ui.horizontal(activity)
        nameRow.addView(Ui.text(activity, computer.displayName(), 15f, R.color.text_primary, true).apply {
            maxLines = 1
            ellipsize = android.text.TextUtils.TruncateAt.END
        }, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        nameRow.addView(Ui.pill(
            activity,
            if (online) "在线" else if (active) "当前" else "离线",
            when {
                online -> R.color.success
                active -> R.color.accent_on_tint
                else -> R.color.text_tertiary
            },
            when {
                online -> R.color.success_bg
                active -> R.color.accent_tint
                else -> R.color.card_bg_subtle
            },
        ).apply { margins(leftDp = 8) })
        info.addView(nameRow)
        info.addView(Ui.text(activity, computer.endpoint(), 12f, R.color.text_secondary).apply {
            maxLines = 1
            margins(topDp = 3)
        })
        val last = if (computer.lastConnectedAt > 0) "上次连接 ${relativeTime(computer.lastConnectedAt)}" else "尚未连接过"
        info.addView(Ui.text(activity, last, 11f, R.color.text_tertiary).apply { margins(topDp = 2) })
        row.addView(info, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))

        val more = Ui.text(activity, "⋯", 22f, R.color.text_secondary).apply {
            gravity = Gravity.CENTER
            minWidth = Ui.dp(activity, 48)
            minHeight = Ui.dp(activity, 48)
            isClickable = true
            isFocusable = true
            contentDescription = "管理 ${computer.displayName()}"
            setOnClickListener { activity.showDeviceMenu(computer) }
        }
        row.addView(more)
        return row.apply { margins(topDp = 8) }
    }

    private fun buildCrashCard(crash: String): View {
        val card = Ui.card(activity, 16).apply {
            background = activity.getDrawable(R.drawable.bg_danger_card)
        }
        val row = Ui.horizontal(activity)
        row.addView(Ui.text(activity, "发现上次异常退出", 15f, R.color.danger_text, true))
        row.addView(View(activity).apply { layoutParams = LinearLayout.LayoutParams(0, 1, 1f) })
        row.addView(Ui.text(activity, "清除", 13f, R.color.danger_text, true).apply {
            minWidth = Ui.dp(activity, 48)
            minHeight = Ui.dp(activity, 44)
            gravity = Gravity.CENTER
            isClickable = true
            setOnClickListener { activity.clearCrash() }
        })
        card.addView(row)
        card.addView(Ui.text(activity, "崩溃摘要仅保存在本机，可展开查看或在连接后报给电脑。", 12f, R.color.danger_text))
        val detail = Ui.text(activity, crash.take(6000), 10.5f, R.color.text_secondary).apply {
            visibility = View.GONE
            setTypeface(Typeface.MONOSPACE, Typeface.NORMAL)
            margins(topDp = 10)
        }
        val toggle = Ui.text(activity, "查看堆栈", 12.5f, R.color.danger_text, true).apply {
            minHeight = Ui.dp(activity, 44)
            gravity = Gravity.CENTER_VERTICAL
            isClickable = true
            setOnClickListener {
                detail.visibility = if (detail.visibility == View.VISIBLE) View.GONE else View.VISIBLE
                text = if (detail.visibility == View.VISIBLE) "收起堆栈" else "查看堆栈"
            }
        }
        card.addView(toggle)
        card.addView(detail)
        card.margins(bottomDp = 14)
        return card
    }

    private fun relativeTime(epochMs: Long): String {
        val minutes = (System.currentTimeMillis() - epochMs) / 60_000
        return when {
            minutes < 1 -> "刚刚"
            minutes < 60 -> "$minutes 分钟前"
            minutes < 1440 -> "${minutes / 60} 小时前"
            else -> "${minutes / 1440} 天前"
        }
    }
}
