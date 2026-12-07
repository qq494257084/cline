# Cline 桌面版 sidecar exe 构建与替换（Windows）

改了 SDK 源码（`sdk/packages/*`）或 sidecar 代码（`apps/examples/desktop-app/sidecar`）后，让本机官方安装的 Cline 桌面版用上新代码的完整流程。

## 核心认知（先懂这个再动手）

桌面版结构 = **Tauri 壳（`cline-app.exe`，不用动）+ `code-sidecar.exe`（Bun 编译的后端）**。

所有 provider / 工具 schema / Agent 逻辑都在 sidecar 里，所以：

- **不需要** Rust / Tauri 工具链，不需要重打完整安装包
- 只需重建 `code-sidecar.exe` 并替换安装目录里的同名文件即可生效

## 前置环境（一次性）

```cmd
:: bun 1.4.2（对齐 .tool-versions）。注意：官方 irm bun.sh/install.ps1 走 GitHub 直连，国内网络会卡死
:: 用 npm 装更快，且必须允许 postinstall（下载二进制）：
npm install -g --allow-scripts=bun bun@1.4.2
bun --version
```

Node ≥22 已有即可（bun 是构建器，运行时无要求）。

## 完整构建流程

```cmd
cd /d E:\project\cline

:: 1. 安装依赖（bun workspace 隔离模式，各包有独立 node_modules）
bun install

:: 2. 编译 SDK packages（sidecar 通过 dist 解析 @cline/* workspace 依赖，跳过必失败）
bun run build:sdk

:: 3. 构建 sidecar exe（约 10 秒，产物 112MB）
cd /d E:\project\cline\apps\examples\desktop-app
bun build ./sidecar/index.ts --compile --target=bun-windows-x64 --no-compile-autoload-dotenv --no-compile-autoload-bunfig --compile-exec-argv=--use-system-ca --outfile ./src-tauri/bin/code-sidecar-x86_64-pc-windows-msvc.exe
```

### 为什么不跑官方脚本 `bun run build:sidecar:bin`

`scripts/build-sidecar-bin.ts` 在 Windows 上直接跑必挂，两个原因：

1. 用 `rustc -vV` 探测 host triple（本机可能没有 Rust）
2. 无条件交叉编译 Linux remote helpers，Bun 在 Windows 上解压 Linux runtime 会失败（源码注释自己承认：`"Failed to extract executable for 'bun-linux-x64-…'"`）

手动跑上面第 3 步的核心命令即可绕开。`telemetryDefineArgs` 的 `--define` 参数可省略：本地无 `OTEL_*` 环境变量，telemetry 自然禁用，无害。

## 替换部署

```cmd
:: 1. 停进程。顺序很重要：cline-app.exe（Tauri 壳）会自动重新拉起 sidecar，
::    只杀 code-sidecar 会被重新启动导致文件一直被锁、复制失败！
::    先杀壳，再杀 sidecar：
taskkill /IM cline-app.exe /F
taskkill /IM code-sidecar.exe /F

:: 2. 备份旧 exe（只备份一次，别覆盖已有备份）
cd /d D:\program\Cline
if not exist code-sidecar.exe.bak ren code-sidecar.exe code-sidecar.exe.bak

:: 3. 覆盖（杀完等 2-3 秒让句柄释放，仍失败就再查残余进程）
copy /y "E:\project\cline\apps\examples\desktop-app\src-tauri\bin\code-sidecar-x86_64-pc-windows-msvc.exe" "D:\program\Cline\code-sidecar.exe"

:: 4. 验证部署到位（源/目标哈希一致）
certutil -hashfile "D:\program\Cline\code-sidecar.exe" MD5

:: 5. 【必做】确认没有旧进程存活——桌面版/守护进程会在你杀进程后的几秒内
::    自动拉起 sidecar，如果新进程在“复制成功”之前就启动了，它加载的仍是
::    旧代码（磁盘是新文件但进程内存是旧的），必须杀掉重来：
powershell "Get-Process code-sidecar -ErrorAction SilentlyContinue | Select-Object Id, StartTime"
:: 判定：无输出（无进程）= 干净；有进程且 StartTime 早于复制时间 = 杀掉再验证一次

:: 6. 启动桌面版（开始菜单 Cline）验证
```

## 桌面版安装位置速查

- 开始菜单快捷方式：`%APPDATA%\Microsoft\Windows\Start Menu\Programs\Cline.lnk` → TargetPath 即安装目录（本机为 `D:\program\Cline`）
- 数据目录：`C:\Users\lenovo\.cline`（`data\globalState.json` 看 provider 配置/版本；`data\logs` 看运行日志；`cline-core-service.log` 看后台 sidecar 日志）

## 验证 exe 里确实包含新代码

Bun `--compile` 的 JS 是明文嵌入，可直接搜函数名：

```cmd
powershell -Command "$bytes = [IO.File]::ReadAllText('D:\program\Cline\code-sidecar.exe'); [regex]::Matches($bytes, '函数名').Count"
```

同理可搜嵌入的依赖版本（如 `zod@4.4.3`、`openai-compatible@3.0.37`、`provider-utils@5.0.30`）来确认安装包内的实际版本——**不要假设官方安装包版本 = 仓库 main 的版本**。

## 单元/链路测试（替换前先验证）

```cmd
cd /d E:\project\cline\sdk\packages\llms
bunx vitest run src/providers/vendors/openai-compatible.tool-schemas.wire.test.ts
```

## 大坑提醒

- **桌面版自动升级会覆盖 `code-sidecar.exe`**（官方发版不含本地未提交的修复）。症状复发时按本流程重建重替换一遍即可，全程 <5 分钟。
- `bun run build:sdk` 改完 SDK 源码必须重跑，运行中的进程不会热加载。
- 仓库规则：只用 bun，不用 npm/yarn/pnpm 管理仓库依赖（npm 仅用于全局装 bun 本身）。

## 桌面版自动更新机制（2026-10-10 已查清并禁用）

官方壳（cline-app.exe）的更新行为**全部编译进二进制，无运行时开关**：

- 更新源：`plugins.updater.endpoints` 指向 `https://github.com/cline/cline/releases/download/desktop-latest/latest.json`（明文嵌在壳里，仅出现 1 次，offset 约 0x91f040）。
- 后台循环：启动 10 秒后首查，之后每 2 小时一次（`run_update_loop`，`UPDATE_CHECK_INTERVAL`）。
- Windows 安装时机：下载后 staged（内存），点常驻 toast 的 "Restart now" / logo 旁更新按钮 / 托盘 "Restart to Update" 菜单时 NSIS 被动安装（无确认弹窗，进度条一闪即完）。**正常退出重启不会装**（staged 随进程消失，ExitRequested 钩子只停 sidecar）。
- `autoUpdateEnabled` 全局设置只管 CLI，**桌面壳完全不读**（Rust `updates_enabled()` 只看编译期 endpoints 非空）。

**已做仓库改动**：`tauri.conf.json` 的 `updater.endpoints` 置空数组。效果链（`main.rs` L1530-1562）：`updates_enabled()` 返回 false → ①托盘/应用菜单不出现 "Check for Updates" 项；②`run_update_loop` 整个不 spawn（连 10 秒首查都没有）；③webview 更新指示器永远 idle。零请求零弹窗零骚扰。pubkey 保留不动。

**注意：这只影响自建壳**。已安装的官方壳仍是官方 URL——根治需下次自建壳替换（见下）。在此期间靠不点更新相关 UI 撑着（误点一次 = NSIS 重装覆盖 sidecar）。

## 下次壳+sidecar 一起构建（更新免疫的根治步骤）

前置（本机 Windows 尚未安装）：

1. Rust ≥1.85：`winget install Rustlang.Rustup` 后 `rustup default stable`（需支持 edition2024）。
2. MSVC C++ 生成工具（Tauri 链接需要）：VS Build Tools "使用 C++ 的桌面开发"。
3. WebView2 SDK：Win11 自带。

构建（在 `apps/examples/desktop-app`）：

```cmd
bun run build:binary
```

= `tauri build`（自动跑 beforeBuildCommand：sidecar bin + Next.js webview，然后 cargo release 编译 + NSIS 打包）。首次 cargo 编译全量 crate graph 需几分钟，后续有缓存。产物在 `src-tauri/target/release/bundle/nsis/`（安装包）和 `src-tauri/target/release/cline-app.exe`。

部署：替换整个 `D:\program\Cline`（或跑 NSIS 安装包），之后：壳无更新检测（endpoints 已空）+ sidecar 是本地构建（含所有本地修复）→ 彻底免疫自动更新，无需再手动替换 sidecar。
