package com.mirrordock.companion

import android.Manifest
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.text.Editable
import android.text.TextWatcher
import android.view.Gravity
import android.view.View
import android.widget.EditText
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.content.ContextCompat
import com.mirrordock.companion.Ui.margins
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale

/** 文件 Tab：电脑发来的文件（搜索/筛选/排序/分组）+ 真实发送记录。 */
class FilesPage(
    private val activity: MainActivity,
    private val container: LinearLayout,
) {
    private enum class Segment { RECEIVED, TRANSFERS }
    private enum class Sort(val label: String, val short: String) {
        TIME_DESC("最近修改优先", "最近优先"), TIME_ASC("最早修改优先", "最早优先"), SIZE_DESC("文件从大到小", "从大到小"), NAME("按文件名", "文件名")
    }

    private var segment = Segment.RECEIVED
    private var filter = "all"
    private var sort = Sort.TIME_DESC
    private var query = ""
    private var entries: List<ReceivedFiles.Entry> = emptyList()
    private var loaded = false
    private var loading = false
    private var resultsHolder: LinearLayout? = null
    private var emptyHolder: LinearLayout? = null

    fun onSelected() {
        render()
        if (segment == Segment.RECEIVED) ensurePermissionAndLoad()
    }

    fun onResume() {
        if (PermissionHub.filesGranted(activity)) loadFiles()
    }

    fun refreshIfVisible() {
        if (activity.currentTab == MainActivity.TAB_FILES) render()
    }

    private fun ensurePermissionAndLoad() {
        if (Build.VERSION.SDK_INT <= 32 && !PermissionHub.filesGranted(activity)) {
            if (!activity.shouldShowRequestPermissionRationale(Manifest.permission.READ_EXTERNAL_STORAGE)) {
                activity.requestPermissions(arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE), 45)
                return
            }
        }
        if (PermissionHub.filesGranted(activity) || Build.VERSION.SDK_INT >= 29) loadFiles()
    }

    private fun loadFiles() {
        if (loading) return
        loading = true
        Thread {
            val result = runCatching { ReceivedFiles.list(activity) }.getOrDefault(emptyList())
            activity.runOnUiThread {
                entries = result
                loaded = true
                loading = false
                if (activity.currentTab == MainActivity.TAB_FILES) render()
            }
        }.start()
    }

    fun render() {
        container.removeAllViews()
        container.addView(buildSendCard())
        container.addView(buildSegments())
        if (segment == Segment.RECEIVED) container.addView(buildReceivedCard())
        else container.addView(buildTransfersCard())
    }

    private fun buildSendCard(): View {
        val card = Ui.card(activity)
        val row = Ui.horizontal(activity)
        val iconBox = Ui.vertical(activity).apply {
            gravity = Gravity.CENTER
            background = activity.getDrawable(R.drawable.bg_file_badge)
        }
        iconBox.addView(Ui.icon(activity, R.drawable.ic_send, 21, R.color.accent))
        row.addView(iconBox, LinearLayout.LayoutParams(Ui.dp(activity, 42), Ui.dp(activity, 42)))
        val info = Ui.vertical(activity).apply { margins(leftDp = 12) }
        info.addView(Ui.text(activity, "把文件放到电脑可取的位置", 15f, R.color.text_primary, true))
        info.addView(Ui.text(activity, "复制到 下载/MirrorDock，电脑端「工具」页刷新后取回；不经云端。", 12f, R.color.text_secondary).apply {
            setLineSpacing(0f, 1.25f)
            margins(topDp = 4)
        })
        row.addView(info, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        card.addView(row)
        val send = Ui.primaryButton(activity, "选择文件发送").apply {
            margins(topDp = 14)
            setOnClickListener { activity.openSendPicker() }
        }
        card.addView(send)
        card.margins(bottomDp = 14)
        return card
    }

    private fun buildSegments(): View {
        val row = LinearLayout(activity).apply {
            orientation = LinearLayout.HORIZONTAL
            background = activity.getDrawable(R.drawable.bg_search)
            setPadding(4, 4, 4, 4)
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT,
            )
        }
        row.addView(segmentButton("收到的文件", segment == Segment.RECEIVED) {
            segment = Segment.RECEIVED; render(); ensurePermissionAndLoad()
        }, LinearLayout.LayoutParams(0, Ui.dp(activity, 42), 1f))
        row.addView(segmentButton("发送记录", segment == Segment.TRANSFERS) {
            segment = Segment.TRANSFERS; render()
        }, LinearLayout.LayoutParams(0, Ui.dp(activity, 42), 1f))
        row.margins(bottomDp = 14)
        return row
    }

    private fun segmentButton(label: String, selected: Boolean, onClick: () -> Unit): TextView =
        Ui.text(activity, label, 13.5f, if (selected) R.color.accent_on_tint else R.color.text_secondary, selected).apply {
            gravity = Gravity.CENTER
            background = if (selected) activity.getDrawable(R.drawable.bg_nav_item) else null
            isClickable = true
            isFocusable = true
            setOnClickListener { onClick() }
        }

    private fun buildReceivedCard(): View {
        val card = Ui.card(activity, 16)
        val titleRow = Ui.horizontal(activity)
        titleRow.addView(Ui.text(activity, "电脑发来的文件", 16f, R.color.text_primary, true))
        titleRow.addView(View(activity).apply { layoutParams = LinearLayout.LayoutParams(0, 1, 1f) })
        titleRow.addView(Ui.text(activity, "排序 · ${sort.short}", 12f, R.color.accent_on_tint).apply {
            minHeight = Ui.dp(activity, 44)
            gravity = Gravity.CENTER_VERTICAL
            isClickable = true
            setOnClickListener { showSortDialog() }
        })
        titleRow.addView(Ui.text(activity, "刷新", 12f, R.color.accent_on_tint, true).apply {
            minWidth = Ui.dp(activity, 44)
            minHeight = Ui.dp(activity, 44)
            gravity = Gravity.CENTER
            isClickable = true
            setOnClickListener { loadFiles() }
        })
        card.addView(titleRow)

        val search = LinearLayout(activity).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            background = activity.getDrawable(R.drawable.bg_search)
            setPadding(Ui.dp(activity, 12), 0, Ui.dp(activity, 8), 0)
            minimumHeight = Ui.dp(activity, 46)
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT,
            )
        }
        search.addView(Ui.icon(activity, R.drawable.ic_search, 19, R.color.text_tertiary))
        val input = EditText(activity).apply {
            hint = "搜索文件名"
            setText(query)
            setSingleLine(true)
            textSize = 13.5f
            background = null
            setTextColor(Ui.color(activity, R.color.text_primary))
            setHintTextColor(Ui.color(activity, R.color.text_tertiary))
            addTextChangedListener(object : TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) = Unit
                override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) = Unit
                override fun afterTextChanged(s: Editable?) {
                    query = s?.toString().orEmpty()
                    renderResultsOnly()
                }
            })
        }
        search.addView(input, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
            leftMargin = Ui.dp(activity, 8)
        })
        if (query.isNotEmpty()) {
            search.addView(Ui.text(activity, "清除", 12f, R.color.accent_on_tint).apply {
                minWidth = Ui.dp(activity, 44)
                minHeight = Ui.dp(activity, 44)
                gravity = Gravity.CENTER
                isClickable = true
                setOnClickListener { query = ""; render() }
            })
        }
        card.addView(search.apply { margins(topDp = 10) })

        val filters = listOf("all" to "全部", "apk" to "安装包", "img" to "图片", "doc" to "文档", "video" to "视频")
        val scroll = HorizontalScrollView(activity).apply {
            isHorizontalScrollBarEnabled = false
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)
        }
        val chipRow = Ui.horizontal(activity).apply { margins(topDp = 10) }
        filters.forEach { (value, label) ->
            chipRow.addView(Ui.chip(activity, label, filter == value).apply {
                setOnClickListener { filter = value; render() }
                margins(rightDp = 8)
            })
        }
        scroll.addView(chipRow)
        card.addView(scroll)

        val holder = Ui.vertical(activity).apply { margins(topDp = 8) }
        resultsHolder = holder
        card.addView(holder)
        renderResultsOnly()
        return card
    }

    /** 只重建结果区：搜索输入框不会因每敲一个字失焦。 */
    private fun renderResultsOnly() {
        val holder = resultsHolder ?: return
        holder.removeAllViews()
        val permissionOk = PermissionHub.filesGranted(activity)
        if (!permissionOk) {
            holder.addView(permissionEmpty())
            return
        }
        if (!loaded && loading) {
            holder.addView(simpleEmpty("正在读取文件…", "只读取 下载/MirrorDock 目录"))
            return
        }
        val visible = filteredEntries()
        if (visible.isEmpty()) {
            holder.addView(
                if (query.isNotBlank() || filter != "all")
                    simpleEmpty("没有匹配的文件", "换个关键词或清除类型筛选")
                else simpleEmpty(
                    if (PermissionHub.filesGranted(activity)) "还没有收到文件" else "暂时无法读取文件",
                    if (PermissionHub.filesGranted(activity)) "电脑端推送后，文件会出现在 下载/MirrorDock"
                    else "授予文件访问后可查看电脑发来的文件",
                    actionLabel = if (PermissionHub.filesGranted(activity)) null else "去授权",
                    onAction = { activity.onPermissionAction(PermissionHub.KEY_FILES) },
                ),
            )
            return
        }
        grouped(visible).forEach { (group, items) ->
            holder.addView(Ui.text(activity, group, 12f, R.color.text_tertiary, true).apply {
                margins(topDp = 14, bottomDp = 2)
            })
            items.forEach { entry -> holder.addView(fileRow(entry)) }
        }
    }

    private fun filteredEntries(): List<ReceivedFiles.Entry> {
        val q = query.trim().lowercase(Locale.getDefault())
        val filtered = entries.filter { entry ->
            val matchesQuery = q.isEmpty() || entry.name.lowercase(Locale.getDefault()).contains(q)
            val ext = entry.name.substringAfterLast('.', "").lowercase(Locale.getDefault())
            val matchesType = when (filter) {
                "apk" -> entry.isApk
                "img" -> ext in setOf("jpg", "jpeg", "png", "gif", "webp", "heic", "bmp")
                "doc" -> ext in setOf("pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "md", "csv", "zip", "rar", "7z")
                "video" -> ext in setOf("mp4", "mov", "mkv", "avi", "webm")
                else -> true
            }
            matchesQuery && matchesType
        }
        return when (sort) {
            Sort.TIME_DESC -> filtered.sortedByDescending { it.modifiedAt }
            Sort.TIME_ASC -> filtered.sortedBy { it.modifiedAt }
            Sort.SIZE_DESC -> filtered.sortedByDescending { it.size }
            Sort.NAME -> filtered.sortedBy { it.name.lowercase(Locale.getDefault()) }
        }
    }

    private fun grouped(items: List<ReceivedFiles.Entry>): List<Pair<String, List<ReceivedFiles.Entry>>> {
        val startToday = Calendar.getInstance().apply {
            set(Calendar.HOUR_OF_DAY, 0); set(Calendar.MINUTE, 0)
            set(Calendar.SECOND, 0); set(Calendar.MILLISECOND, 0)
        }.timeInMillis
        val startWeek = startToday - 6L * 86_400_000L
        return items.groupBy { entry ->
            when {
                entry.modifiedAt >= startToday -> "今天"
                entry.modifiedAt >= startWeek -> "近 7 天"
                else -> "更早"
            }
        }.toList()
    }

    private fun fileRow(entry: ReceivedFiles.Entry): View {
        val row = Ui.horizontal(activity).apply {
            minimumHeight = Ui.dp(activity, 64)
            setPadding(Ui.dp(activity, 8), Ui.dp(activity, 8), Ui.dp(activity, 8), Ui.dp(activity, 8))
            background = activity.getDrawable(R.drawable.bg_file_row)
            isClickable = true
            isFocusable = true
            setOnClickListener { openEntry(entry) }
        }
        val badge = Ui.pill(
            activity,
            if (entry.isApk) "APK" else extensionLabel(entry.name),
            R.color.accent_on_tint, R.color.file_badge_bg,
        )
        row.addView(badge)
        val info = Ui.vertical(activity).apply { margins(leftDp = 12, rightDp = 8) }
        info.addView(Ui.text(activity, entry.name, 14f, R.color.text_primary, true).apply {
            maxLines = 1
            ellipsize = android.text.TextUtils.TruncateAt.MIDDLE
        })
        info.addView(Ui.text(activity, "${formatSize(entry.size)} · ${formatTime(entry.modifiedAt)}", 11.5f, R.color.text_secondary).apply {
            margins(topDp = 3)
        })
        row.addView(info, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
        row.addView(Ui.text(activity, if (entry.isApk) "安装" else "打开", 12.5f, R.color.accent_on_tint, true))
        return row.apply { margins(topDp = 6) }
    }

    private fun openEntry(entry: ReceivedFiles.Entry) {
        if (entry.isApk && !PermissionHub.installGranted(activity)) {
            activity.toast("请先允许安装未知应用；安装前系统仍会再次确认")
            activity.onPermissionAction(PermissionHub.KEY_INSTALL)
            return
        }
        val ok = ReceivedFiles.open(activity, entry)
        if (!ok) activity.toast("没有可打开此文件的应用，或文件已被移动")
    }

    private fun buildTransfersCard(): View {
        val records = TransferStore.list(activity)
        val card = Ui.card(activity)
        val titleRow = Ui.horizontal(activity)
        titleRow.addView(Ui.text(activity, "本机发送记录", 16f, R.color.text_primary, true))
        titleRow.addView(View(activity).apply { layoutParams = LinearLayout.LayoutParams(0, 1, 1f) })
        if (records.isNotEmpty()) {
            titleRow.addView(Ui.text(activity, "清空", 12.5f, R.color.danger).apply {
                minWidth = Ui.dp(activity, 48)
                minHeight = Ui.dp(activity, 44)
                gravity = Gravity.CENTER
                isClickable = true
                setOnClickListener {
                    androidx.appcompat.app.AlertDialog.Builder(activity)
                        .setTitle("清空发送记录？")
                        .setMessage("只清除本机记录，不会删除已放入发送区的文件。")
                        .setPositiveButton("清空") { _, _ -> TransferStore.clear(activity); render() }
                        .setNegativeButton(android.R.string.cancel, null)
                        .show()
                }
            })
        }
        card.addView(titleRow)
        card.addView(Ui.text(
            activity,
            "记录「是否已复制到发送区」，不代表电脑已接收；当前没有网络传输进度。",
            12f, R.color.text_secondary,
        ).apply { setLineSpacing(0f, 1.25f); margins(topDp = 4, bottomDp = 8) })

        if (records.isEmpty()) {
            card.addView(simpleEmpty("还没有发送记录", "选择文件后，成功与失败结果都会留在这里"))
        } else {
            records.take(50).forEach { record -> card.addView(transferRow(record)) }
        }
        return card
    }

    private fun transferRow(record: TransferRecord): View {
        val column = Ui.vertical(activity).apply {
            setPadding(0, Ui.dp(activity, 10), 0, Ui.dp(activity, 10))
        }
        val row = Ui.horizontal(activity)
        row.addView(Ui.text(
            activity,
            if (record.isSuccess) "已放入发送区" else "复制失败",
            11f,
            if (record.isSuccess) R.color.success else R.color.danger_text,
            true,
        ))
        row.addView(View(activity).apply { layoutParams = LinearLayout.LayoutParams(0, 1, 1f) })
        row.addView(Ui.text(activity, formatTime(record.at), 11f, R.color.text_tertiary))
        column.addView(row)
        column.addView(Ui.text(activity, record.name, 14f, R.color.text_primary, true).apply {
            maxLines = 1
            ellipsize = android.text.TextUtils.TruncateAt.MIDDLE
            margins(topDp = 5)
        })
        column.addView(Ui.text(
            activity,
            "${formatSize(record.size)} · ${record.detail}",
            11.5f,
            if (record.isFailed) R.color.danger_text else R.color.text_secondary,
        ).apply { margins(topDp = 3) })
        if (record.isFailed) {
            val retry = Ui.secondaryButton(activity, "重试复制").apply {
                minHeight = Ui.dp(activity, 44)
                margins(topDp = 8)
                setOnClickListener { retry(record) }
            }
            column.addView(retry)
        }
        column.addView(Ui.divider(activity).apply { margins(topDp = 8) })
        return column
    }

    fun sendUris(uris: List<Uri>) {
        activity.toast("正在复制 ${uris.size} 个文件…")
        Thread {
            val results = Outbox.sendDetailed(activity, uris)
            results.forEach { item ->
                TransferStore.add(activity, item.name, item.size, item.success, item.message, item.uri.toString())
            }
            val sent = results.count { it.success }
            val failed = results.size - sent
            if (sent > 0) {
                activity.pushLinkLine("{\"type\":\"files_changed\"}")
                EventStore.add(
                    activity, AppEvent.TYPE_TRANSFER,
                    "$sent 个文件已放入发送区",
                    "电脑端打开「工具」页刷新即可取回", AppEvent.LEVEL_SUCCESS,
                )
            }
            if (failed > 0) {
                EventStore.add(
                    activity, AppEvent.TYPE_TRANSFER,
                    "$failed 个文件复制失败",
                    results.filterNot { it.success }.take(3).joinToString("、") { it.name },
                    AppEvent.LEVEL_DANGER,
                )
            }
            activity.runOnUiThread {
                activity.toast(
                    when {
                        failed == 0 -> "已放入发送区：$sent 个文件"
                        sent > 0 -> "成功 $sent 个，失败 $failed 个；可在发送记录中重试"
                        else -> "复制失败，请检查文件访问权限后重试"
                    },
                )
                segment = Segment.TRANSFERS
                loaded = false
                activity.refreshAll()
            }
        }.start()
    }

    private fun retry(record: TransferRecord) {
        val raw = record.sourceUri
        if (raw.isBlank()) {
            activity.toast("原文件授权未保留，请重新选择文件")
            activity.openSendPicker()
            return
        }
        val uri = runCatching { Uri.parse(raw) }.getOrNull()
        if (uri == null) {
            activity.toast("原文件位置无效，请重新选择")
            return
        }
        Thread {
            val result = Outbox.sendDetailed(activity, listOf(uri)).firstOrNull()
            if (result != null) {
                TransferStore.updateResult(activity, record.id, result.success, result.message)
                if (result.success) activity.pushLinkLine("{\"type\":\"files_changed\"}")
            }
            activity.runOnUiThread {
                activity.toast(if (result?.success == true) "已重新放入发送区" else "重试失败：请重新选择原文件或检查授权")
                render()
                activity.updateEventBadges()
            }
        }.start()
    }

    private fun showSortDialog() {
        val values = Sort.entries.toTypedArray()
        val labels = values.map { it.label }.toTypedArray()
        val checked = values.indexOf(sort)
        androidx.appcompat.app.AlertDialog.Builder(activity)
            .setTitle("排序方式")
            .setSingleChoiceItems(labels, checked) { dialog, which ->
                sort = values[which]
                dialog.dismiss()
                render()
            }
            .show()
    }

    private fun permissionEmpty(): View = simpleEmpty(
        "需要文件访问权限",
        "用于列出并打开 下载/MirrorDock 中的文件；不会扫描其他目录。",
        actionLabel = "授予读取权限",
        onAction = { activity.onPermissionAction(PermissionHub.KEY_FILES) },
    )

    private fun simpleEmpty(
        title: String,
        subtitle: String,
        actionLabel: String? = null,
        onAction: (() -> Unit)? = null,
    ): View = Ui.vertical(activity).apply {
        gravity = Gravity.CENTER
        setPadding(Ui.dp(activity, 16), Ui.dp(activity, 28), Ui.dp(activity, 16), Ui.dp(activity, 24))
        addView(Ui.text(activity, title, 14f, R.color.text_primary, true).apply { gravity = Gravity.CENTER })
        addView(Ui.text(activity, subtitle, 12f, R.color.text_secondary).apply {
            gravity = Gravity.CENTER
            setLineSpacing(0f, 1.3f)
            margins(topDp = 6)
        })
        if (actionLabel != null && onAction != null) {
            addView(Ui.secondaryButton(activity, actionLabel).apply {
                margins(topDp = 14)
                setOnClickListener { onAction() }
            })
        }
    }

    private fun extensionLabel(name: String): String =
        name.substringAfterLast('.', "").take(4).uppercase(Locale.getDefault()).ifBlank { "文件" }

    private fun formatSize(bytes: Long): String = when {
        bytes >= 1 shl 20 -> "%.1f MB".format(bytes / 1_048_576f)
        bytes >= 1 shl 10 -> "%.0f KB".format(bytes / 1024f)
        else -> "$bytes B"
    }

    private fun formatTime(epoch: Long): String =
        SimpleDateFormat("MM-dd HH:mm", Locale.getDefault()).format(Date(epoch))
}
