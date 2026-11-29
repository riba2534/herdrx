package store

import (
	"context"
	"database/sql"
	"errors"
	"time"
)

// AgentLaunch records a Claude session started from the Web client, so a
// session the user hibernated can be resumed through the same launcher. Only
// the launcher name and the permission switches are kept; the alias body
// never leaves the remote host.
type AgentLaunch struct {
	HostID     string
	SessionID  string
	PaneID     string
	TerminalID string
	Launcher   string
	// Bypass: started with --dangerously-skip-permissions.
	Bypass bool
	// AllowBypass: started with --allow-dangerously-skip-permissions, so the
	// session may switch to bypass mode later.
	AllowBypass bool
	CreatedAt   time.Time
}

func (s *Store) RecordAgentLaunch(ctx context.Context, launch AgentLaunch) error {
	_, err := s.db.ExecContext(ctx, `INSERT INTO agent_launches(host_id,session_id,pane_id,terminal_id,launcher,bypass,allow_bypass,created_at) VALUES(?,?,?,?,?,?,?,?)
ON CONFLICT(host_id,session_id) DO UPDATE SET pane_id=excluded.pane_id,terminal_id=excluded.terminal_id,launcher=excluded.launcher,bypass=excluded.bypass,allow_bypass=excluded.allow_bypass,created_at=excluded.created_at`,
		launch.HostID, launch.SessionID, launch.PaneID, launch.TerminalID, launch.Launcher, launch.Bypass, launch.AllowBypass, now())
	return err
}

func (s *Store) AgentLaunch(ctx context.Context, hostID, sessionID string) (AgentLaunch, error) {
	launch := AgentLaunch{HostID: hostID, SessionID: sessionID}
	var created string
	err := s.db.QueryRowContext(ctx, `SELECT pane_id,terminal_id,launcher,bypass,allow_bypass,created_at FROM agent_launches WHERE host_id=? AND session_id=?`, hostID, sessionID).
		Scan(&launch.PaneID, &launch.TerminalID, &launch.Launcher, &launch.Bypass, &launch.AllowBypass, &created)
	if errors.Is(err, sql.ErrNoRows) {
		return AgentLaunch{}, ErrNotFound
	}
	if err != nil {
		return AgentLaunch{}, err
	}
	launch.CreatedAt = parseTime(created)
	return launch, nil
}
