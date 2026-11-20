package screenparse

import "testing"

// idle-accept-edits、background-shell、exit-background 是 Claude Code 2.1.311 非全屏渲染，
// *-fullscreen 与 idle-dontask-fullscreen 是全屏渲染（CLAUDE_CODE_NO_FLICKER=1）；目录与分支已脱敏。
func TestPermissionModeFixtures(t *testing.T) {
	cases := []struct {
		name string
		mode string
		ok   bool
	}{
		{"idle-accept-edits", "acceptEdits", true},
		{"idle-dontask-fullscreen", "dontAsk", true},
		{"background-shell", "acceptEdits", true},
		{"background-shell-fullscreen", "dontAsk", true},
		{"idle", "bypassPermissions", true},
		{"exit-background", "", false},
		{"exit-background-fullscreen", "", false},
		{"plan-feedback", "", false},
		{"trust", "", false},
	}
	for _, tc := range cases {
		mode, ok := PermissionMode(fixture(t, tc.name))
		if mode != tc.mode || ok != tc.ok {
			t.Errorf("%s: PermissionMode = %q, %v; want %q, %v", tc.name, mode, ok, tc.mode, tc.ok)
		}
	}
}

func TestPermissionModeFooters(t *testing.T) {
	cases := []struct {
		footer string
		mode   string
		ok     bool
	}{
		{"  ⏸ manual mode on · ← for agents", "manual", true},
		{"  ⏸ plan mode on (shift+tab to cycle)", "plan", true},
		{"  ⏵⏵ auto mode on (shift+tab to cycle)", "auto", true},
		{"  ⏵⏵ bypass permissions on (shift+tab to cycle)", "bypassPermissions", true},
		{"  ? for shortcuts", "", false},
		{"  Press Ctrl-C again to exit", "", false},
	}
	for _, tc := range cases {
		mode, ok := PermissionMode(screen("❯ hi", "", rule, "❯ ", rule, tc.footer))
		if mode != tc.mode || ok != tc.ok {
			t.Errorf("%q: PermissionMode = %q, %v; want %q, %v", tc.footer, mode, ok, tc.mode, tc.ok)
		}
	}
}

func TestHasBackgroundWork(t *testing.T) {
	for name, want := range map[string]bool{
		"idle-accept-edits":           false,
		"idle-dontask-fullscreen":     false,
		"idle":                        false, // `← 2 agents` 是 Agent 面板入口，不是后台任务
		"background-shell":            true,
		"background-shell-fullscreen": true,
	} {
		if got := HasBackgroundWork(fixture(t, name)); got != want {
			t.Errorf("%s: HasBackgroundWork = %v, want %v", name, got, want)
		}
	}
	for footer, want := range map[string]bool{
		"  ⏵⏵ accept edits on · 1 shell, 1 monitor · /tasks to see subagents": true,
		"  ⏵⏵ accept edits on · 2 monitors":                                   true,
		"  ⏵⏵ accept edits on · /tasks to see subagents":                      true,
		"  ⏸ manual mode on · ← for agents":                                   false,
	} {
		if got := HasBackgroundWork(screen(rule, "❯ ", rule, footer)); got != want {
			t.Errorf("%q: HasBackgroundWork = %v, want %v", footer, got, want)
		}
	}
}

func TestExitBlockedByBackgroundWork(t *testing.T) {
	for name, want := range map[string]bool{
		"exit-background":            true,
		"exit-background-fullscreen": true,
		"background-shell":           false,
		"trust":                      false,
		"question-multi":             false,
	} {
		ansi := fixture(t, name)
		if got := ExitBlockedByBackgroundWork(ansi); got != want {
			t.Errorf("%s: ExitBlockedByBackgroundWork = %v, want %v", name, got, want)
		}
		if want && !LooksLikeDialog(ansi) {
			t.Errorf("%s: LooksLikeDialog = false", name)
		}
	}
}
