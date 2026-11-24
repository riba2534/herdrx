package httpapi

import (
	"cmp"
	"context"
	"net/http"
	"net/url"
	"path"
	"strings"

	"github.com/go-chi/chi/v5"
	"github.com/riba2534/herdrx/internal/agentlog"
	"github.com/riba2534/herdrx/internal/dirlist"
	"github.com/riba2534/herdrx/internal/herdr"
)

// skillsResponse 同 transcriptResponse：读不了也回 200 带 reason，HTTP 错误码只留给主机、pane 这类失败。
type skillsResponse struct {
	Reason string      `json:"reason,omitempty"`
	Skills []paneSkill `json:"skills"`
	Stale  bool        `json:"stale,omitempty"`
	// Manual：skills 目录没列成的原因，取值同 dirlist.Reason*；这时要手动调用的 skill 可能没补全。
	Manual string `json:"manual,omitempty"`
}

type paneSkill struct {
	agentlog.ClaudeSkill
	Manual bool `json:"manual,omitempty"` // 清单里没有、按 skills 目录补上的，只能手动调用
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

	cwd := strings.TrimSpace(pane.ForegroundCWD)
	if cwd == "" {
		cwd = strings.TrimSpace(pane.CWD)
	}
	result := herdr.ClaudeSkillsResult{Reason: herdr.ChatReasonUnsupportedTransport}
	if reader, ok := herdr.AsClaudeSkillsEndpoint(endpoint); ok {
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

	skills := make([]paneSkill, 0, len(result.Skills))
	for _, skill := range result.Skills {
		skills = append(skills, paneSkill{ClaudeSkill: skill})
	}
	var manual string
	// 清单还没写出来时不补：只列手动调用的几项，会盖住「发出第一条消息后才能列出」的提示。
	if result.Reason == "" && len(skills) > 0 {
		var names []string
		names, manual = manualSkills(ctx, endpoint, cwd, result.Skills)
		for _, name := range names {
			skills = append(skills, paneSkill{ClaudeSkill: agentlog.ClaudeSkill{Name: name}, Manual: true})
		}
	}
	writer.Header().Set("Cache-Control", "no-store")
	writeJSON(writer, http.StatusOK, skillsResponse{Reason: result.Reason, Skills: skills, Stale: result.Stale, Manual: manual})
}

// manualSkills 列出 skills 目录里有、清单里没有的名字。disable-model-invocation 的 skill 不进会话记录的清单，
// 只能这样补；走新建会话选目录的同一个远程命令，只有目录名离开主机。reason 不为空表示有目录没列成。
func manualSkills(ctx context.Context, endpoint herdr.Endpoint, cwd string, listed []agentlog.ClaudeSkill) (names []string, reason string) {
	lister, ok := endpoint.(herdr.DirectoryEndpoint)
	if !ok {
		return nil, dirlist.ReasonUnsupportedAgent
	}
	seen := make(map[string]bool, len(listed))
	for _, skill := range listed {
		seen[skill.Name] = true
	}
	dirs := []string{"~/.claude/skills"}
	if strings.HasPrefix(cwd, "/") {
		dirs = append(dirs, path.Join(cwd, ".claude", "skills"))
	}
	for _, dir := range dirs {
		listing, err := lister.Directories(ctx, dirlist.Request{Path: dir})
		if err != nil {
			listing = dirlist.Unsupported(dirlist.ReasonReadFailed)
		}
		// 目录不存在是常态（项目没有自己的 skill），只有命令本身没跑成才算没列成。
		if !listing.Supported {
			reason = cmp.Or(reason, listing.Reason)
			continue
		}
		for _, entry := range listing.Entries {
			if !seen[entry.Name] {
				seen[entry.Name] = true
				names = append(names, entry.Name)
			}
		}
	}
	return names, reason
}
