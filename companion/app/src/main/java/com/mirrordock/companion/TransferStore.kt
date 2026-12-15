package com.mirrordock.companion

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

/**
 * 文件操作记录（v0.4.0）。
 *
 * 重要事实：当前「发送到电脑」是把用户选择的文件复制进 下载/MirrorDock，
 * 电脑端刷新后自行取回；并不是手机经网络直接传到电脑。因此记录的状态只有
 * 「已放入发送区 / 复制失败」，没有虚构的网络进度、速度或「对方已接收」。
 * 接收侧文件以目录扫描为准，这里不伪造接收历史。
 */
data class TransferRecord(
    val id: Long,
    val direction: String,
    val name: String,
    val size: Long,
    val status: String,
    val at: Long,
    val detail: String,
    /** 用户所选文件的 content URI，仅用于失败重试；可能为空或已失效。 */
    val sourceUri: String = "",
) {
    val isSuccess: Boolean get() = status == STATUS_SUCCESS
    val isFailed: Boolean get() = status == STATUS_FAILED

    fun toJson(): JSONObject = JSONObject().apply {
        put(KEY_ID, id)
        put(KEY_DIRECTION, direction)
        put(KEY_NAME, name)
        put(KEY_SIZE, size)
        put(KEY_STATUS, status)
        put(KEY_AT, at)
        put(KEY_DETAIL, detail)
        put(KEY_SOURCE_URI, sourceUri)
    }

    companion object {
        const val DIRECTION_OUT = "out"
        const val STATUS_SUCCESS = "success"
        const val STATUS_FAILED = "failed"

        private const val KEY_ID = "id"
        private const val KEY_DIRECTION = "direction"
        private const val KEY_NAME = "name"
        private const val KEY_SIZE = "size"
        private const val KEY_STATUS = "status"
        private const val KEY_AT = "at"
        private const val KEY_DETAIL = "detail"
        private const val KEY_SOURCE_URI = "source_uri"

        fun fromJson(json: JSONObject): TransferRecord? {
            val name = json.optString(KEY_NAME).takeIf { it.isNotBlank() } ?: return null
            return TransferRecord(
                id = json.optLong(KEY_ID, System.nanoTime()),
                direction = json.optString(KEY_DIRECTION, DIRECTION_OUT),
                name = name,
                size = json.optLong(KEY_SIZE, 0L),
                status = json.optString(KEY_STATUS, STATUS_FAILED),
                at = json.optLong(KEY_AT, System.currentTimeMillis()),
                detail = json.optString(KEY_DETAIL),
                sourceUri = json.optString(KEY_SOURCE_URI),
            )
        }
    }
}

object TransferStore {
    private const val PREFS = "file_transfers"
    private const val KEY_RECORDS = "records_v1"
    private const val MAX_RECORDS = 100

    private fun prefs(context: Context) =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    @Synchronized
    fun list(context: Context): List<TransferRecord> {
        val raw = prefs(context).getString(KEY_RECORDS, null) ?: return emptyList()
        return runCatching {
            val array = JSONArray(raw)
            (0 until array.length()).mapNotNull {
                array.optJSONObject(it)?.let(TransferRecord::fromJson)
            }.sortedByDescending { it.at }
        }.getOrDefault(emptyList())
    }

    @Synchronized
    fun add(
        context: Context,
        name: String,
        size: Long,
        success: Boolean,
        detail: String,
        sourceUri: String = "",
    ) {
        val now = System.currentTimeMillis()
        val record = TransferRecord(
            id = now * 1000 + (System.nanoTime() % 1000),
            direction = TransferRecord.DIRECTION_OUT,
            name = name.take(160),
            size = size.coerceAtLeast(0L),
            status = if (success) TransferRecord.STATUS_SUCCESS else TransferRecord.STATUS_FAILED,
            at = now,
            detail = detail.take(300),
            sourceUri = sourceUri.take(500),
        )
        val next = (list(context) + record).sortedByDescending { it.at }.take(MAX_RECORDS)
        val array = JSONArray()
        next.forEach { array.put(it.toJson()) }
        prefs(context).edit().putString(KEY_RECORDS, array.toString()).apply()
    }

    @Synchronized
    fun updateResult(context: Context, id: Long, success: Boolean, detail: String) {
        val next = list(context).map { record ->
            if (record.id == id) record.copy(
                status = if (success) TransferRecord.STATUS_SUCCESS else TransferRecord.STATUS_FAILED,
                detail = detail.take(300),
                at = System.currentTimeMillis(),
            ) else record
        }
        write(context, next)
    }

    @Synchronized
    fun clear(context: Context) {
        prefs(context).edit().remove(KEY_RECORDS).apply()
    }

    private fun write(context: Context, records: List<TransferRecord>) {
        val array = JSONArray()
        records.forEach { array.put(it.toJson()) }
        prefs(context).edit().putString(KEY_RECORDS, array.toString()).apply()
    }
}
