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

// 预填的恢复命令可能被软换行拆成几行，拆在空格处时行尾空格读屏已去掉。
func TestRowsEndingWith(t *testing.T) {
	const line = "xcc --permission-mode auto --resume 8a14cc69-d64c-4822-9926-a6bb9444d517"
	prompt := "\x1b[1m\x1b[38;5;2m➜  \x1b[0m\x1b[1m\x1b[38;5;6mproj\x1b[0m "
	for name, test := range map[string][2]string{
		"one row":            {screen("● Done.", prompt+line), "➜  proj " + line},
		"wrapped at a space": {screen("● Done.", prompt+"xcc --permission-mode auto ", "--resume 8a14cc69-d64c-4822-9926-a6bb9444d517"), "➜  proj xcc --permission-mode auto\n--resume 8a14cc69-d64c-4822-9926-a6bb9444d517"},
		"wrapped in a word":  {screen("● Done.", prompt+"xcc --permission-mode auto --resume 8a14cc69-d64c", "-4822-9926-a6bb9444d517"), "➜  proj xcc --permission-mode auto --resume 8a14cc69-d64c\n-4822-9926-a6bb9444d517"},
		"suggestion after":   {screen(prompt + line + "x"), ""},
		"empty prompt":       {screen(prompt+line, prompt), ""},
		"part of it":         {screen(prompt + line[:20]), ""},
		"blank":              {"\n  \n", ""},
	} {
		if got := RowsEndingWith(test[0], line); got != test[1] {
			t.Errorf("%s: RowsEndingWith = %q, want %q", name, got, test[1])
		}
	}
}
