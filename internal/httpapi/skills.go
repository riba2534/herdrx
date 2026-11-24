package httpapi

import (
	"context"
	"net/http"
	"net/url"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/riba2534/herdrx/internal/agentlog"
	"github.com/riba2534/herdrx/internal/herdr"
)

// skillsResponse 同 transcriptResponse：读不了也回 200 带 reason，HTTP 错误码只留给主机、pane 这类失败。
type skillsResponse struct {
	Reason string                 `json:"reason,omitempty"`
	Skills []agentlog.ClaudeSkill `json:"skills"`
	Stale  bool                   `json:"stale,omitempty"`
}

// paneSkills 列出 Claude pane 当前可调用的 skill，供对话视图的输入框补全。session 是对话视图已经拿着的
// 会话令牌；agent 和 cwd 照 readTranscript 由服务端自己取。
func (a *API) paneSkills(writer http.ResponseWriter, request *http.Request) {
	host, err := a.ownedHost(request)
	if err != nil {
		writeError(writer, http.StatusNotFound, "host_not_found", "host not found")
		return
	}
	paneID := chi.URLParam(request, "paneID")
	if request.URL.RawPath != "" {
		paneID, err = url.PathUnescape(paneID)
	}
	if err != nil || !safePaneID.MatchString(paneID) {
		writeError(writer, http.StatusBadRequest, "invalid_pane_id", "invalid pane id")
		return
	}
	session := request.URL.Query().Get("session")
	if session != "" && (len(session) > transcriptTokenMaxBytes || !transcriptToken.MatchString(session)) {
		writeError(writer, http.StatusBadRequest, "invalid_session", "invalid session cursor")
		return
	}

	ctx, cancel := context.WithTimeout(request.Context(), transcriptRequestTimeout)
	defer cancel()

	endpoint, err := a.hosts.Open(ctx, host)
	if err != nil {
		writeHostConnectionError(writer, err)
		return
	}
	defer endpoint.Close()

	snapshot, reused, err := a.transcriptSnapshots.get(ctx, host.ID, true, endpoint)
	if err != nil {
		writeError(writer, http.StatusBadGateway, "skills_unavailable", err.Error())
		return
	}
	snapshot, _ = a.overlayHibernations(ctx, host.ID, snapshot)
	pane := findPane(snapshot.Panes, paneID)
	// 同 readTranscript：缓存可能早于休眠记录被删（刚唤醒），pane 还是 shell，现取一次。
	if pane != nil && reused && pane.Agent != agentlog.AgentClaude {
		snapshot, _, err = a.transcriptSnapshots.get(ctx, host.ID, false, endpoint)
		if err != nil {
			writeError(writer, http.StatusBadGateway, "skills_unavailable", err.Error())
			return
		}
		snapshot, _ = a.overlayHibernations(ctx, host.ID, snapshot)
		pane = findPane(snapshot.Panes, paneID)
	}
	if pane == nil {
		writeError(writer, http.StatusNotFound, "pane_not_found", "pane not found")
		return
	}

	result := herdr.ClaudeSkillsResult{Reason: herdr.ChatReasonUnsupportedTransport}
	if reader, ok := herdr.AsClaudeSkillsEndpoint(endpoint); ok {
		cwd := strings.TrimSpace(pane.ForegroundCWD)
		if cwd == "" {
			cwd = strings.TrimSpace(pane.CWD)
		}
		value, callErr := reader.ClaudeSkills(ctx, herdr.TranscriptScope{PaneID: paneID, Agent: pane.Agent, CWD: cwd}, session)
		if callErr != nil {
			writeError(writer, http.StatusBadGateway, "skills_unavailable", callErr.Error())
			return
		}
		result = value
	}
	// 令牌打开会话时已记过 transcript.opened；这里只记越界拒绝。
	if result.Reason == herdr.ChatReasonReadDenied {
		a.audit(request, "skills.denied", "host", host.ID, map[string]any{"pane_id": paneID})
	}

	skills := result.Skills
	if skills == nil {
		skills = []agentlog.ClaudeSkill{}
	}
	writer.Header().Set("Cache-Control", "no-store")
	writeJSON(writer, http.StatusOK, skillsResponse{Reason: result.Reason, Skills: skills, Stale: result.Stale})
}
