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

// 模式行上的后台任务：`· 1 shell`、`· 1 shell, 1 monitor · /tasks to see subagents`。
var backgroundWorkPattern = regexp.MustCompile(`·\s*\d+\s+(?:shells?|monitors?)\b|/tasks\b`)

// 模式行上正在跑的队友：`2 teammates`。`← 2 agents` 和 `← for agents` 只是 Agent 面板的入口，空闲的会话也一直显示，
// 不算（实测 2.1.331：只答过一句、没起任何后台任务的会话，模式行就是 `⏵⏵ bypass permissions on (shift+tab to cycle) · ← 2 agents`）。
// 正在跑的子 Agent 会出现 `/tasks`，由 backgroundWorkPattern 认出。
var backgroundAgentsPattern = regexp.MustCompile(`\b\d+\s+teammates?\b`)

// 工作中的 Claude 在输入框上方画一行动态提示：`✻ Wibbling… (16s · ↓ 1.3k tokens)`，旧版带 `esc to interrupt`。
// 一轮结束后同一处是 `✻ Cooked for 18s · done 3:11`，没有省略号。
var workingPattern = regexp.MustCompile(`^[·✢✳✶✻✽*]\s+\S.*…\s*\(`)

// workingContext 是往输入框上方看几行非空行：动态提示和输入框之间可能隔着 effort 提示或一行 Tip。
const workingContext = 3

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

// HasBackgroundAgents：模式行上有队友或后台 Agent。Claude 退出后它们失去联系。
func HasBackgroundAgents(ansi string) bool {
	line, _ := modeLine(ansi)
	return backgroundAgentsPattern.MatchString(line)
}

// Working：输入框上方有工作中的动态提示或 `esc to interrupt`，Claude 这一轮还没结束。认不出输入框时为 false。
func Working(ansi string) bool {
	plain, _ := splitLines(ansi)
	top, _ := findInputBox(plain)
	for i, seen := top-1, 0; i >= 0 && seen < workingContext; i-- {
		line := strings.TrimSpace(plain[i])
		if line == "" {
			continue
		}
		seen++
		if workingPattern.MatchString(line) || strings.Contains(line, "esc to interrupt") {
			return true
		}
	}
	return false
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

// LastLine 是画面最后一个非空行的纯文本，去掉右侧空白；唤醒前拿它比对 shell 提示符行。
func LastLine(ansi string) string {
	plain, _ := splitLines(ansi)
	if len(plain) == 0 {
		return ""
	}
	return plain[len(plain)-1]
}
