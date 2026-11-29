package screenparse

import "testing"

// idle-accept-edits、background-shell、exit-background、exit-inline 是 Claude Code 2.1.311 非全屏渲染，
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
		"idle":                        false, // `← 2 agents` 只是 Agent 面板入口，见 HasBackgroundAgents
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

func TestHasBackgroundAgents(t *testing.T) {
	// `← N agents` 是 Agent 面板的入口，空闲会话也一直显示（idle、working-6 都是一轮结束后的画面）。
	for name, want := range map[string]bool{
		"idle":              false,
		"working-6":         false,
		"idle-accept-edits": false,
		"background-shell":  false,
	} {
		if got := HasBackgroundAgents(fixture(t, name)); got != want {
			t.Errorf("%s: HasBackgroundAgents = %v, want %v", name, got, want)
		}
	}
	for footer, want := range map[string]bool{
		"  ⏵⏵ accept edits on · ← 1 agent":                             false,
		"  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 2 agents": false,
		"  ⏵⏵ accept edits on · 2 teammates":                           true,
		"  ⏸ manual mode on · ← for agents":                            false,
		"  ⏵⏵ accept edits on (shift+tab to cycle)":                    false,
		"  ⏵⏵ accept edits on · /tasks to see subagents":               false,
	} {
		if got := HasBackgroundAgents(screen(rule, "❯ ", rule, footer)); got != want {
			t.Errorf("%q: HasBackgroundAgents = %v, want %v", footer, got, want)
		}
	}
}

// working-1…4 是同一轮工作中的几帧，working-5、working-6 和 idle 是这一轮结束后的画面。
func TestWorking(t *testing.T) {
	for name, want := range map[string]bool{
		"working-1":                   true,
		"working-2":                   true,
		"working-3":                   true,
		"working-4":                   true,
		"background-shell-fullscreen": true,
		"working-5":                   false,
		"working-6":                   false,
		"idle":                        false,
		"idle-accept-edits":           false,
		"background-shell":            false,
	} {
		if got := Working(fixture(t, name)); got != want {
			t.Errorf("%s: Working = %v, want %v", name, got, want)
		}
	}
	for name, test := range map[string]struct {
		screen string
		want   bool
	}{
		"older spinner":         {screen("✶ Pondering… (12s · ↑ 340 tokens · esc to interrupt)", rule, "❯ ", rule), true},
		"tip under the spinner": {screen("✻ Thinking… (5s)", "  ⎿  Tip: Use /memory to edit", "", rule, "❯ ", rule), true},
		"interrupt hint":        {screen("  esc to interrupt", rule, "❯ ", rule), true},
		"far above the box":     {screen("✻ Thinking… (5s)", "● one", "● two", "● three", rule, "❯ ", rule), false},
		"transcript with dots":  {screen("● Reading files… done", rule, "❯ ", rule), false},
		"no input box":          {screen("✻ Thinking… (5s)"), false},
	} {
		if got := Working(test.screen); got != test.want {
			t.Errorf("%s: Working = %v, want %v", name, got, test.want)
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

func TestLastLine(t *testing.T) {
	// Claude 退出后的 oh-my-zsh 提示符，取自 2.1.311 的真实画面，目录与分支已脱敏。
	prompt := "\x1b[1m\x1b[38;5;2m➜  \x1b[0m\x1b[1m\x1b[38;5;6mproj\x1b[0m \x1b[0m\x1b[1m\x1b[38;5;4mgit:(\x1b[0m\x1b[1m\x1b[38;5;1mmain\x1b[0m\x1b[1m\x1b[38;5;4m)\x1b[0m "
	for name, test := range map[string][2]string{
		"prompt after exit": {"Resume this session with:\r\nclaude --resume 4720c859-4662-4415-ad2d-8cb5e4ff2ecc\r\n" + prompt + "\n\n\n", "➜  proj git:(main)"},
		"typed after it":    {prompt + "ls -l  \n", "➜  proj git:(main) ls -l"},
		"blank":             {"\n  \n", ""},
	} {
		if got := LastLine(test[0]); got != test[1] {
			t.Errorf("%s: LastLine = %q, want %q", name, got, test[1])
		}
	}
}

// Claude 非全屏退出后旧输入框留在提示符上方，恢复命令那一行以上不能当成新起的 Claude 画的。
func TestBelow(t *testing.T) {
	const session = "8a14cc69-d64c-4822-9926-a6bb9444d517"
	typed := fixture(t, "exit-inline") + "claude --resume " + session + "\n"
	if !HasInputBox(typed) {
		t.Fatal("exit-inline: the old input box is no longer seen; this test checks nothing")
	}
	if got := Below(typed, session); got != "" {
		t.Errorf("typed: Below = %q, want nothing", got)
	}
	ready := fixture(t, "idle-accept-edits")
	if got := Below(typed+ready, session); !HasInputBox(got) {
		t.Errorf("drawn: Below = %q, want Claude's input box", got)
	}
	if got := Below(ready, session); got != ready {
		t.Errorf("scrolled away: Below = %q, want the whole screen", got)
	}
	wrapped := screen("❯ /exit", rule, "$ claude --resume "+session[:10], session[10:], "Resuming…")
	if got := Below(wrapped, session); got != "Resuming…" {
		t.Errorf("wrapped: Below = %q", got)
	}
}
