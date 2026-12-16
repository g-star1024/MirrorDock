package com.mirrordock.companion

import android.Manifest
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.View
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import java.util.concurrent.Executors

/**
 * 主界面（Aurora v2 / 0.4.0）：设备、文件、动态、设置四 Tab。
 *
 * 本类只负责生命周期、系统权限/Activity 结果、配对连接与跨页动作；
 * 四页渲染分别在 HomePage / FilesPage / ActivityPage / SettingsPage。
 * 配对协议、TLS 指纹校验、前台服务、文件目录均沿用既有实现，不改变安全边界。
 */
class MainActivity : AppCompatActivity() {

    companion object {
        private const val REQUEST_SCAN = 41
        private const val REQUEST_CAMERA = 42
        private const val REQUEST_CAPTURE = 43
        private const val REQUEST_NOTIFICATION = 44
        private const val REQUEST_READ_FILES = 45
        const val CRASH_FILE = "last_crash.txt"

        const val TAB_DEVICES = 0
        const val TAB_FILES = 1
        const val TAB_ACTIVITY = 2
        const val TAB_SETTINGS = 3
    }

    enum class ConnState { UNPAIRED, OFFLINE, CONNECTING, CONNECTED, RECONNECTING, FAILED }

    private lateinit var pages: List<View>
    private lateinit var navViews: List<View>
    private lateinit var navIcons: List<android.widget.ImageView>
    private lateinit var navLabels: List<TextView>
    private lateinit var pageTitle: TextView
    private lateinit var headerBadge: TextView
    private lateinit var navBadge: TextView

    private lateinit var homePage: HomePage
    private lateinit var filesPage: FilesPage
    private lateinit var activityPage: ActivityPage
    private lateinit var settingsPage: SettingsPage

    private val logLines = StringBuilder()
    private var pairingClient: PairingClient? = null
    private var linkListener: (() -> Unit)? = null
    private var notificationFollowUp: (() -> Unit)? = null
    private val linkSendExecutor = Executors.newSingleThreadExecutor()
    private val mainHandler = Handler(Looper.getMainLooper())

    internal var currentTab = TAB_DEVICES
        private set
    private var pairingConnecting = false
    private var pairingConnected = false
    private var pairingError: String? = null
    internal var lastCrash: String? = null
        private set
    private var crashReported = false
    private var lastObservedPhase: LinkPhase = LinkPhase.IDLE

    private val sendToPcPicker =
        registerForActivityResult(androidx.activity.result.contract.ActivityResultContracts.OpenMultipleDocuments()) { uris ->
            if (uris.isNullOrEmpty()) return@registerForActivityResult
            // 尝试持久化读权限，供失败后重试；不支持的提供方会抛异常，忽略即可。
            uris.forEach { uri ->
                runCatching {
                    contentResolver.takePersistableUriPermission(
                        uri, Intent.FLAG_GRANT_READ_URI_PERMISSION,
                    )
                }
            }
            filesPage.sendUris(uris)
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        Ui.applyTheme(this)
        super.onCreate(savedInstanceState)
        CrashGuard.install(applicationContext)
        setContentView(R.layout.activity_main)

        pageTitle = findViewById(R.id.page_title)
        headerBadge = findViewById(R.id.header_event_badge)
        navBadge = findViewById(R.id.nav_activity_badge)
        pages = listOf(
            findViewById(R.id.page_devices),
            findViewById(R.id.page_files),
            findViewById(R.id.page_activity),
            findViewById(R.id.page_settings),
        )
        navViews = listOf(
            findViewById(R.id.nav_devices),
            findViewById(R.id.nav_files),
            findViewById(R.id.nav_activity),
            findViewById(R.id.nav_settings),
        )
        navIcons = listOf(
            findViewById(R.id.nav_devices_icon),
            findViewById(R.id.nav_files_icon),
            findViewById(R.id.nav_activity_icon),
            findViewById(R.id.nav_settings_icon),
        )
        navLabels = listOf(
            findViewById(R.id.nav_devices_label),
            findViewById(R.id.nav_files_label),
            findViewById(R.id.nav_activity_label),
            findViewById(R.id.nav_settings_label),
        )

        homePage = HomePage(this, findViewById(R.id.devices_content))
        filesPage = FilesPage(this, findViewById(R.id.files_content))
        activityPage = ActivityPage(this, findViewById(R.id.activity_content))
        settingsPage = SettingsPage(this, findViewById(R.id.settings_content))

        val titles = listOf("设备", "文件", "动态", "设置")
        navViews.forEachIndexed { index, view ->
            view.setOnClickListener { selectTab(index) }
            view.isClickable = true
            view.isFocusable = true
            view.contentDescription = titles[index]
        }
        findViewById<View>(R.id.button_header_events).setOnClickListener { selectTab(TAB_ACTIVITY) }

        lastCrash = CrashGuard.lastCrash(applicationContext)
        // 以当前阶段为基线：重建 Activity/切换主题不算一次新连接，不重复写事件。
        lastObservedPhase = LinkState.phase
        selectTab(TAB_DEVICES)
        log("伴侣 App 已启动（Aurora 界面）。")
    }

    fun selectTab(index: Int) {
        currentTab = index
        pages.forEachIndexed { i, page -> page.visibility = if (i == index) View.VISIBLE else View.GONE }
        navViews.forEachIndexed { i, view -> view.isSelected = i == index }
        navIcons.forEachIndexed { i, icon ->
            icon.setColorFilter(
                ContextCompat.getColor(
                    this,
                    if (i == index) R.color.nav_selected else R.color.nav_unselected,
                ),
            )
        }
        navLabels.forEachIndexed { i, label ->
            label.setTextColor(
                ContextCompat.getColor(
                    this,
                    if (i == index) R.color.nav_selected else R.color.nav_unselected,
                ),
            )
        }
        pageTitle.text = listOf("设备", "文件", "动态", "设置")[index]
        when (index) {
            TAB_DEVICES -> homePage.render()
            TAB_FILES -> filesPage.onSelected()
            TAB_ACTIVITY -> {
                EventStore.markAllRead(this)
                activityPage.render()
                updateEventBadges()
            }
            TAB_SETTINGS -> settingsPage.render()
        }
    }

    fun updateEventBadges() {
        val count = EventStore.unreadCount(this)
        val text = if (count > 99) "99+" else count.toString()
        headerBadge.visibility = if (count > 0) View.VISIBLE else View.GONE
        headerBadge.text = text
        navBadge.visibility = if (count > 0) View.VISIBLE else View.GONE
        navBadge.text = if (count > 9) "9+" else text
    }

    fun refreshAll() {
        homePage.render()
        filesPage.refreshIfVisible()
        activityPage.renderIfVisible()
        settingsPage.renderIfVisible()
        updateEventBadges()
    }

    override fun onResume() {
        super.onResume()
        filesPage.onResume()
        homePage.render()
        settingsPage.render()
        updateEventBadges()
        if (linkListener == null) {
            linkListener = {
                runOnUiThread {
                    observeLinkPhase()
                    homePage.render()
                    settingsPage.renderIfVisible()
                }
            }
        }
        observeLinkPhase()
        LinkState.addListener(linkListener!!)
    }

    /** 连接事实只在阶段变化时写一次，避免每次界面刷新都制造重复事件。 */
    private fun observeLinkPhase() {
        val phase = LinkState.phase
        if (phase == lastObservedPhase) return
        lastObservedPhase = phase
        when (phase) {
            LinkPhase.CONNECTED -> {
                EventStore.add(
                    this, AppEvent.TYPE_CONNECTION, "已连接电脑",
                    activeComputer()?.displayName() ?: "常驻通道已建立",
                    AppEvent.LEVEL_SUCCESS,
                )
                if (currentTab == TAB_ACTIVITY) EventStore.markAllRead(this)
                updateEventBadges()
                maybeReportLastCrash()
            }
            LinkPhase.RETRYING -> {
                EventStore.add(
                    this, AppEvent.TYPE_CONNECTION, "连接中断，正在自动重连",
                    LinkState.detail.take(160), AppEvent.LEVEL_WARNING,
                )
                if (currentTab == TAB_ACTIVITY) EventStore.markAllRead(this)
                updateEventBadges()
            }
            else -> Unit
        }
    }

    override fun onPause() {
        super.onPause()
        linkListener?.let { LinkState.removeListener(it) }
    }

    override fun onDestroy() {
        super.onDestroy()
        pairingClient?.let { PairingBus.detach(it); it.close() }
        pairingClient = null
        linkSendExecutor.shutdownNow()
    }

    // -- 连接状态（事实 → 页面标签/动作，不允许反过来写状态） -------------------

    fun activeComputer(): PairedComputer? = ComputerStore.active(this)

    fun connState(): ConnState {
        if (pairingConnected) return ConnState.CONNECTED
        if (pairingConnecting) return ConnState.CONNECTING
        if (pairingError != null && LinkState.phase == LinkPhase.IDLE) return ConnState.FAILED
        return when (LinkState.phase) {
            LinkPhase.CONNECTED -> ConnState.CONNECTED
            LinkPhase.CONNECTING -> ConnState.CONNECTING
            LinkPhase.RETRYING -> ConnState.RECONNECTING
            LinkPhase.IDLE -> {
                val computers = ComputerStore.list(this)
                val detail = LinkState.detail
                when {
                    computers.isEmpty() -> ConnState.UNPAIRED
                    detail.contains("拒绝") || detail.contains("失败") ||
                        detail.contains("缺少地址") || detail.contains("重新扫码") -> ConnState.FAILED
                    else -> ConnState.OFFLINE
                }
            }
        }
    }

    fun connectionDetail(): String {
        pairingError?.let { return it }
        if (pairingConnected) return "互信会话已加密建立；这是助手通道，不等于屏幕镜像。"
        if (pairingConnecting) return "正在建立加密连接并核验电脑身份…"
        if (LinkState.detail.isNotBlank()) return LinkState.detail
        return when (connState()) {
            ConnState.UNPAIRED -> "扫码或输入配对码，连接你的电脑。"
            ConnState.OFFLINE -> "点「重新连接」凭本机互信凭据直连；首次需在电脑端开启常驻通道。"
            else -> ""
        }
    }

    fun connectedComputerName(): String {
        activeComputer()?.let { return it.displayName() }
        return if (connState() == ConnState.UNPAIRED) "连接你的电脑" else "尚未连接的电脑"
    }

    fun connectionMetrics(): Triple<String, String, String> {
        val rtt = LinkQuality.rttMs
        val rttText = if (rtt != null) "${rtt} ms" else "—"
        val duration = formatDuration(LinkQuality.connectedSeconds())
        return Triple(rttText, duration, "TLS 加密")
    }

    private fun formatDuration(seconds: Long): String {
        val minutes = seconds / 60
        return when {
            minutes < 1 -> "不到 1 分钟"
            minutes < 60 -> "$minutes 分钟"
            else -> "${minutes / 60} 小时 ${minutes % 60} 分"
        }
    }

    // -- 配对 ----------------------------------------------------------------

    fun showPairingDialog() {
        val items = if (isTv()) arrayOf("输入配对码") else arrayOf("扫码配对", "输入配对码")
        // 不能同时 setMessage + setItems：AppCompat 的 AlertDialog 自定义面板与
        // 列表共用 contentPanel，同时设置时列表会被整体挤出（0.4.0 真机实测）。
        // 说明文案放进列表头部，保证两个入口始终可见。
        val hint = Ui.text(this, "配对码用于建立一次性互信；不会写入日志。", 12.5f, R.color.text_secondary).apply {
            setLineSpacing(0f, 1.3f)
            setPadding(Ui.dp(this@MainActivity, 24), Ui.dp(this@MainActivity, 4), Ui.dp(this@MainActivity, 24), Ui.dp(this@MainActivity, 10))
        }
        AlertDialog.Builder(this)
            .setTitle("连接电脑")
            .setCustomTitle(Ui.vertical(this).apply {
                addView(Ui.text(this@MainActivity, "连接电脑", 20f, R.color.text_primary, true).apply {
                    setPadding(Ui.dp(this@MainActivity, 24), Ui.dp(this@MainActivity, 20), Ui.dp(this@MainActivity, 24), Ui.dp(this@MainActivity, 2))
                })
                addView(hint)
            })
            .setItems(items) { _, which ->
                val index = if (isTv()) 0 else which
                if (index == 0 && !isTv()) requestCameraAndScan() else showManualPairDialog()
            }
            .setNegativeButton(android.R.string.cancel, null)
            .show()
    }

    private fun requestCameraAndScan() {
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA)
            == PackageManager.PERMISSION_GRANTED
        ) {
            openScanner()
        } else {
            requestPermissions(arrayOf(Manifest.permission.CAMERA), REQUEST_CAMERA)
        }
    }

    private fun showManualPairDialog() {
        val input = EditText(this).apply {
            hint = "粘贴完整配对信息（MDP2|…）"
            setSingleLine(true)
            textSize = 13f
        }
        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(Ui.dp(context, 20), Ui.dp(context, 8), Ui.dp(context, 20), 0)
            addView(input)
        }
        val dialog = AlertDialog.Builder(this)
            .setTitle("输入配对码")
            .setView(container)
            .setPositiveButton("连接", null)
            .setNegativeButton(android.R.string.cancel, null)
            .create()
        dialog.show()
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
            val raw = input.text.toString()
            if (PairingPayload.parse(raw) == null) {
                input.error = "格式不正确，请粘贴电脑端显示的完整配对信息"
                return@setOnClickListener
            }
            dialog.dismiss()
            startWithPayload(raw)
        }
    }

    private fun openScanner() {
        @Suppress("DEPRECATION")
        startActivityForResult(Intent(this, ScanActivity::class.java), REQUEST_SCAN)
    }

    private fun startWithPayload(raw: String) {
        val payload = PairingPayload.parse(raw)
        if (payload == null) {
            toast("配对信息格式不正确")
            return
        }
        connect(payload)
    }

    private fun connect(payload: PairingPayload) {
        pairingClient?.let { old -> PairingBus.detach(old); old.close() }
        pairingError = null
        pairingConnected = false
        pairingConnecting = true
        homePage.render()
        log("开始建立加密配对会话（配对码不写入日志）。")
        val client = PairingClient(payload) { line -> runOnUiThread { log(line) } }
        pairingClient = client
        PairingBus.attach(client)
        Thread {
            client.connect(object : PairingClient.Listener {
                override fun onWelcome() = runOnUiThread {
                    if (isDestroyed) return@runOnUiThread
                    log("TLS 已建立，正在核验电脑身份。")
                    homePage.render()
                }

                override fun onPaired(pairingId: String, residentPort: Int?) = runOnUiThread {
                    if (isDestroyed) return@runOnUiThread
                    pairingConnecting = false
                    pairingConnected = true
                    pairingError = null
                    rememberComputer(pairingId, payload, residentPort)
                    EventStore.add(
                        this@MainActivity, AppEvent.TYPE_PAIRING, "配对成功",
                        "已与 ${activeComputer()?.displayName() ?: "电脑"} 建立互信",
                        AppEvent.LEVEL_SUCCESS,
                    )
                    log("配对成功，互信凭据已保存在本机。")
                    log("提示：这是伴侣助手通道，不等同于屏幕镜像连接。")
                    homePage.render()
                    updateEventBadges()
                }

                override fun onRejected() = runOnUiThread {
                    if (isDestroyed) return@runOnUiThread
                    pairingConnecting = false
                    pairingConnected = false
                    pairingError = "电脑拒绝了配对：配对码可能已过期，请回到电脑重新生成。"
                    EventStore.add(
                        this@MainActivity, AppEvent.TYPE_PAIRING, "配对被拒绝",
                        "请在电脑端重新生成配对码后再试", AppEvent.LEVEL_DANGER,
                    )
                    log("配对被电脑拒绝。")
                    homePage.render()
                    updateEventBadges()
                    client.close()
                }

                override fun onError(message: String) = runOnUiThread {
                    if (isDestroyed) return@runOnUiThread
                    pairingConnecting = false
                    pairingConnected = false
                    pairingError = "连接失败：$message。可检查同一 Wi-Fi / 防火墙后重试。"
                    EventStore.add(
                        this@MainActivity, AppEvent.TYPE_CONNECTION, "连接失败",
                        message.take(200), AppEvent.LEVEL_DANGER,
                    )
                    log("连接失败：$message")
                    homePage.render()
                    updateEventBadges()
                    client.close()
                }

                override fun onDisconnected() = runOnUiThread {
                    if (isDestroyed) return@runOnUiThread
                    val wasConnected = pairingConnected
                    pairingConnecting = false
                    pairingConnected = false
                    if (wasConnected) pairingError = "本次互信会话已断开，可重新连接。"
                    homePage.render()
                }
            })
        }.start()
    }

    private fun rememberComputer(pairingId: String, payload: PairingPayload, residentPort: Int?) {
        if (pairingId.isBlank()) return
        val existing = ComputerStore.find(this, pairingId)
        ComputerStore.upsert(
            this,
            PairedComputer(
                pairingId = pairingId,
                label = existing?.label.orEmpty(),
                fingerprint = payload.fingerprint,
                host = payload.hosts.firstOrNull().orEmpty(),
                residentPort = residentPort,
                pairedAt = existing?.pairedAt ?: System.currentTimeMillis(),
                lastConnectedAt = System.currentTimeMillis(),
                group = existing?.group.orEmpty(),
            ),
        )
    }

    // -- 常驻连接 -------------------------------------------------------------

    fun startPersistentLink() {
        if (ComputerStore.active(this) == null) {
            showPairingDialog()
            return
        }
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
            != PackageManager.PERMISSION_GRANTED
        ) {
            notificationFollowUp = { actuallyStartPersistentLink() }
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQUEST_NOTIFICATION)
            return
        }
        actuallyStartPersistentLink()
    }

    private fun actuallyStartPersistentLink() {
        pairingError = null
        val intent = Intent(this, PersistentConnectionService::class.java)
            .setAction(PersistentConnectionService.ACTION_START)
        ContextCompat.startForegroundService(this, intent)
        log("正在启动常驻连接…")
        mainHandler.postDelayed({ homePage.render() }, 300)
    }

    fun stopAllConnections(recordEvent: Boolean = true) {
        pairingClient?.let { PairingBus.detach(it); it.close() }
        pairingClient = null
        pairingConnecting = false
        pairingConnected = false
        pairingError = null
        val intent = Intent(this, PersistentConnectionService::class.java)
            .setAction(PersistentConnectionService.ACTION_STOP)
        runCatching { ContextCompat.startForegroundService(this, intent) }
        if (recordEvent) {
            EventStore.add(
                this, AppEvent.TYPE_CONNECTION, "已断开连接",
                "由你在 App 内手动断开", AppEvent.LEVEL_INFO,
            )
            updateEventBadges()
        }
        homePage.render()
    }

    fun retryConnection() {
        if (ComputerStore.active(this) == null) {
            showPairingDialog()
            return
        }
        val wasPersistent = LinkState.phase != LinkPhase.IDLE
        if (wasPersistent) {
            stopAllConnections(recordEvent = false)
            mainHandler.postDelayed({ startPersistentLink() }, 600)
        } else {
            startPersistentLink()
        }
    }

    // -- 文件 / 剪贴板 / 捕获 --------------------------------------------------

    fun openSendPicker() {
        runCatching {
            sendToPcPicker.launch(arrayOf("*/*"))
        }.onFailure {
            log("无法打开系统文件选择器：${it.message}")
            toast("无法打开系统文件选择器")
        }
    }

    fun sendClipboardToPc() {
        val sender = LinkState.lineSender ?: run {
            toast("常驻连接未建立，暂不能发送剪贴板")
            return
        }
        val text = runCatching {
            getSystemService(ClipboardManager::class.java)?.primaryClip
        }.getOrNull()?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.text?.toString()?.trim().orEmpty()
        if (text.isEmpty()) {
            toast("剪贴板是空的")
            return
        }
        if (text.toByteArray(Charsets.UTF_8).size > 6000) {
            toast("剪贴板内容过长（上限约 6 KB）")
            return
        }
        val line = org.json.JSONObject().apply {
            put("type", "clipboard")
            put("text", text)
        }.toString()
        linkSendExecutor.execute {
            val ok = runCatching { sender(line) }.getOrDefault(false)
            mainHandler.post { toast(if (ok) "剪贴板已发送到电脑" else "发送失败，请确认连接正常") }
        }
    }

    fun pushLinkLine(line: String): Boolean {
        val sender = LinkState.lineSender ?: return false
        linkSendExecutor.execute {
            runCatching { sender(line) }
        }
        return true
    }

    fun startCaptureFlow() {
        if (Build.VERSION.SDK_INT >= 33 &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
            != PackageManager.PERMISSION_GRANTED
        ) {
            notificationFollowUp = { requestCaptureConsent() }
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQUEST_NOTIFICATION)
            return
        }
        requestCaptureConsent()
    }

    private fun requestCaptureConsent() {
        val manager = getSystemService(android.media.projection.MediaProjectionManager::class.java)
        @Suppress("DEPRECATION")
        startActivityForResult(manager.createScreenCaptureIntent(), REQUEST_CAPTURE)
    }

    // -- 权限 ----------------------------------------------------------------

    fun showPermissionDialog() {
        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(Ui.dp(context, 20), Ui.dp(context, 4), Ui.dp(context, 20), 0)
        }
        val scroll = ScrollView(this).apply { addView(container) }
        val dialog = AlertDialog.Builder(this)
            .setTitle("权限体检")
            .setView(scroll)
            .setPositiveButton("完成", null)
            .create()
        PermissionHub.items(this).forEach { item ->
            val row = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                setPadding(0, Ui.dp(context, 12), 0, Ui.dp(context, 12))
                isClickable = !item.granted
                isFocusable = !item.granted
                setBackgroundResource(if (item.granted) 0 else R.drawable.bg_clickable_row)
                setOnClickListener {
                    dialog.dismiss()
                    onPermissionAction(item.key)
                }
            }
            val titleRow = Ui.horizontal(this)
            titleRow.addView(Ui.text(this, item.name, 15f, R.color.text_primary, true))
            val status = Ui.pill(
                this,
                if (item.granted) "已允许" else item.actionLabel,
                if (item.granted) R.color.success else R.color.warn,
                if (item.granted) R.color.success_bg else R.color.warn_bg,
            )
            val lp = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT,
            )
            lp.leftMargin = Ui.dp(this, 8)
            titleRow.addView(status, lp)
            row.addView(titleRow)
            row.addView(Ui.text(this, item.reason, 12f, R.color.text_secondary).apply {
                setLineSpacing(0f, 1.25f)
                val p = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT,
                )
                p.topMargin = Ui.dp(this@MainActivity, 4)
                layoutParams = p
            })
            container.addView(row)
        }
        dialog.show()
    }

    fun onPermissionAction(key: String) {
        when (key) {
            PermissionHub.KEY_CAMERA -> {
                if (PermissionHub.cameraGranted(this)) toast("相机权限已允许")
                else requestPermissions(arrayOf(Manifest.permission.CAMERA), REQUEST_CAMERA)
            }
            PermissionHub.KEY_POST_NOTIFICATIONS -> {
                if (PermissionHub.postNotificationsGranted(this)) toast("通知权限已允许")
                else if (Build.VERSION.SDK_INT >= 33) {
                    requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQUEST_NOTIFICATION)
                }
            }
            PermissionHub.KEY_FILES -> {
                if (Build.VERSION.SDK_INT <= 32) {
                    requestPermissions(arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE), REQUEST_READ_FILES)
                } else if (!PermissionHub.openSettings(this, key)) {
                    toast("请在系统设置中允许「所有文件访问」")
                }
            }
            else -> if (!PermissionHub.openSettings(this, key)) {
                PermissionHub.openAppDetails(this)
                toast("请在应用信息页中检查对应权限")
            }
        }
    }

    override fun onRequestPermissionsResult(
        requestCode: Int, permissions: Array<out String>, grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        val granted = grantResults.firstOrNull() == PackageManager.PERMISSION_GRANTED
        when (requestCode) {
            REQUEST_CAMERA -> {
                if (granted) openScanner()
                else {
                    log("相机权限被拒绝，可改用手动配对码。")
                    EventStore.add(this, AppEvent.TYPE_PERMISSION, "相机权限未授予", "扫码不可用，可改用手动配对码", AppEvent.LEVEL_WARNING)
                }
            }
            REQUEST_NOTIFICATION -> {
                if (granted) notificationFollowUp?.invoke()
                else toast("需要通知权限才能在后台显示连接状态")
                notificationFollowUp = null
            }
            REQUEST_READ_FILES -> filesPage.onResume()
        }
        refreshAll()
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        when (requestCode) {
            REQUEST_SCAN -> {
                val raw = data?.getStringExtra(ScanActivity.EXTRA_PAYLOAD)
                if (resultCode == RESULT_OK && raw != null) startWithPayload(raw)
            }
            REQUEST_CAPTURE -> {
                if (resultCode == RESULT_OK) {
                    val intent = Intent(this, CaptureService::class.java).apply {
                        putExtra(CaptureService.EXTRA_RESULT_CODE, resultCode)
                        putExtra(CaptureService.EXTRA_RESULT_DATA, data)
                    }
                    ContextCompat.startForegroundService(this, intent)
                }
                EventStore.add(
                    this, AppEvent.TYPE_OTHER,
                    if (resultCode == RESULT_OK) "屏幕捕获已获本次授权" else "屏幕捕获未开始",
                    "每次镜像都需要你在系统弹窗中确认",
                    if (resultCode == RESULT_OK) AppEvent.LEVEL_SUCCESS else AppEvent.LEVEL_INFO,
                )
                updateEventBadges()
            }
        }
    }

    // -- 设备菜单 / 互信 ------------------------------------------------------

    fun selectComputer(computer: PairedComputer) {
        val switchConnection = LinkState.phase != LinkPhase.IDLE &&
            LinkQuality.currentPairingId != computer.pairingId
        ComputerStore.setActive(this, computer.pairingId)
        if (switchConnection) {
            stopAllConnections(recordEvent = false)
            mainHandler.postDelayed({ startPersistentLink() }, 600)
            toast("已切换到 ${computer.displayName()}，正在重新连接")
        } else {
            toast("已选择 ${computer.displayName()}")
        }
        homePage.render()
    }

    fun showDeviceMenu(computer: PairedComputer) {
        val actions = arrayOf("设为当前电脑", "重命名", "调整分组", "创建桌面快捷方式", "解除互信")
        AlertDialog.Builder(this)
            .setTitle(computer.displayName())
            .setItems(actions) { _, which ->
                when (which) {
                    0 -> {
                        selectComputer(computer)
                        homePage.render()
                    }
                    1 -> showRenameDialog(computer)
                    2 -> showGroupPicker(computer)
                    3 -> toast(LinkShortcutManager.requestPin(this))
                    4 -> confirmUnpair(computer)
                }
            }
            .show()
    }

    private fun showRenameDialog(computer: PairedComputer) {
        val input = EditText(this).apply {
            setText(computer.label)
            hint = "给这台电脑起个名字"
            setSingleLine()
        }
        AlertDialog.Builder(this)
            .setTitle("重命名电脑")
            .setView(input)
            .setPositiveButton(android.R.string.ok) { _, _ ->
                ComputerStore.rename(this, computer.pairingId, input.text.toString())
                homePage.render()
                settingsPage.renderIfVisible()
            }
            .setNegativeButton(android.R.string.cancel, null)
            .show()
    }

    private fun showGroupPicker(computer: PairedComputer) {
        val existing = ComputerStore.groups(this)
        val options = (listOf("") + existing).toTypedArray()
        val selected = options.indexOf(computer.group).coerceAtLeast(0)
        AlertDialog.Builder(this)
            .setTitle("调整分组")
            .setSingleChoiceItems(options, selected) { dialog, which ->
                ComputerStore.setGroup(this, computer.pairingId, options[which])
                dialog.dismiss()
                homePage.render()
            }
            .setNegativeButton(android.R.string.cancel, null)
            .show()
    }

    fun confirmUnpair(computer: PairedComputer) {
        AlertDialog.Builder(this)
            .setTitle("解除互信？")
            .setMessage("将删除「${computer.displayName()}」保存在本机的凭据；下次连接必须重新扫码。电脑端记录不会被自动删除。")
            .setPositiveButton("解除互信") { _, _ -> unpair(computer) }
            .setNegativeButton(android.R.string.cancel, null)
            .show()
    }

    private fun unpair(computer: PairedComputer) {
        val current = activeComputer()
        if (current?.pairingId == computer.pairingId ||
            LinkQuality.currentPairingId == computer.pairingId
        ) {
            stopAllConnections(recordEvent = false)
        }
        ComputerStore.remove(this, computer.pairingId)
        // 身份是本机级：任一台解除后，重新配对都需重新握手。
        PairingIdentity.destroy()
        EventStore.add(
            this, AppEvent.TYPE_PAIRING, "已解除一台电脑的互信",
            computer.displayName(), AppEvent.LEVEL_WARNING,
        )
        homePage.render()
        settingsPage.renderIfVisible()
        updateEventBadges()
        toast("已解除与「${computer.displayName()}」的互信")
    }

    // -- 崩溃 / 日志 / 版本 ---------------------------------------------------

    fun crashText(): String? = lastCrash

    fun clearCrash() {
        CrashGuard.clear(applicationContext)
        lastCrash = null
        homePage.render()
    }

    fun maybeReportLastCrash() {
        if (crashReported || LinkState.phase != LinkPhase.CONNECTED) return
        val stack = lastCrash ?: return
        crashReported = true
        val payload = org.json.JSONObject().apply {
            put("type", "last_crash")
            put("stack", stack.take(8000))
        }
        if (pushLinkLine(payload.toString())) log("已把上次崩溃摘要报给电脑。")
    }

    fun log(line: String) {
        logLines.appendLine(line)
        settingsPage.appendLog(line)
    }

    fun logText(): String = logLines.toString()

    fun appVersionLabel(): String = try {
        val info = if (Build.VERSION.SDK_INT >= 33) {
            packageManager.getPackageInfo(packageName, PackageManager.PackageInfoFlags.of(0L))
        } else {
            @Suppress("DEPRECATION")
            packageManager.getPackageInfo(packageName, 0)
        }
        val code = if (Build.VERSION.SDK_INT >= 28) info.longVersionCode else {
            @Suppress("DEPRECATION") info.versionCode.toLong()
        }
        "${info.versionName ?: "?"}（$code）"
    } catch (_: Exception) {
        "未知"
    }

    fun copyText(label: String, value: String) {
        getSystemService(ClipboardManager::class.java)?.setPrimaryClip(
            ClipData.newPlainText(label, value),
        )
        if (Build.VERSION.SDK_INT < 33) toast("已复制")
    }

    fun isTv(): Boolean {
        val manager = getSystemService(android.app.UiModeManager::class.java) ?: return false
        return manager.currentModeType == android.content.res.Configuration.UI_MODE_TYPE_TELEVISION
    }

    fun toast(message: String) {
        Toast.makeText(this, message, Toast.LENGTH_SHORT).show()
    }
}

/** 全局崩溃取证：堆栈只写应用私有外部目录，不自动上传。 */
object CrashGuard {
    fun install(context: Context) {
        val previous = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, throwable ->
            runCatching { save(context, throwable) }
            previous?.uncaughtException(thread, throwable)
        }
    }

    fun lastCrash(context: Context): String? {
        val file = java.io.File(context.getExternalFilesDir(null) ?: context.filesDir, MainActivity.CRASH_FILE)
        return runCatching { file.takeIf { it.exists() }?.readText() }.getOrNull()
    }

    fun clear(context: Context) {
        val file = java.io.File(context.getExternalFilesDir(null) ?: context.filesDir, MainActivity.CRASH_FILE)
        runCatching { file.delete() }
    }

    private fun save(context: Context, throwable: Throwable) {
        val dir = context.getExternalFilesDir(null) ?: context.filesDir
        java.io.File(dir, MainActivity.CRASH_FILE).writeText(
            buildString {
                appendLine("时间: ${java.util.Date()}")
                appendLine("设备: ${Build.MANUFACTURER} ${Build.MODEL} · Android ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})")
                appendLine()
                appendLine(android.util.Log.getStackTraceString(throwable))
            },
        )
    }
}
