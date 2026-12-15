package com.mirrordock.companion

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

/**
 * 事件中心（v0.4.0 新增，路线图 M4）。
 *
 * 只记录**本机已经发生的事实**：连接、配对、文件发送结果、权限与崩溃提示。
 * 不记录通知正文、剪贴板内容、配对码、访问令牌或屏幕帧。
 * 存储为应用私有 SharedPreferences JSON，最多 [MAX_EVENTS] 条；用户可一键清空，
 * 清空只影响本机展示，不影响电脑端台账。
 */
data class AppEvent(
    val id: Long,
    val type: String,
    val level: String,
    val title: String,
    val detail: String,
    val at: Long,
    val read: Boolean,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put(KEY_ID, id)
        put(KEY_TYPE, type)
        put(KEY_LEVEL, level)
        put(KEY_TITLE, title)
        put(KEY_DETAIL, detail)
        put(KEY_AT, at)
        put(KEY_READ, read)
    }

    companion object {
        const val TYPE_CONNECTION = "connection"
        const val TYPE_TRANSFER = "transfer"
        const val TYPE_PAIRING = "pairing"
        const val TYPE_PERMISSION = "permission"
        const val TYPE_OTHER = "other"

        const val LEVEL_INFO = "info"
        const val LEVEL_SUCCESS = "success"
        const val LEVEL_WARNING = "warning"
        const val LEVEL_DANGER = "danger"

        private const val KEY_ID = "id"
        private const val KEY_TYPE = "type"
        private const val KEY_LEVEL = "level"
        private const val KEY_TITLE = "title"
        private const val KEY_DETAIL = "detail"
        private const val KEY_AT = "at"
        private const val KEY_READ = "read"

        fun fromJson(json: JSONObject): AppEvent? {
            val id = json.optLong(KEY_ID, 0L)
            val title = json.optString(KEY_TITLE).takeIf { it.isNotBlank() } ?: return null
            return AppEvent(
                id = if (id > 0) id else System.nanoTime(),
                type = json.optString(KEY_TYPE, TYPE_OTHER),
                level = json.optString(KEY_LEVEL, LEVEL_INFO),
                title = title,
                detail = json.optString(KEY_DETAIL),
                at = json.optLong(KEY_AT, System.currentTimeMillis()),
                read = json.optBoolean(KEY_READ, false),
            )
        }
    }
}

object EventStore {
    private const val PREFS = "app_events"
    private const val KEY_EVENTS = "events_v1"
    private const val MAX_EVENTS = 200

    private fun prefs(context: Context) =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    @Synchronized
    fun list(context: Context): List<AppEvent> {
        val raw = prefs(context).getString(KEY_EVENTS, null) ?: return emptyList()
        return runCatching {
            val array = JSONArray(raw)
            (0 until array.length()).mapNotNull { array.optJSONObject(it)?.let(AppEvent::fromJson) }
                .sortedByDescending { it.at }
        }.getOrDefault(emptyList())
    }

    @Synchronized
    fun unreadCount(context: Context): Int = list(context).count { !it.read }

    /** 追加一条事件并返回它；调用方负责切回主线程刷新 UI。 */
    @Synchronized
    fun add(
        context: Context,
        type: String,
        title: String,
        detail: String = "",
        level: String = AppEvent.LEVEL_INFO,
    ) {
        val now = System.currentTimeMillis()
        val event = AppEvent(
            id = now * 1000 + (System.nanoTime() % 1000),
            type = type,
            level = level,
            title = title.take(120),
            // 文件名/错误摘要可以保留；调用方不得传入正文或凭据。
            detail = detail.take(500),
            at = now,
            read = false,
        )
        val next = (list(context) + event).sortedByDescending { it.at }.take(MAX_EVENTS)
        save(context, next)
    }

    @Synchronized
    fun markAllRead(context: Context) {
        val next = list(context).map { it.copy(read = true) }
        save(context, next)
    }

    @Synchronized
    fun clear(context: Context) {
        prefs(context).edit().remove(KEY_EVENTS).apply()
    }

    private fun save(context: Context, events: List<AppEvent>) {
        val array = JSONArray()
        events.forEach { array.put(it.toJson()) }
        prefs(context).edit().putString(KEY_EVENTS, array.toString()).apply()
    }
}
