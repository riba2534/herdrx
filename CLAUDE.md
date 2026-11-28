# herdrx 项目指引

本文件是项目级 Agent 指引的唯一正文。`AGENTS.md` 必须是指向 `CLAUDE.md` 的相对符号链接；修改指引时只编辑本文件。

## 项目是什么

herdrx 是 Herdr 的多用户 Web 客户端，为 Agent 而生：在电脑和手机上用 Web 界面查看和控制多台主机上 Herdr 里的 Claude Code，需要时切到完整的 xterm 终端。目标用户是可信管理员管理的个人或小团队，首发为单实例；工作台主机为 Linux amd64/arm64，远程主机受控端支持 Linux amd64/arm64，macOS amd64/arm64 为预览（Apple Silicon 已实机验证，两种架构的终端尺寸与接入回归已进 CI；Intel 完整用户环境未验收，launchd 生命周期未进 CI）。网站不负责下载、升级或停止用户的 Herdr。

统一称呼：**工作台主机**是部署 herdrx 网站/API/数据库的机器；**远程主机**是用户通过工作台接入、独立运行 Herdr 和任务的其他机器；**浏览器**是访问工作台的客户端。避免单独使用“服务器”混指前两者。Herdr 服务端运行于远程主机，herdrx Web 服务端运行于工作台主机。

**远程主机上的 Herdr 独立运行，Web 工作台是查看和交互入口。** 浏览器关闭、刷新、断网，Web 登录退出、过期、用户禁用，以及网站服务重启，只影响对应的访问连接；工作台主机整机断电、宕机或被删除，同样不能停止远程主机上的 Herdr、销毁其 workspace/tab/pane、结束 pane 内的 Shell/Agent/任务。重新进入工作台应连接原有会话，恢复查看当前状态和 Herdr 保留的历史，不重复创建任务或重放输入。

远程 Herdr、PTY 和任务的存活不能依赖工作台主机的进程、SSH 连接、隧道或心跳；没有工作台也应能在远程主机上直接使用 Herdr。网站只在用户对 SSH 主机显式请求时、受控端只在服务启动且默认会话未运行时拉起 Herdr；拉起的 Herdr 必须进入远程主机的独立 systemd scope 或新会话，不能落在接入代理、SSH 连接或受控端服务的进程组与 cgroup 中。网站不提供停止、重启或升级 Herdr 的入口。工作台离线影响经由它的访问和通知，不改变远程任务的执行生命周期。已有本机接入作为辅助模式，与网站同机时共享主机故障边界，不能用它代替远程主机独立性验收。

文档和代码必须区分“Web 登录会话”“Web 终端观察流”和“Herdr 会话”。清理 WebSocket、SSH 通道或观察客户端进程属于断开访问；只有用户显式执行并确认关闭 pane/tab/workspace 等操作时，才允许调用对应的破坏性 Herdr API。浏览器离开和认证撤销路径不得隐式调用这些 API。

最终实施方案见 [远程任务独立运行与访问管理](docs/design/auth-admin-remediation.md)，包含连接边界、登录注册修复、管理员功能及独立主机验收；方案条目在实现和验收前保持待完成状态。

- 网站入口：`cmd/herdrx-server`。
- 受控机 CLI：`cmd/herdrx`；`cmd/herdrx-agent` 是兼容包装。
- 接入方式：原生运行时的本机 Herdr、基础 SSH、Tailcat。
- `../herdr`、`../tailcat`、`../orca`、`../paseo` 是只读参考仓库。产品改动只写本仓库。

## Web UI 工作台

**工作台只有 Web UI 一种界面，Web Shell 模式已移除。** 网页看的是同一份 Herdr workspace/tab/pane；在对话、画面和终端之间切换只改变网页视图，不改 Herdr 状态。

- **Web UI**：会话式控制台，电脑端对齐 Claude Desktop，手机端对齐 Codex 远程；一次只看一个会话，没有标签栏和分屏。Claude pane 显示对话（来自 Claude 自己写的会话记录）、运行状态栏、提问/计划/信任目录等交互卡片和输入框，Esc 中断当前轮次，会话菜单可改看只读画面；其他 pane 显示只读画面和一行命令输入。每个会话都能在标题栏原地打开 xterm 终端，这是完整终端能力（Herdr 快捷键、尺寸控制、滚动、图片粘贴）的入口，这些能力不得回退。第一版只为 Claude Code 做对话视图，其他 Agent 显示画面、在原地终端里操作；先做好 Claude，再扩展到其他 Agent。对话界面的展示与交互借鉴 Cindy（Apache-2.0），移植的代码在文件头注明来源，许可见 THIRD_PARTY_NOTICES。
  - 电脑：侧栏按工作区分组列出会话，组沿用 Herdr 的工作区顺序（拖动组头或菜单上移/下移，经 `workspace.move` 改 Herdr 本身），组内会话按最后活跃排序（Herdr 的 `state_change_seq`），普通终端归入「终端」组，Ctrl+B Tab 按侧栏顺序轮换会话；顶部「新建会话」和「＋」菜单，「＋」对齐 Herdr App：终端、按远程登录 shell 检测到的已安装 Agent（只回传种类名）、新建工作区与 Worktree；底部快捷键和设置；标题栏点标题重命名，「终端」按钮原地切到 xterm，⋮ 放会话操作。
  - 任务列表：`/agents` 是手机和电脑共用的跨主机任务列表，入口叫「任务」，带需要你处理的数量；电脑上内容居中、最宽 880px。会话按工作区分组可折叠，排序同电脑侧栏；顶部按主机筛选，底栏任务/待处理/新建；待处理页不按工作区分组，分「需要你处理」（等待确认、完成未看）和「工作中」两段。点开进入会话页，⋯、长按和右键弹出同一个底部菜单。
- Web UI 的新建会话是输入框优先的独立页面，可选 Claude Code 或 Codex。Codex 在新 pane 的交互 shell 输入用户填写的命令名，不带会话编号，不查启动器列表。Claude 会话按远程主机 `~/.zshrc` 里的 alias（启动器）启动：在新 pane 的交互 shell 输入 `<alias> --session-id <uuid>`，`--session-id` 前追加 `--dangerously-skip-permissions`（勾选免授权且 alias 不带时）或 `--allow-dangerously-skip-permissions`（让对话视图的模式胶囊之后能切到免授权）。**alias 正文常含网关地址和密钥，只能在远程主机本地解析**：启动器发现和新建会话只让名字和免授权/全屏/队友三个开关离开远程主机，alias 正文不进数据库、日志、审计、错误信息、界面和测试夹具。用户主动点开的文件预览按主机归属，能读到的和原地终端一样，内容不进数据库、日志、审计和离线缓存。
- 不注入 Claude hooks、不改远程 `~/.claude/settings.json`。交互卡片内容取会话记录里待处理的 tool_use，作答一律走读屏校验后的按键；结果不确定不重按。Herdr 0.9.1 实测对计划审批和提问报 blocked，对它聚焦的 pane 完成一轮报 idle 而不是 done；其他版本没测，判断“需要你”仍不能只看 Herdr 状态。

## PWA 客户端要求

**herdrx 必须能通过浏览器安装到 Mac 和手机，作为独立窗口 Web App 日常使用。** 提供统一的应用名称、图标与安装后的启动入口；客户端验收覆盖 Mac，以及 iOS / Android 手机。

- 项目默认仅提供 HTTP，不附带 HTTPS、证书管理或反向代理；本机测试使用 HTTP/IP 或 localhost，不要求域名。部署者自行选择是否通过自己的反向代理提供 HTTPS。
- PWA/Push 按浏览器支持的安全上下文启用，本机可用 localhost 验证 Service Worker。安装到真实 Mac/手机的记录单独保留，不以正式域名或 HTTPS 部署作为本轮发布前置条件。
- UI、认证、通知和更新改动要兼顾浏览器标签页与已安装 PWA。关闭或退出 PWA 继续遵守远程 Herdr/任务独立运行的边界。
- manifest、Service Worker 或手机布局存在只代表具备基础实现；真实 Mac/手机安装未执行时如实记录，不能称为已验收。
- PWA 安装确认和权限请求由浏览器/系统提供；应用内业务选择框与提示使用自绘组件。该要求针对 Web 客户端，受控端 CLI 平台范围另行定义。

## 已确认的部署架构

1. 源码推送到 GitHub `main` 后，由 GitHub Actions 自动执行验证和 Docker 构建。
2. 验证通过的 Linux amd64/arm64 网站镜像发布到公开 Docker Hub `riba2534/herdrx`；发布凭据仅通过 GitHub `dockerhub` Environment Secret `DOCKERHUB_TOKEN` 提供。
3. `latest` 指向成功发布的当前主分支构建；同时保留提交标签和 digest。旧提交手动重跑不能将 latest 倒退。
4. README 推荐工作台主机使用公开镜像一键 `docker run` 部署，更新时 pull 后重建同名容器并保留原数据目录。CI 不自动登录工作台主机部署；这条网站发布链路不部署或重启远程主机上的 Herdr。
5. **持久化一律使用可见的本地目录 bind mount。禁止命名卷、匿名卷和 Dockerfile 的 `VOLUME` 指令。** 应用数据为部署目录 `./data`，可选 DERP 证书为 `./derp/certs`。
6. `deploy/compose.yml` 保留为可选 Compose 部署定义，不包含 `build:`；`compose.prod.yml` 是它的相对符号链接。`compose.dev.yml` 仅供开发验证，不在 README 推荐源码部署。
7. 镜像默认以 `65532:65532` 的 nonroot 用户运行。首次 Docker 部署使用 `sudo install -d -m 700 ./data && sudo chown 65532:65532 ./data` 初始化目录；可选 Compose 使用 `deploy/prepare-data.sh`，不能靠 `chmod 777` 解决权限。
8. Docker Hub Token 等凭据只进入 GitHub Environment Secrets 或本机受限配置文件。公开源码、README、日志和附件不得包含私人域名、内网地址、个人邮箱、绝对用户目录或真实凭据；私人地址示例使用 example.com/test；公开 Docker Hub 引用可直接写入发布附件。
9. 私人交接与运行记录放在已忽略的 `.local-notes/`，不纳入公开设计文档；公开 GitHub / Docker Hub 仓库标识、Go module 和兼容服务标识可以保留。提交前检查 Git 候选文件及 staged 内容。
10. **远程 CLI 的一行安装命令必须直接使用 GitHub 链接，不依赖工作台地址或任何个人域名。** 下载脚本与安装包固定到同一已发布版本，页面保持单行命令与一键复制。

## 代码布局

| 路径 | 职责 |
|---|---|
| `cmd/` | 网站及 CLI 命令入口 |
| `internal/httpapi` | HTTP、认证、主机管理、配对任务、终端 WebSocket |
| `internal/store`、`internal/secure` | SQLite、凭据加密、密码与密钥 |
| `internal/herdr`、`internal/hostruntime` | Herdr 协议适配与主机连接 |
| `internal/screenparse`、`internal/agentlog`、`internal/launchers` | 读屏识别对话框、Agent 会话记录解析、远程启动器发现 |
| `internal/agent`、`internal/agentcli`、`internal/tunnel` | 受控端、IPC、服务管理、Tailcat 与绑定状态机 |
| `internal/updater` | CLI 签名更新及回滚 |
| `web/src` | React/TypeScript 前端：`pages/WorkbenchPage` 工作台、`pages/TaskListPage` 手机任务列表、`components/workbench-ui` 控制台框架、`components/chat` 与 `ChatView` 对话流、`components/console` 状态栏与交互卡片、`TerminalPane` xterm 终端 |
| `internal/webassets/dist` | Go embed 前端资源，由 `make web-build` 更新；仅 `.gitkeep` 进入 Git |
| `deploy/`、`.github/workflows/`、`scripts/` | Docker、发布及部署验收 |
| `docs/` | 安装、运维、设计决策与发版验收 |

## 开发与验证

工具链：Go `go.mod` 声明的版本（当前 1.27.3）、Node.js 26.4.0、pnpm 11.25.0。前端版本以 `web/package.json` 和锁文件为准。

```bash
pnpm --dir web install --frozen-lockfile
make web-build
go run ./cmd/herdrx-server
```

网站默认 `127.0.0.1:8080`。`go run ./cmd/herdrx` 是 CLI，不是网站。修改前端后重新构建 embed 资源，避免启动旧页面。

```bash
go vet ./...
go test -count=1 -timeout=10m ./...
go test -race -count=1 -timeout=10m ./...
pnpm --dir web typecheck
pnpm --dir web lint
pnpm --dir web exec vitest run
python3 scripts/check-deployment.py
python3 scripts/test-publish-images.py
python3 scripts/test-cli-installer.py
# 浏览器回归：先构建网站二进制，安装浏览器后执行
pnpm --dir web exec playwright install chromium firefox webkit
node scripts/test-browser-auth.mjs /absolute/path/to/herdrx-server
HERDRX_TEST_ENGINES=chromium,firefox,webkit node scripts/test-tailcat-onboarding.mjs
HERDRX_TEST_ENGINES=chromium,firefox,webkit node scripts/test-keys-folders.mjs /absolute/path/to/herdrx-server
HERDRX_TEST_ENGINES=chromium,firefox,webkit node scripts/test-app-appearance.mjs
HERDRX_TEST_ENGINES=chromium,firefox,webkit node scripts/test-custom-controls.mjs
node scripts/test-terminal-rendering.mjs
HERDRX_TEST_ENGINES=chromium,firefox,webkit node scripts/test-terminal-themes.mjs
HERDRX_TEST_ENGINES=chromium,firefox,webkit node scripts/test-workbench-display.mjs
HERDRX_TEST_ENGINES=chromium,firefox,webkit node scripts/test-screen-view.mjs
HERDRX_TEST_ENGINES=chromium,firefox,webkit node scripts/test-web-ui-mode.mjs
HERDRX_TEST_ENGINES=chromium,firefox,webkit node scripts/test-chat-offline-copy.mjs
```

Docker 变更需构建候选镜像并运行 `python3 scripts/smoke-image.py <镜像> [预期版本]`。脚本需要当前用户能使用 Docker 和无交互 sudo，仅操作隔离临时目录和测试容器。

按改动选择必要检查。影响发布流水线时应跑完整门禁；测试失败先定位原因，不用跳过测试或隐藏错误获得绿色状态。

## 实现约束

- 所有主机、凭据与配对任务操作检查 owner；实例管理员能接触终端明文，这是产品信任边界。
- 临时配对凭据只能调用配对子协议；不能通过同一连接原地升级权限。
- 身份、PSK、binding、epoch 的持久化和撤销是核心数据。迁移失败不能悄悄生成新身份，回滚不能复活已撤销授权。
- 慢网络请求不持全局锁；终端输入结果不确定时不自动重放；共享连接变更必须考虑并发、重启及失效恢复。
- 不改 Herdr 的 workspace/tab/pane/BSP 模型，网页一次显示一个 pane、不在网页上分屏；原版 TUI 嵌套入口已退役。
- 本机、SSH、Tailcat 的终端操作、中文、Shift+Enter、滚动和图片粘贴需保持一致；会话读取、启动器发现、新建会话与卡片作答同样需三种接入方式一致，旧 Tailcat 受控端不支持时如实降级并提示升级。
- 用户界面及项目文档优先简体中文；错误应说明用户下一步可执行的动作，不能推荐未实现的命令。

## 协作与文档

- 用户本次明确指令优先于历史方案。文档中的设计不代表已实现或已验收。
- 先查看工作区状态，保留已有未提交改动；不擅自清理文件、重置分支或改动其他项目。
- 普通开发与验证可自主完成。提交/推送、切换用户正在体验的实例、真实服务器故障注入按用户授权范围执行。
- 使用隔离测试目录、端口和 Herdr session；不要用用户已有 pane 测试断网、撤销、崩溃或升级。
- README 只面向使用者：中文介绍、功能、一键 `docker run`、主机接入、日常使用、配置、更新与 FAQ；不写架构、开发、测试或维护者发布流程，不推荐源码部署。操作细节放入对应文档，不把历史交接和未完成设计写成已交付能力。
- 部署行为变更同步 `README.md`、`docs/install.md`、`docs/operations.md`、`docs/update-and-recovery.md` 和发布说明。
- 发版差距见 `docs/release-readiness-2026-09-06.md`。分别标注已复现问题、静态发现与未执行验收；不能把短时冒烟等同于真实跨网或 72 小时测试。
