package httpapi

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/riba2534/herdrx/internal/agentlog"
	"github.com/riba2534/herdrx/internal/herdr"
)

// 读一个会话的记录最多花这么久；没读完时不休眠，进度留着，下次接着读。只有测试会缩短。
var hibernationScanBudget = 10 * time.Second

const (
	// 和其他会话互发消息后这么久内不休眠，免得收不到回信。
	hibernationCollabWindow = 24 * time.Hour
	// 最多记着这么多个 pane 的读取进度；满了全部丢掉，只是下次从头读。
	hibernationLogsMax = 64
)

// hibernationLog 记着一个会话的记录读到了哪里，以及已经扫出的协作和定时信号；之后只读新增的部分。
type hibernationLog struct {
	sessionID string
	identity  string
	offset    int64
	skipping  bool // 正在跳过一行超过单次读取上限的记录
	activity  agentlog.ClaudeActivity
}

// scan 从上次的位置读到文件末尾，只把完整的行交给 activity；读到末尾返回 true，预算用完返回 false。
// 文件被换掉或变短了就从头读。
func (l *hibernationLog) scan(ctx context.Context, reader herdr.ClaudeLogEndpoint, cwd string) (bool, error) {
	for {
		chunk, err := reader.ClaudeLog(ctx, cwd, l.sessionID, l.offset)
		if ctx.Err() != nil {
			return false, nil
		}
		if err != nil {
			return false, err
		}
		if chunk.Identity != l.identity || chunk.Size < l.offset {
			restart := l.offset > 0
			*l = hibernationLog{sessionID: l.sessionID, identity: chunk.Identity}
			if restart {
				continue
			}
		}
		atEnd := l.offset+int64(len(chunk.Data)) >= chunk.Size
		end := bytes.LastIndexByte(chunk.Data, '\n') + 1
		if end == 0 {
			if atEnd {
				return true, nil // 最后一行还没写完
			}
			l.offset += int64(len(chunk.Data))
			l.skipping = true
			continue
		}
		lines := chunk.Data[:end]
		if l.skipping {
			lines = lines[bytes.IndexByte(lines, '\n')+1:]
			l.skipping = false
		}
		for line := range bytes.SplitSeq(lines, []byte{'\n'}) {
			l.activity.Scan(line)
		}
		l.offset += int64(end)
		if atEnd {
			return true, nil
		}
	}
}

// hibernationLogs 记着各 pane 的会话记录读到了哪里，按主机和 pane。只在内存里，重启清空。
type hibernationLogs struct {
	mu   sync.Mutex
	logs map[string]*hibernationLog
}

// take 取走 pane 上这个会话的读取进度，没有时从头读；读完用 keep 放回。取走期间同一 pane 的另一次请求从头读，两边不共用。
func (c *hibernationLogs) take(key, sessionID string) *hibernationLog {
	c.mu.Lock()
	defer c.mu.Unlock()
	if log := c.logs[key]; log != nil && log.sessionID == sessionID {
		delete(c.logs, key)
		return log
	}
	return &hibernationLog{sessionID: sessionID}
}

func (c *hibernationLogs) keep(key string, log *hibernationLog) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.logs == nil || len(c.logs) >= hibernationLogsMax {
		c.logs = make(map[string]*hibernationLog)
	}
	c.logs[key] = log
}

// hibernationActivity 在拿 pane 锁之前读会话记录：Claude 退出后会收不到其他会话的回信、或错过自己排的
// 定时任务时不休眠，读不到记录时也不休眠（没有记录的会话 --resume 不回来）。refused 为 false 表示继续核对。
// 读记录可能要好几秒，不能占着锁。
func (a *API) hibernationActivity(ctx context.Context, hostID string, endpoint herdr.Endpoint, pane herdr.Pane, sessionID string) (reply hibernateReply, refused bool) {
	now := time.Now()
	reader, ok := herdr.AsClaudeLogEndpoint(endpoint)
	if !ok {
		return hibernateRefused(pane.ID, sessionID, "log_unsupported"), true
	}
	// 和对话视图一样按前台 cwd 找项目目录。
	cwd := strings.TrimSpace(pane.ForegroundCWD)
	if cwd == "" {
		cwd = strings.TrimSpace(pane.CWD)
	}
	key := hibernationKey(hostID, pane.ID)
	log := a.hibernationLogs.take(key, sessionID)
	scanCtx, cancel := context.WithTimeout(ctx, hibernationScanBudget)
	done, err := log.scan(scanCtx, reader, cwd)
	cancel()
	a.hibernationLogs.keep(key, log)
	switch {
	case errors.Is(err, herdr.ErrClaudeLogUnsupported):
		return hibernateRefused(pane.ID, sessionID, "log_unsupported"), true
	case errors.Is(err, herdr.ErrClaudeLogMissing):
		return hibernateRefused(pane.ID, sessionID, "log_missing"), true
	case err != nil:
		return hibernateFailed(http.StatusBadGateway, pane.ID, sessionID, "log_read_failed", "读取会话记录失败，什么都没有输入。请检查主机连接后重试"), true
	case !done:
		return hibernateRefused(pane.ID, sessionID, "log_scanning"), true
	case now.Before(log.activity.LastPeer.Add(hibernationCollabWindow)):
		reply = hibernateRefused(pane.ID, sessionID, "collaborating")
		reply.details["last_peer"] = log.activity.LastPeer
		return reply, true
	case log.activity.Scheduled(now):
		return hibernateRefused(pane.ID, sessionID, "scheduled"), true
	}
	return hibernateReply{}, false
}
