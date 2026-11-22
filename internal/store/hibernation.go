package store

import (
	"context"
	"database/sql"
	"errors"
	"time"
)

// DefaultHibernateIdleMinutes is the idle time before a Claude session may be
// hibernated when the host has no saved setting.
const DefaultHibernateIdleMinutes = 60

// DefaultHibernateCollabHours is how long after its last message to or from
// another Claude session a session is kept awake, so replies still reach it.
const DefaultHibernateCollabHours = 24

// HibernationSettings is the per-host switch for exiting idle Claude sessions
// and resuming them on demand. A host without a row has hibernation off.
type HibernationSettings struct {
	Enabled     bool `json:"enabled"`
	IdleMinutes int  `json:"idle_minutes"`
	CollabHours int  `json:"collab_hours"`
	// AllowUnknownLauncher lets sessions not started from the Web client be
	// hibernated; they are resumed with plain `claude`.
	AllowUnknownLauncher bool      `json:"allow_unknown_launcher"`
	UpdatedAt            time.Time `json:"updated_at"`
}

// Hibernation states. In every state but failed Claude has left or is leaving
// the pane, so its shell must not receive Claude prompts.
const (
	HibernationHibernating = "hibernating"
	HibernationHibernated  = "hibernated"
	HibernationFailed      = "failed"
	HibernationWaking      = "waking"
	HibernationWakeFailed  = "wake_failed"
)

// AgentHibernation is a Claude session that was exited to free its process,
// keyed by the pane its shell stays in. Launcher is empty for sessions not
// started from the Web client; only the launcher name is kept, never the
// alias body.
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
	PrefillPrompt  string // Hash of the prompt rows once the resume command was typed in without Enter; empty when not prefilled.
	PaneLabel      string // The name given to the pane, so a resume in a new tab keeps it after the pane has closed.
	Name           string
	Title          string
	AgentStatus    string
	StateChangeSeq int64
	ClaudePID      int // Claude's pid before it exited, so its old uds address still names the session; 0 when unknown.
	State          string
	ErrorCode      string
	CreatedAt      time.Time
	UpdatedAt      time.Time
}

// HibernationHost is a host the hibernation loop visits: hibernation is on, or
// it still has hibernated sessions to keep in sync.
type HibernationHost struct {
	Host     Host
	Settings HibernationSettings
}

func defaultHibernationSettings() HibernationSettings {
	return HibernationSettings{IdleMinutes: DefaultHibernateIdleMinutes, CollabHours: DefaultHibernateCollabHours}
}

// HibernationSettings returns the host's settings; the host must belong to the owner.
func (s *Store) HibernationSettings(ctx context.Context, ownerID, hostID string) (HibernationSettings, error) {
	settings := defaultHibernationSettings()
	var enabled, allowUnknown sql.NullBool
	var minutes, hours sql.NullInt64
	var updated sql.NullString
	err := s.db.QueryRowContext(ctx, `SELECT b.enabled,b.idle_minutes,b.collab_hours,b.allow_unknown_launcher,b.updated_at FROM hosts
LEFT JOIN host_hibernation b ON b.host_id=hosts.id WHERE hosts.id=? AND hosts.owner_id=? AND `+allowedHost, hostID, ownerID).
		Scan(&enabled, &minutes, &hours, &allowUnknown, &updated)
	if errors.Is(err, sql.ErrNoRows) {
		return HibernationSettings{}, ErrNotFound
	}
	if err != nil {
		return HibernationSettings{}, err
	}
	if minutes.Valid {
		settings = HibernationSettings{Enabled: enabled.Bool, IdleMinutes: int(minutes.Int64), CollabHours: int(hours.Int64), AllowUnknownLauncher: allowUnknown.Bool, UpdatedAt: parseTime(updated.String)}
	}
	return settings, nil
}

// SetHibernationSettings saves the host's settings; the host must belong to the owner.
func (s *Store) SetHibernationSettings(ctx context.Context, ownerID, hostID string, settings HibernationSettings) (HibernationSettings, error) {
	if settings.IdleMinutes < 1 || settings.CollabHours < 1 {
		return HibernationSettings{}, errors.New("idle minutes and collaboration hours must be positive")
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return HibernationSettings{}, err
	}
	defer tx.Rollback()
	var found int
	if err := tx.QueryRowContext(ctx, `SELECT 1 FROM hosts WHERE id=? AND owner_id=? AND `+allowedHost, hostID, ownerID).Scan(&found); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return HibernationSettings{}, ErrNotFound
		}
		return HibernationSettings{}, err
	}
	stamp := now()
	if _, err := tx.ExecContext(ctx, `INSERT INTO host_hibernation(host_id,enabled,idle_minutes,collab_hours,allow_unknown_launcher,updated_at) VALUES(?,?,?,?,?,?)
ON CONFLICT(host_id) DO UPDATE SET enabled=excluded.enabled,idle_minutes=excluded.idle_minutes,collab_hours=excluded.collab_hours,allow_unknown_launcher=excluded.allow_unknown_launcher,updated_at=excluded.updated_at`,
		hostID, settings.Enabled, settings.IdleMinutes, settings.CollabHours, settings.AllowUnknownLauncher, stamp); err != nil {
		return HibernationSettings{}, err
	}
	if err := tx.Commit(); err != nil {
		return HibernationSettings{}, err
	}
	settings.UpdatedAt = parseTime(stamp)
	return settings, nil
}

// HibernationHosts lists the hosts the hibernation loop must visit.
func (s *Store) HibernationHosts(ctx context.Context) ([]HibernationHost, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT h.id,h.owner_id FROM hosts h WHERE EXISTS (SELECT 1 FROM host_hibernation b WHERE b.host_id=h.id AND b.enabled=1)
OR EXISTS (SELECT 1 FROM agent_hibernations a WHERE a.host_id=h.id) ORDER BY h.created_at`)
	if err != nil {
		return nil, err
	}
	type owned struct{ id, owner string }
	var ids []owned
	for rows.Next() {
		var item owned
		if err := rows.Scan(&item.id, &item.owner); err != nil {
			rows.Close()
			return nil, err
		}
		ids = append(ids, item)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	hosts := make([]HibernationHost, 0, len(ids))
	for _, item := range ids {
		host, err := s.HostByID(ctx, item.owner, item.id)
		if errors.Is(err, ErrNotFound) {
			continue
		}
		if err != nil {
			return nil, err
		}
		settings, err := s.HibernationSettings(ctx, item.owner, item.id)
		if err != nil {
			return nil, err
		}
		hosts = append(hosts, HibernationHost{Host: host, Settings: settings})
	}
	return hosts, nil
}

const hibernationColumns = `host_id,pane_id,terminal_id,workspace_id,tab_id,session_id,cwd,launcher,allow_bypass,permission_mode,shell_prompt,prefill_prompt,pane_label,name,title,agent_status,state_change_seq,claude_pid,state,error_code,created_at,updated_at`

func scanAgentHibernation(row interface{ Scan(...any) error }) (AgentHibernation, error) {
	var item AgentHibernation
	var created, updated string
	err := row.Scan(&item.HostID, &item.PaneID, &item.TerminalID, &item.WorkspaceID, &item.TabID, &item.SessionID, &item.CWD, &item.Launcher, &item.AllowBypass,
		&item.PermissionMode, &item.ShellPrompt, &item.PrefillPrompt, &item.PaneLabel, &item.Name, &item.Title, &item.AgentStatus, &item.StateChangeSeq, &item.ClaudePID, &item.State, &item.ErrorCode, &created, &updated)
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
	_, err := s.db.ExecContext(ctx, `INSERT INTO agent_hibernations(`+hibernationColumns+`) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
ON CONFLICT(host_id,pane_id) DO UPDATE SET terminal_id=excluded.terminal_id,workspace_id=excluded.workspace_id,tab_id=excluded.tab_id,session_id=excluded.session_id,cwd=excluded.cwd,
launcher=excluded.launcher,allow_bypass=excluded.allow_bypass,permission_mode=excluded.permission_mode,shell_prompt=excluded.shell_prompt,prefill_prompt=excluded.prefill_prompt,pane_label=excluded.pane_label,name=excluded.name,title=excluded.title,
agent_status=excluded.agent_status,state_change_seq=excluded.state_change_seq,claude_pid=excluded.claude_pid,state=excluded.state,error_code=excluded.error_code,updated_at=excluded.updated_at`,
		item.HostID, item.PaneID, item.TerminalID, item.WorkspaceID, item.TabID, item.SessionID, item.CWD, item.Launcher, item.AllowBypass,
		item.PermissionMode, item.ShellPrompt, item.PrefillPrompt, item.PaneLabel, item.Name, item.Title, item.AgentStatus, item.StateChangeSeq, item.ClaudePID, item.State, item.ErrorCode, stamp, stamp)
	return err
}

func (s *Store) DeleteAgentHibernation(ctx context.Context, hostID, paneID string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM agent_hibernations WHERE host_id=? AND pane_id=?`, hostID, paneID)
	return err
}

// SetKeepAwake marks a pane as never to be hibernated, or clears the mark;
// the host must belong to the owner.
func (s *Store) SetKeepAwake(ctx context.Context, ownerID, hostID, paneID string, on bool) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var found int
	if err := tx.QueryRowContext(ctx, `SELECT 1 FROM hosts WHERE id=? AND owner_id=? AND `+allowedHost, hostID, ownerID).Scan(&found); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		return err
	}
	if on {
		_, err = tx.ExecContext(ctx, `INSERT OR IGNORE INTO agent_keep_awake(host_id,pane_id,created_at) VALUES(?,?,?)`, hostID, paneID, now())
	} else {
		_, err = tx.ExecContext(ctx, `DELETE FROM agent_keep_awake WHERE host_id=? AND pane_id=?`, hostID, paneID)
	}
	if err != nil {
		return err
	}
	return tx.Commit()
}

// KeepAwakePanes returns the host's panes marked to stay awake.
func (s *Store) KeepAwakePanes(ctx context.Context, hostID string) (map[string]bool, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT pane_id FROM agent_keep_awake WHERE host_id=?`, hostID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	panes := make(map[string]bool)
	for rows.Next() {
		var paneID string
		if err := rows.Scan(&paneID); err != nil {
			return nil, err
		}
		panes[paneID] = true
	}
	return panes, rows.Err()
}

// PruneKeepAwake drops marks of panes that no longer exist on the host.
func (s *Store) PruneKeepAwake(ctx context.Context, hostID string, live map[string]bool) error {
	marked, err := s.KeepAwakePanes(ctx, hostID)
	if err != nil {
		return err
	}
	for paneID := range marked {
		if live[paneID] {
			continue
		}
		if _, err := s.db.ExecContext(ctx, `DELETE FROM agent_keep_awake WHERE host_id=? AND pane_id=?`, hostID, paneID); err != nil {
			return err
		}
	}
	return nil
}
