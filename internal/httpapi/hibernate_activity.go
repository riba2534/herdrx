package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/riba2534/herdrx/internal/agentlog"
	"github.com/riba2534/herdrx/internal/herdr"
	"github.com/riba2534/herdrx/internal/store"
)

const (
	// 读一个候选会话的记录最多花这么久；没读完的下一轮接着读，读完之前不休眠。
	hibernationScanBudget     = 10 * time.Second
	hibernationMaxCollabHours = 7 * 24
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

// hibernationActivity 在拿 pane 锁之前读会话记录：Claude 退出后会收不到其他会话的回信、或错过自己排的
// 定时任务时跳过。返回跳过的原因和退避到期时刻；原因为空表示继续核对。读记录可能要好几秒，不能占着锁。
func (a *API) hibernationActivity(ctx context.Context, state *hibernationState, host store.Host, settings store.HibernationSettings, endpoint herdr.Endpoint, snapshot herdr.Snapshot, candidate herdr.Agent, now time.Time) (string, time.Time) {
	pane, agent := hibernationTarget(snapshot, candidate.PaneID)
	if pane == nil || agent == nil {
		return "", time.Time{}
	}
	sessionID := hibernationSessionID(*pane, *agent)
	if sessionID == "" {
		return "", time.Time{} // hibernatePane 会以 no_session 跳过
	}
	key := hibernationKey(host.ID, candidate.PaneID)
	log := state.logs[key]
	if log == nil || log.sessionID != sessionID {
		log = &hibernationLog{sessionID: sessionID}
		state.logs[key] = log
	}
	reader, ok := herdr.AsClaudeLogEndpoint(endpoint)
	if !ok {
		return a.auditLogUnavailable(ctx, host, candidate.PaneID, sessionID, "log_unsupported"), now.Add(hibernationBackoff)
	}
	// 和对话视图一样按前台 cwd 找项目目录。
	cwd := strings.TrimSpace(pane.ForegroundCWD)
	if cwd == "" {
		cwd = strings.TrimSpace(pane.CWD)
	}
	scanCtx, cancel := context.WithTimeout(ctx, hibernationScanBudget)
	done, err := log.scan(scanCtx, reader, cwd)
	cancel()
	switch {
	case errors.Is(err, herdr.ErrClaudeLogUnsupported):
		return a.auditLogUnavailable(ctx, host, candidate.PaneID, sessionID, "log_unsupported"), now.Add(hibernationBackoff)
	case errors.Is(err, herdr.ErrClaudeLogMissing):
		return a.auditLogUnavailable(ctx, host, candidate.PaneID, sessionID, "log_missing"), now.Add(hibernationBackoff) // 没有记录的会话 --resume 不回来
	case err != nil:
		return a.auditLogUnavailable(ctx, host, candidate.PaneID, sessionID, "read_failed"), now.Add(hibernationBackoff)
	case !done:
		return "scanning", time.Time{}
	}
	details := map[string]any{"pane_id": candidate.PaneID, "session_id": sessionID}
	until := log.activity.LastPeer.Add(time.Duration(settings.CollabHours) * time.Hour)
	switch {
	case now.Before(until):
		details["result"], details["last_peer"] = "collaborating", log.activity.LastPeer
	case log.activity.Scheduled(now):
		details["result"], until = "scheduled", now.Add(hibernationBackoff)
	default:
		return "", time.Time{}
	}
	encoded, _ := json.Marshal(details)
	a.store.Audit(ctx, host.OwnerID, "agent.hibernate", "host", host.ID, "", string(encoded))
	return details["result"].(string), until
}

// auditLogUnavailable 记下因为拿不到会话记录而跳过，原样返回原因。跳过的会话进退避，一个退避周期最多一条。
func (a *API) auditLogUnavailable(ctx context.Context, host store.Host, paneID, sessionID, reason string) string {
	encoded, _ := json.Marshal(map[string]any{"pane_id": paneID, "session_id": sessionID, "result": "log_unavailable", "error_code": reason})
	a.store.Audit(ctx, host.OwnerID, "agent.hibernate", "host", host.ID, "", string(encoded))
	return reason
}
