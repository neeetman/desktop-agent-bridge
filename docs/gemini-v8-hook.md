# Gemini Desktop V8 Hook 与页面 JS 注入

本文记录 2026-12-26 在 Windows 11、Gemini Desktop 1.29.3 上实际验证的宿主兼容性、媒体能力入口和实验实现。范围仅包括宿主 Hook、JS 注入和媒体提交；任务生命周期、完成回调和产物落盘尚未实现。

## 结论

1. **宿主兼容，现有 `native/v8host` 无需改动即可注入 Gemini 主进程。** Gemini 主进程是 Electron 45.7.0 / Node 24.23.0 / V8 15.6 的 x64 进程，导出同一组 V8 符号，`Integer::New` 触发路径可用。注入后再由 Electron 的 `webContents.executeJavaScript` 在主页面执行 JS。
2. **不能直接对 Gemini 渲染进程使用现有 DLL 注入。** 对渲染进程执行 `v8inject` 会在加载 payload 后报 `Payload DLL was not present in target module list after load`。主页面本身也是 `nodeIntegration:false, contextIsolation:true, sandbox:true` 的 `WebContentsView`。主进程桥接是可行路径，不绕过渲染器沙箱。
3. **本地桌面层没有图片或音乐生成 API。** 主进程、preload 和包清单中没有生成媒体相关接口；页面可见的 `geminiNative` 只负责窗口、账号、实验开关、文件夹、备份、迷你聊天等桌面功能。
4. **媒体能力真实存在于已登录的远端 Gemini Web 页面。** 通过注入的页面 JS，实测生成了 3 张 1024×1024 图片和 1 段约 57 秒的短版纯音乐。入口是中文远程页面上的“制作图片 / 制作音乐”工具，不是本地 SDK。
5. **远程传输是私有协议，不适合当稳定 API 直接复用。** 抓包确认提交通过 XHR `POST https://geminiweb-pa.clients6.google.com/v1/processSession`，请求体是分段 base64 protobuf（`count=1&ofs=N&req0___data__=...`）；页面同时使用 `batchexecute` 做其他 RPC。当前实现因此采用页面 JS 驱动 UI，不重放或硬编码 protobuf。

## 已验证环境

| 项目 | 值 |
|---|---|
| Gemini Desktop | `1.29.3` |
| Electron | `45.7.0` |
| Node | `24.23.0` |
| V8 | `15.6.75.95-electron.18c05e8c3054c304` |
| Chromium | `156.0.8078.129` |
| 安装目录 | `%LOCALAPPDATA%\Google\Gemini\app-1.29.3` |
| `resources\app.asar` SHA-256 | `0D97F88904B821AD0B771E0FD134541170806F697780D503D0C635F7982916A4` |
| 页面语言 | 简体中文（`zh-CN`） |

控制器把版本号和 ASAR 摘要作为硬性兼容门。其他 Gemini 版本即使仍能注入，也会先被拒绝，不能仅改哈希宣称支持。

## 实现

```text
Codex / Claude / 其他调用方
              │  （后续接 MCP，当前为开发 CLI / Node 模块）
              ▼
scripts/dev/gemini-v8.mjs
              │  版本校验、V8 注入、Bearer HTTP RPC
              ▼
Gemini.exe 主进程
  v8host one-shot ──► gemini-main-bootstrap.cjs
                         │ 持久 Node HTTP，仅 127.0.0.1 随机端口
                         ▼
  webContents.executeJavaScript()
                         ▼
  WebContentsView（gemini.google.com 主世界）
      gemini-page-media.js：状态 / 新对话 / 选工具 / 填提示 / 发送
```

### 1. 主进程注入载荷

`src/adapters/gemini/gemini-main-bootstrap.cjs` 是运行时引导脚本，由现成的 `v8inject.exe` 送入主进程。它只做四件事：

- 用 `process.getBuiltinModule("module").createRequire(process.execPath)("electron")` 取回主进程的 Electron API。
- 注册 `globalThis.__DAB_GEMINI_V8_BRIDGE__`，启动只监听 `127.0.0.1` 随机端口的 HTTP 服务。
- 写入 `%LOCALAPPDATA%\DAB-Gemini-V8\connection-<pid>.json`（随机 256-bit Bearer token），不写仓库，不打印 token。
- 提供认证后的 `GET /health`、`GET /v1/contents`、`POST /v1/eval`、`POST /v1/shutdown`。`/v1/eval` 只允许 `https://gemini.google.com` 的 `WebContents`。

服务拒绝带 `Origin` 的请求和错误 `Host`，避免被普通网页当成本地开放代理。`/health` 只返回去掉查询串的页面 URL。

### 2. V8 触发与控制器

`src/adapters/gemini/gemini-v8.mjs` 负责：

- `inspectInstalledGemini` / `verifyMainProcess`：校验安装路径、主进程可执行文件和 ASAR 摘要。
- `runInjectorOnce`：调用 `native/v8host/build/release/bin/v8inject.exe --module Gemini.exe`。脚本不重新实现 ABI。
- `pulseMainWindow`：调用 `scripts/dev/gemini-v8-trigger.ps1`，把 Gemini 窗口短暂最小化再恢复（若原本已最小化则恢复后还原），触发主进程的 `Integer::New`。之后 payload 自动卸载，HTTP 服务留在主进程事件循环里。
- `waitForBridge` / `rpc` / `evaluateInGemini`：轮询连接文件并带着 Bearer token 调用回环端口。

### 3. 页面 JS 媒体门面

`src/adapters/gemini/gemini-page-media.js` 注入页面主世界并注册 `__DAB_GEMINI_MEDIA_V1__`：

- `status()`：页面路径、标题、是否生成中、草稿长度、当前选中的工具、已生成的 AI 图片、`audio/video` 播放器元数据、下载控件名称。
- `submit({kind:"image"|"music",prompt})`：要求当前空闲且输入框为空；点击“发起新对话”，从“上传和工具”菜单选择“制作图片”或“制作音乐”；音乐固定选择“短版 + 纯音乐”；用 `execCommand("insertText")` 写入单行提示并点击发送。返回只表示**已提交**，不等待生成完成。

页面自动化依赖当前简体中文 UI 文案。它不调用内部 `processSession`，不读取或导出 Cookie，不涉及上传、参考图编辑、视频生成或风格定制。

## 使用

先确保已构建现有 V8 主程序：

```powershell
cmake -S native/v8host --preset release
cmake --build native/v8host/build/release --config Release
node scripts/dev/gemini-v8.mjs install
```

常用命令：

```powershell
node scripts/dev/gemini-v8.mjs status
node scripts/dev/gemini-v8.mjs contents
node scripts/dev/gemini-v8.mjs page-status
node scripts/dev/gemini-v8.mjs eval .\some-script.js
node scripts/dev/gemini-v8.mjs image "A small blue triangle on a cream background, flat icon"
node scripts/dev/gemini-v8.mjs music "A short cheerful instrumental jingle with marimba"
node scripts/dev/gemini-v8.mjs stop
```

`install` 会让 Gemini 窗口短暂最小化/恢复以触发 V8；当前实现每次启动后安装一次即可，页面重载或切会话不需要重装主进程桥。`stop` 会关闭回环服务并删除连接文件；Gemini 退出时连接文件也随进程清理逻辑移除。

页面命令说明：

- `image` / `music` 只负责提交。随后用 `page-status` 观察 `busy`、`generatedImages`、`media` 和 `downloadControls`。没有任务 ID、持久队列、失败恢复、完成回调或自动落盘。
- 图片结果的渲染源是 `blob:`，实测 `naturalWidth × naturalHeight = 1024 × 1024`，并出现“编辑图片”“更多选项”等控件。
- 音乐完成后出现 `下载音乐作品 / 分享音乐作品 / 将音乐作品静音 / 播放音乐`，播放器是带音频的 `<video>`；实测时长取整为 57 秒，资源主机为 `contribution.usercontent.google.com`。
- 自动化脚本在页面繁忙或输入框已有草稿时拒绝提交，不会覆盖用户输入。

## 实测记录

验证时所有对话均由注入页面 JS 起始，没有使用系统级键鼠自动化：

| 验证 | 结果 |
|---|---|
| 主进程 V8 Hook | `browser` 进程返回 Electron 45.7.0、Node 24.23.0、V8 15.6；持久桥一次注入成功 |
| 主页面读取 | `WebContents` id 1，`https://gemini.google.com/app/...`，可读 DOM、执行异步 JS |
| 图片 1 | 纯色红圆提示，出现“编辑图片”，生成 1 张 1024×1024 图片 |
| 图片 2 | 同一会话再生成蓝色三角，同页出现 2 张 1024×1024 图片 |
| 图片 3 | 通过 `gemini-page-media.js` 的提交流程生成金色星形，`page-status` 报 1 张生成图 |
| 音乐 | 短版 + 纯音乐，约 57 秒；出现四个音乐操作控件和 1 个 `<video>` 音频元素 |
| 媒体网络路径 | 图片与音乐均观察到 `processSession` XHR；分段中可见对应提示文本的 base64 protobuf |
| 本地接口检索 | `main.js` / `preload.js` / `package.json` 中生成类关键词 0 命中；`geminiNative` 无生成方法 |
| 直接渲染器注入 | 失败：payload DLL 未出现在目标模块列表；主进程转调页面 JS 成功 |

测试后已从页面移除临时网络观察器（重载页面清除了 `window.fetch`/XHR 包装与页面门面），断开了调试器，并执行 `stop` 关闭主进程桥、删除连接文件。需要再次使用时重新运行 `install`。

## 离线检查

```powershell
node --test tests/node/gemini-v8.test.mjs
npm test
npm run test:python
npm run check
```

新增测试用假 Electron 对象在 `vm` 中运行 bootstrap，验证认证、Origin/Host 拒绝、只允许 Gemini 页面、连接与清理；页面门面另有只读状态与参数校验测试。测试不启动 Gemini，也不发消息或触发媒体生成。

## 尚未实现 / 边界

- **DAB Controller / MCP 接入未做**：现有 `peer-router`、Codex/Claude/DeepSeek/Antigravity 流程未改，当前入口是独立开发 CLI 和可导入的 Node 模块。
- **任务管理未做**：`submit` 后只通过 DOM `busy` 判断生成中；进程退出、页面刷新、断网、额度耗尽或未知结果都没有持久记录、幂等 ID、恢复或回调。
- **产物管理未做**：没有自动保存原图、MP3、MP4，也没有命名、校验、去重、移动或失败清理。
- **页面自动化有版本性**：依赖 Gemini 1.29.3 的 zh-CN 标签与 DOM 结构；UI 或实验开关变化要重新验证。
- **账号与配额由 Gemini 页面决定**：桥只确认 UI 存在和一次实测成功，不代表任意账号、地区或订阅都有相同工具或额度。
