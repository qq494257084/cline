# Cline 桌面版运行时构建与替换（Windows）

改了 SDK 源码（`sdk/packages/*`）或 sidecar 代码（`apps/examples/desktop-app/sidecar`）后，让本机安装的 Cline 桌面版用上新代码的完整流程。

## 架构现状（2026-12-08 实测校正，旧版本文档全错）

桌面运行时是**三个产物**，不是一个 exe（`src-tauri/tauri.conf.json`：`externalBin: ["bin/cline-cli"]`、`resources: ["bin/desktop-backend/**/*", "bin/remote-helpers/*"]`）：

| 产物 | 内容 | 怎么产出 |
|---|---|---|
| `src-tauri/bin/cline-cli-<triple>.exe` | **Cline CLI + hub daemon + hub server**（capability/hook 调度、1006 那套都在这里面） | `compileCliBinary`（`build:runtime` 内） |
| `src-tauri/bin/desktop-backend/index.js` | sidecar 后端，**纯 JS bundle，不编译**（+ 同目录 `plugin-runtime/`） | `bun build ./sidecar/index.ts --target bun --minify` |
| `src-tauri/bin/remote-helpers/cline-<linux-triple>` | SSH 远端 helper | `buildRemoteClis()` |

Tauri 壳是 `cline-app.exe`。**hub daemon 由 sidecar 通过 `ensureHubWithDesktopCli()` 拉起 `cline-cli` 二进制**（日志文案 "Hub ready via Cline CLI"），不再是 code-sidecar.exe 自己 re-exec。

## 已废弃的旧流程（不要再照抄）

旧文档给的 `bun build ./sidecar/index.ts --compile ... --outfile code-sidecar-*.exe` 现在**产出的是废产物**：2026-12-08 实测这样编出的 exe 里 hub server 代码根本不存在（搜 `capability.request.published` = 0，而正常安装的 exe 是 2），因为 sidecar 已不再静态引用 hub server。拿它替换 `code-sidecar.exe` 会把应用编废。

旧脚本 `scripts/build-sidecar-bin.ts` 也已删除，替代品是 `scripts/build-desktop-runtime.ts`（`bun run build:runtime`）。

**布局不匹配警告**：`D:\program\Cline` 若仍是旧布局（只有 `cline-app.exe` + `code-sidecar.exe`，没有 `cline-cli.exe`），那是老架构的安装。新产物**不能**靠换单个 exe 生效，得走下面的完整打包重装。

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
cd /d E:\project\cline\apps\examples\desktop-app

:: 一条命令搞定：build:sdk + plugin-runtime 拷贝 + backend JS bundle + 本机 CLI exe + Linux remote helpers
bun run build:runtime
```

2026-12-08 本机实测：`bun run build:runtime` **exit 0**，约 5 分钟。脚本注释里"Windows 宿主交叉编译 Linux runtime 必失败"这条**没有应验**（`remote-helpers/cline-x86_64-unknown-linux-gnu` 正常产出）。它会先 `bun add` 各平台 `@opentui/core`（实测未改动 `bun.lock`）。

`src-tauri/bin/` 整体被 `.gitignore` 忽略，产物不污染仓库。

## 停进程（任何部署前必做）

```cmd
:: 顺序很重要：cline-app.exe（Tauri 壳）会自动重新拉起 sidecar，只杀 sidecar 会被重启。
taskkill /IM cline-app.exe /F
taskkill /IM code-sidecar.exe /F

:: 【必做】再查一遍孤儿 hub daemon —— 实测强杀壳之后 code-sidecar 起的 daemon
:: 进程会存活并占用 127.0.0.1:25463，新构建的 sidecar 会 attach 到这个旧 daemon 上，
:: 磁盘是新的但内存是旧代码。计数必须为 0：
powershell -Command "@(Get-Process cline-app, code-sidecar -ErrorAction SilentlyContinue).Count"
:: 同时看 daemon 的实际命令行（dev 布局下应该是 cline-cli 而不是 --cline-hub-daemon 的 code-sidecar）：
powershell -Command "Get-CimInstance Win32_Process -Filter \"Name='code-sidecar.exe' or Name='cline-cli.exe'\" | Select-Object ProcessName,CommandLine | Format-List"
```

## 部署：新布局不能换单个 exe

产物分三个（CLI exe + backend JS + remote helpers），旧安装目录里根本没有 `cline-cli.exe`，所以**必须走完整打包重装**：

```cmd
cd /d E:\project\cline\apps\examples\desktop-app
bun run build:binary
```

产物：`src-tauri/target/release/bundle/nsis/`（安装包）和 `src-tauri/target/release/cline-app.exe`。跑 NSIS 安装或整体替换 `D:\program\Cline`。

首次 cargo 编译全量 crate graph 要几分钟，后续有缓存。

## 桌面版安装位置速查

- 开始菜单快捷方式：`%APPDATA%\Microsoft\Windows\Start Menu\Programs\Cline.lnk` → TargetPath 即安装目录（本机为 `D:\program\Cline`）
- 数据目录：`C:\Users\lenovo\.cline`（`data\globalState.json` 看 provider 配置/版本；`data\logs` 看运行日志；`cline-core-service.log` 看后台 sidecar 日志）

## 验证二进制里确实包含新代码

Bun `--compile` 的 JS 是明文嵌入，但**只有字符串字面量能搜**——函数名/变量名会被 minify 重命名。2026-12-08 踩过的坑：用 `encodeHubTransportFrame`（函数名）去搜，在含该代码的 exe 里也能返回 0，误判成"代码没打进去"。

**要搜日志消息里的字符串常量**，例如：

```cmd
powershell -Command "$a=[Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes('产物路径.exe')); foreach($n in @('capability.request.published','payloadBytes','Received too big message')){ Write-Output ($n + ' = ' + [regex]::Matches($a,[regex]::Escape($n)).Count) }"
```

同理可搜嵌入的依赖版本（如 `zod@4.4.3`、`openai-compatible@3.0.37`）来确认安装包内的实际版本——**不要假设官方安装包版本 = 仓库分支的版本**。

## 单元/链路测试（替换前先验证）

```cmd
cd /d E:\project\cline\sdk\packages\llms
bunx vitest run src/providers/vendors/openai-compatible.tool-schemas.wire.test.ts
```

## 大坑提醒

- **自动更新已彻底失效于自建产物**：`tauri.conf.json` 的 `updater.endpoints: []` **已提交进 `custom` 分支**（2026-12-08 核实），所以新打的壳不会再去官方 URL 拉包覆盖本地构建。旧安装（官方壳）仍会自动更新。
- `bun run build:sdk` 改完 SDK 源码必须重跑，运行中的进程不会热加载（`build:runtime` 已内置它）。
- 仓库规则：只用 bun，不用 npm/yarn/pnpm 管理仓库依赖（npm 仅用于全局装 bun 本身）。
- 本机可能存在**两份 checkout**（例如 `E:\project\cline` 与 `E:\project\clineSrc`）。活跃那份是 `cline`（分支 `custom`）；旧拷贝的 `node_modules` 是指向活跃那份 bun store 的 junction，store 变动后会悬空、`build:sdk` 报一片 `Cannot find module 'zod'`。**改代码前先确认目录**。

## 桌面版自动更新机制（2026-10-10 已查清并禁用）

官方壳（cline-app.exe）的更新行为**全部编译进二进制，无运行时开关**：

- 更新源：`plugins.updater.endpoints` 指向 `https://github.com/cline/cline/releases/download/desktop-latest/latest.json`（明文嵌在壳里，仅出现 1 次，offset 约 0x91f040）。
- 后台循环：启动 10 秒后首查，之后每 2 小时一次（`run_update_loop`，`UPDATE_CHECK_INTERVAL`）。
- Windows 安装时机：下载后 staged（内存），点常驻 toast 的 "Restart now" / logo 旁更新按钮 / 托盘 "Restart to Update" 菜单时 NSIS 被动安装（无确认弹窗，进度条一闪即完）。**正常退出重启不会装**（staged 随进程消失，ExitRequested 钩子只停 sidecar）。
- `autoUpdateEnabled` 全局设置只管 CLI，**桌面壳完全不读**（Rust `updates_enabled()` 只看编译期 endpoints 非空）。

**已做仓库改动**：`tauri.conf.json` 的 `updater.endpoints` 置空数组。效果链（`main.rs` L1530-1562）：`updates_enabled()` 返回 false → ①托盘/应用菜单不出现 "Check for Updates" 项；②`run_update_loop` 整个不 spawn（连 10 秒首查都没有）；③webview 更新指示器永远 idle。零请求零弹窗零骚扰。pubkey 保留不动。

**注意：这只影响自建壳**。已安装的官方壳仍是官方 URL——根治需下次自建壳替换（见下）。在此期间靠不点更新相关 UI 撑着（误点一次 = NSIS 重装覆盖 sidecar）。

## 完整打包（`build:binary`）前置环境

2026-12-08 本机已全部就绪（旧文档说"尚未安装"已过期）：

1. Rust：本机 `rustc 1.99.0` / `cargo 1.99.0`，host `x86_64-pc-windows-msvc`（≥1.85 即满足 edition2024）。
2. MSVC：`Visual Studio 生成工具 2022`（含 VC 组件）已装，用 vswhere 可验：`"C:\Program Files (x86)\Microsoft Visual Studio\Installer\vswhere.exe" -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property displayName`。PATH 上的 `link.exe` 可能解析到 `D:\program\Git\usr\bin\link.exe`（GNU 版），属干扰项，cargo 走 vcvars 自己找。
3. `tauri-cli 2.12.3` 已就绪；WebView2 SDK：Win11 自带。

`build:binary` = `tauri build`，会自动跑 beforeBuildCommand（含 `build:runtime` + Next.js webview），然后 cargo release 编译 + NSIS 打包。webview 没先编只会让 third-party notices 少一项（构建日志会提示 `webview input list not found ... build webview first`），不阻断。
