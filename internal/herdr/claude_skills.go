package herdr

// skill 补全：从 Claude 会话记录里读出当前可调用的 skill。和结构化对话记录一样是 Endpoint 的
// 可选能力，令牌、路径校验与读取都走 transcriptFS，不新增受控端命令，三种接入方式行为一致。

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/riba2534/herdrx/internal/agentlog"
)

const (
	claudeSkillsWindowBytes = transcriptMaxReadBytes
	// 本机 305 份会话记录里，302 份的最后一次完整清单离文件尾不到 8MB。
	claudeSkillsTailBudget = 8 << 20
	claudeSkillsCacheLimit = 64
)

var errClaudeSkillsRestart = errors.New("claude transcript was replaced or grew past the read budget")

// ClaudeSkillsResult 是一次读取的结果。Reason 不为空表示读不了，取值同 ChatReason*；
// 为空而 Skills 也为空，是会话还没写清单（首条消息之前）。
type ClaudeSkillsResult struct {
	Reason string
	Skills []agentlog.ClaudeSkill
	// Stale：最后一次完整清单不在文件尾的预算内，改用文件头的清单再并上之后读到的增量，可能不全。
	Stale bool
}

type ClaudeSkillsEndpoint interface {
	ClaudeSkills(ctx context.Context, scope TranscriptScope, session string) (ClaudeSkillsResult, error)
}

func AsClaudeSkillsEndpoint(endpoint Endpoint) (ClaudeSkillsEndpoint, bool) {
	reader, ok := endpoint.(ClaudeSkillsEndpoint)
	return reader, ok
}

func (e *LocalEndpoint) ClaudeSkills(ctx context.Context, scope TranscriptScope, session string) (ClaudeSkillsResult, error) {
	codec, err := transcriptTokens()
	if err != nil {
		return ClaudeSkillsResult{Reason: ChatReasonInternalError}, nil
	}
	home, err := os.UserHomeDir()
	if err != nil || !strings.HasPrefix(home, "/") {
		return ClaudeSkillsResult{Reason: ChatReasonLogRootUnavailable}, nil
	}
	return e.skills.read(ctx, &localTranscriptFS{home: filepath.Clean(home)}, codec, scope, session), nil
}

func (e *SSHEndpoint) ClaudeSkills(ctx context.Context, scope TranscriptScope, session string) (ClaudeSkillsResult, error) {
	codec, err := transcriptTokens()
	if err != nil {
		return ClaudeSkillsResult{Reason: ChatReasonInternalError}, nil
	}
	if e.transcriptUnavailable() {
		return ClaudeSkillsResult{Reason: ChatReasonUnsupportedTransport}, nil
	}
	files := &sshTranscriptFS{endpoint: e}
	e.learnTranscriptHome(ctx, files)
	if files.transientErr != nil {
		return ClaudeSkillsResult{}, files.transientErr
	}
	if e.transcriptUnavailable() {
		return ClaudeSkillsResult{Reason: ChatReasonUnsupportedTransport}, nil
	}
	result := e.skills.read(ctx, files, codec, scope, session)
	if files.transientErr != nil {
		return ClaudeSkillsResult{}, files.transientErr
	}
	return result, nil
}

// claudeSkillsCache 按会话记录的相对路径记住扫到哪里，之后只读新增的字节。
type claudeSkillsCache struct {
	mu      sync.Mutex
	entries map[string]*claudeSkillsLog
}

type claudeSkillsLog struct {
	identity string
	offset   int64 // 已扫过的完整行之后
	skipping bool  // 正在跳过一行超过一个窗口的记录
	stale    bool
	skills   agentlog.ClaudeSkills
}

func (c *claudeSkillsCache) read(ctx context.Context, files transcriptFS, codec transcriptCodec, scope TranscriptScope, session string) ClaudeSkillsResult {
	if strings.TrimSpace(scope.Agent) != agentlog.AgentClaude {
		return ClaudeSkillsResult{Reason: ChatReasonUnsupportedAgent}
	}
	cwd := strings.TrimSpace(scope.CWD)
	if !strings.HasPrefix(cwd, "/") {
		return ClaudeSkillsResult{Reason: ChatReasonCWDUnavailable}
	}
	parts, ok := codec.open(session, 3)
	if !ok || parts[0] != agentlog.AgentClaude || !transcriptRelAllowedAny(files, agentlog.AgentClaude, cwd, parts[1], parts[2]) {
		return ClaudeSkillsResult{Reason: ChatReasonSessionUnavailable}
	}
	rel := parts[2]
	shapes, heads, err := transcriptShapes(ctx, files, transcriptRootClaude, agentlog.AgentClaude, []string{rel})
	if err != nil {
		return ClaudeSkillsResult{Reason: transcriptDegradeFromError(err, "").Reason}
	}
	head := heads[0]
	if errors.Is(head.Err, errTranscriptDenied) {
		return ClaudeSkillsResult{Reason: ChatReasonReadDenied}
	}
	if head.Err != nil || !head.Exists {
		return ClaudeSkillsResult{Reason: ChatReasonSessionUnavailable}
	}
	// 同 transcriptMessages：文件里一有完整记录，cwd 就必须对得上，这是令牌属于这个 pane 的证明。
	if hasCompleteLine(head.Data) && !cwdMatch(files, shapes[0].CWD, cwd) {
		return ClaudeSkillsResult{Reason: ChatReasonSessionUnavailable}
	}
	log := c.take(rel)
	if err := log.advance(ctx, files, rel, head); err != nil {
		if errors.Is(err, errTranscriptNotFound) {
			return ClaudeSkillsResult{Reason: ChatReasonSessionUnavailable}
		}
		return ClaudeSkillsResult{Reason: transcriptDegradeFromError(err, "").Reason}
	}
	c.put(rel, log)
	return ClaudeSkillsResult{Skills: log.skills.List(), Stale: log.stale}
}

// take 把条目从缓存里拿出来，读的时候不占锁；同一份记录的并发请求各自重扫一遍，结果相同。
func (c *claudeSkillsCache) take(rel string) *claudeSkillsLog {
	c.mu.Lock()
	defer c.mu.Unlock()
	log := c.entries[rel]
	delete(c.entries, rel)
	if log == nil {
		log = &claudeSkillsLog{}
	}
	return log
}

func (c *claudeSkillsCache) put(rel string, log *claudeSkillsLog) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.entries == nil {
		c.entries = make(map[string]*claudeSkillsLog)
	}
	for key := range c.entries {
		if len(c.entries) < claudeSkillsCacheLimit {
			break
		}
		delete(c.entries, key)
	}
	c.entries[rel] = log
}

// advance 拿核对归属时读到的文件头当这次的大小和身份，没有新字节就不再读。
func (l *claudeSkillsLog) advance(ctx context.Context, files transcriptFS, rel string, head transcriptReadResult) error {
	if l.identity != "" {
		if head.Identity == l.identity && head.Size == l.offset {
			return nil
		}
		if err := l.forward(ctx, files, rel); !errors.Is(err, errClaudeSkillsRestart) {
			return err
		}
	}
	*l = claudeSkillsLog{}
	return l.tail(ctx, files, rel, head)
}

// forward 从上次的位置读到文件末尾，只扫完整的行。超过一个窗口的行整行跳过，清单行远比它短。
func (l *claudeSkillsLog) forward(ctx context.Context, files transcriptFS, rel string) error {
	for {
		part, err := claudeSkillsRead(ctx, files, rel, l.offset, claudeSkillsWindowBytes)
		if err != nil {
			return err
		}
		if part.Identity != l.identity || part.Size < l.offset || part.Size-l.offset > claudeSkillsTailBudget {
			return errClaudeSkillsRestart
		}
		atEnd := l.offset+int64(len(part.Data)) >= part.Size
		end := bytes.LastIndexByte(part.Data, '\n') + 1
		if end == 0 {
			if atEnd {
				return nil // 最后一行还没写完
			}
			l.offset += int64(len(part.Data))
			l.skipping = true
			continue
		}
		lines := part.Data[:end]
		if l.skipping {
			lines = lines[bytes.IndexByte(lines, '\n')+1:]
			l.skipping = false
		}
		initials := l.skills.Initials
		scanClaudeSkills(&l.skills, lines)
		if l.skills.Initials > initials {
			l.stale = false
		}
		l.offset += int64(end)
		if atEnd {
			return nil
		}
	}
}

// tail 从文件尾往前一个窗口一个窗口地读，直到读到完整清单或用完预算。预算用完就补读文件头，
// 拿第一份完整清单垫底，再并上尾部读到的增量。
func (l *claudeSkillsLog) tail(ctx context.Context, files transcriptFS, rel string, probe transcriptReadResult) error {
	size := probe.Size
	window := func(offset, length int64) ([]byte, error) {
		part, err := claudeSkillsRead(ctx, files, rel, offset, length)
		if err != nil {
			return nil, err
		}
		if part.Identity != probe.Identity || part.Size < size || int64(len(part.Data)) != length {
			return nil, errTranscriptNotFound
		}
		return part.Data, nil
	}
	var buffer []byte
	start := size
	for start > 0 && size-start < claudeSkillsTailBudget {
		from := max(0, start-claudeSkillsWindowBytes)
		data, err := window(from, start-from)
		if err != nil {
			return err
		}
		buffer, start = append(data, buffer...), from
		var skills agentlog.ClaudeSkills
		scanClaudeSkills(&skills, completeFrom(buffer, start))
		if skills.Initials > 0 {
			l.skills = skills
			break
		}
	}
	if start > 0 && l.skills.Initials == 0 {
		head, err := window(0, min(claudeSkillsWindowBytes, start))
		if err != nil {
			return err
		}
		if int64(len(head)) == start {
			buffer, start = append(head, buffer...), 0
		} else {
			scanClaudeSkills(&l.skills, head[:bytes.LastIndexByte(head, '\n')+1])
			l.stale = true
		}
		scanClaudeSkills(&l.skills, completeFrom(buffer, start))
	} else if l.skills.Initials == 0 {
		scanClaudeSkills(&l.skills, completeFrom(buffer, start))
	}
	l.identity = probe.Identity
	l.offset = start + int64(bytes.LastIndexByte(buffer, '\n')+1)
	return nil
}

// completeFrom 取 data 里的完整行；data 不从文件开头起时，第一行可能只有后半截，不要。
func completeFrom(data []byte, offset int64) []byte {
	if offset > 0 {
		data = data[bytes.IndexByte(data, '\n')+1:]
	}
	return data[:bytes.LastIndexByte(data, '\n')+1]
}

func scanClaudeSkills(skills *agentlog.ClaudeSkills, lines []byte) {
	for line := range bytes.SplitSeq(lines, []byte{'\n'}) {
		skills.Scan(line)
	}
}

func claudeSkillsRead(ctx context.Context, files transcriptFS, rel string, offset, length int64) (transcriptReadResult, error) {
	part, err := transcriptReadOne(ctx, files, transcriptRootClaude, rel, offset, length)
	if err != nil {
		return part, err
	}
	if part.Err != nil {
		return part, part.Err
	}
	if !part.Exists {
		return part, errTranscriptNotFound
	}
	return part, nil
}
