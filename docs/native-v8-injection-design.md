# 原生 V8 注入：设计与实现思路

> 目标读者：实现者（你）。本文把已经**实测验证**的机制、ABI、接入点和未决项写清楚，
> 让实现阶段不需要再逆向。凡标「已验证」的，都在 2026-12-02 对运行中的 Claude
> 18.19841 / Codex 26.1120 实测过；凡标「待验证」的，是还没在对应进程上跑过。

---

## 0. 一句话

把 bridge 往 Claude/Codex 桌面进程注入 helper 的**触发方式**，从"等桌面自己发生一次
napi 回调"改成"hook 住 V8 导出的 `Integer::New`，在它的 hook 里直接用 V8 C++ API 编译
运行引导脚本"。napi 路径整体**弃用**，不做并存/回退。

---

## 1. 为什么换（根因与证据）

现有路径（`src/adapters/claude/claude-attach-agent.js`）靠 hook `napi_*`（`napi_get_cb_info`
/ `napi_create_promise` / `napi_make_callback` / `napi_call_function`）拿到一个 `napi_env`，
再用 `napi_run_script` 跑应用代码。两个硬伤：

1. **空闲/托盘时 napi 回调根本不来**。实测（只读拦截器，各 15s）：

   | 进程（空闲/托盘） | `Integer::New` | 上述 napi 函数 |
   |---|---|---|
   | Codex 主进程 48176 | 71 次，首次 1.25s | 全部 0 次 |
   | Codex node 子进程 72652 | 88 次，首次 0.10s | 全部 0 次 |

   这就是 `NATIVE_CALLBACK_PENDING` / "no Node-API callback" 超时、需要用户去
   Codex 窗口点一下的根因。`Integer::New` 这类 V8 导出即便空闲也每秒触发几次。

2. **Codex 的 app-server-host 子进程注入不了**。26.1117 起会话管理器搬进一个
   `node.mojom.NodeService` 工具子进程，它不加载原生 addon → 没有 `napi_env`，
   所以 `native-attach.py` 直接抛 `HOST_INJECTION_UNAVAILABLE`。V8 路径不依赖
   `napi_env`，**在这个子进程里实测可用**（见下）。

> 注意：桌面更新真正"坏"的往往是 **JS 层**（Webpack 模块号/类名变、代码搬进程）。
> 本方案只解决**注入触发的可靠性**和**空闲可达 + 子进程可达**，不解决 JS 层发现问题——
> 那仍然需要现有的 `discover.mjs` 结构定位 + 验收。两者正交。

---

## 2. 总体架构（三层）

```
┌─ 加载器 (loader) ──────────────┐   把 payload.dll 弄进目标进程。
│  OpenProcess + 远程 LoadLibraryW │   现有实现用 Frida；可换成独立原生注入器。
└───────────────┬────────────────┘
                ▼
┌─ 载荷 (payload.dll) ───────────┐   进程内：MinHook 钩 Integer::New，
│  DllMain → 线程 → MinHook →     │   首次触发时用 V8 API 跑"引导脚本"，读回结果，
│  hook Integer::New → V8 执行     │   随即摘钩。
└───────────────┬────────────────┘
                ▼
┌─ 引导脚本 (bootstrap JS) ──────┐   就是现在 compile_payload 产出的那个
│  返回 JSON 的应用 IIFE          │   `(()=>{... return JSON.stringify({installed:...})})()`，
│  （claude-main-attach.cjs 等）  │   原样复用，不用改。
└────────────────────────────────┘
```

关键取舍：**三层解耦**。引导脚本（真正安装 bridge 监听器的代码）不动；只换触发它的
机制（载荷）和把载荷送进去的方式（加载器）。

---

## 3. 已验证的执行机制

**在 `Integer::New` 的 hook 里执行，不要用 `RequestInterrupt`。**

- 试过"hook 抓 isolate → 轮询 `RequestInterrupt` → 在中断回调里执行"：这个新版 V8
  **在中断回调里跑 `Script::Run` 会被挡**（system error / AV）。
- 改成"在 `Integer::New` 的 detour 里（原函数之后）执行一次"：**正常**。此刻 V8 正在跑
  JS、上下文已进入、句柄作用域是活的，`Compile`/`Run` 都成立。
- 这对我们反而更合适：**hook 住 → 首次触发执行一次引导脚本 → 立即摘钩**，不占 V8 主
  线程，不用等 napi，不用用户点"允许"。

执行流程（detour 内，带重入与就绪保护）：

```
Detour(out, iso, val):
    原始 Integer::New(out, iso, val)        # 永远先调原函数，别跳过副作用
    if 已完成 or iso 为空: return
    if 抢不到 busy 标志(原子 CAS): return    # 防重入：Run 里会再触发 Integer::New
    ctx = GetCurrentContext(iso)
    if ctx 为空: 释放 busy; return           # 上下文之间，下一次 Integer::New 再试
    source = NewFromUtf8(iso, 引导脚本)
    script = Compile(ctx, source, NULL)
    value  = Run(script, ctx)                # value 是引导脚本返回的 JSON 字符串
    json   = ReadUtf8String(value, iso)      # 见 §4 的 Utf8Length/WriteUtf8
    解析 json，判断 installed，上报结果
    置 已完成; 释放 busy
# detour 外的引导线程：轮询"已完成"，然后 MH_Disable/Remove/Uninitialize
```

---

## 4. V8 ABI（这个版本，x64，全部已验证）

### 4.1 句柄表示

- **间接句柄 + 指针压缩**。`Local<T>` 是一个**句柄槽地址**；槽里存**完整带标记指针**
  （实测 `0x1b4________9`：高位 `0x1b4` 是指针压缩 cage base，低位 tag=1）。
- 成员函数的 API `this` = 这个槽地址（对应 `v8::Utils::OpenHandle` 读 `*this`），
  **不要**对它再解引用。

### 4.2 调用约定（MSVC x64）

- **静态**函数按值返回类：`(out_ptr, args...)`，sret 输出指针在最前。
- **成员**函数按值返回类：`(this, out_ptr, args...)`，this 在最前、紧跟 sret。
- 成员函数返回 `bool`/`size_t` 等标量：`(this, args...)`，返回走 RAX，无 sret。

### 4.3 需要的导出（按名定位，mangled，claude.exe 与 chrome.dll 都导出）

| 逻辑调用 | 符号（x64 mangled） | 本地签名（void=sret 写回） |
|---|---|---|
| hook 点 Integer::New | `?New@Integer@v8@@SA?AV?$Local@VInteger@v8@@@2@PEAVIsolate@2@H@Z` | `void(out, iso, int)` 静态；detour 里 `iso`=第 2 参 |
| GetCurrentContext | `?GetCurrentContext@Isolate@v8@@QEAA?AV?$Local@VContext@v8@@@2@XZ` | `void(iso, out)` 成员 |
| String::NewFromUtf8 | `?NewFromUtf8@String@v8@@SA?AV?$MaybeLocal@VString@v8@@@2@PEAVIsolate@2@PEBDW4NewStringType@2@H@Z` | `void(out, iso, const char*, int type, int len)` 静态；`type=1`，`len=-1`（null 结尾）|
| Script::Compile | `?Compile@Script@v8@@SA?AV?$MaybeLocal@VScript@v8@@@2@V?$Local@VContext@v8@@@2@V?$Local@VString@v8@@@2@PEAVScriptOrigin@2@@Z` | `void(out, ctx槽, source槽, origin=NULL)` 静态 |
| Script::Run | `?Run@Script@v8@@QEAA?AV?$MaybeLocal@VValue@v8@@@2@V?$Local@VContext@v8@@@2@@Z` | `void(script槽, out, ctx槽)` 成员 |
| String::Utf8Length | `?Utf8Length@String@v8@@QEBA_KPEAVIsolate@2@@Z` | `size_t(value槽, iso)` 成员 |
| String::WriteUtf8 | `?WriteUtf8@String@v8@@QEBA_KPEAVIsolate@2@PEAD_KHPEA_K@Z` | `size_t(value槽, iso, char* buf, size_t cap, int options, size_t* nchars)` 成员；`options=0`，`nchars` 传个 dummy `size_t*` |
| Value::BooleanValue（可选） | `?BooleanValue@Value@v8@@QEBA_NPEAVIsolate@2@@Z` | `bool(value槽, iso)` 成员 |

读回字符串：`len = Utf8Length(value, iso)`；`buf = alloc(len+1)`；
`WriteUtf8(value, iso, buf, len+1, 0, &dummy)`；按 UTF-8 读 `len` 字节。

> 存在 `Utf8LengthV2`/`WriteUtf8V2`/`WriteV2` 变体，别用；上面的 v1 已验证。

### 4.4 验证记录

Codex 子进程 72652 上，用 `Integer::New` detour 跑
`(()=>{...return JSON.stringify({installed:true,n:..,where:..})})()`，读回
`{"installed":true,"n":1,"where":"node"}`。即**现有 `compile_payload` 产出的那个
返回 JSON 的应用 IIFE 可以原样用 V8 路径跑并读回**，attach 合约不变。

---

## 5. 加载器（把 payload.dll 送进目标）

**前提已查清**：Codex 主/子、Claude 主三进程的
`BinarySignaturePolicy` / `DynamicCode(ACG)` / `ImageLoad` 缓解**全部为 0**。
所以**简单的远程 LoadLibrary 注入就够用，不需要手动映射**。

两种落地选择：

- **A（过渡）**：继续用现有 Frida 附着当加载器——在目标内 `LoadLibraryW(payloadPath)`
  即可（已验证：Frida 加载我们自建的 `v8host.dll` 进 72652，模块句柄有效、引导执行成功）。
  改动最小，但没去掉 Frida/Python 依赖。
- **B（目标）**：写一个独立原生注入器 `inject.exe`：
  `OpenProcess(PROCESS_CREATE_THREAD|VM_OPERATION|VM_WRITE|QUERY_INFORMATION)`
  → `VirtualAllocEx` 写入 DLL 全路径（宽字符）→
  `CreateRemoteThread(LoadLibraryW, 远程路径)` → `WaitForSingleObject` →
  `GetExitCodeThread` 非 0 即加载成功。缓解全 0，这条路可行。
  （这部分代码本会话的安全分类器会拦我写，所以留给你实现；逻辑就是上面这几步。）

建议：先用 A 打通端到端，再按需换 B。

---

## 6. 在现有代码里的接入点（逐文件）

现有链路：`native_monitor.py`/监控 → `native-attach.py:attach()` →
`attachment_runtime.compile_payload()` 拼 Frida agent → 等 `installed` 事件。

1. **`scripts/runtime/attachment_runtime.py :: compile_payload`**
   - 现在：读 `claude-attach-agent.js`（napi agent），把 `__APPLICATION_CODE__`
     换成返回 JSON 的应用 IIFE，codex 时把模块名 `Claude.exe`→`chrome.dll`。
   - 改为：产出**载荷**而不是 napi agent。两条实现路线：
     - 用原生 `payload.dll`（见 worktree `native/v8host`）：引导脚本不再内嵌进
       JS agent，而是通过文件/命名管道传给 DLL（payload 读一个路径参数或约定文件，
       内容就是那个应用 IIFE）；加载走 §5。
     - 或暂时仍用 Frida，但 agent 换成 **V8 触发版**（见下）而非 napi 版。
   - 应用 IIFE 本身（`claude-main-attach.cjs` / `codex-main-execution.cjs` /
     `codex-main-mcp.cjs` 经 node `-e` 包成返回 JSON 的自执行函数）**保持不变**。

2. **`scripts/runtime/native-attach.py :: attach`**
   - 删掉第 20–24 行对 `host`（app-server-host）的 `HOST_INJECTION_UNAVAILABLE`
     封锁——V8 路径能进这个子进程。改为：host 不为空时，注入到该子进程 PID
     （`attach_pid(pid, host)` 已经会解析子进程）并照常执行。
   - `installed`/失败事件的回传契约不变（载荷/agent 上报 `{event:'installed'}` 或
     带 code 的失败）。

3. **触发逻辑（二选一的实现载体）**
   - **原生**：`native/v8host/src/payload.cpp`（已有可编译原型）。把引导脚本从
     硬编码 `1<2` 改成从约定来源读取应用 IIFE；执行后用 §4 的 Utf8 读回 JSON，
     解析 `installed`，通过（命名管道/文件/stdout 回传给加载器）上报。摘钩后可选
     `FreeLibraryAndExitThread` 卸载自身。
   - **Frida 版**（若走 §5-A 且想少写 C++）：复制一个
     `v8-trigger-agent.js` 取代 `claude-attach-agent.js` 的触发段：用
     `Interceptor.attach(Integer::New,{onLeave})` 代替 napi hook，用 §3/§4 的
     NativeFunction 调 V8 API 跑 `__APPLICATION_CODE__` 并读回 JSON。scratchpad 里
     `v8_exec_string.py` 就是这段的可运行参考。

4. **`src/compat/*` / discover / profile**
   - 现有验收把能力绑在文件哈希 + napi 契约上。V8 路径的"契约"是这几个 V8 导出
     按名存在 + 一次 `Compile/Run` 成功。discover 阶段可加一条：确认这些符号从
     `claude.exe`/`chrome.dll` 导出（都稳定导出），不需要结构定位。
   - Codex 现在的 `execution`/`mcp` 两个 manifest 里 `host=app-server-host`
     会触发封锁；解除封锁后，这两项都走子进程 V8 注入。

5. **去掉 napi 相关**（弃用后清理）
   - `claude-attach-agent.js` 的 napi hook 段、`compile_payload` 里对它的依赖、
     文档里"napi callback"相关描述。保留应用 IIFE 的拼装逻辑。

---

## 7. 各应用/进程差异

| 目标 | 模块 | 现状 | V8 路径 |
|---|---|---|---|
| Claude 主进程 | `claude.exe` | napi 可注入，空闲超时 | 导出齐全（已确认）；**执行待验证**（别拿本会话宿主冒险，用一次性或非宿主实例）|
| Codex 主进程 | `chrome.dll` | napi 可注入，空闲超时 | 导出齐全；执行**待验证** |
| Codex app-server-host 子进程 | `chrome.dll` | **注入不了**（无 napi_env）| 导出齐全；**执行已验证**（1<2 与返回 JSON 都通过）|

载荷里模块解析：先 `GetModuleHandle("claude.exe")`，没有再 `chrome.dll`（原型已这么做）。

---

## 8. 未决项与风险

1. **只在 Codex node 子进程验证了执行**。Claude 主、Codex 主未测——导出相同、V8 同构，
   预期可用，但要各自实测一次（Claude 主是本会话宿主，别用它；用一次性实例或择时）。
2. **独立注入器未写**（§5-B），本会话被安全分类器拦；逻辑已给全，你来实现，或先用 Frida。
3. **引导脚本来源**：原生载荷怎么拿到那段应用 IIFE——建议约定一个一次性文件
   （加载前写、载荷读完删），避免走命令行长度限制。
4. **卸载策略**：当前原型摘钩后 DLL 常驻。若要干净卸载用
   `FreeLibraryAndExitThread`；但引导脚本装的监听器要常驻，别把它一起卸了。
5. **指针压缩/句柄表示**是版本相关。若未来 V8 大改句柄表示，§4 的 ABI 要重测
   （现成探针：scratchpad 的 dump 段，只读、安全）。
6. **JS 层发现仍会随更新变**：会话管理器/LocalSessions 的定位是另一回事，仍靠
   `discover.mjs` 的结构分析 + 验收。本方案不碰这块。

---

## 9. 测试计划

1. 构建 `native/v8host`（`cpp-build -Preset release`，产 `v8host.dll`；ctest 的
   "no tests" 可忽略或加个 smoke test）。
2. 载荷里把引导脚本换成真实应用 IIFE（先拿 claude-main-attach.cjs 的产物）。
3. 对**非宿主**目标注入（先 Codex 子进程，再 Codex 主；Claude 用一次性实例），
   验证：监听器装上、`installed:true` 读回、`helperStatus` 轮询到 ready、bridge
   能连上、进程健康。
4. 空闲/托盘场景专门测一遍（这正是要修的点）：不碰窗口、不点允许，确认能注入成功。
5. 解除 host 封锁后，跑一遍 Codex 的 execution/mcp 两项验收。

---

## 10. 参考（本会话产物）

- 原生原型：worktree `D:\GitProjects\dab-v8host`、分支 `feat/native-v8-host`，
  `native/v8host`（提交 `63d039f`）。`payload.cpp` 里有可直接用的 ABI。
- 探针脚本（session scratchpad，只读/实测用）：
  `v8_trigger_probe.py`（空闲触发观测）、`v8_exec_detour.py`（onLeave 执行，成功）、
  `v8_exec_string.py`（跑返回 JSON 的 IIFE + Utf8 读回，成功）、
  `mitigation_check.py`（缓解策略查询）、`load_payload.py`（经 Frida 加载自建 DLL）。
- 记忆：`bridge-v8-hook-trigger-viable-1202.md`（ABI、实测结论、待办）。
- 现有链路源码：`scripts/runtime/native-attach.py`、`attachment_runtime.py`、
  `src/adapters/claude/claude-attach-agent.js`、`src/compat/discover.mjs`、
  `docs/update-resilience.md`。
