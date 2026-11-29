# 结构化对话记录契约（structured chat contract）

日期：2026-09-13（2026-10-29 增补 verified 绑定、Claude/Codex 事件与轮次折叠；2026-10-30 增补 Cursor、Gemini、agy、Pi、Grok、traex 读取器与 Tailcat 读取命令）。状态：结构化 Chat 契约；DSH 扩展按本文与两端类型共同更新，实际验收以对应测试结果为准。

本契约定义 Chat 视图真正需要的**带 role 的逐轮问答数据层**：数据来自 Agent 自己写的
append-only 会话日志，经 owner 认证的 HTTP 端点按游标增量读取，前端按 role 分列渲染。
类型与常量的唯一正文是 [`web/src/lib/structuredChatTypes.ts`](../../web/src/lib/structuredChatTypes.ts)；
本文只解释语义，不重复字段定义。

Chat 视图（`web/src/components/ChatView.tsx`）按本契约读取结构化记录，不使用
`pane.read` 终端文本冒充逐轮对话。Terminal 保留独立的终端观察流。

---

## 1. 为什么要新增能力，而不是复用 Herdr 协议

- `herdr.sock` 的 JSON API 里只有 `pane.read`（无角色的屏幕 / 滚动文本）与 `agent.*`
  （控制类：prompt / wait / send_keys），**没有任何返回带 role 消息数组的 schema**。
- WebSocket 的 `call` 透传路径（`internal/httpapi/workbench.go` 的 `allowedMethod`）只做方法名
  白名单，**零参数校验**，`method` 与 `params` 原样交给 `endpoint.Call`。把文件读取接进这条路径
  等于开放路径穿越，因此**禁止**把它加入 `allowedMethod`。
- 因此读取能力走**独立的、owner 认证的 HTTP 路由**，与 `/panes/{paneID}/paste-image` 同级。

**关于"协议不支持"的推理纪律（纠正）。** 早期结论用「生产代码只调用过 `recent+ansi`
与 `visible+text`」推断「`recent+text` 协议不支持」。这是无效推理：**没有调用点只能证明我们
没验证过，不能证明协议拒绝它。** 由此得到两条约束：

1. 不得以"某形状没有调用点"否定任何协议形状；要使用某形状，必须做**运行时能力探测**并如实记录结果。
2. 本契约的 Chat 数据路径**完全不依赖 `pane.read`**，其形状支持与否都不影响本契约的成立。

---

## 2. 端点（冻结）

```
GET /api/hosts/{hostID}/panes/{paneID}/transcript
      ?session=<opaqueCandidateId>&cursor=<opaqueCursor>&before=<opaqueBefore>&manual=1
```

- 挂在 `internal/httpapi/hosts.go` 的 `hostRoutes` 内、`authenticate` 之后，沿用 `ownedHost`
  owner 校验；非 owner 一律 404。
- 客户端传 `hostID` / `paneID` / 三个不透明参数，可另显式选择 `source=dsh`；**绝不接受**客户端 agent、cwd 或路径作为事实。
- `manual` 只接受空值或单个 `1`（否则 400 `invalid_manual`）：只列候选，不按 Herdr 证据自动绑定（§3.2），供用户点「重选」后使用。
- `source` 只接受空值或单个 `dsh`。默认读取源来自服务端 `pane.agent`；只有程序未识别、未支持或本来就是 DSH 时允许显式选择 DSH，不能覆盖已识别的 Claude/Codex。非法/重复/冲突 source 返回 400 `invalid_source`。
- 读取源选择不证明当前终端程序身份，不改变输入目标，也不自动选定某个会话。所有请求仍重新检查 owner、pane 与 snapshot cwd。
- 真实 `pane.agent` 与 cwd 由服务端调 `endpoint.Snapshot(ctx)` 现取（`Pane.Agent` /
  `Pane.ForegroundCWD`，回退 `Pane.CWD`）。取不到就是 `cwd_unavailable`，不比目录名、不猜。
- 降级情形同样返回 **HTTP 200**，形状见 §4；只有这样前端才能渲染诚实的空态而不是网络错误。

HTTP 错误码仅保留真正的传输 / 权限失败：404 `host_not_found` / `pane_not_found`，
502 `transcript_unavailable`。业务性降级一律走 200 + `reason`。

---

## 3. 候选与显式绑定（纠正的核心）

### 3.1 无 `session` 时只列候选

无 `session` 参数且没有命中的 Herdr 证据（§3.2.1）时，服务端返回 `candidates`，`messages: []`；
证据报了会话 id 却不在候选里时另标 `reason: 'session_pending'`（§3.2.1）。候选集合已被
**当前 pane 的默认或用户显式选定的读取源**与**精确 cwd**两个条件限定，每个候选只含
`{id, agent, session_id, updated_at}`：

- **不返回完整文件路径**，也不返回 cwd 原文；
- **不返回任何用户 prompt 预览**；
- 候选列表本身不构成对会话内容的读取。

### 3.2 只按 Herdr 证据自动绑定（纠正）

**禁止"取 cwd 对应目录下 mtime 最新的文件"作为自动绑定。** 没有 §3.2.1 的证据时，即使候选
集合里只剩一个文件，服务端也**不得**自动认领：`messages` 保持 `[]`，由用户在列表里显式选择。

- 用户操作文案固定为 **"选择此终端的会话记录"**。不要写成"已自动识别""检测到会话"这类
  暗示服务端已经确定归属的措辞。
- 选择不是任意路径权限：`session` 只是一个不透明 id，服务端把它解析回自己已经认定过的
  那一个文件；客户端无法用它指向别处。

#### 3.2.1 `binding: 'verified'`

证据来源是 Herdr 自己的 Agent 集成：集成 hook 通过 `pane.report_agent_session` 上报该 pane
正在写的 provider 会话，Herdr 在 snapshot 的 pane（及 agents[]）里以
`agent_session {source, agent, kind: id|path, value}` 给出。服务端从**同一次** `endpoint.Snapshot`
取它（pane 自带的优先，其次 agents[] 里同一 pane 的），从不接受客户端传入。

请求**没有** `session`、也没有 `manual=1` 时，服务端先照常列候选（reader 白名单 + 精确 cwd），
再看证据是否指向其中一份文件：

- `source` / `agent` 必须是该 reader 对应的 Herdr 官方集成（对照 Herdr `agent_resume.rs` 的
  `is_official_agent_source`）：一般是 `herdr:<reader>` / `<reader>`；traex 没有自己的集成，
  Codex 的 hook 把它报成 `herdr:codex` / `codex`；agy 是 `herdr:antigravity_cli` / `agy`。
  第三方 source（如 `custom:claude`）、其它 Agent 的 source 一律不认。
- `kind: id`：`value` 与候选的 provider 会话 id 精确相等。
- `kind: path`：`value` 必须是规范的绝对路径（`Clean` 后不变），且恰好以「固定日志根 +
  候选相对路径」结尾（如 `…/.claude/projects/<编码目录>/<id>.jsonl`）。远端 `$HOME` 不在工作台侧，
  前缀无法独立核对；但路径**从不被打开**，读取的始终是候选集合里那一份文件。Herdr 目前只为
  pi / omp 上报 path，agy 不接受 path。
- 命中：直接读取该候选，返回 `binding: 'verified'`，另带 `session`（该候选的不透明 id，之后续读
  用它）和完整 `candidates`（供「重选」）。未命中、证据缺失、或文件在列候选与读取之间消失：
  保持「只列候选」。
- 等待：来源正确、`kind: id` 且 `value` 非空却没有命中时，照样只列候选，另标
  `reason: 'session_pending'`（候选为空时也用它，而不是 `no_session_candidates`）。多半是 Agent 还没写
  第一条记录：Claude Code 收到第一条消息之前不写会话文件。客户端继续轮询，写下后按证据认领。
  `kind: path` 不打开文件就分不清「还没写」和「在别处」，不标等待；`unrecognized_format` 这类更具体的
  原因不被覆盖。

边界：

- 证据只用于**挑选**候选，候选资格（cwd 精确相等、文件名与深度规则）不因证据放宽；证据指向候选
  集合之外的会话（另一个 cwd、另一个根）一律不算命中。`kind: id` 指向另一个 cwd 的会话时同样标
  `session_pending`：服务端分不清它和还没写的会话，但不会读它。
- codex 与 traex 共用 rollout 格式：主根（codex 是 `~/.codex/sessions`，traex 是
  `~/.trae/cli/sessions`）的候选没有命中、且证据来源正确时，再列另一个 rollout 根的候选，同样先按
  cwd 核对，再按证据挑选。命中的候选 id 里记着它属于哪个根，续读不再回到另一个根。
- agy 是唯一例外：Antigravity 的会话库没有 cwd 字段，无法按 cwd 列候选，没有证据时也不扫描
  conversations 目录。证据是 `kind: id` 且 `value` 是严格的 uuid 时，唯一的候选是固定根下的
  `<uuid>.db`；读取时仍校验文件名形状并逐段拒绝符号链接。归属完全依赖 Herdr 为这个 pane 上报的
  集成证据，不比较 cwd。所以 agy 的续读和带 `session` 的请求同样要求当前 pane 的证据 uuid 等于
  令牌里的会话 id，否则按 `session_unavailable` 处理，别的 pane 的令牌拿过来也读不到。
- 未安装 Herdr 的 Agent 集成、或集成未上报（Herdr 为大多数 Agent 记录 `kind: id`，pi / omp 记录 `kind: path`）时
  没有证据，回退手选。
- 用户显式选择的 `session` 永远是 `selected`，即使证据恰好指向同一份文件；带 `session` 的续读页
  同样标 `selected`，客户端在同一次绑定内保留首页的 `verified`。
- 用户点「重选」后客户端带 `manual=1`，否则证据会把候选列表立即绑定回去。手动刷新一个 verified
  绑定时客户端不带 `session` 重新请求，Agent 换了会话（如 `/clear`）后能跟到新会话；后台轮询
  只按游标续读，不重新核对证据。
- 浏览器拿到的 snapshot 不含 `agent_session`（它可能带远端绝对路径），只在服务端使用。

### 3.3 目录名编码不能证明 cwd 归属（纠正）

Claude 的日志目录名编码规则是「每个非字母数字字符替换为一个 `-`，**不折叠连续符号**」
（所以 `/.claude` 编码成 `--claude`）。这套编码是**有损**的：`/a-b` 与 `/a/b` 编码结果相同。
因此：

- 编码前缀（即便做了 `-` 边界比较，只挡得住 `…/orca` 认领 `…/orca-secret` 这类兄弟前缀）
  **只能用于缩小搜索范围**，绝不能作为 cwd 归属的证明；
- 归属判定必须落到记录内容：读文件头若干行，要求其中至少一条记录的真实 cwd 字段
  （Claude 的 `record.cwd`、Codex 的 `session_meta` cwd）与 pane cwd **精确相等**；
- 即便如此，这也只是"候选资格"，不是自动绑定——没有 Herdr 证据时仍须用户显式选择（§3.2）。

---

## 4. 响应状态机

| 情形 | 形状 |
|---|---|
| 不支持（agent / transport / cwd / 日志根 / 内部错误） | `supported:false` + `reason` + `messages:[]` |
| supported，无 `session` | `supported:true` + `candidates` + `messages:[]`；候选为空时 `reason:'no_session_candidates'`；Herdr 上报的会话 id 不在候选里时 `reason:'session_pending'`（候选照常返回） |
| supported，`session` 失效 | `supported:true` + `reason:'session_unavailable'` + 重新给出的 `candidates` + `messages:[]` + `reset:true` |
| supported，已绑定 | `supported:true` + `messages` + `agent` + `session_id` + `binding:'selected'` + 游标 |
| supported，无 `session`，Herdr 证据命中 | 同上，但 `binding:'verified'`，另带 `session`（候选 id）与 `candidates` |

`reason` 取值是闭集合，见类型文件 `CHAT_REASONS`。文件为空时 `messages: []` 且无 `reason`——
那是正常的空会话，不是降级。

**任何情形下都不得用终端文本、屏幕快照或启发式推断填充 `messages`。** 没有权威数据就返回
`supported:false` 或空 `messages`，不允许退回假回答。

---

## 5. 记录、块与角色

- 记录：`{id, role, at?, blocks}`；块只有三种：`text`、`tool-call`、`tool-result`。
- 角色闭集合：`user | assistant | tool | system`。**没有 `reasoning` 角色**。Claude 的 `thinking`
  块（2026-11-02 起）作为 assistant 记录里的 `{type:"thinking", text, duration_ms?}` 块下发，供 Web UI
  默认折叠展示；正文为空的加密思考省略。其他 provider 的思考过程仍在服务端省略，**不计入 `skipped`**。
- **`tool` 是派生角色**：provider 里 `type:'user'` 且 blocks 全部是 `tool-result` 的记录重判为
  `tool`。因此**工具结果永远不会被当成用户问题**渲染到右侧；只要该 user 记录里还夹着任何非
  tool-result 块，它就仍然是 `user`。
- 不输出图片引用、编辑补丁、token 用量、请求 id、原始 provider 帧等 provider 内部字段。
- 记录可带可选的 `queued: true`：Agent 工作中用户插入、被并入当前轮的消息（只出现在 `user` 上）。
- 记录可带可选的 `starts_turn: true`：不是用户提问、却让 Agent 另起一轮的系统记录（只出现在 `system` 上），
  目前只有 Claude 空闲时到达的后台任务通知。

### 5.1 Claude 事件

除 user / assistant 行外，下列形状也会产出记录（样本见 `internal/agentlog/testdata/claude_events.jsonl`）：

| 源记录 | 输出 |
|---|---|
| `attachment{type:queued_command, commandMode:prompt}`，origin 缺省或 `kind:human` | `user` + `queued:true`。其它会话发来的消息（`origin.kind:peer`）、`task-notification` 不是用户输入，省略 |
| `queue-operation`（enqueue / dequeue / remove） | 不产出。排队中的消息不进对话流（工作中由状态栏的排队条读屏显示）：分页读取下无法回收已发布的「排队中」记录；消息被吸收时以 `queued_command` 出现，出队后以普通 user 记录出现 |
| `<pasted_content id=…>` 包装 | 去掉包装，保留用户粘贴的正文 |
| `<command-name>` / `<command-message>` / `<command-args>` | `user`，正文为 `/命令 参数`；新版写成 `system{subtype:local_command}` 的同样处理 |
| `<local-command-stdout>` / `<local-command-stderr>` | `system`，去掉 ANSI 转义 |
| `<task-notification>` 用户行 | `system`「后台任务：<summary>」+ `starts_turn:true`。Claude 空闲时后台任务跑完才写成用户行，Claude 接着它另起一轮；工作中到达的是上面省略的 `queued_command` |
| `<system-reminder>` / `<local-command-caveat>` | 从用户文本里删除 |
| `[Request interrupted by user]` 文本 | `system` 中断提示 |
| `system{subtype:compact_boundary}` | `system`「上下文已压缩」 |
| `system{subtype:api_error}` | 只保留第一次（`retryAttempt:1`，标「正在重试」）和最终放弃的一次（`retryAttempt ≥ maxRetries`） |
| `system{subtype:away_summary}` | `system`「离开期间回顾：…」 |
| 其它 system / attachment（turn_duration、stop_hook_summary、reminder 类） | 运行时元数据，不产出、不计 skipped |

### 5.2 记录 id 与去重（纠正）

| Agent | id 规则 | 重复时 |
|---|---|---|
| Claude | source record 的 `uuid` | 同 uuid = 同一条记录被重发（内容可能已更新）→ **原地更新**，不丢弃、不追加第二条 |
| DSH v3 | `<session_id>:<seq>` | 以源事件 seq 保持稳定身份，重读同 seq 原地更新；只支持已明确实现的事件语义 |
| Codex | `<session_id>:<源文件字节 offset>` | offset 天然唯一 → 同源重复内容得到两条记录，**两条都保留** |

**禁止用 `role + 归一化文本` 的 hash 充当 id 或同源去重键。** 那样会把同源出现的两次相同
prompt 吞成一条，正好丢掉用户真实问过的第二次。跨源合并（将来若加入 hook / scrape）才允许按
turn 合并，且必须显式比较来源优先级；本期只有单一磁盘源，不存在跨源合并。

#### DSH v3 人类对话来源

DSH v3 的 `user/message` 只有 `source.kind == 'user'` 记为用户输入，注入上下文记为
system；`assistant/message` 只取可见正文，reasoning/attempt/request 不下发；工具记录按
`callId` 关联。采用 DSH 的 append 人类 transcript 语义，不把模型上下文 surface 的
replace 检查点或裁剪副本追加为第二轮对话。未知非 `ignorable` 事件必须明确报告格式不支持，
不能返回看似完整的空白或局部对话。仅当前 v3 代际通过严格准入；其它版本不猜测迁移。
首版对 `isSeeded:true` 的继承会话明确报告不支持，不将 inherited prefix 冒充当前用户输入。

被跳过的模型侧 surface 改写（replace 检查点、裁剪副本）**不单独计数上报**：响应只有 `skipped`
一个计数，用于无法识别的记录。因此"读取的是 append 人类 transcript、模型侧改写未被应用"是
读取语义本身，而不是一个用户可见的提示；不要在 UI 上声称会话与模型当前上下文完全一致。

### 5.3 Codex 双记形态（`event_msg` / `response_item`）

同一份 Codex 会话文件可能同时出现 `response_item` 与 `event_msg` 两种记录形状，描述同一个
轮次。处理规则：

- **按明确类型选择一套规范消息路径，不做全局文本去重。** 规范路径按**文件**判定：
  该文件存在任何 `response_item` 帧时，消息一律走 `response_item`，`event_msg` 中的
  消息型 payload（`user_message` / `agent_message` / `item_completed`）全部忽略；
  该文件完全没有 `response_item` 帧时才走 `event_msg`。
- 身份头部不足以判定规范路径。若尚未看到 `response_item`，继续有界扫描：总量最多 8 MiB，单行最多 1 MiB；只有扫描到文件末尾才能采用 `event_msg`。超预算返回 `read_limit_exceeded`。追加首个 `response_item` 导致规范路径切换时重置旧视图，避免同一轮双记。
- `event_msg` 的生命周期信号（`turn_aborted` → `system` 记录）在任何情况下都保留。
- 顶层 `compacted` 检查点 → `system`「上下文已压缩」。
- `developer` / `system` 角色的 message 是给模型的指令，省略且不计 skipped。user 角色里注入的
  模型上下文（`<skill>`、`# AGENTS.md instructions`、`<environment_context>`、`<user_instructions>`、
  `<external_codex_apps_…>`、`<turn_aborted>`）逐块删除；整条都是注入时省略。
- assistant message 的 `phase`（`commentary` / `final_answer`）不下发；commentary 作为普通助手文本，
  在前端随轮次折叠（§9.1）。
- 旧式「未包裹的 `response_item`」形态必须与包裹形态一并处理；只处理一种会在部分 Codex
  版本上得到空会话。

> ⚠️ 本条的具体取舍（哪种 payload 走哪条路径）**未经真实日志验证**，见 §11。

---

## 6. 游标、增量、分页

游标是**不透明字符串**，由服务端生成，内部绑定「候选 id（即服务端认定的文件）+
文件身份 + 字节偏移」。客户端不得解析、拼接或持久化成路径。

- **正向**：带 `cursor` 取新增记录，返回新的 `next_cursor`。这是轮询的唯一方式，
  不做全量重读。
- **反向**：带 `before` 取更早一页，返回 `previous_cursor`。
- **首屏不拉全量**：无游标时只返回日志尾部 `STRUCTURED_CHAT_INITIAL_WINDOW_BYTES`
  并按行对齐，`previous_cursor` 指向上一个窗口，供"加载更早"。
- **`has_more`** 相对本次请求方向：正向请求表示还有更新记录，反向请求表示还有更早记录。
- **候选扫描**：最多 500 个目录项，日期/会话目录从新到旧、文件按更新时间扫描；按精确 cwd 过滤后最多返回 20 个候选。扫描预算耗尽且未找到对应项目时返回 `read_limit_exceeded`，不声明该项目没有会话。
- **单次上限**：记录数（默认 200 / 硬上限 500）与响应字节数（256 KiB）双上限。触顶时
  **停在最后一条完整记录之后**，置 `has_more:true`，`next_cursor` 指向该处；客户端立刻再取
  一页。绝不为了凑上限而截断成半条记录。

### 6.1 半行

**尾部未以换行结尾的行是"尚未写完"的行，服务端不解析、不产出记录、游标也不推进**，
下次续读时整行重读。这与"整轮落盘才有结构视图"的 provider 行为一致：流式期间结构视图是
静默的，UI 用 `pane.agent_status` 显示"正在等待 Agent 完成本轮回复"并给出切回终端的入口。

### 6.2 rotation / 截断 / 身份变化

下列任一情况成立时返回 `reset: true`，服务端从尾部窗口重新读取，客户端**整体清空重建**：

- 游标指向的偏移大于当前文件大小（文件被截断或轮转）；
- 文件身份（inode / device）与游标内记录的不一致（被替换成另一个文件）；
- 游标未落在行边界（`file[cursor-1] !== '\n'`）——服务端回退到前一个换行符再读，
  即使因此重复投递，也由"按 id 原地更新"安全吸收；
- 请求里的 `session` 与解析出的 `session_id` 不再对应同一个文件。

---

## 7. 当前端不支持时：文案与行为

一律**不渲染 `pane.read` 文本**，一律保留完整终端视图作为出口：

| 情形 | 文案要点 |
|---|---|
| `unsupported_agent` | 该终端运行的 `<agent>` 暂无结构化会话记录，可切回终端查看完整界面 |
| `no_agent` | 未识别当前终端程序，可显式选择 DSH 日志源或切回终端；发送仍进入当前终端 |
| `read_limit_exceeded` | 会话记录超过安全读取预算，暂不能完整读取；切回终端查看 |
| `unsupported_transport` | 当前接入方式暂不支持读取会话记录，已保留完整终端视图 |
| `cwd_unavailable` / `log_root_unavailable` | 暂时无法定位这个终端的会话记录；已开始自动重试 |
| `no_session_candidates` | 尚未找到这个终端的会话记录（Agent 刚启动时可能还没写盘） |
| `session_pending` | Herdr 已上报这个终端正在写的会话，还没有记录；写下第一条记录后自动打开，可直接在下方输入；有候选时可改为从列表选择 |
| `session_unavailable` | 该会话记录已失效，请重新选择 |
| `skipped > 0` | 顶部弱化提示：有 N 条记录格式无法识别，可能未完整显示 |

错误文案必须说明用户下一步可执行的动作，不能推荐未实现的命令。

---

## 8. 受限文件读取的信任边界

本节只管会话记录的读取。用户在对话视图里点开的文件走另一条通道，边界见 §8.1。

会话记录读取是本契约新增的能力，必须显式约束，且**只经 owner 认证的 HTTP**：

1. **客户端永不提供路径**：路径只能由「agent 白名单表 + 服务端自己取到的 pane cwd」推导。
2. **日志根固定**：Claude 的 `<远端 $HOME>/.claude/projects/`、Codex 的
   `<远端 $HOME>/.codex/sessions/`、traex 的 `.trae/cli/sessions/`、DSH 的 `.dsh/sessions/`、
   Cursor 的 `.cursor/projects/`、Gemini 的 `.gemini/tmp/`、agy 的
   `.gemini/antigravity-cli/conversations/`、Pi 的 `.pi/agent/sessions/`、Grok 的 `.grok/sessions/`。
   `$HOME` 自身是符号链接时只解析这一层，其下每一段仍拒绝符号链接；pane cwd 与记录 cwd
   允许家目录前缀的两种写法互认，不替换其它路径段。
   `$HOME` 用受限命令取回（同一条连接第一次读取前先探测一次，首次打开就能匹配两种写法），
   并要求以 `/` 开头且非空；不接受浏览器指定根目录。
   DSH 自定义 `DSH_HOME` / root 暂不自动发现。
   不使用通配（如 `~/.claude/projects/*`）跨目录收集。
3. **路径逃逸拒绝**：拼接后 `Clean`，必须是白名单根的严格子路径；拒绝任何含 `..` 的段；
   `lstat` 拒绝符号链接（本地读用 `O_NOFOLLOW`；远端先判 `-L` 再读）。
4. **文件名与深度严格**：Claude 只收 `<编码目录>/<uuid>.jsonl` 直属文件；
   Codex 只收 `sessions` 下的 `rollout-*.jsonl`。DSH 只收
   `<projectKey>/<encodedSessionID>/session.v3.jsonl[.zstd]`；header 的版本、id、绝对 cwd
   必须匹配。目录名只用于缩小搜索范围，不做递归通配。
   Gemini 的项目目录有两代，来源是 Gemini CLI（google-gemini/gemini-cli main）：
   `packages/core/src/utils/paths.ts` 的 `getProjectHash(projectRoot)` = `sha256(projectRoot)`
   十六进制，会话头 `projectHash` 按它写（`services/chatRecordingService.ts`）；
   `packages/core/src/config/storage.ts` 的 `getProjectTempDir()` 是 `~/.gemini/tmp/<shortId>`，
   shortId 由 `config/projectRegistry.ts` 的注册表 `~/.gemini/projects.json` 分配（项目目录名
   slugify，冲突加 `-1`、`-2`），slug 目录里的 `.project_root` 记着项目根；旧的
   `tmp/<sha256>` 目录会被迁移成 slug 目录。工作台的候选目录 = `tmp/<sha256(pane cwd)>`（旧版）
   ∪ `.project_root` 内容与 pane cwd 精确相等的 `tmp/<slug>`（家目录两种写法各算一次；标记按 64 个
   一批读）。`projects.json` 可能过期，不读也不作信任依据。两代都要求会话头 `projectHash` 等于
   sha256(pane cwd)，读取已绑定会话时再核对一次目录归属；不从正文推断工作目录。会话在
   `<目录>/chats/` 或 `<目录>/chats/<parentId>/` 下。macOS seatbelt 沙箱下 Gemini 的根是
   `~/.cache/.gemini`，不在固定根内，不支持。
   单个文件读不了只跳过该文件。agy 的库由 sqlite 按路径名打开：调用方先按 fd 逐段核对出
   inode，打开前 `lstat` 比对同一 inode，查询结束、连接还开着时再确认本进程有 fd 指向这个
   inode（`/proc/self/fd`，macOS 用 `/dev/fd`），否则丢弃结果。sqlite 用 `mode=ro` +
   `query_only`，看得到 Agent 还没 checkpoint 的 `-wal`；库为 WAL 模式而 `-shm` 不存在时，
   sqlite 会在同目录建一个 `-shm` 索引文件（与 Agent 自己打开时相同），库和 `-wal` 内容不被
   改写。不用 `immutable=1`：它会漏掉 `-wal` 里的最新写入，Agent 正在写时还可能读到半页。
   远端 python3 缺 `sqlite3` 模块时只有 agy 返回 `unsupported_transport`，其它读取器照常。
   DSH zstd 由工作台 Go 解压，远端不安装解压工具；验证帧边界和校验，未写完的尾帧等待续读。
   单次压缩输入预算 8 MiB、解压总预算 32 MiB，响应仍受原记录数和字节预算约束；超限明确返回
   `read_limit_exceeded`。候选发现只读取首帧 header，不读取会话正文。
5. **读取上限**：单次响应 ≤ 256 KiB，单块 ≤ 64 KiB，游标必须落在 `0 ≤ cursor ≤ fileSize`
   且行对齐。一行写了多条记录（traex 的 `history_mutation`）时不拆到两页；单独一行就超过记录数或
   字节上限时整行算已读，只返回上限内的部分，没返回的条数放进响应的 `truncated`（不计入
   `skipped`，前端提示“这一行记录过大，部分内容未显示，可在终端查看”）。远端命令等价于 `tail -c +<N> | head -c <cap>`。
6. **owner 校验**：沿用 `ownedHost`；非 owner 返回 404，不泄露 host 是否存在。
7. **审计**：每次打开会话写一条 `transcript.opened`（含 pane_id / agent / session_id），
   越界拒绝写一条 `transcript.denied`。
8. **不进 RPC 白名单**：见 §1。

进程内和远端实现共用同一套语义。Tailcat 的 access daemon 没有任意 exec，也不接受 shell 或 python 读取器。结构化读取是白名单命令 `herdrx-transcript`（与 `pane.read` 一样只允许这一个固定名字，命令行不带路径）；文件预览是另一个白名单命令 `herdrx-file`，规则相同，见 §8.1。请求走 stdin，daemon 在进程内按与现有读取器相同的边界执行：固定日志根、逐段拒绝符号链接、单次字节数有界，响应沿用 `TranscriptPage`，不回传 cwd。命令执行失败可以重试，不得把这台主机缓存成永久不支持；只有接入方式本身没有该能力时才返回 `unsupported_transport`。SSH 主机继续使用原有受限读取器。

Tailcat 主机要把受控端 CLI 更新到带 `herdrx-transcript` 的版本（最低 v0.1.0-rc.3）才能读结构化对话；旧版受控端按白名单拒绝这个命令名，工作台把它当作暂时不可用，不缓存成永久不支持。该命令和其它受控命令一样只对已配对的永久凭据开放，临时配对凭据只能调用配对子协议。

### 8.1 文件预览的信任边界

对话视图里点开文件引用时，工作台读一个文件给用户看（`POST /api/hosts/{id}/file`）。用户点开什么就读什么，边界和会话记录读取不同：

1. **路径由客户端提供**：与 §8 第 1 条相反，不限目录。只收以 `/` 或 `~/` 开头的路径（不超过 4096 字节，不含控制字符），放在请求体里，不进 URL、命令行和访问日志；`~` 在远程主机上按 `$HOME` 展开。相对路径由前端按 pane cwd 拼好再发，服务端不拼。
2. **按归属隔离**：沿用 `ownedHost`，非 owner 返回 404；本机主机只给有效管理员。能读到的和这台主机的原地终端一样：本机是工作台进程的用户，SSH 是登录用户，Tailcat 是受控端服务的用户。不另外拒读 shell 启动文件，§8 的固定日志根不适用。
3. **只读普通文本文件**：解析符号链接后打开真实路径，响应回的也是它。目录、FIFO、设备返回 `not_file`（非阻塞打开，FIFO 不会卡住）；前 8 KiB 里有 NUL 或内容不是合法 UTF-8 时返回 `binary`。
4. **上限 1 MiB**：只回文件的前 1 MiB，截断时去掉被切开的半个字符，带 `truncated` 和整个文件的大小。请求不超过 8 KiB，响应不超过 6 MiB + 64 KiB（全是控制字符时 JSON 转义后的上界）；远程读取限时 8 秒。
5. **不留存**：响应带 `Cache-Control: no-store`；内容不进数据库、日志、审计和浏览器的离线副本，只在当前页面的状态里。
6. **审计只记路径和大小**：读到文件时写一条 `file.previewed`（host_id、解析后的路径、大小、是否截断），读不到不写。
7. **读不了如实说明**：路径不合规返回 400 `invalid_path`，连不上主机按主机连接错误返回。连上主机后读不了仍返回 200，读取器不可用时 `supported: false`，原因是 `unsupported_agent`（旧受控端，提示升级受控端）、`revoked`（受控端已不再接受当前连接：授权被撤销、已重新配对或配对未完成）、`python_unavailable`、`timeout`（远程读取 8 秒内没完成，受控端同时最多处理 4 个读取）或 `read_failed`；文件本身的问题放在 `error`（`bad_request`、`home_unavailable`、`not_found`、`not_file`、`denied`、`binary`、`read_failed`）。界面逐一说明原因，超时和读取失败给重试按钮。
8. **不进 RPC 白名单**：不经 Herdr 协议，见 §1。

三种读取器同一语义：本机在进程内读；基础 SSH 经登录 shell 运行固定的 `python3 -I -B -c` 脚本（隔离模式，不受远程主目录里同名模块影响），请求走 stdin，回复包在起止标记之间，登录 shell 启动文件的输出不影响解析，`TestPythonReaderMatchesServe` 对比它和 Go 实现；Tailcat 用白名单命令 `herdrx-file`，与 `herdrx-transcript` 一样只认这个名字、命令行不带路径，daemon 在进程内执行与本机相同的读取，只对已配对的永久凭据开放。旧版受控端按白名单拒绝这个名字，工作台返回 `unsupported_agent`，不缓存成永久不支持。

---

## 9. 与现有 UI 的兼容

- **`ChatViewProps` 接口保持不变**：
  `{ hostID, pane, client, compact, connected, submit, onSwitchToTerminal, onPasteImages?, onFocus? }`。
  `WorkbenchPage.tsx` / `TerminalPane.tsx` / `Composer.tsx` 因此**无需改动**，不产生跨路冲突。
- 终端覆盖机制（不卸载 xterm、`disableStdin`、覆盖期不 resize、`aria-hidden`、继续 ack）保留。
- `Composer` 保持 `variant='chat'`，Enter 发送 / Shift+Enter 换行 / IME 防护由既有实现负责，
  **不另建输入组件**。
- 视图模式持久化 `paneViewMode.ts` 保留；默认视图仍是终端，用户不主动切换时行为零变化。
- 面板切换控件是单个 `role="switch"` 的开关（Terminal ⇄ Chat），不是分段控件。

---

### 9.1 轮次折叠

`buildChatTurns` 以 user 记录分轮；`queued` 的 user 记录留在正在进行的那一轮里，不另起一轮。
`starts_turn` 的 system 记录（后台任务通知）另起一轮，这一轮没有提问。

一轮里的动作（思考和工具调用，交互卡片除外）和中间文字折叠成工作组，
每组一行「已工作 <用时> · <动作汇总>」（如「已工作 8 秒 · 运行 1 条命令」，
没有工具调用时只有「已工作 <用时>」），点开按原顺序列出组里的每一条。
最后一段连续正文之后没有动作时，这段正文是最终回答；
之后还有动作（被中断、没写完）时没有最终回答，正文全部留在组外，只折叠动作。
最终回答、system 记录、插入的用户消息和交互卡片（提问、计划审批）始终留在组外；
留在组外的记录把前后的过程分成几组。相邻两条记录相隔超过 30 分钟时，前后两段分开按上述规则折叠。

用时按工作组算：起点是组前最近一个带时间戳的可见边界，终点是组后第一条可见记录。
可见边界是提问或任何留在组外的记录，交互卡片取作答结果的时间；
30 分钟空洞之后的一段不从空洞前的边界算起。组前没有这样的边界时，从组里第一条带时间戳的条目算起；
组后没有可见记录或它缺时间戳时，算到组里最晚结束的一步（工具调用取结果的时间）。
算不出用时时，组头的「已工作 <用时>」换成「工作过程」。

pane 处于 working / blocked 时（记录还在加载、或显示的是离线副本时除外），
最新一轮的最新一段连续正文照最终回答显示，后面还有动作也一样；
其余照样折叠，只有最后一条组外记录之后的动作是运行中的组。
运行中的组不收起：组头是「正在工作…」（blocked 时「等待处理…」）和从组前可见边界起的计时，
只露最近 5 步，多出来的点组头展开；还没有新动作时只有组头和计时。打开会话仍然滚到底部。

## 10. 并行实现的文件归属（互斥）

| 归属 | 文件 |
|---|---|
| **契约（已冻结）** | `web/src/lib/structuredChatTypes.ts`、`docs/design/structured-chat-contract.md` |
| 后端 | `internal/agentlog/**`（新建）、`internal/herdr/transcript.go`、`internal/herdr/transcript_local.go`、`internal/herdr/transcript_ssh.go`、`internal/httpapi/transcript.go` + 测试；`internal/httpapi/hosts.go` 仅加 1 行路由 |
| 前端数据层 | `web/src/lib/structuredChat.ts` + 测试、`web/src/lib/structuredChatMarkdown.ts` + 测试 |
| 前端 UI | `web/src/components/ChatView.tsx`、`web/src/components/ChatView.css`、`web/src/components/ChatView.test.tsx`、`web/src/components/chat/**` |
| 验收脚本 | `scripts/test-structured-chat.mjs` |

后端**禁止**改 `internal/herdr/types.go` 的 `Endpoint`（已有三套实现与大量测试桩），
新能力用独立接口。前端数据层**禁止**改 `web/src/components/**`；UI 层**禁止**改 `web/src/lib/structuredChat*.ts`。

---

## 11. 未验证 / 本期明确不可用

本契约在**没有读取任何真实用户会话记录**的前提下写成，因此下列各点**未经真实数据验证**，
不得当作已支持：

1. **Codex 双记形态的规范路径取舍**（§5.3）——需要真实 `~/.codex/sessions` 样本才能定案。
   在验证之前，遇到无法确定的形状一律计入 `skipped`，不得猜测角色。
2. **Claude / Codex 记录字段名对已安装 CLI 版本的适应性**——provider 改字段会**静默**丢消息
   （decoder 大量 `return null`），`skipped` 计数就是给这种静默准备的对策。
3. **`system_ssh`（OpenSSH ControlMaster）通道上的远端受限读取**——代码存在但全仓库未被调用过，
   必须先做能力探测；不可用则该 transport 返回 `supported:false`，**不假装支持**。
4. **`session.snapshot` 是否稳定提供 `foreground_cwd`**——字段存在，但对无头 / 前台切换场景的
   实际填充未逐例核验；为空时回退 `cwd`，两者都空即 `cwd_unavailable`。
5. **候选 id 的派生方式**——只约定"不透明、服务端派生、不含路径、不可伪造"，具体算法由实现决定。
6. **DSH 的 zstd 产物未对真实会话验证**——帧、header、目录编码均取自已安装包的源码与在
   node 下执行的参考实现，端到端只用合成产物。压缩产物超过 8 MiB 时返回
   `read_limit_exceeded`（长会话在首版不可读）；只有旧代际（如 v2）产物时按
   `unrecognized_format` 报告，不按版本名区分。
7. **Herdr `agent_session` 证据只对 Claude 做过真实集成验证**——字段形状取自 Herdr v0.9.1 源码
   （`src/api/schema/panes.rs`、`src/agent_resume.rs`），自动化测试只用合成 snapshot。Claude 的
   `kind: id` 已在 macOS 上用 Herdr v0.9.1 的 claude 集成手工核对：上报的 id 等于会话文件名，`/clear`
   后换成新会话的 id，第一条消息之前没有会话文件（§3.2.1 的等待态）。其余 Agent 未实测；`kind: path` 的
   命中规则按任务约定实现，Herdr 当前只为 pi / omp 记录 path；traex 报成 codex、agy 的
   `herdr:antigravity_cli` 来源取自源码，没有对真实集成复核。
8. **Claude 事件形状**（queued_command、api_error 的 retryAttempt/maxRetries、away_summary、
   local_command）只对照过字段名，fixture 是合成的；Codex 顶层 `compacted` 与注入前缀表同样未经
   多版本样本验证。`<task-notification>` 用户行在 Claude Code 2.1.326 上用隔离会话加假接口实测过：
   content 是以该标签开头的字符串，不带 `isMeta`，Claude Code 给它记了新的 `turnPosition.turnIndex`；
   其他版本没测。
9. **DSH `isSeeded` 不变式只强制了一半**——seeded header 在读路径上（含从尾部开始的分页）
   一律拒绝；"未 seeded 的 header 却带继承标记"只有读完所有帧才能发现，与有界读取预算冲突，
   **未强制**。不得声称该不变式已完整验证。
10. **Cursor Composer 的 `state.vscdb` 与其它未落地 connector**——Cursor 只读取
   `agent-transcripts/<sid>/<sid>.jsonl`，工作区只认 `.workspace-trusted` 的
   `workspacePath`。Gemini 只读取 `session-*.json[l]`，归属见 §8.4（hash 与 slug 规则
   已对照 Gemini CLI 源码，测试只用合成样本，未对真实会话复核）。
   没有 id 的消息按行的绝对字节位置命名，工具结果按在消息里的位置命名，`thought: true` 的
   part 丢弃；整份文档的游标身份是会话 id + `startTime`，位置是记录下标加前一条记录 id 的
   摘要，单纯增长不 reset，被 /rewind 或压缩截短后再长回来就对不上而 reset。尾部窗口的游标是
   字节偏移加偏移前最多 64 字节的摘要，追加不 reset，同一 inode 原地改写就 reset。
   Antigravity CLI（`agy`）读取 `conversations/<uuid>.db` 的 `steps.step_payload`
   （未加密 protobuf）。角色按 CortexStepType 的名字落地：14 user、15 assistant、
   132 tool、101/17/23 system。23 是检查点而不是 planner 回复。思考字段不输出。
   不认识的 step_type 跳过。这条映射还没有对着一份真实的长会话复核；
   `herdrx transcript-debug --agy <file>` 只打印 idx、step_type、role、块种类和
   文本长度，供在持有真实文件的机器上核对。
   `traex` 的日志在 `~/.trae/cli/sessions`，行是 `history_mutation`。hook 把 agent
   报成 `codex` 时按 §3.2.1 在两个 rollout 根的候选里挑，候选的会话 id 来自
   `session_meta`，不按 mtime 挑选。`replace` 是压缩，跳过。
   Pi 读取
   `~/.pi/agent/sessions/--<cwd>--/<时间戳>_<id>.jsonl`，会话 id 来自文件名与
   header，cwd 必须与 pane 一致；hook 上报的绝对路径只用来按 §3.2.1 挑候选，不直接打开。Grok 只读
   `chat_history.jsonl`，目录名是百分号编码的 cwd，`reasoning` 丢掉，
   `synthetic_reason` 记成 system。已识别的 Cursor 会话从尾部分页，不再因为
   其它项目的 transcript 占满 500 项目录预算而整页 `read_limit_exceeded`。
   `openclaude` / `omp` 以及没有按各自 fixture 落地的 harness 仍是
   `unsupported_agent`。不得用 `pane.read` 终端文本填充 `messages`。

在这些点被真实隔离会话验证之前，正确行为是返回 §4 的降级形状，而不是返回看起来合理的假记录。

---

## 12. 验收要点

1. **单元（不连真实 Herdr、不碰用户会话）**：用 fixture 的 Claude / Codex JSONL 断言
   role 派生（全 tool-result 的 user 记录 → `tool`）、tool-call 与 tool-result 按 id 配对、
   cwd 不匹配不算候选、编码碰撞（`/a-b` vs `/a/b`）被拒、符号链接被拒、单次上限、
   半行不消费且下次续读、`skipped` 计数、Codex 两种记录形状各一份。
2. **端点**：非 owner 404；未知 agent 返回 `supported:false`；第二次带 `cursor` 只返回增量；
   `reset` 分支；审计条目落库；**无 `session` 且无 Herdr 证据命中时不返回任何消息**。
3. **前端**：`user` 在右、`assistant` 在左、工具卡片可折叠且显示真实工具名、
   同源重复 prompt 渲染成两条、同 uuid 重发只更新不重复、`reset` 清空重建、
   `ChatView` **从不调用 `pane.read`**。
4. **隔离真实会话**：全新 session / 端口 / 临时目录，两个 pane 指向不同 cwd，
   断言互不串读；篡改 `paneID` 或越界 `session` 返回 403 / `read_denied`。
5. 记录写入已忽略的 `.local-notes/`，标注日期与未验证项；**不提交**、不改线上部署、不动数据目录。
