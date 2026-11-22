package screenparse

import (
	"regexp"
	"strings"
)

// Claude 画面最后一行的模式行：`⏵⏵ accept edits on (shift+tab to cycle)`、`⏸ manual mode on · ← for agents`。
// 只有 `? for shortcuts` 时看不出模式。
var permissionModePattern = regexp.MustCompile(`^(?:⏵⏵|⏸)\s+(manual mode|accept edits|plan mode|auto mode|don't ask|bypass permissions) on\b`)

// 模式行文案对应的 `--permission-mode` 取值。
var permissionModes = map[string]string{
	"manual mode":        "manual",
	"accept edits":       "acceptEdits",
	"plan mode":          "plan",
	"auto mode":          "auto",
	"don't ask":          "dontAsk",
	"bypass permissions": "bypassPermissions",
}

// 模式行上的后台任务：`· 1 shell`、`· 1 shell, 1 monitor · /tasks to see subagents`。`← 2 agents` 是 Agent 面板入口，不算。
var backgroundWorkPattern = regexp.MustCompile(`·\s*\d+\s+(?:shells?|monitors?)\b|/tasks\b`)

// modeLine 返回画面最后一行的模式行和对应的模式；不是模式行时都为空。
func modeLine(ansi string) (line, mode string) {
	lines := screenLines(ansi)
	if len(lines.plain) == 0 {
		return "", ""
	}
	last := strings.TrimSpace(lines.plain[len(lines.plain)-1])
	if match := permissionModePattern.FindStringSubmatch(last); match != nil {
		return last, permissionModes[match[1]]
	}
	return "", ""
}

// PermissionMode 从画面最后一行的模式行读出 Claude 当前的权限模式，返回 `--permission-mode` 的取值。
// 会话记录里的模式在 Herdr 恢复会话后会过时，只能读屏。
func PermissionMode(ansi string) (string, bool) {
	_, mode := modeLine(ansi)
	return mode, mode != ""
}

// HasBackgroundWork：模式行上有后台 Shell、监视器或子 Agent。
func HasBackgroundWork(ansi string) bool {
	line, _ := modeLine(ansi)
	return backgroundWorkPattern.MatchString(line)
}

// ExitBlockedByBackgroundWork：`/exit` 后弹出的“Background work is running”确认框。默认选项会结束后台任务，只能按 Esc 取消。
func ExitBlockedByBackgroundWork(ansi string) bool {
	lines := screenLines(ansi)
	footer := lines.footerLine()
	for i := footer - 1; i >= 0 && i >= footer-maxDialogContext; i-- {
		if strings.TrimSpace(lines.plain[i]) == "Background work is running" {
			return true
		}
	}
	return false
}

// Below 是画面上最后一处 marker 所在行以下的部分，画面上没有 marker 时是整个画面。marker 不含空白，
// 可以被软换行拆在相邻几行。
func Below(ansi, marker string) string {
	plain, raw := splitLines(ansi)
	end := strings.LastIndex(strings.Join(plain, ""), marker)
	if end < 0 {
		return ansi
	}
	end += len(marker)
	for row, line := range plain {
		if end <= len(line) {
			return strings.Join(raw[row+1:], "\n")
		}
		end -= len(line)
	}
	return ""
}

// RowsEndingWith 是画面末尾以 line 结尾的最少几行纯文本（含 line 前面的提示符），用 "\n" 连接；画面不以 line 结尾时为空。
// 比较时不看空白：软换行可能拆在空格处，读屏又去掉了行尾空格。
func RowsEndingWith(ansi, line string) string {
	plain, _ := splitLines(ansi)
	want := strings.Join(strings.Fields(line), "")
	joined := ""
	for row := len(plain) - 1; row >= 0 && want != ""; row-- {
		joined = strings.Join(strings.Fields(plain[row]), "") + joined
		if len(joined) >= len(want) {
			if !strings.HasSuffix(joined, want) {
				return ""
			}
			return strings.Join(plain[row:], "\n")
		}
	}
	return ""
}

// LastLine 是画面最后一个非空行的纯文本，去掉右侧空白；唤醒前拿它比对 shell 提示符行。
func LastLine(ansi string) string {
	plain, _ := splitLines(ansi)
	if len(plain) == 0 {
		return ""
	}
	return plain[len(plain)-1]
}
