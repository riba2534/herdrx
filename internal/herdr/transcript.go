package herdr

// 结构化对话记录：`Endpoint` 的**可选能力**。
//
// 权威数据源是 Agent 自己写下的 append-only 会话日志，读取能力走独立的、owner 认证的
// HTTP 路由，**不进入 WebSocket 的 RPC 方法白名单**（那条路径零参数校验、原样透传，
// 接入文件读取等于开放路径穿越）。
//
// 这里刻意**不改 `herdr.Endpoint`** —— 它已有本机 / 原生 SSH / 系统 OpenSSH 三套实现与
// 大量测试桩；新能力用独立接口 `TranscriptEndpoint`，与 `NativeScrollEndpoint` 同风格。
//
// 语义契约见 `docs/design/structured-chat-contract.md`，
// 字段正文见 `web/src/lib/structuredChatTypes.ts`。两边都是冻结的，改字段要先改契约。

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/riba2534/herdrx/internal/agentlog"
)

// 契约上限（`STRUCTURED_CHAT_*`）。服务端可以调低，任何一侧都不得调高。
const (
	// 一页默认记录数；同时也是硬上限 500 之内的取值，服务端永不超出它。
	transcriptPageRecords = 200
	// 单次响应体上限：超出的记录留到下一页，绝不截断成半条记录。
	transcriptMaxResponseBytes = 256 * 1024
	// 首屏（无游标）只读日志尾部这一段字节，避免打开大文件就全量传输。
	transcriptInitialWindowBytes = 256 * 1024
	// 单次最多返回的候选数。
	transcriptMaxCandidates = 20
	// 校验候选 cwd 时先读的文件头长度。单行可能很长（一次粘贴的代码），所以这只是
	// 起始窗口，读不出结论时按需翻倍到 transcriptShapeMaxBytes。
	transcriptHeadBytes = 4096
	// 探测会话身份时的窗口上限。
	transcriptShapeMaxBytes = 64 * 1024
	// 反向对齐游标时需要回看的字节数。
	transcriptAlignProbeBytes = 4096
	// 一次 list 最多返回的目录项数。
	transcriptMaxListEntries = 500
	// Codex 会话目录的最大递归深度（`sessions/YYYY/MM/DD/rollout-*.jsonl`）。
	transcriptMaxCodexDepth = 4
	// 规范消息路径探测的总预算；未找到 response_item 时须扫完文件才能认定 event_msg。
	transcriptCodexProbeMaxBytes = 8 << 20
	// 一行超出页窗口时，为找到它的行首或行尾最多再读的字节数。
	transcriptLongLineMaxBytes = 8 << 20
)

// 降级原因，闭集合。取值必须与契约 `CHAT_REASONS` 逐字一致，不允许自造字符串。
const (
	ChatReasonUnsupportedAgent     = "unsupported_agent"
	ChatReasonNoAgent              = "no_agent"
	ChatReasonUnsupportedTransport = "unsupported_transport"
	ChatReasonCWDUnavailable       = "cwd_unavailable"
	ChatReasonLogRootUnavailable   = "log_root_unavailable"
	ChatReasonSessionUnavailable   = "session_unavailable"
	ChatReasonNoSessionCandidates  = "no_session_candidates"
	ChatReasonSessionPending       = "session_pending"
	ChatReasonReadDenied           = "read_denied"
	ChatReasonUnrecognizedFormat   = "unrecognized_format"
	ChatReasonReadLimitExceeded    = "read_limit_exceeded"
	ChatReasonInternalError        = "internal_error"
)

// 绑定来源。`selected` 是用户在候选里显式选择；`verified` 是 Herdr 集成上报的
// pane 会话引用（agent_session）恰好指向候选集合里的某一份文件。没有这条证据时，
// 即使候选只剩一个也**不自动认领**。
const (
	ChatBindingSelected = "selected"
	ChatBindingVerified = "verified"
)

// TranscriptScope 是服务端自己取到的 pane 事实。agent 与 cwd 都来自
// `endpoint.Snapshot`，**绝不接受客户端传入** —— 否则客户端可以谎报 cwd 去读别的项目。
// Evidence 同样只来自 snapshot 的 agent_session，请求里没有 session 时才使用。
type TranscriptScope struct {
	PaneID string
	Agent  string
	CWD    string
	// Evidence 是同一份 snapshot 里该 pane 的 agent_session；没有就是 nil。
	Evidence *AgentSession
}

// TranscriptRequest 是三个不透明值的组合。客户端只回传，不解析、不构造、不缓存成路径。
type TranscriptRequest struct {
	// Session 省略 = 只列候选、不返回任何消息。
	Session string
	// Cursor 是正向增量游标。与 Before 互斥；同时出现时以 Before 为准。
	Cursor string
	Before string
}

// TranscriptPage 是端点的完整回答。所有降级情形同样是「成功返回」，由 Reason 表达。
type TranscriptPage struct {
	Supported  bool
	Reason     string
	Agent      string
	Candidates []agentlog.Candidate
	SessionID  string
	Messages   []agentlog.Record
	NextCursor string
	PrevCursor string
	Reset      bool
	HasMore    bool
	Skipped    int
	Binding    string
	// Truncated 是因单独一行超过页上限而没有返回的记录数（行已整体算作读过）。
	// 它不是格式问题，单独计数，前端提示去终端查看。
	Truncated int
	// Session 只在 verified 绑定时给出：服务端认领的那个候选 id，客户端之后带它续读。
	Session string
}

// TranscriptEndpoint 是可选能力接口。实现它的 Endpoint 才有结构化会话记录可读。
type TranscriptEndpoint interface {
	Transcript(ctx context.Context, scope TranscriptScope, request TranscriptRequest) (TranscriptPage, error)
}

// AsTranscriptEndpoint 探测一个 Endpoint 是否具备结构化记录能力。
// 不支持就是 `supported:false` + `unsupported_transport`，绝不假装支持。
func AsTranscriptEndpoint(endpoint Endpoint) (TranscriptEndpoint, bool) {
	reader, ok := endpoint.(TranscriptEndpoint)
	return reader, ok
}

// ── 不透明令牌 ──
//
// 候选 id 与游标都是服务端派生的不透明串，内部绑定「agent / 会话 id / 相对路径」或
// 「会话 id / 相对路径 / 文件身份 / 字节偏移」。用 AES-GCM 封装，因此：客户端无法伪造、
// 无法从串里读出路径、也拿不到任何可以指向别处的句柄。密钥是进程内随机的，所以服务重启
// 会让旧令牌失效 —— 客户端拿到 `session_unavailable` + `reset` 后重新选择，这是安全的降级。

type transcriptCodec struct{ aead cipher.AEAD }

func newTranscriptCodec() (transcriptCodec, error) {
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		return transcriptCodec{}, fmt.Errorf("generate structured chat token key: %w", err)
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return transcriptCodec{}, err
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return transcriptCodec{}, err
	}
	return transcriptCodec{aead: aead}, nil
}

var transcriptTokens = sync.OnceValues(newTranscriptCodec)

func (c transcriptCodec) seal(parts ...string) (string, error) {
	nonce := make([]byte, c.aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	sealed := c.aead.Seal(nonce, nonce, []byte(strings.Join(parts, "\x00")), nil)
	return base64.RawURLEncoding.EncodeToString(sealed), nil
}

// open 解开令牌，并要求恰好得到 count 个分量。任何一个分量含分隔符都会让分量数变化，
// 因此天然被拒绝。
func (c transcriptCodec) open(token string, count int) ([]string, bool) {
	raw, err := base64.RawURLEncoding.DecodeString(token)
	if err != nil || len(raw) < c.aead.NonceSize() {
		return nil, false
	}
	nonce, body := raw[:c.aead.NonceSize()], raw[c.aead.NonceSize():]
	plain, err := c.aead.Open(nil, nonce, body, nil)
	if err != nil {
		return nil, false
	}
	parts := strings.Split(string(plain), "\x00")
	if len(parts) != count {
		return nil, false
	}
	return parts, true
}

// ── 受限文件访问 ──
//
// 进程内（本机）与远端（SSH）实现共用同一套语义：固定日志根、严格子路径、
// 拒绝符号链接、有界读取。读取方只负责「取字节」，解析与判定全在 agentlog 与这里。
//
// 日志根是三个固定值：Claude 的 `<HOME>/.claude/projects`、Codex 的
// `<HOME>/.codex/sessions` 与 DSH 的 `<HOME>/.dsh/sessions`
// （上游 `dsh-base/cordis.patch.yml` 的 `dshHomePath('sessions')`）。调用方永远不传路径。

type transcriptRootKind string

const (
	transcriptRootClaude transcriptRootKind = "claude"
	transcriptRootCodex  transcriptRootKind = "codex"
	transcriptRootTraex  transcriptRootKind = "traex"
	transcriptRootDSH    transcriptRootKind = "dsh"
	transcriptRootCursor transcriptRootKind = "cursor"
	transcriptRootGemini transcriptRootKind = "gemini"
	transcriptRootAgy    transcriptRootKind = "agy"
	transcriptRootPi     transcriptRootKind = "pi"
	transcriptRootGrok   transcriptRootKind = "grok"
)

func transcriptRootFor(agent string) transcriptRootKind {
	switch agent {
	case agentlog.AgentCodex:
		return transcriptRootCodex
	case agentlog.AgentTraex:
		return transcriptRootTraex
	case agentlog.AgentDSH:
		return transcriptRootDSH
	case agentlog.AgentCursor:
		return transcriptRootCursor
	case agentlog.AgentGemini:
		return transcriptRootGemini
	case agentlog.AgentAgy:
		return transcriptRootAgy
	case agentlog.AgentPi:
		return transcriptRootPi
	case agentlog.AgentGrok:
		return transcriptRootGrok
	}
	return transcriptRootClaude
}

var (
	// errTranscriptDenied 表示路径越界、符号链接或非普通文件被拒。
	errTranscriptDenied = errors.New("structured chat path denied")
	// errTranscriptNotFound 表示路径不存在（不是安全事件）。
	errTranscriptNotFound = errors.New("structured chat path missing")
	// errTranscriptRoot 表示日志根不存在、不可读，或取不到 HOME。
	errTranscriptRoot = errors.New("structured chat log root unavailable")
	// errTranscriptTransport 表示当前接入方式拿不到受限读取能力。
	errTranscriptTransport = errors.New("structured chat transport unsupported")
	errTranscriptLimit     = errors.New("structured chat read limit exceeded")
	// errTranscriptUnrecognized 表示文件在，但不是这个读取器认识的会话库。
	errTranscriptUnrecognized = errors.New("structured chat unrecognized")
)

type transcriptEntry struct {
	Rel      string
	Dir      bool
	Link     bool
	Size     int64
	Modified time.Time
}

type transcriptReadSpec struct {
	Rel    string
	Offset int64
	Length int64
}

type transcriptReadResult struct {
	Data []byte
	Size int64
	// Identity 是文件的**身份**（设备 + inode）。游标绑定它，用来区分「同一个会话继续追加」
	// 与「同一个路径被换成了另一个文件」。它必须在文件追加时保持稳定，所以不能拿内容前缀
	// 做哈希 —— 小文件一旦增长，前缀哈希就变了，会把正常的增量轮询误判成轮转。
	Identity string
	Exists   bool
	Err      error
}

type transcriptFS interface {
	// List 列出 root 下相对路径 rel 处的目录项。depth 是相对 rel 的最大递归层数。
	List(ctx context.Context, root transcriptRootKind, rel string, depth int) ([]transcriptEntry, error)
	// Read 读取若干有界区间。每个区间独立成败，不因一个失败而整体失败。
	Read(ctx context.Context, root transcriptRootKind, specs []transcriptReadSpec) ([]transcriptReadResult, error)
}

// transcriptRelParts 校验并切分相对路径。任何一段为空、`.`、`..`，或含反斜杠 / NUL /
// 前导斜杠的路径一律拒绝 —— 这是「客户端永不提供路径」之上的第二道闸门。
func transcriptRelParts(rel string) ([]string, error) {
	if rel == "" {
		return nil, nil
	}
	if strings.HasPrefix(rel, "/") || strings.ContainsAny(rel, "\\\x00") {
		return nil, errTranscriptDenied
	}
	parts := strings.Split(rel, "/")
	for _, part := range parts {
		if part == "" || part == "." || part == ".." {
			return nil, errTranscriptDenied
		}
	}
	return parts, nil
}

// transcriptRelAllowed 重新校验一个来自客户端的相对路径仍然落在「当前 pane 的范围」内。
//
// 客户端传回的只是不透明 id，服务端把它解析回**自己已经认定过的那一个文件**；这一步确认
// 解析结果仍是该 agent 日志根下的合法会话文件，因此 id 不是任意路径许可。
//
// DSH 的检查最严：三段路径必须**逐字**等于「cwd 的项目目录 + 会话 id 的规范编码 + 受支持
// 的文件名」。项目目录编码是有损的（分隔符折叠、截断），所以它只用来缩小范围；
// 真正证明归属的仍然是 header 里 cwd/id 的精确相等，在那个检查之前这里的对拍只是一道
// 闸门 —— 它保证客户端拿到的 token 不可能被改写成指向另一个会话。
func transcriptRelAllowed(agent, cwd, sessionID, rel string) bool {
	parts, err := transcriptRelParts(rel)
	if err != nil || len(parts) == 0 {
		return false
	}
	name := parts[len(parts)-1]
	switch agent {
	case agentlog.AgentClaude:
		// `<编码目录>/<会话 id>.jsonl`：直属一层。
		return len(parts) == 2 && agentlog.ClaudeSessionFile(name)
	case agentlog.AgentCodex, agentlog.AgentTraex:
		// `YYYY/MM/DD/rollout-*.jsonl`。kind=id 跨根查找时，第一段可以是
		// `trae-root` 或 `codex-root`，用来记住文件在哪一个日志根，不会把它传给文件系统。
		return rolloutRelAllowed(parts)
	case agentlog.AgentDSH:
		// `<项目目录>/<会话目录>/session.v3.jsonl[.zstd]`：恰好三层。
		if len(parts) != 3 {
			return false
		}
		if !agentlog.DSHSessionFile(name) && !agentlog.DSHCompressedSessionFile(name) {
			return false
		}
		expected, ok := dshRelForSession(cwd, sessionID, name)
		return ok && expected == rel
	case agentlog.AgentCursor:
		return agentlog.CursorTranscriptRel(rel) && agentlog.CursorSessionID(rel) == sessionID
	case agentlog.AgentGemini:
		// 项目目录可能是 slug，归属要读 `.project_root` 才能确定，读取时由 geminiOwned 核对。
		return agentlog.GeminiSessionRel(rel)
	case agentlog.AgentAgy:
		return agentlog.AgyDBRel(rel) && agentlog.AgySessionID(rel) == sessionID
	case agentlog.AgentPi:
		return len(parts) == 2 && parts[0] == agentlog.PiProjectDir(cwd) && agentlog.PiSessionID(name) == sessionID
	case agentlog.AgentGrok:
		return agentlog.GrokHistoryRel(rel) && agentlog.GrokCWD(rel) == cwd && agentlog.GrokSessionID(rel) == sessionID
	}
	return false
}

// transcriptPathIdentity 给出 Cursor 与 Grok 的会话身份。这两个 reader 的 jsonl 里没有
// cwd 和会话 id，身份只能从路径推导：Cursor 的 cwd 只认同级 `.workspace-trusted` 的
// workspacePath，Grok 的 cwd 是第一段目录名的百分号解码；会话 id 都是路径里的那一段。
//
// handled 为 false 表示该 agent 的身份写在记录内容里，调用方照常读 shape。handled 为 true
// 时，cwd 或 sessionID 为空表示路径证明不了归属，调用方必须当作不属于这个 pane，
// 不能改用目录名或 mtime 猜。cwd 是否等于 pane cwd 由调用方用 cwdMatch 核对。
func transcriptPathIdentity(ctx context.Context, files transcriptFS, agent, rel string) (cwd, sessionID string, handled bool, err error) {
	switch agent {
	case agentlog.AgentCursor:
		workspace, err := cursorWorkspace(ctx, files, rel)
		if err != nil {
			return "", "", true, err
		}
		return workspace, agentlog.CursorSessionID(rel), true, nil
	case agentlog.AgentGrok:
		return agentlog.GrokCWD(rel), agentlog.GrokSessionID(rel), true, nil
	}
	return "", "", false, nil
}

// ── 入口 ──

// readTranscript 是共用引擎：判定 agent / cwd → 解析候选或会话 → 按游标切片 → 返回记录。
// 它从不返回 Go 错误：所有失败都表达成契约里的降级形状，客户端才能渲染诚实的空态。
func readTranscript(ctx context.Context, files transcriptFS, codec transcriptCodec, scope TranscriptScope, request TranscriptRequest) TranscriptPage {
	ctx = withGeminiDirCache(ctx)
	reported := strings.TrimSpace(scope.Agent)
	agent := agentlog.TranscriptFormat(reported)
	if agent == "" {
		return transcriptDegrade(ChatReasonNoAgent, "")
	}
	if !agentlog.Supported(agent) {
		// 未知 Agent 绝不猜：agent 字段只在它是受支持取值时才出现，避免前端拿到
		// 闭集合之外的字符串。
		return transcriptDegrade(ChatReasonUnsupportedAgent, "")
	}
	cwd := strings.TrimSpace(scope.CWD)
	if !strings.HasPrefix(cwd, "/") {
		return relabelTranscript(transcriptDegrade(ChatReasonCWDUnavailable, agent), reported, agent)
	}
	if request.Session == "" {
		return relabelTranscript(transcriptVerifiedOrCandidates(ctx, files, codec, agent, cwd, scope.Evidence), reported, agent)
	}
	parts, ok := codec.open(request.Session, 3)
	// agy 没有 cwd，令牌本身证明不了它属于这个 pane：续读同样要求当前 pane 的 Herdr 证据仍指向
	// 令牌里的会话，否则别的 pane 的令牌也能读。
	agyForeign := ok && agent == agentlog.AgentAgy && !transcriptAgyEvidenceOwns(scope.Evidence, parts[1])
	if !ok || parts[0] != agent || agyForeign || !transcriptRelAllowedAny(files, agent, cwd, parts[1], parts[2]) {
		return relabelTranscript(transcriptSessionLost(ctx, files, codec, agent, cwd), reported, agent)
	}
	return relabelTranscript(transcriptMessages(ctx, files, codec, agent, cwd, parts[1], parts[2], request), reported, agent)
}

// relabelTranscript 把读取器名换回 pane 上的进程名（traex 仍显示 traex）。
// 令牌内部用的是读取器名，客户端不解析令牌。
func relabelTranscript(page TranscriptPage, reported, format string) TranscriptPage {
	if reported == "" || reported == format {
		return page
	}
	if page.Agent == format {
		page.Agent = reported
	}
	for index := range page.Candidates {
		if page.Candidates[index].Agent == format {
			page.Candidates[index].Agent = reported
		}
	}
	return page
}

func transcriptDegrade(reason, agent string) TranscriptPage {
	return TranscriptPage{Supported: false, Reason: reason, Agent: agent, Messages: []agentlog.Record{}}
}

func transcriptDegradeFromError(err error, agent string) TranscriptPage {
	switch {
	case errors.Is(err, errTranscriptTransport):
		return transcriptDegrade(ChatReasonUnsupportedTransport, agent)
	case errors.Is(err, errTranscriptRoot), errors.Is(err, errTranscriptNotFound):
		return transcriptDegrade(ChatReasonLogRootUnavailable, agent)
	case errors.Is(err, errTranscriptDenied):
		return transcriptDegrade(ChatReasonReadDenied, agent)
	case errors.Is(err, errTranscriptLimit):
		return transcriptDegrade(ChatReasonReadLimitExceeded, agent)
	case errors.Is(err, errTranscriptUnrecognized):
		return transcriptDegrade(ChatReasonUnrecognizedFormat, agent)
	default:
		return transcriptDegrade(ChatReasonInternalError, agent)
	}
}

// transcriptCandidates 只列候选，绝不返回消息，也绝不自动认领其中一个。
func transcriptCandidates(ctx context.Context, files transcriptFS, codec transcriptCodec, agent, cwd string) TranscriptPage {
	candidates, foreign, err := collectCandidates(ctx, files, codec, agent, cwd)
	if err != nil {
		return transcriptDegradeFromError(err, agent)
	}
	page := TranscriptPage{Supported: true, Agent: agent, Candidates: candidates, Messages: []agentlog.Record{}}
	switch {
	case len(candidates) > 0:
	case foreign:
		// 这个 cwd 下**确实有**会话目录，只是没有本实现支持的产物代际。如实说读不了，
		// 不能含糊成「这里没有会话」。
		page.Reason = ChatReasonUnrecognizedFormat
	default:
		page.Reason = ChatReasonNoSessionCandidates
	}
	return page
}

// transcriptVerifiedOrCandidates 先列候选；Herdr 上报的会话引用指向其中一份文件时直接读取它
// 并标记 verified，否则保持「只列候选」（可信的 kind=id 证据没命中时另标 session_pending，
// 不读任何文件）。证据只用来**挑选**候选：候选本身已经过 reader
// 白名单与精确 cwd 核对，所以证据再离谱也只能落到这个 pane 自己的会话上。
//
// 两处扩展仍然只在候选里挑：Codex 的 hook 把 traex 也报成 codex，所以主根没命中时再列
// 另一个 rollout 根的候选（同样按 cwd 核对）；agy 见 transcriptAgyEvidenceCandidate。
func transcriptVerifiedOrCandidates(ctx context.Context, files transcriptFS, codec transcriptCodec, agent, cwd string, evidence *AgentSession) TranscriptPage {
	page := transcriptCandidates(ctx, files, codec, agent, cwd)
	if evidence == nil {
		return page
	}
	candidates := page.Candidates
	if agent == agentlog.AgentAgy {
		// agy 没有可列的候选（见 collectCandidates），只会得到证据指向的那一个。
		candidate, ok := transcriptAgyEvidenceCandidate(codec, evidence)
		if !ok {
			return page
		}
		candidates = []agentlog.Candidate{candidate}
	} else if !page.Supported {
		return page
	}
	bound, ok := transcriptBindEvidence(ctx, files, codec, agent, cwd, evidence, candidates)
	if sibling, rollout := rolloutSiblingRoot(agent); !ok && rollout && transcriptEvidenceFromHerdr(agent, evidence) {
		// 只探测文件名可能是证据所指的那几份，不把另一个根整棵探一遍。
		extra, _, err := collectCandidatesIn(ctx, files, codec, agent, sibling, cwd, func(rel string) bool {
			if evidence.Kind == "path" {
				return strings.HasSuffix(evidence.Value, "/"+rel)
			}
			return strings.Contains(baseName(rel), evidence.Value)
		})
		if err == nil {
			bound, ok = transcriptBindEvidence(ctx, files, codec, agent, cwd, evidence, extra)
		}
	}
	if !ok {
		// agy 没有候选列表可退：读取本身不受支持（例如远端缺 sqlite3）时如实报告，
		// 而不是说「没有会话」。
		if agent == agentlog.AgentAgy && !bound.Supported && bound.Reason == ChatReasonUnsupportedTransport {
			return bound
		}
		// Herdr 报了会话 id 却不在候选里：多半是 Agent 还没写第一条记录。kind=path 不打开就分不清
		// 是没写还是在别处，仍只列候选；unrecognized_format 这类更具体的原因不覆盖。
		pending := page.Reason == "" || page.Reason == ChatReasonNoSessionCandidates
		if page.Supported && pending && evidence.Kind == "id" && evidence.Value != "" && transcriptEvidenceFromHerdr(agent, evidence) {
			page.Reason = ChatReasonSessionPending
		}
		return page
	}
	bound.Candidates = page.Candidates
	return bound
}

// transcriptBindEvidence 在给定候选里找证据指向的那一份并读取它。
func transcriptBindEvidence(ctx context.Context, files transcriptFS, codec transcriptCodec, agent, cwd string, evidence *AgentSession, candidates []agentlog.Candidate) (TranscriptPage, bool) {
	for _, candidate := range candidates {
		parts, ok := codec.open(candidate.ID, 3)
		if !ok || !transcriptEvidenceMatches(agent, evidence, parts[1], parts[2]) {
			continue
		}
		bound := transcriptMessages(ctx, files, codec, agent, cwd, parts[1], parts[2], TranscriptRequest{Session: candidate.ID})
		if bound.Binding == "" {
			// 文件在列候选与读取之间消失或变得不可读：退回候选列表，不冒充绑定。
			// 返回失败页，调用方据此判断是否该如实报告降级原因。
			return bound, false
		}
		bound.Binding = ChatBindingVerified
		bound.Session = candidate.ID
		return bound, true
	}
	return TranscriptPage{}, false
}

// transcriptEvidenceSource 是各 reader 认可的 Herdr 官方集成来源（`source`, `agent`），
// 对照 Herdr `agent_resume.rs` 的 is_official_agent_source。traex 没有自己的集成，
// Codex 的 hook 把它报成 codex；agy 的集成名是 antigravity_cli。
func transcriptEvidenceSource(agent string) (string, string) {
	switch agent {
	case agentlog.AgentTraex:
		return "herdr:codex", agentlog.AgentCodex
	case agentlog.AgentAgy:
		return "herdr:antigravity_cli", agentlog.AgentAgy
	}
	return "herdr:" + agent, agent
}

func transcriptEvidenceFromHerdr(agent string, evidence *AgentSession) bool {
	source, reported := transcriptEvidenceSource(agent)
	return evidence.Source == source && evidence.Agent == reported
}

// transcriptEvidenceMatches 判断 agent_session 是否指向这一份候选文件。
//
// 只认 Herdr 自己的集成来源（见 transcriptEvidenceSource），避免第三方上报冒充。
// kind=id 要求与候选的 provider 会话 id 精确相等；kind=path 要求是规范的绝对路径，且
// 恰好以「固定日志根 + 候选相对路径」结尾。远端 $HOME 不在工作台侧，路径前缀无法独立核对，
// 但读取的永远是候选里那一份文件，路径本身从不被打开。
func transcriptEvidenceMatches(agent string, evidence *AgentSession, sessionID, rel string) bool {
	if !transcriptEvidenceFromHerdr(agent, evidence) {
		return false
	}
	value := evidence.Value
	switch evidence.Kind {
	case "id":
		return value != "" && value == sessionID
	case "path":
		if agent == agentlog.AgentAgy || !strings.HasPrefix(value, "/") || path.Clean(value) != value {
			return false
		}
		root, rel := rolloutStorage(agent, rel)
		parts := transcriptRootParts(root)
		return parts != nil && strings.HasSuffix(value, "/"+strings.Join(parts, "/")+"/"+rel)
	}
	return false
}

// transcriptAgyEvidenceOwns 报告 pane 的证据是否指向这个 agy 会话。
func transcriptAgyEvidenceOwns(evidence *AgentSession, sessionID string) bool {
	return evidence != nil && evidence.Kind == "id" && evidence.Value == sessionID && transcriptEvidenceFromHerdr(agentlog.AgentAgy, evidence)
}

// transcriptAgyEvidenceCandidate 把 agy 的 kind=id 证据变成唯一候选。
//
// agy 是唯一例外：会话库里没有 cwd 字段，无法按 cwd 列候选，没有证据时也不扫目录。
// 候选只能是固定根下的 `<uuid>.db`：值必须是严格的 uuid（不含任何路径字符），
// 读取时仍按 AgyDBRel 校验并逐段拒绝符号链接；证据来源必须是 Herdr 的 antigravity_cli 集成。
func transcriptAgyEvidenceCandidate(codec transcriptCodec, evidence *AgentSession) (agentlog.Candidate, bool) {
	if evidence.Kind != "id" || !agentlog.AgyUUID(evidence.Value) || !transcriptEvidenceFromHerdr(agentlog.AgentAgy, evidence) {
		return agentlog.Candidate{}, false
	}
	id, err := codec.seal(agentlog.AgentAgy, evidence.Value, evidence.Value+".db")
	if err != nil {
		return agentlog.Candidate{}, false
	}
	return agentlog.Candidate{ID: id, Agent: agentlog.AgentAgy, SessionID: evidence.Value}, true
}

// transcriptRootParts 是各日志根相对 $HOME 的固定路径分量。
func transcriptRootParts(root transcriptRootKind) []string {
	switch root {
	case transcriptRootClaude:
		return []string{".claude", "projects"}
	case transcriptRootCodex:
		return []string{".codex", "sessions"}
	case transcriptRootTraex:
		return []string{".trae", "cli", "sessions"}
	case transcriptRootDSH:
		// 固定根，来自上游 `dshHomePath('sessions')`；自定义 DSH_HOME 不在本期支持范围。
		return []string{".dsh", "sessions"}
	case transcriptRootCursor:
		return []string{".cursor", "projects"}
	case transcriptRootGemini:
		return []string{".gemini", "tmp"}
	case transcriptRootAgy:
		return []string{".gemini", "antigravity-cli", "conversations"}
	case transcriptRootPi:
		return []string{".pi", "agent", "sessions"}
	case transcriptRootGrok:
		return []string{".grok", "sessions"}
	}
	return nil
}

// transcriptSessionLost 对应契约里「session 失效」：重新给出候选让用户重选，并置 reset。
func transcriptSessionLost(ctx context.Context, files transcriptFS, codec transcriptCodec, agent, cwd string) TranscriptPage {
	page := transcriptCandidates(ctx, files, codec, agent, cwd)
	if !page.Supported {
		return page
	}
	page.Reason = ChatReasonSessionUnavailable
	page.Reset = true
	return page
}

// ── 候选扫描 ──

// collectCandidates 列出当前 cwd 的候选会话。第二个返回值表示「找到了会话目录，但没有
// 本实现支持的产物代际」——调用方据此区分「这里没有会话」与「这里的会话读不了」。
func collectCandidates(ctx context.Context, files transcriptFS, codec transcriptCodec, agent, cwd string) ([]agentlog.Candidate, bool, error) {
	return collectCandidatesIn(ctx, files, codec, agent, transcriptRootFor(agent), cwd, nil)
}

// collectCandidatesIn 同 collectCandidates，但 rollout reader 可以指定另一个 rollout 根
// （见 rolloutSiblingRoot）；那时候选的相对路径带上根标记，读取时据此还原。want 非 nil 时
// 只探测它接受的相对路径，候选资格的核对不变。
func collectCandidatesIn(ctx context.Context, files transcriptFS, codec transcriptCodec, agent string, root transcriptRootKind, cwd string, want func(string) bool) ([]agentlog.Candidate, bool, error) {
	// agy 的会话 id 就是文件名。没有 hook 证据时不扫 conversations 目录，
	// 也不用 mtime 挑一个。
	if agent == agentlog.AgentAgy {
		return nil, false, nil
	}
	var (
		entries []transcriptEntry
		err     error
	)
	switch agent {
	case agentlog.AgentClaude:
		// 目录名编码只能**缩小搜索范围**：编码是有损的（`/a-b` 与 `/a/b` 同码），
		// 所以这里只列出与当前 cwd 编码同名的那一个目录，归属仍由记录内容判定。
		entries, err = listCWDProjects(ctx, files, root, cwd, claudeProject, 1)
		if errors.Is(err, errTranscriptNotFound) {
			return nil, false, nil
		}
	case agentlog.AgentDSH:
		// `projectKey` 同样只能缩小范围（分隔符折叠 + 截断都有损），而且目录下还有一层
		// 会话目录，所以按两层列。归属仍由 header 里 cwd 的精确相等判定。
		entries, err = listCWDProjects(ctx, files, root, cwd, dshProjectDir, 2)
		if errors.Is(err, errTranscriptNotFound) {
			return nil, false, nil
		}
	case agentlog.AgentCursor:
		// 项目目录名把分隔符折成 `-`，不能用来认 cwd。先按项目目录读
		// `.workspace-trusted`，只有 workspacePath 对上才列出那个项目的 transcript。
		// 不能把所有项目的 jsonl 一起塞进 500 项预算，否则家目录会话会在看到自己的
		// 项目之前就报 read_limit_exceeded。
		return collectCursorCandidates(ctx, files, codec, cwd)
	case agentlog.AgentPi:
		entries, err = listCWDProjects(ctx, files, root, cwd, piProject, 1)
		if errors.Is(err, errTranscriptNotFound) {
			return nil, false, nil
		}
	case agentlog.AgentGrok:
		entries, err = listCWDProjects(ctx, files, root, cwd, grokProject, 2)
		if errors.Is(err, errTranscriptNotFound) {
			return nil, false, nil
		}
	case agentlog.AgentGemini:
		// 只列属于 pane cwd 的项目目录（旧版 hash 目录或 `.project_root` 对上的 slug 目录）。
		entries, err = listGeminiProjects(ctx, files, cwd)
		if errors.Is(err, errTranscriptNotFound) {
			return nil, false, nil
		}
	default:
		entries, err = files.List(ctx, root, "", transcriptMaxCodexDepth)
	}
	if err != nil {
		return nil, false, err
	}
	files_ := make([]transcriptEntry, 0, len(entries))
	foreign := false
	for _, entry := range entries {
		if entry.Dir || entry.Link {
			continue
		}
		name := baseName(entry.Rel)
		keep := false
		switch agent {
		case agentlog.AgentClaude:
			keep = agentlog.ClaudeSessionFile(name)
		case agentlog.AgentDSH:
			keep = agentlog.DSHSessionFile(name) || agentlog.DSHCompressedSessionFile(name)
			if !keep && dshForeignGeneration(name) {
				foreign = true
			}
		case agentlog.AgentCursor:
			keep = agentlog.CursorTranscriptRel(entry.Rel)
		case agentlog.AgentPi:
			keep = agentlog.PiSessionRel(entry.Rel)
		case agentlog.AgentGrok:
			keep = agentlog.GrokHistoryRel(entry.Rel)
		case agentlog.AgentGemini:
			keep = agentlog.GeminiSessionRel(entry.Rel)
		default:
			keep = agentlog.CodexSessionFile(name)
		}
		if !keep || want != nil && !want(entry.Rel) {
			continue
		}
		files_ = append(files_, entry)
	}
	// 新的会话更可能是当前 pane 的，但**不自动认领**：只用来决定先校验哪些。
	sort.SliceStable(files_, func(left, right int) bool {
		return files_[left].Modified.After(files_[right].Modified)
	})
	if len(files_) == 0 {
		return nil, foreign, nil
	}

	candidates := make([]agentlog.Candidate, 0, transcriptMaxCandidates)
	// 先核对 cwd 再限制候选数量；其他项目的较新日志不能挤掉当前项目。
	// 每批仍为 20 个，避免 SSH 的头部探测响应超过传输预算。
	for offset := 0; offset < len(files_); offset += transcriptMaxCandidates {
		end := min(offset+transcriptMaxCandidates, len(files_))
		batch := files_[offset:end]
		rels := make([]string, 0, len(batch))
		for _, entry := range batch {
			rels = append(rels, entry.Rel)
		}
		shapes, results, err := transcriptShapes(ctx, files, root, agent, rels)
		if err != nil {
			return nil, false, err
		}
		for position, entry := range batch {
			if position >= len(results) {
				break
			}
			result := results[position]
			if result.Err != nil || !result.Exists {
				continue
			}
			shape := shapes[position]
			if pathCWD, pathID, handled, err := transcriptPathIdentity(ctx, files, agent, entry.Rel); handled {
				if err != nil {
					return nil, false, err
				}
				if pathCWD == "" || pathID == "" {
					continue
				}
				shape.CWD = pathCWD
				shape.SessionID = pathID
			}
			if agent == agentlog.AgentGemini {
				// 单个文件读不了（过大、正在被替换）只跳过它，不中止整次扫描。
				document, err := readGeminiDocument(ctx, files, entry.Rel, result.Size)
				if err != nil || !geminiHeaderOwned(files, document.ProjectHash, cwd) {
					continue
				}
				shape.CWD = cwd
				shape.SessionID = document.SessionID
			}
			// 归属判定必须落到记录内容：目录名编码证明不了 cwd 归属。
			if !cwdMatch(files, shape.CWD, cwd) {
				continue
			}
			sessionID := shape.SessionID
			switch agent {
			case agentlog.AgentClaude:
				sessionID = agentlog.SessionStem(baseName(entry.Rel))
			case agentlog.AgentCursor, agentlog.AgentGrok:
				// 会话 id 已由 transcriptPathIdentity 从路径取出，且不为空。
			case agentlog.AgentGemini:
				if sessionID == "" {
					continue
				}
			case agentlog.AgentPi:
				if sessionID == "" || agentlog.PiSessionID(baseName(entry.Rel)) != sessionID {
					continue
				}
			case agentlog.AgentDSH:
				// 会话 id 只认 header；同时要求目录段**逐字**等于该 id 的规范编码 ——
				// 这是「严格 canonical 目录规则」的一半，另一半由归属判定给出。
				if sessionID == "" || shape.DSHVersion != agentlog.DSHFormatVersion {
					foreign = true
					continue
				}
				if encoded, ok := dshEncodeSegment(sessionID); !ok || encoded != baseName(parentDir(entry.Rel)) {
					continue
				}
			default:
				if sessionID == "" {
					sessionID = agentlog.SessionStem(baseName(entry.Rel))
				}
			}
			id, err := codec.seal(agent, sessionID, rolloutTokenRel(agent, root, entry.Rel))
			if err != nil {
				return nil, false, err
			}
			candidates = append(candidates, agentlog.Candidate{
				ID:        id,
				Agent:     agent,
				SessionID: sessionID,
				UpdatedAt: entry.Modified.UTC().Format(time.RFC3339),
			})
			if len(candidates) == transcriptMaxCandidates {
				return candidates, foreign, nil
			}
		}
	}
	if len(candidates) == 0 && len(entries) >= transcriptMaxListEntries {
		return nil, false, errTranscriptLimit
	}
	return candidates, foreign, nil
}

func baseName(rel string) string {
	if index := strings.LastIndexByte(rel, '/'); index >= 0 {
		return rel[index+1:]
	}
	return rel
}

// parentDir 返回相对路径的父目录（没有分隔符时返回空串）。
func parentDir(rel string) string {
	if index := strings.LastIndexByte(rel, '/'); index >= 0 {
		return rel[:index]
	}
	return ""
}

// transcriptShapes 读取并解析若干文件的会话身份。
//
// 起始窗口只有 4 KiB，但日志的一行可以很长（一次粘贴的代码常常超过它），所以「窗口里还
// 没有结论」的文件会按需翻倍扩大窗口，直到 transcriptShapeMaxBytes 为止 —— 仍然是有界读取。
// 返回的 shapes / reads 与 rels 一一对应。
func transcriptShapes(ctx context.Context, files transcriptFS, root transcriptRootKind, agent string, rels []string) ([]agentlog.FileShape, []transcriptReadResult, error) {
	shapes := make([]agentlog.FileShape, len(rels))
	reads := make([]transcriptReadResult, len(rels))
	pending := make([]int, 0, len(rels))
	for index := range rels {
		pending = append(pending, index)
	}
	length := int64(transcriptHeadBytes)
	for len(pending) > 0 {
		specs := make([]transcriptReadSpec, 0, len(pending))
		for _, index := range pending {
			specs = append(specs, transcriptReadSpec{Rel: rels[index], Offset: 0, Length: length})
		}
		results, err := files.Read(ctx, root, specs)
		if err != nil {
			return nil, nil, err
		}
		grown := pending[:0]
		for position, index := range pending {
			if position >= len(results) {
				reads[index] = transcriptReadResult{Err: errTranscriptNotFound}
				continue
			}
			result := results[position]
			reads[index] = result
			if result.Err != nil || !result.Exists {
				continue
			}
			shape, decoded := transcriptShapeFromWindow(agent, rels[index], result.Data)
			shapes[index] = shape
			// decoded=false 表示窗口里还得不出结论（例如首帧还没读完），值得再扩大窗口。
			if (decoded && shapeSettled(agent, shape)) || int64(len(result.Data)) < length || length >= transcriptShapeMaxBytes {
				continue
			}
			grown = append(grown, index)
		}
		pending = grown
		length *= 2
	}
	return shapes, reads, nil
}

// shapeSettled 报告窗口里是否已经拿到足以判定归属的身份。取不到就继续扩大窗口，
// 直到上限；到上限仍然取不到就按「不匹配」处理，绝不猜。
func shapeSettled(agent string, shape agentlog.FileShape) bool {
	if agent == agentlog.AgentDSH {
		// DSH 的归属字段只在本实现支持的代际上给出，所以：
		//   - 已经报出代际（无论是否支持）就是结论，不必再扩大窗口；
		//   - 什么都没解出来说明 header 行还没读全，继续扩大窗口。
		return shape.DSHVersion != 0 || shape.CWD != "" || shape.SessionID != ""
	}
	if shape.CWD == "" {
		return false
	}
	if agent == agentlog.AgentCodex && shape.SessionID == "" {
		return false
	}
	return true
}

// transcriptShapeFromWindow 从读取窗口里解出会话身份。
//
// 明文 provider 直接交给 agentlog 逐行找；DSH 的 zstd 代际要先**只扫首帧**再解压它：
// 列目录时绝不能为了拿一个 header 就把整份会话正文解压出来。第二个返回值表示
// 「这个窗口已经足以给出结论」——false 只表示首帧还没读完，调用方应扩大窗口。
func transcriptShapeFromWindow(agent, rel string, data []byte) (agentlog.FileShape, bool) {
	if agent != agentlog.AgentDSH || !agentlog.DSHCompressedSessionFile(baseName(rel)) {
		return agentlog.ReadFileShape(agent, data), true
	}
	frames, _, err := dshScanFrames(data, 0, 1)
	if err != nil {
		// 帧结构已经坏了：再扩大窗口也只会看到同样的错误。
		return agentlog.FileShape{}, true
	}
	if len(frames) == 0 {
		return agentlog.FileShape{}, false
	}
	decoder, err := newDSHDecoder(transcriptHeadBytes)
	if err != nil {
		return agentlog.FileShape{}, true
	}
	defer decoder.Close()
	plain, err := decoder.decode(data[frames[0].Start:frames[0].End])
	if err != nil {
		return agentlog.FileShape{}, true
	}
	return agentlog.ReadFileShape(agent, plain), true
}

// ── 消息分页 ──

func transcriptMessages(ctx context.Context, files transcriptFS, codec transcriptCodec, agent, cwd, sessionID, rel string, request TranscriptRequest) TranscriptPage {
	// DSH 的 zstd 代际不能按字节切页：压缩文件里的行偏移不是可用的读取起点，只有帧边界是。
	// 明文代际（session.v3.jsonl）没有这个问题，继续走通用引擎。
	if agent == agentlog.AgentDSH && agentlog.DSHCompressedSessionFile(baseName(rel)) {
		return transcriptDSHCompressedMessages(ctx, files, codec, agent, cwd, sessionID, rel, request)
	}
	if agent == agentlog.AgentGemini {
		return transcriptGeminiMessages(ctx, files, codec, agent, cwd, sessionID, rel, request)
	}
	if agent == agentlog.AgentAgy {
		return transcriptAgyMessages(ctx, files, codec, agent, cwd, sessionID, rel, request)
	}
	sealedRel := rel
	root, rel := rolloutStorage(agent, rel)
	shapes, heads, err := transcriptShapes(ctx, files, root, agent, []string{rel})
	if err != nil {
		return transcriptDegradeFromError(err, agent)
	}
	head := heads[0]
	if head.Err != nil {
		if errors.Is(head.Err, errTranscriptDenied) {
			return transcriptDegrade(ChatReasonReadDenied, agent)
		}
		return transcriptSessionLost(ctx, files, codec, agent, cwd)
	}
	if !head.Exists {
		return transcriptSessionLost(ctx, files, codec, agent, cwd)
	}
	shape := shapes[0]
	if pathCWD, pathID, handled, err := transcriptPathIdentity(ctx, files, agent, rel); handled {
		if err != nil {
			return transcriptDegradeFromError(err, agent)
		}
		if pathCWD == "" || pathID != sessionID || !cwdMatch(files, pathCWD, cwd) {
			return transcriptSessionLost(ctx, files, codec, agent, cwd)
		}
		shape.CWD = pathCWD
		shape.SessionID = sessionID
	}
	// 空文件（或还没有任何完整行）是正常的「空会话」，不是降级，也不能因此判定归属；
	// 但只要文件里已经有完整记录，cwd 就必须精确相等 —— 这是归属的唯一证明。
	empty := len(head.Data) == 0 || !hasCompleteLine(head.Data)
	if !empty {
		if agent == agentlog.AgentDSH && shape.DSHVersion != agentlog.DSHFormatVersion {
			// 文件在名义上是 v3 产物，header 却不是本实现支持的代际：明确说不支持，
			// 不能按当前代际硬解。
			return transcriptDegrade(ChatReasonUnrecognizedFormat, agent)
		}
		if agent == agentlog.AgentDSH && !dshHeaderAdmitted(agent, sessionID, head.Data, 0) {
			// header 行本身不被准入（例如 isSeeded 的会话）：明确失败，不发布任何记录。
			// 分页通常只读尾部窗口，header 行不在其中，所以这个检查不能省。
			return transcriptDegrade(ChatReasonUnrecognizedFormat, agent)
		}
		if !cwdMatch(files, shape.CWD, cwd) {
			return transcriptSessionLost(ctx, files, codec, agent, cwd)
		}
		if (agent == agentlog.AgentCodex || agent == agentlog.AgentTraex || agent == agentlog.AgentDSH || agent == agentlog.AgentPi) && shape.SessionID != "" && shape.SessionID != sessionID {
			// 请求里的 session 与文件里解析出的会话 id 不再对应同一个文件。
			return transcriptSessionLost(ctx, files, codec, agent, cwd)
		}
	}

	size := head.Size
	// 文件身份来自 stat，Codex 的规范路径也绑定到游标；追加首个 response_item
	// 改变规范路径时重建旧视图，避免已展示的 event_msg 与新记录双记。
	identity := head.Identity
	if agent == agentlog.AgentCodex || agent == agentlog.AgentTraex {
		if !shape.ResponseItemPath {
			shape.ResponseItemPath, err = transcriptCodexResponsePath(ctx, files, root, rel, head)
			if err != nil {
				return transcriptDegradeFromError(err, agent)
			}
		}
		identity += ":" + strconv.FormatBool(shape.ResponseItemPath)
	}
	token := []string{sessionID, sealedRel, identity}

	start := size - transcriptInitialWindowBytes
	if start < 0 {
		start = 0
	}
	reset := false
	// anchor 是 before 锚点的绝对偏移（-1 表示没有）。它和「窗口起点 start」必须分开：
	// 锚点可以贴到文件开头，窗口起点却要被窗口长度往前推。
	anchor := int64(-1)
	switch {
	case request.Before != "":
		// 反向：取更早的一页。与 cursor 同时出现时以 before 为准。
		offset, ok := transcriptCursorOffset(codec, request.Before, token)
		if !ok || offset <= 0 || offset > size {
			reset = true
			break
		}
		anchor = offset
	case request.Cursor != "":
		// 正向：带 cursor 取新增记录。这是轮询的唯一方式，不做全量重读。
		offset, ok := transcriptCursorOffset(codec, request.Cursor, token)
		if !ok || offset < 0 || offset > size {
			// 游标无效、或文件被截断/轮转：从尾部窗口重新读取，客户端整体清空重建。
			reset = true
			break
		}
		start = offset
	}

	// before 锚点只读它**之前**的字节：越过锚点会把已经给过的记录再解一遍，
	// 而反向切页保留的又是窗口尾部 —— 两者叠加就会原地打转。
	anchored := anchor >= 0
	// 切页方向：正向轮询保留窗口开头（与 cursor 锚点连续），其余（初始页 / 反向页 /
	// 重来页）保留窗口结尾，让客户端先拿到最新的记录。
	backward := request.Before != "" || request.Cursor == "" || reset

	// 读取窗口。反向锚点页从锚点往回读满一页（含对齐余量），读到的字节**不超过锚点**；
	// 其余页从对齐余量的位置往后读一页。
	var base, length, splitAt int64
	if anchored {
		base = anchor - transcriptInitialWindowBytes - transcriptAlignProbeBytes
		if base < 0 {
			base = 0
		}
		length = anchor - base
		splitAt = anchor
	} else {
		base = start - transcriptAlignProbeBytes
		if base < 0 {
			base = 0
		}
		length = size - base
		if cap := start - base + transcriptInitialWindowBytes; length > cap {
			length = cap
		}
		splitAt = start
	}
	body, err := transcriptReadOne(ctx, files, root, rel, base, length)
	if err != nil {
		return transcriptDegradeFromError(err, agent)
	}
	if body.Err != nil {
		if errors.Is(body.Err, errTranscriptDenied) {
			return transcriptDegrade(ChatReasonReadDenied, agent)
		}
		return transcriptSessionLost(ctx, files, codec, agent, cwd)
	}
	if !body.Exists || body.Size < size || body.Identity != head.Identity {
		// 两次读取之间文件被替换或截断。
		return transcriptSessionLost(ctx, files, codec, agent, cwd)
	}

	from, to := transcriptSlice(body.Data, int(splitAt-base), base, anchored)
	trueStart := trueStartFor(base, from)
	decoded := agentlog.RangeResult{Entries: []agentlog.RangeEntry{}, Consumed: trueStart}
	if from >= 0 && to > from {
		decoded = agentlog.DecodeRange(
			agentlog.LineContext{Agent: agent, SessionID: sessionID, ResponseItemPath: shape.ResponseItemPath},
			body.Data[from:to],
			trueStart,
		)
	}
	// Failure 是「按格式必须理解、却无法安全理解」的内容：从同一偏移重读只会得到同一个
	// Failure，继续分页只会把一份不完整的对话发布成完整的样子。所以它是终止条件。
	if decoded.Failure != nil {
		return transcriptDegrade(ChatReasonUnrecognizedFormat, agent)
	}

	// 切页：只切在**完整记录**边界上，绝不为了凑上限截断成半条记录。
	//
	// 方向决定从哪里切，这一点很关键：
	//   - 正向页从锚点向后读，保留窗口**开头**的一段，next_cursor 指向被切掉的第一条之前
	//     —— 停在完整记录之后，客户端继续往后拿。
	//   - 反向页从锚点向前读，必须保留窗口**结尾**的一段（贴着 before 锚点），否则被切掉的
	//     那几条会落在「比本页更新、比上一页更旧」的缝里，反向翻页永远拿不到它们。
	records := make([]agentlog.RangeEntry, 0, len(decoded.Entries))
	sizes := make([]int, 0, len(decoded.Entries))
	for _, entry := range decoded.Entries {
		if entry.Record == nil {
			continue
		}
		encoded, err := json.Marshal(*entry.Record)
		if err != nil {
			continue
		}
		records = append(records, entry)
		sizes = append(sizes, len(encoded))
	}
	first, last := 0, 0
	remaining := transcriptMaxResponseBytes
	count := 0
	if backward {
		// 从尾部贴着锚点向前累计，保留与 before 锚点连续的一段。
		last = len(records)
		for last > 0 {
			if count >= transcriptPageRecords || (sizes[last-1] > remaining && count > 0) {
				break
			}
			remaining -= sizes[last-1]
			count++
			last--
		}
		first = last
		last = len(records)
	} else {
		for last < len(records) {
			if count >= transcriptPageRecords || (sizes[last] > remaining && count > 0) {
				break
			}
			remaining -= sizes[last]
			count++
			last++
		}
	}
	first, last, keep := wholeLinePage(records, sizes, first, last, backward)

	pageStart := trueStart
	page := TranscriptPage{
		Supported: true,
		Agent:     agent,
		SessionID: sessionID,
		Messages:  agentlog.UpsertEntries(records[first:keep]),
		Binding:   ChatBindingSelected,
		Reset:     reset,
		Skipped:   decoded.Skipped,
		Truncated: last - keep,
	}
	consumed := decoded.Consumed
	if last > first {
		pageStart = records[first].Start
		if last < len(records) {
			consumed = records[last-1].End
		}
	}
	// 窗口里没有完整行：这一行比一页还长，往后找到行尾，游标越过整行并计入 Truncated；
	// 读到文件末尾仍没有换行是还在写的行，游标原地等它写完。
	moreBytes := start+transcriptInitialWindowBytes < size
	if !backward && consumed <= start && moreBytes {
		end, err := transcriptLineEnd(ctx, files, root, rel, head, start, base+int64(len(body.Data)))
		if err != nil {
			return transcriptDegradeFromError(err, agent)
		}
		moreBytes = end >= 0 && end < size
		if end >= 0 {
			consumed = end
			page.Truncated++
		}
	}
	// 反向页一行都没解到：挡住的是一行超过窗口的长行。往前找到它的行首作为 previous_cursor，
	// 已经写完的这一行计入 Truncated。
	blocked := backward && decoded.Consumed <= trueStart && trueStart > 0
	if blocked {
		edge := size
		if anchored {
			edge = anchor
		}
		probe := trueStart
		if trueStart == edge {
			probe--
			page.Truncated++
		}
		lineStart := int64(-1)
		if probe > base {
			if position := bytes.LastIndexByte(body.Data[:int(probe-base)], '\n'); position >= 0 {
				lineStart = base + int64(position) + 1
			}
		}
		if lineStart < 0 {
			lineStart, err = transcriptLineStart(ctx, files, root, rel, head, probe, base)
			if err != nil {
				return transcriptDegradeFromError(err, agent)
			}
		}
		trueStart, pageStart = lineStart, lineStart
	}
	if backward {
		// 下面还有更早的记录：被切掉的、或窗口之前还有内容。
		page.HasMore = first > 0 || trueStart > 0
	} else {
		// 上面还有更新的记录：被切掉的、或这一页之后还有字节没读。
		page.HasMore = last < len(records) || moreBytes
	}

	next, err := codec.seal(sessionID, sealedRel, identity, strconv.FormatInt(consumed, 10))
	if err != nil {
		return transcriptDegrade(ChatReasonInternalError, agent)
	}
	page.NextCursor = next
	// 「还有更早」只在按尾部/向前读取的页面上才有意义：初始页（无游标）、`before` 反向页、
	// `reset` 重来页。正向游标页只描述游标之后的新增记录，它解出的第一条也晚于客户端**已经
	// 持有**的最旧记录；把这个偏移当 before 锚点会让「加载更早」原地打转 —— 客户端拿回来的
	// 是它已经有的一整页（实测：260 条记录的文件点一次「加载更早」条数不变）。所以正向游标页
	// 一律不产出 previous_cursor，客户端继续沿用初始页给出的锚点。
	//
	// 只有元数据的窗口、被超长行挡住的窗口同样需要 previous，以便继续找到更早的问答；
	// 已经读到文件开头时才收起入口。
	// 开头的元数据行会让 pageStart > 0，所以还要看前面有没有被切掉的记录或没读的字节。
	offeredPrevious := backward && (decoded.Consumed > trueStart || blocked) && (first > 0 || trueStart > 0)
	if pageStart > 0 && offeredPrevious {
		previous, err := codec.seal(sessionID, sealedRel, identity, strconv.FormatInt(pageStart, 10))
		if err != nil {
			return transcriptDegrade(ChatReasonInternalError, agent)
		}
		page.PrevCursor = previous
	}
	return page
}

// wholeLinePage 不把同一行里的多条记录拆到两页：游标是字节位置，拆开的行会在下一页重复或丢失。
// traex 的 append 把多个 item 写在一行。页边界先向内收到整行；收完为空（单独一行就超过
// 记录数或字节上限）时整行算作已读，只返回上限之内的前几条，其余记入 Truncated。
// 返回的 records[first:keep] 是本页消息，records[first:last] 是本页消费掉的行。
func wholeLinePage(records []agentlog.RangeEntry, sizes []int, first, last int, backward bool) (int, int, int) {
	if first >= last {
		return first, last, last
	}
	head, tail := first, last
	for head > 0 && head < tail && records[head].Start == records[head-1].Start {
		head++
	}
	for tail < len(records) && tail > head && records[tail-1].Start == records[tail].Start {
		tail--
	}
	if head < tail {
		return head, tail, tail
	}
	anchor := first
	if backward {
		anchor = last - 1
	}
	head, tail = anchor, anchor+1
	for head > 0 && records[head-1].Start == records[anchor].Start {
		head--
	}
	for tail < len(records) && records[tail].Start == records[anchor].Start {
		tail++
	}
	keep := head
	remaining := transcriptMaxResponseBytes
	for keep < tail && keep-head < transcriptPageRecords && (sizes[keep] <= remaining || keep == head) {
		remaining -= sizes[keep]
		keep++
	}
	return head, tail, keep
}

// transcriptCursorOffset 解开游标并校验它绑定的正是这个会话与这个文件身份。
func transcriptCursorOffset(codec transcriptCodec, token string, expect []string) (int64, bool) {
	parts, ok := codec.open(token, 4)
	if !ok {
		return 0, false
	}
	for index, value := range expect {
		if parts[index] != value {
			return 0, false
		}
	}
	offset, err := strconv.ParseInt(parts[3], 10, 64)
	if err != nil {
		return 0, false
	}
	return offset, true
}

// transcriptSlice 求出这段字节里要解码的区间 [from, to)。
//
// anchored 表示这一段是以 before 为界的反向读取：
//   - 反向：只取锚点**之前**的完整行（锚点那一行属于更新的一页），所以 to 停在锚点处；
//     锚点若因外部改动落在行中间，连那一行也不完整，一并排除。
//   - 正向：游标正常情况下一定落在行边界上（服务端只推进到完整行之后）。若落在行中间，
//     回退到前一个换行符之后**整行重读** —— 由此产生的重复投递由「按 id 原地更新」安全吸收，
//     这正是契约要求的唯一安全回退方式。
//
// 返回 -1 表示这段字节里找不到行边界，调用方按「没有可解内容」处理。
func transcriptSlice(data []byte, split int, base int64, anchored bool) (int, int) {
	if split < 0 {
		return -1, -1
	}
	if split > len(data) {
		split = len(data)
	}
	if anchored {
		to := split
		if to > 0 && data[to-1] != '\n' {
			// 锚点落在行中间：这一行不完整，留给正向页。
			if position := bytes.LastIndexByte(data[:to], '\n'); position >= 0 {
				to = position + 1
			} else {
				to = 0
			}
		}
		from := 0
		if base > 0 {
			from = -1
			if position := bytes.IndexByte(data[:to], '\n'); position >= 0 {
				from = position + 1
			}
		}
		if from >= to {
			return from, from
		}
		return from, to
	}
	if split <= 0 {
		if last := bytes.LastIndexByte(data, '\n'); last >= 0 {
			return 0, last + 1
		}
		return 0, 0
	}
	from := -1
	if position := bytes.LastIndexByte(data[:split], '\n'); position >= 0 {
		from = position + 1
	} else if base > 0 {
		// 游标前 4 KiB 里都没有换行：这一行超长，从它**之后**的第一行开始解。
		if position := bytes.IndexByte(data[split:], '\n'); position >= 0 {
			from = split + position + 1
		}
	} else {
		from = 0
	}
	if from < 0 {
		return -1, -1
	}
	to := from
	if position := bytes.LastIndexByte(data, '\n'); position >= 0 {
		to = position + 1
	}
	if to < from {
		to = from
	}
	return from, to
}

// trueStartFor 把区间起点换算成绝对偏移；区间无效时退回窗口起点。
func trueStartFor(base int64, from int) int64 {
	if from < 0 {
		return base
	}
	return base + int64(from)
}

func transcriptReadOne(ctx context.Context, files transcriptFS, root transcriptRootKind, rel string, offset, length int64) (transcriptReadResult, error) {
	results, err := files.Read(ctx, root, []transcriptReadSpec{{Rel: rel, Offset: offset, Length: length}})
	if err != nil {
		return transcriptReadResult{}, err
	}
	if len(results) != 1 {
		return transcriptReadResult{}, fmt.Errorf("structured chat reader returned %d results for one request", len(results))
	}
	return results[0], nil
}

// transcriptLineEnd 从 offset 起分段往后找换行，返回换行之后的偏移；读到文件末尾仍没有返回 -1。
// 距 origin 超过 transcriptLongLineMaxBytes 仍没找到时报读取上限。
func transcriptLineEnd(ctx context.Context, files transcriptFS, root transcriptRootKind, rel string, head transcriptReadResult, origin, offset int64) (int64, error) {
	for offset < head.Size {
		if offset-origin >= transcriptLongLineMaxBytes {
			return 0, errTranscriptLimit
		}
		length := min(int64(transcriptInitialWindowBytes), head.Size-offset, origin+transcriptLongLineMaxBytes-offset)
		part, err := transcriptReadOne(ctx, files, root, rel, offset, length)
		if err != nil {
			return 0, err
		}
		if part.Err != nil {
			return 0, part.Err
		}
		if !part.Exists || part.Identity != head.Identity || part.Size < head.Size || len(part.Data) == 0 {
			return 0, errTranscriptNotFound
		}
		if position := bytes.IndexByte(part.Data, '\n'); position >= 0 {
			return offset + int64(position) + 1, nil
		}
		offset += int64(len(part.Data))
	}
	return -1, nil
}

// transcriptLineStart 从 offset 起分段往前找换行，返回它之后的偏移（即所在行的行首）；找到文件开头仍没有返回 0。
// 距 origin 超过 transcriptLongLineMaxBytes 仍没找到时报读取上限。
func transcriptLineStart(ctx context.Context, files transcriptFS, root transcriptRootKind, rel string, head transcriptReadResult, origin, offset int64) (int64, error) {
	for offset > 0 {
		if origin-offset >= transcriptLongLineMaxBytes {
			return 0, errTranscriptLimit
		}
		length := min(int64(transcriptInitialWindowBytes), offset, transcriptLongLineMaxBytes-(origin-offset))
		part, err := transcriptReadOne(ctx, files, root, rel, offset-length, length)
		if err != nil {
			return 0, err
		}
		if part.Err != nil {
			return 0, part.Err
		}
		if !part.Exists || part.Identity != head.Identity || part.Size < head.Size || int64(len(part.Data)) != length {
			return 0, errTranscriptNotFound
		}
		if position := bytes.LastIndexByte(part.Data, '\n'); position >= 0 {
			return offset - length + int64(position) + 1, nil
		}
		offset -= length
	}
	return 0, nil
}

// hasCompleteLine 报告数据里是否至少有一行以换行结尾。
func hasCompleteLine(data []byte) bool { return bytes.IndexByte(data, '\n') >= 0 }

// transcriptCodexResponsePath 在有界范围内查找规范 response_item。
// 首部身份字段齐全不能证明文件没有 response_item：前面的 turn_context 可以很长。
// 只有确实扫到文件末尾才能采用 event_msg；超过预算时明确降级。
func transcriptCodexResponsePath(ctx context.Context, files transcriptFS, root transcriptRootKind, rel string, head transcriptReadResult) (bool, error) {
	var pending []byte
	for offset := int64(0); offset < head.Size; {
		if offset >= transcriptCodexProbeMaxBytes {
			return false, errTranscriptLimit
		}
		length := min(int64(transcriptInitialWindowBytes), head.Size-offset, int64(transcriptCodexProbeMaxBytes)-offset, int64(transcriptMaxReadBytes-len(pending)))
		part, err := transcriptReadOne(ctx, files, root, rel, offset, length)
		if err != nil {
			return false, err
		}
		if part.Err != nil {
			return false, part.Err
		}
		if !part.Exists || part.Identity != head.Identity || part.Size < head.Size || len(part.Data) == 0 {
			return false, errTranscriptNotFound
		}
		offset += int64(len(part.Data))
		pending = append(pending, part.Data...)
		if end := bytes.LastIndexByte(pending, '\n'); end >= 0 {
			if agentlog.ReadFileShape(agentlog.AgentCodex, pending[:end+1]).ResponseItemPath {
				return true, nil
			}
			pending = append(pending[:0], pending[end+1:]...)
		}
		if len(pending) >= transcriptMaxReadBytes {
			return false, errTranscriptLimit
		}
	}
	return false, nil
}
