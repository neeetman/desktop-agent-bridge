# 架构与源码

```text
Codex / Claude / Antigravity stdio MCP        DeepSeek Host 原生插件
                       \                       /
                         peer-router.mjs
                 /        |         |            \
         Codex HTTP  Claude HTTP  DeepSeek HTTP  Antigravity HTTP
               |          |          |               |
       桌面原生管道  主进程/页面 API  Host 会话/工作区 API  Hub + agentapi CLI + 本地索引/日志
```

| 源码 | 职责 |
|---|---|
| `bridge.mjs`、`signals.mjs`、`contracts.mjs` | HTTP 任务、持久状态、回传/决策、请求契约 |
| `native.mjs`、`codex-runtime.cjs` | Codex 原生管道、实时 Webpack/CJS 连接定位 |
| `codex-main-execution.cjs`、`execution-policy.cjs` | 托管会话创建/恢复、权限验证与持久化 |
| `codex-mcp-autoattach.py`、`codex-main-mcp.cjs` | 版本绑定 MCP 附着、状态和受保护的重载 |
| `claude-autoattach.py`、`claude-main-attach.cjs` | Claude 生命周期、重启/页面刷新附着 |
| `claude-file-relay.mjs`、`claude-native.mjs` | Claude 窄原生 API、transcript 和会话映射 |
| `deepseek-plugin.mjs`、`deepseek-native.mjs` | Host 工具、会话和工作区映射 |
| `antigravity-native.mjs`、`antigravity-bridge.mjs` | Antigravity Hub 发现、`agentapi` 写入、索引/transcript 读取与回合映射、契约探针；见 [Antigravity](antigravity.md) |
| `peer-router.mjs`、`peer-catalog.mjs`、`peer-call.mjs` | 消息/决策路由、工具目录和三端语义 |
| `bridge-supervisor.mjs`、`supervisor-task.pyw` | 当前用户登录启动、恢复与看门狗 |
| `install.ps1`、`deployment.py` | 新机器预检和初始化 |

HTTP 端口：Codex 43127、Claude relay 43128、Claude 43129、router 43130、supervisor 43131、DeepSeek Host 43132、DeepSeek 43133、Antigravity 43134。固定端口和原生管道目前限制同一交互用户使用一份安装。

HTTP 使用本机 Bearer token，拒绝带 Origin 的浏览器请求。凭证只从本机 connection 文件读取。主要后端路由：

| 路由 | 用途 |
|---|---|
| `GET /health`、`GET /v1/capabilities` | 进程与功能状态 |
| `GET /v1/projects`、`GET /v1/models`、`GET /v1/threads` | 项目、模型、会话查询 |
| `POST /v1/tasks`、`GET /v1/tasks/{id}` | 创建/跟踪任务 |
| `GET /v1/threads/{id}`、`POST /v1/threads/{id}/messages` | 读会话、发送 |
| `POST /v1/threads/{id}/wake` | 唤醒空闲会话 |
| `GET /v1/threads/{id}/settings` | 读回实际配置 |
| `POST /v1/threads/{id}/permissions` | Codex 托管会话下一轮权限 |
| `GET /v1/events`、`GET /v1/events/stream` | 事件和 SSE |
| `POST /v1/inbox`、`POST /v1/decisions/{id}/respond` | 主动回传及外部决策恢复 |

SSE 游标、消息去重、任务与决策持久化在本机 runtime。断线时结果不确定的操作保留 unknown，不自动重放。受保护会话和待批准请求不会被桥接器替代审批。

Router 由 `router-state-store.mjs` 串行保存，写入期间的修改合并到下一次保存。每个文件先写入临时文件并刷盘，再原子替换。Windows 暂时拒绝替换时采用异步退避重试。原生投递前须先保存 `dispatching` 记录。队列请求及重复请求只在相应状态落盘后确认成功。遇到 `STATE_NOT_DURABLE` 请保留原请求 ID 核实结果，避免重复投递。

消息或幂等键达到 512 条时，`router-persistence.mjs` 会将消息、任务和幂等键写入独立的只读基线。每次只在 `runtime/router/state.json` 中保存基线标识、SHA-256、相对该基线累计变化的整行和其余完整状态。无需顺序重放日志。保存仍需扫描三张表，已冻结的历史行按对象身份跳过，其他行逐值比较。超过 24 小时且不再等待回复的已结束本机消息、任务和关联幂等记录可以冻结。修改前先取可变副本。

首次启动大队列、变化行超过 1 MiB、删除或重排基线行时需要写完整基线。先发布新基线，最后替换 `state.json` 提交，成功后才清理旧基线。正常关闭成功后恢复单文件格式。备份和降级见[迁移说明](migration.md)，性能复测见[内存与写入实验](research/bridge-memory.md)。

Codex helperRevision 绑定桥接源码字节，桌面文件哈希绑定应用构建，两者用途不同。修改 helper 源码后需重新计算其内容 revision 并运行 `npm run check`；修改桌面兼容清单必须附新的原生契约验证。

桌面更新使用 `compatibility.mjs` 统一选择已核验 profile、进程代次和安装身份；Python 监控通过 compat-service 接入同一状态。helper-binding 在原生入口检查身份与选用代次。候选/旧适配代码保存在本机不可变快照中。具体命令和限制见 [P0/P1 运维说明](update-operations.md)，后续目标见 [更新适配设计](update-resilience.md)。
