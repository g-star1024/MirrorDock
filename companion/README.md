# MirrorDock 伴侣 App

Kotlin 原生 Android 应用（经典 View，minSdk 26 / targetSdk 34），提供与桌面端的同网加密助手通道、通知镜像、文件互取与屏幕捕获能力。界面从 0.4.0 起采用 Aurora v2 设计：设备 / 文件 / 动态 / 设置四 Tab。

## 功能边界（与实现一致）

- **配对与连接**：扫码或手动配对；TLS + 服务器 SPKI 指纹校验；本机保存多台电脑互信凭据，常驻通道支持心跳与退避重连。
- **设备首页**：未配对 / 离线 / 连接中 / 已连接 / 重连中 / 失败六态与对应恢复动作；快捷发文件、通知入口、屏幕捕获、剪贴板；权限体检；多电脑切换、重命名、分组与解除互信。
- **文件**：列出并打开 `下载/MirrorDock` 中的电脑推送文件，支持搜索、类型筛选、排序与日期分组；APK 安装仍需系统安装确认。
- **发送记录**：用户选择的文件会复制到 `下载/MirrorDock` 供电脑端刷新自取。记录的是「已复制到发送区 / 复制失败」，**不是网络传输进度，也不代表电脑已接收**；失败可在原 URI 授权仍有效时重试。
- **动态**：本机连接、配对、文件结果与授权变化的事件时间线；最多 200 条，可一键清空。不记录通知正文、剪贴板、配对码或屏幕帧。
- **通知镜像**：默认关闭；需系统「通知使用权」，可随时在应用内或系统设置撤回；离线通知不排队、不补发。
- **隐私**：屏幕捕获每次都需系统弹窗确认；崩溃摘要只存本机，连接后由用户决定是否上报；不经过第三方云服务。

## 构建

需要 Android SDK（platforms;android-34）与 JDK 17：

```bash
cd companion
gradle :app:assembleDebug
# 产物：app/build/outputs/apk/debug/app-debug.apk
```

CI 固定使用 debug 构建类型，并在配置了 `COMPANION_KEYSTORE_BASE64` / `COMPANION_STORE_PASSWORD` 时注入与历史版本相同的签名密钥，保证覆盖安装。

## CI 与独立发版

- 推送到 `main` 且改动 `companion/**`：`.github/workflows/companion.yml` 构建并上传 APK artifact。
- 伴侣端正式发版使用独立 tag：

```bash
git tag companion-v0.4.0
git push origin companion-v0.4.0
```

`.github/workflows/companion-release.yml` 会校验 tag 与 `versionName` 一致，构建、计算 SHA-256，并发布名为 `MirrorDock-companion-<版本>.apk` 的 GitHub Pre-release。`companion-v*` **不会**触发桌面端 `v*` 的四平台打包与自动更新通道。
