# Gemini Desktop 本地任务

功能默认关闭。已在简体中文 Gemini Desktop 1.29.3、Electron 45.7.0 上验收。受测版本的[构建门禁](gemini-v8-hook.md)不变。远端 UI、账号权益和下载格式可能独立变化。音乐 MP4 是配封面画面的音乐作品，不支持独立视频生成，`kind: "video"` 会被拒绝。

## 部署

在维护窗口使用同一份 DAB 安装。需要 Windows x64、Node 24、[原有 Release 宿主构建](gemini-v8-hook.md)、已登录的单个受支持 Gemini 主窗口和简体中文页面。保留安装路径和 ASAR 摘要校验。媒体还需要 router 的 PATH 中可执行的 ffprobe 与 ffmpeg。输出使用支持硬链接的本地卷，推荐 NTFS。

在 **peer-router 进程** 的环境里设置以下变量。已经运行的服务不会读取当前终端新设置的值。

| 变量 | 作用 |
|---|---|
| DAB_GEMINI_ENABLED | 设为 1 后下次 router 启动创建独立 worker，并恢复待处理任务 |
| DAB_GEMINI_OUTPUT | 受信任的绝对目录，默认在 %LOCALAPPDATA%\DAB-Gemini-V8\queue\media。选仓库外的用户专用目录 |
| DAB_GEMINI_MP4 | 设为 1 才允许实验性的音乐 MP4 下载。未验证账号有此选项时保持关闭 |

Codex、Claude、Antigravity 沿用 desktop-bridge stdio 配置。目录由 peer-catalog 生成，安装器和客户端按相同四份源文件自动计算 revision。按[部署流程](deployment.md)在空闲窗口刷新安装、受管技能和缓存的 MCP worker。受保护会话继续使用旧目录。旧版 bootstrap 需要在没有活动任务时用开发 CLI 的 stop 关闭，下一次准备会按原有构建门禁重新附着。首次附着可能短暂改变窗口状态。已有连接的任务可以在最小化时执行。存在草稿、生成中、页面仍隐藏或近期有人操作时会拒绝准备。不要同时运行开发 CLI 生成、手动操作页面或启动第二份安装。

## 最小化运行

1. 更新常驻 router 到支持 bootstrap 第 4 版的代码。在没有活动任务时关闭旧版连接。每次 Gemini 进程重启后，先在普通窗口完成首次连接。可使用首个正常任务，或从源码目录运行 `node scripts/dev/gemini-v8.mjs install`。显式 install 仍可能切换窗口状态。
2. `gemini_status` 显示 `attached: true` 后可以最小化。后台运行不依赖抢焦点、模拟按键或修改网页的 visibilityState。不要退出 Gemini。系统休眠、退出登录和托盘关闭窗口不在验收范围内。
3. 任务期间 `renderActive` 表示已申请后台渲染。桥通过 [Electron setBackgroundThrottling](https://www.electronjs.org/docs/latest/api/web-contents#contentssetbackgroundthrottlingallowed) 临时关闭目标 WebContents 的节流。该设置可能增加整个宿主窗口的 CPU/GPU 使用。发送前检查页面可见性和连续两个动画帧，原有草稿、忙状态、会话和轮次检查仍然生效。
4. 同一作业可在服务重启后续用后台渲染。结束时恢复原设置，离开目标页面或关闭桥时清理。若客户端意外消失，主进程在最后一次续期后 4 分钟自动释放。不要用强制重发处理未知结果。

## 工具

`gemini_status({})` 查询开关。启用后返回目标版本、本地构建校验、窗口和连接探测、排队数、运行数、配置允许的格式与最近错误。格式列表不代表账号权益。首次任务前 attached 可以为 false。

`gemini_generate` 的示例参数如下。生成会占用真实账号额度。

```json
{"kind":"image","format":"original","prompt":"A blue square on white","idempotencyKey":"example-001","outputDir":"demo/first"}
```

- 单行 prompt 最长 8000 字符，稳定键最长 128 字符。text、image、music 默认对应 text、original、mp3。音乐首轮固定短版纯音乐。MP4 返回的 presentation 为 music-with-cover-art。outputDir 限定为根目录下的相对组件，用 / 分隔，允许字母、数字、下划线、短横线，拒绝路径穿越、链接和设备名。
- 入队立即返回本地 jobId、conversationId 和 turn。首轮只有确认页面进入远端会话且用户轮次和提示匹配后才记为 submitted。继续时传 conversationId 或 parentJobId，使用新键和相同 kind。只允许最近已完成的上下文，媒体父文件在准备时复核 SHA-256。当前页面须是目标会话或空闲新聊天页。虚拟列表缺轮、用户切换会话或草稿会阻止操作。
- `gemini_job({jobId})` 轮询，建议间隔 2–5 秒。completed 的 artifact 含绝对路径、字节数、SHA-256、编码及可用的尺寸、时长、采样率和声道信息。`gemini_conversations({})` 列出本地最新任务，`gemini_read({conversationId})` 返回本地轮次记录和最终回答，包含失败尝试。不会抓取账号全部历史。回答按不可信数据处理，URL、邮箱和 Bearer 值会被替换。
- `gemini_cancel({jobId})` 仅允许 queued。请求超时用相同参数和相同键取回原任务。同键异参返回 idempotency_conflict。失败任务沿用旧键仍返回旧记录。

## 恢复和排障

router 的专用 worker 通过 owner.sqlite 独占锁串行操作页面。任务数据在 %LOCALAPPDATA%\DAB-Gemini-V8\queue\jobs.sqlite，独立于消息存储。状态写入使用同步 SQLite 提交。不要复制连接文件或把数据库、回答、路径与下载日志提交到 Git。待处理提示和会话映射以本地明文保存，终态移除提示，最终回答及文件保留。使用专用 Windows 用户权限保护，所有获准使用本机 router 的客户端共享记录。

| 阶段或错误 | 处理 |
|---|---|
| queued / preparing | 重启后重新准备。busy_or_draft 时先检查页面可见性、最近 5 秒的人机交互、生成状态和残留输入。仅确认 dispatchNotStarted 为 true 且问题已解决时才用新键重试 |
| submitting | 点击前落盘。失去确认后保留 unknown，人工核对 Gemini 历史，禁止自动重发 |
| submitted | 重启后重新附着，核对远端路径、轮次、输入和对应响应。连续两次稳定且出现目标控件才接受，等待上限约 15 分钟。无法对账保留 unknown |
| downloading / verifying | 崩溃后保留 unknown。下载中断或校验失败可返回 failed，但发送已发生。不要用新键自动再生成 |
| attachment_required | 尚未建立连接且窗口已最小化、窗口状态不可确认或首次连接未就绪。恢复普通窗口完成一次连接。仅在确认原任务尚未发送后才可重新提交 |
| render_unavailable / render_busy | 连续动画帧未确认、页面不符合条件或另一任务仍占用渲染设置。检查窗口及队列，等待释放，不要并行抢占 |
| queue_unavailable | 检查重复安装、SQLite 锁、磁盘权限和空间。停止写入后备份整个目录，勿删除锁文件抢占运行中的 worker |
| build_unsupported / ui_changed | 核对受支持安装、bootstrap 第 4 版和中文控件。禁止仅修改摘要放行 |

下载只在指定页面与会话等待对应扩展名的 Electron 下载。避免同时在该页手动下载同格式文件。只选响应内的原图控件或音乐菜单，不取预览。单文件上限 512 MiB。下载完成后检查长度、格式和解码帧，支持 PNG、JPEG、WebP、MP3、带音频和多帧非封面视频的 MP4。用同目录硬链接原子发布原字节，禁止覆盖。异常退出可能留下 .part 或已发布但未登记的文件。停用并确认下载结束后按 jobId 人工核对，残留文件不能作为完成凭据。

停用时先取消队列中不再需要的工作并等待运行中任务结束。在维护窗口关闭开关并重启 router，必要时执行 `node scripts/dev/gemini-v8.mjs stop` 清理主进程桥。停用不会删除历史或撤销已发送任务。

## 页面绑定和下载

- 新建图片时可能先进入 /image。提交后必须看到 /app 下的会话、匹配的用户轮次和可见提示行。整段 query 容器还含屏幕阅读器副本，不能直接比较容器全文。
- 图片只从该轮生成图片的“更多选项 → 下载”或明确原图按钮取得。实机预览与下载文件尺寸可能不同。FFmpeg 读取 JPEG 使用 jpeg_pipe，解码器名为 mjpeg。
- 音乐只从该轮“下载音乐作品”进入。“纯音频 / MP3 音轨”对应 MP3，“视频 / 音频和封面图片”对应 MP4。校验非 attached_pic 的多帧视频流和音频流，不承诺画面有持续运动。
- 只要失去发送确认，必须先人工查看历史与残留草稿。恢复窗口可使延迟发送生效。旧 unknown 记录保留，不自动转成功或重放。

## 验收

离线执行 `npm test`、`npm run test:python` 和 `npm run check`。新增 Node 测试用 FFmpeg 的 lavfi、PNG、libmp3lame、AAC 与 MPEG-4 编码器生成临时合成夹具。三端 stdio 使用临时安装和假适配器。

### 2026-12-27 最小化实机结果

使用已连接的 Gemini Desktop 1.29.3，Windows 窗口保持最小化。隔离 router 通过真实 stdio 客户端、SQLite 队列和桌面适配器完成下列检查。任务前后页面是 hidden，后台渲染期间为 visible 且无焦点。各次测试以约 50 毫秒间隔采样 Windows 窗口，合计 2819 次，没有观察到还原或取得前台焦点。采样不能排除短于间隔的变化。

| 检查 | 结果 |
|---|---|
| Codex 文本 | 发送确认，读回预期答案 |
| Claude 图片 | 原生 JPEG 2048×2048，1183084 字节 |
| Antigravity 音乐 | MP3，48 kHz 双声道，60.216 秒 |
| Antigravity 音乐续轮 | 提交后退出测试服务，再启动后按原任务读回，下载 1024×1024、1807 帧 H.264 和 AAC 的配封面 MP4 |

三个文件的 SHA-256 均独立复核。未附着时跳过窗口切换的冷启动实验超时，因此对已最小化且没有连接的任务在发送前返回 attachment_required。以上验证不包含常驻服务部署。

### 2026-12-26 实机结果

使用临时端口的 peer-router、真实 SQLite worker 和三个带 --app 参数的 stdio 客户端，连接已登录的受支持桌面。原常驻 router 仍在运行旧代码，未切换安装或刷新受保护的会话。以下结果不代表宿主 GUI 已刷新缓存。

| 实测链路 | 验收结果 |
|---|---|
| Codex → Claude 文本 | 重新启动临时服务后，第二轮正确回忆首轮给出的代号，读取到两轮回答 |
| Codex → Antigravity 图片 | 同一会话两轮均完成，原生下载 JPEG，均为 2048×2048，分别为 1046702 和 1270581 字节 |
| Claude 音乐 | MP3，48 kHz 双声道，59.496 秒，1435712 字节 |
| Antigravity 音乐续轮 | submitted 后停止临时服务。新进程只查询原任务，恢复后取得配封面 MP4，H.264 1024×1024 共 1778 帧，AAC 44.1 kHz 双声道，59.267 秒，3755464 字节 |

同键重复提交返回同一任务。上述四个文件均从最终路径独立复算 SHA-256，与记录相符。音乐会话核对为两轮。调试中出现的发送确认超时保留 unknown，未自动重放。关闭临时主进程桥后验证监听不可用且连接文件已移除。

后续实机验收需另行授权。依次核对原图原始尺寸和编码、音乐 MP3、账号实际提供的 MP4 菜单及双流、文本及媒体同会话第二轮、重复键与断线恢复。三端各取一次真实完成路径。不要在报告中记录账号、远端会话标识、签名 URL、提示或连接凭据。
