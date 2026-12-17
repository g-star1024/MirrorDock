---
name: mirrordock-release
description: Build, verify, tag, publish, and install MirrorDock desktop releases. Use for MirrorDock 发版、升版本、打 tag、发布 Release、校验安装包或覆盖安装本机。Do not use for companion-only or NAS-only releases.
---

# MirrorDock Release

执行 MirrorDock 桌面端发布时，先读仓库 `AGENTS.md`、`docs/release-runbook.md` 和本次相关任务记录；按 `AGENTS.md` 查找仓库要求的 `$mirrordock-development`，不存在则不臆造该技能。产品规划文档位于仓库外的 `../MirrorDock-内部文档/`，存在时读取相关段落。

只执行用户要求的阶段：版本准备、验证、提交、打 tag、发布、下载核验、本机安装可以分别交付。用户只要求升版本或检查时，不提交、不推送、不打 tag、不退出正在运行的应用。

## 1. 发布边界与预检

1. 明确目标版本、tag（当前 beta 口径为 `vX.Y.Z-beta`）、是否提交/推送/打 tag、是否安装到本机。
2. 检查 `git status --short`、当前分支、HEAD 与 `origin/main`。无关的未提交改动不得纳入发布；有冲突或来路不明的改动时停止并询问。
3. 检查目标 tag 是否已存在于本地或远端。**绝不移动、删除或强制更新已发布 tag。** 本仓库 Release workflow 会清理同一 tag 下的历史 Release，因此已发布后需要修复时必须升新 patch 版本，不能重跑旧 tag 冒充新版本。
4. 阅读 Runbook 的真机、SBOM、许可、安全和签名门禁。证据缺失时明确列出，不得宣称完整发布验收；是否继续 beta 由用户决定，不能自行豁免安全、许可或隐私阻塞项。
5. 不把 GitHub token、签名私钥、配对码、设备序列号或通知正文写入技能、发布说明、日志或提交。

## 2. 同步版本与发布说明

版本号使用不带 `-beta` 的 `X.Y.Z`，tag 再追加 `-beta`。运行：

```bash
python3 .trae/skills/mirrordock-release/scripts/release_version.py check
python3 .trae/skills/mirrordock-release/scripts/release_version.py set X.Y.Z
python3 .trae/skills/mirrordock-release/scripts/release_version.py check --expected X.Y.Z
```

脚本只同步以下五处：

- `package.json`
- `src-tauri/tauri.conf.json`
- `src-tauri/Cargo.toml` 的 `[package] version`
- `src-tauri/Cargo.lock` 中 `name = "mirrordock"` 的条目
- `aurora.html` 正式模式状态栏三元分支中的 `live?'MirrorDock X.Y.Z'`（不匹配设计模式版本）

不要全局替换历史发布说明、任务记录或原型版本。若界面改为从后端读取版本，应更新脚本而不是保留双重事实来源。

新增 `docs/releases/vX.Y.Z-beta.md`，写清本版变化、验证证据、未迁移区域、真机测试缺口和未签名/未公证状态。按 `AGENTS.md` 在 `DEVELOPMENT_TASKS.md` 记录证据；未完成项保持未完成。发布说明不得包含模拟成功或虚构测试结果。

## 3. 验证与提交

至少运行：

```bash
pnpm exec tsc --noEmit
pnpm vitest run --no-file-parallelism --reporter=dot
pnpm build
git diff --check
```

若改动 Rust、Tauri 命令、配对、Pro、传输或进程管理，再运行对应的 Rust 测试与 clippy；涉及 companion 时执行 `AGENTS.md` 要求的伴侣端检查。记录真实通过数，不沿用旧版本结果。

检查最终 diff，确认没有临时 mock、调试输出、示例数据、密钥或无关文件。提交信息使用 Conventional Commits；功能代码与版本提升尽量分成独立提交。只有用户明确要求提交时才执行 `git add <明确文件>` 和 `git commit`，不使用 `git add -A` 或跳过 hooks。

## 4. 推送、tag 与 CI

仅在获得相应授权后推送 `main` 和创建 annotated tag：

```bash
git tag -a vX.Y.Z-beta <release-commit> -m "MirrorDock vX.Y.Z-beta"
git push origin main
git push origin vX.Y.Z-beta
```

推送后用 `git ls-remote` 核对远端分支和 tag 指向。不要 amend 已推送发布提交；发布后的文档收尾可以新增提交并推送到 `main`，无需移动 tag。

监控 `.github/workflows/build.yml` 的 verify、四平台打包、companion APK 和 release 作业：

- `gh auth status` 正常时可用 `gh run watch <run-id>`；token 401 时不要反复尝试登录或轮询。
- 匿名 GitHub API 返回 403 rate limit 后立即停止 API 轮询，改用公开 Actions/Release 页面、`git ls-remote` 和直接资产 URL。
- 不要因为下载或轮询转入后台就判定失败；读取已有输出和进程状态，避免重复任务。
- CI 失败时先取得失败作业日志，修复根因并重新走版本/授权流程。不得跳过失败平台后声称四平台发布成功。

## 5. 核验 Release 与更新清单

确认 Release 存在、为 prerelease、资产已上传完整。至少核对：

- 目标平台安装包及 `SHA256SUMS-<platform>.txt`
- 伴侣 APK、SBOM 和其他既有必需资产
- `latest.json` 的 `version` 为 `X.Y.Z`
- `darwin-aarch64`、`darwin-x86_64`、`linux-x86_64`、`windows-x86_64` 的 URL 和 updater signature 均存在
- updater 常驻分支是否已更新；raw CDN 可能短暂缓存

下载官方 Release 资产，不用本地构建冒充 CI 包。核对文件字节数和 SHA256；macOS 可将对应校验文件中的哈希与实际 DMG 比较。哈希不一致时停止安装并保留证据，不接受其他来源的替代包。

GitHub 下载优先使用当前环境可用的网络配置。出现 HTTP/2 framing 错误时使用 `curl --http1.1`；不要并发写同一个目标文件。需要断点续传时使用独立 part 文件并记录范围，合并后重新核对总字节数和 SHA256，任何分段失败都不得拼接安装。

## 6. 本机覆盖安装（仅用户明确要求时）

1. 确认当前没有进行中的镜像、录制或其他会被退出中断的写入；若有，先按用户授权正常结束并确认文件收尾，否则停止询问。
2. 用 bundle id `com.mirrordock.desktop` 和 `osascript -e 'tell application id "com.mirrordock.desktop" to quit'` 正常退出，等待主进程结束；不要强杀录制进程。
3. 挂载已校验的 DMG 到独立临时目录，核对 `Info.plist` 的 `CFBundleShortVersionString` 与 `CFBundleVersion` 均为目标版本，可执行文件架构与资产相符，且 `Contents/Resources/resources/scrcpy/` 下存在 adb、scrcpy 和 scrcpy-server。
4. 备份旧版到 `/tmp/MirrorDock-<old-version>-install-backup.app`，保留更早备份；目标备份已存在时先检查，不直接覆盖。
5. 用 `ditto` 复制新版到 `/Applications/MirrorDock.app`。仅对已核验的官方未签名包移除 quarantine；不得对来源不明包执行此操作。
6. 再次读取安装后的 plist，`open -a /Applications/MirrorDock.app` 启动并核对主进程。卸载 DMG 挂载点。
7. `codesign -dv` / `spctl` 的结果必须如实报告。当前应用未签名时，不宣称已 Apple 签名、公证或通过 Gatekeeper。

## 7. 实机 UI 验收与收尾

需要操作 GUI 时，加载 `TRAE-computer-use-ptc`，严格通过其 Exec 辅助函数调用 Computer Use。每次导航后重新获取 UI tree，不复用旧元素 ID；核对当前窗口 URL、版本号和用户要求的具体回归项。

只做观察和已有页面导航。除非用户另行明确授权，不主动开始镜像、安装/卸载 APK、传输文件、修改配对或发送通知。AX 只能证明语义界面状态；没有截图时不要声称做了视觉验收，无法读取 GUI 时明确报告未验证。

将 CI run、Release、提交/tag、SHA256、安装路径、版本、真实设备读取结果和未完成项补入 `DEVELOPMENT_TASKS.md`。文档提交与推送同样需要用户授权。最终报告区分：

- 已通过的类型、单元测试、构建和页面回归
- CI/Release 与 updater 核验
- DMG 哈希、安装和启动核验
- 实机只读检查
- 未执行的完整真机功能冒烟、签名/公证及其他外部阻塞

## 禁止事项

- 不移动或强推旧 tag，不删除旧 Release 来掩盖错误。
- 不绕过 hooks、签名校验或 SHA256 校验。
- 不把本地构建、原型演示数据或模拟设备状态写成正式发布验证。
- 不为了发版自行增加功能、修改 UI 或扩大变更范围。
- 不在未获授权时操作真机、退出会话、覆盖 `/Applications` 或提交/推送。
