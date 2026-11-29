package store

import (
	"context"
	"database/sql"
	"errors"
	"time"
)

// Hibernation states. In every state but failed Claude has left or is leaving
// the pane, so its shell must not receive Claude prompts.
const (
	HibernationHibernating = "hibernating"
	HibernationHibernated  = "hibernated"
	HibernationFailed      = "failed"
	HibernationWaking      = "waking"
	HibernationWakeFailed  = "wake_failed"
)

// AgentHibernation is a Claude session the user asked to exit to free its
// process, keyed by the pane its shell stays in. Only sessions started from
// the Web client are hibernated, so Launcher names the launcher to resume
// with; the alias body is never kept.
type AgentHibernation struct {
	HostID         string
	PaneID         string
	TerminalID     string
	WorkspaceID    string
	TabID          string
	SessionID      string
	CWD            string
	Launcher       string
	AllowBypass    bool
	PermissionMode string // Empty: resume without --permission-mode.
	ShellPrompt    string // Hash of the prompt line the shell drew once Claude left; empty when unknown.
	PaneLabel      string // The name given to the pane, so a resume in a new tab keeps it after the pane has closed.
	Name           string
	Title          string
	AgentStatus    string
	StateChangeSeq int64
	State          string
	ErrorCode      string
	CreatedAt      time.Time
	UpdatedAt      time.Time
}

const hibernationColumns = `host_id,pane_id,terminal_id,workspace_id,tab_id,session_id,cwd,launcher,allow_bypass,permission_mode,shell_prompt,pane_label,name,title,agent_status,state_change_seq,state,error_code,created_at,updated_at`

func scanAgentHibernation(row interface{ Scan(...any) error }) (AgentHibernation, error) {
	var item AgentHibernation
	var created, updated string
	err := row.Scan(&item.HostID, &item.PaneID, &item.TerminalID, &item.WorkspaceID, &item.TabID, &item.SessionID, &item.CWD, &item.Launcher, &item.AllowBypass,
		&item.PermissionMode, &item.ShellPrompt, &item.PaneLabel, &item.Name, &item.Title, &item.AgentStatus, &item.StateChangeSeq, &item.State, &item.ErrorCode, &created, &updated)
	item.CreatedAt, item.UpdatedAt = parseTime(created), parseTime(updated)
	return item, err
}

// AgentHibernations returns the host's hibernation rows keyed by pane ID.
func (s *Store) AgentHibernations(ctx context.Context, hostID string) (map[string]AgentHibernation, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+hibernationColumns+` FROM agent_hibernations WHERE host_id=?`, hostID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := make(map[string]AgentHibernation)
	for rows.Next() {
		item, err := scanAgentHibernation(rows)
		if err != nil {
			return nil, err
		}
		items[item.PaneID] = item
	}
	return items, rows.Err()
}

// AgentHibernation returns the pane's row, or ErrNotFound.
func (s *Store) AgentHibernation(ctx context.Context, hostID, paneID string) (AgentHibernation, error) {
	item, err := scanAgentHibernation(s.db.QueryRowContext(ctx, `SELECT `+hibernationColumns+` FROM agent_hibernations WHERE host_id=? AND pane_id=?`, hostID, paneID))
	if errors.Is(err, sql.ErrNoRows) {
		return AgentHibernation{}, ErrNotFound
	}
	return item, err
}

// PutAgentHibernation inserts or replaces the pane's row; created_at survives a replace.
func (s *Store) PutAgentHibernation(ctx context.Context, item AgentHibernation) error {
	stamp := now()
	_, err := s.db.ExecContext(ctx, `INSERT INTO agent_hibernations(`+hibernationColumns+`) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
ON CONFLICT(host_id,pane_id) DO UPDATE SET terminal_id=excluded.terminal_id,workspace_id=excluded.workspace_id,tab_id=excluded.tab_id,session_id=excluded.session_id,cwd=excluded.cwd,
launcher=excluded.launcher,allow_bypass=excluded.allow_bypass,permission_mode=excluded.permission_mode,shell_prompt=excluded.shell_prompt,pane_label=excluded.pane_label,name=excluded.name,title=excluded.title,
agent_status=excluded.agent_status,state_change_seq=excluded.state_change_seq,state=excluded.state,error_code=excluded.error_code,updated_at=excluded.updated_at`,
		item.HostID, item.PaneID, item.TerminalID, item.WorkspaceID, item.TabID, item.SessionID, item.CWD, item.Launcher, item.AllowBypass,
		item.PermissionMode, item.ShellPrompt, item.PaneLabel, item.Name, item.Title, item.AgentStatus, item.StateChangeSeq, item.State, item.ErrorCode, stamp, stamp)
	return err
}

func (s *Store) DeleteAgentHibernation(ctx context.Context, hostID, paneID string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM agent_hibernations WHERE host_id=? AND pane_id=?`, hostID, paneID)
	return err
}
