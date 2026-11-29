// Package screenparse 从 Herdr pane.read 的 ANSI 画面里认出 Agent 的选择对话框与
// Claude 输入框里的未发送草稿。
//
// 这里只做纯解析：输入是一屏文本，输出是认出的结构或“认不出”。规则保守——只认
// 画面最底部带按键提示页脚、选项紧贴页脚的选择框；认不出就返回 nil / 无草稿，
// 由调用方回到终端操作，不猜。
package screenparse

import (
	"crypto/sha256"
	"encoding/hex"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/width"
)

// Option 是对话框里的一个选项。Index 对编号对话框是它的编号，否则是从 1 起的位置。
// Description 是选项下方缩进的说明行，多行用换行连接。
type Option struct {
	Index       int    `json:"index"`
	Label       string `json:"label"`
	Selected    bool   `json:"selected"`
	Description string `json:"description,omitempty"`
}

// 认出的 Claude 对话框种类（Dialog.Kind），其余对话框不填。
const (
	// KindQuestion 是 AskUserQuestion 的一题。
	KindQuestion = "question"
	// KindReview 是多题提问最后的确认页（Review your answers / Submit answers）。
	KindReview = "review"
	// KindPlan 是 ExitPlanMode 的计划批准。
	KindPlan = "plan"
	// KindTrust 是首次进入目录时的信任确认。
	KindTrust = "trust"
)

// Dialog 是画面底部正在等待选择的对话框。Fingerprint 只覆盖问题与选项文字，
// 不含光标位置：方向键移动光标不改变用户看到的那个问题。
type Dialog struct {
	Title       string   `json:"title,omitempty"`
	Lines       []string `json:"lines"`
	Options     []Option `json:"options"`
	Numbered    bool     `json:"numbered"`
	Fingerprint string   `json:"fingerprint"`
	Kind        string   `json:"kind,omitempty"`
	// Header：提问框标签行里高亮的那一项（这一题的 header），只有带 ANSI 的画面认得出，不进指纹。
	Header string `json:"header,omitempty"`
	// Multiple：多选题（选项带勾选框）。只有 Claude 多选题（Action 不为空）出卡片，其余的用户回终端操作。
	Multiple bool `json:"multiple,omitempty"`
	// Claude 多选题（见 parseMultiQuestion）的勾选状态、自由项里打的字和自由项下方的动作行，都不进指纹。
	// 勾着但没打字的自由项不进答案，不算勾上。
	Checked   []int   `json:"checked,omitempty"`
	FreeInput string  `json:"free_text,omitempty"`
	Action    *Action `json:"action,omitempty"`
	// freeColumn 是多选题自由项的字从第几列开始（编号、勾选框之后），width 是画面宽度；见 FreeTextRoom。
	freeColumn, width int
	// FreeText：光标停在“Type something”之类的自由输入项上（含已经打了字、文字原地替换了
	// 标签的那一项），键入的文字进入对话框自己的输入框。
	FreeText bool `json:"-"`
	// Preview：带预览的提问框，数字键只移动光标，回车才选中。
	Preview bool `json:"-"`
	// CursorUnsure：带预览的提问框里最后一项和“Chat about this”同时带 ❯（光标移到 Chat 上时最后一项的
	// ❯ 还留着）。Selected 按光标在 Chat 上算，但单看这一屏分不清，作答前要先移一格核对。
	CursorUnsure bool `json:"-"`
	// 提问框里自由填写项和“Chat about this”的编号，与光标位置无关；没有时为 0。单选题的自由填写项要求
	// 标签还是“Type something.”之类的占位文字，打了字、标签被换掉后为 0。
	FreeIndex int `json:"free_index,omitempty"`
	ChatIndex int `json:"chat_index,omitempty"`
}

// Action 是多选题自由项下方不编号的一行：最后一题是“Submit”，其他题是“Next”。
type Action struct {
	Label    string `json:"label"`
	Selected bool   `json:"selected"`
}

// Selected 返回当前光标所在的选项位置（Options 下标），没有时为 -1。
func (d *Dialog) Selected() int {
	for i, option := range d.Options {
		if option.Selected {
			return i
		}
	}
	return -1
}

// FreeTextRoom 是 Claude 多选题的自由项里还能打多少列字（中日韩全角字、emoji 占两列）：打的字原地
// 替换占位文字，放不下时 Ink 把它折到下一行，自由项下面多出一行像是说明，读屏就认不出这一页了。
// 末尾留一列给输入光标，再留一列余量。不是 Claude 多选题时为 0。
func (d *Dialog) FreeTextRoom() int {
	if d.freeColumn == 0 {
		return 0
	}
	return max(0, d.width-d.freeColumn-2)
}

// FreeTextFits：text 打进自由项后还在一行里。
func (d *Dialog) FreeTextFits(text string) bool {
	return cells(text) <= d.FreeTextRoom()
}

// Find 按 Index 找选项位置，没有时为 -1。
func (d *Dialog) Find(index int) int {
	for i, option := range d.Options {
		if option.Index == index {
			return i
		}
	}
	return -1
}

// escapePattern 匹配一个终端转义：CSI（分组 1 是参数、2 是终止字节，SGR 的终止字节是 m）、
// OSC，以及其他两字节转义（ESC 7、ESC = 等）。
var escapePattern = regexp.MustCompile(`\x1b(?:\[([0-?]*)[ -/]*([@-~])|\][^\x07\x1b]*(?:\x07|\x1b\\)|[ -/]*[0-~])`)

// Plain 去掉 ANSI 转义、回车与不换行空格。
func Plain(text string) string {
	text = escapePattern.ReplaceAllString(text, "")
	text = strings.ReplaceAll(text, "\r", "")
	return strings.ReplaceAll(text, "\u00a0", " ")
}

// splitLines 把画面切成去掉右侧空白的纯文本行，并去掉末尾空行。
func splitLines(ansi string) (plain []string, raw []string) {
	raw = strings.Split(strings.ReplaceAll(ansi, "\r", ""), "\n")
	plain = make([]string, len(raw))
	for i, line := range raw {
		plain[i] = strings.TrimRight(Plain(line), " \t")
	}
	end := len(plain)
	for end > 0 && strings.TrimSpace(plain[end-1]) == "" {
		end--
	}
	return plain[:end], raw[:end]
}

// isRule：一整行横线（Claude 输入框上下沿、对话框顶边）。
func isRule(line string) bool {
	trimmed := strings.TrimSpace(line)
	if utf8.RuneCountInString(trimmed) < 8 {
		return false
	}
	return strings.Trim(trimmed, "─━═") == "" || labeledRule.MatchString(trimmed)
}

// 带标签的横线：`──── session-name ─`。
var labeledRule = regexp.MustCompile(`^─{2,}\s.*\s─+$`)

// isSessionRule：带会话名的横线。
func isSessionRule(line string) bool {
	return isRule(line) && labeledRule.MatchString(strings.TrimSpace(line))
}

// isBoxEdge：对话框边框的顶/底边 `╭───╮`、`╰───╯`。
// 也认 Claude 新版选择器顶上的 `▔▔▔▔`（可能带一段提示文字）。
func isBoxEdge(line string) bool {
	trimmed := strings.TrimSpace(line)
	if strings.HasPrefix(trimmed, "▔▔▔▔") || strings.HasPrefix(trimmed, "▁▁▁▁") {
		return true
	}
	return (strings.HasPrefix(trimmed, "╭") || strings.HasPrefix(trimmed, "╰")) && strings.Trim(trimmed, "╭╮╰╯─ ") == ""
}

// unbox 去掉对话框左右边框 `│ … │`，保留内部缩进。
func unbox(line string) string {
	trimmed := strings.TrimLeft(line, " ")
	if !strings.HasPrefix(trimmed, "│") {
		return line
	}
	inner := strings.TrimPrefix(trimmed, "│")
	inner = strings.TrimRight(inner, " ")
	inner = strings.TrimSuffix(inner, "│")
	return strings.TrimRight(inner, " ")
}

var (
	// 编号选项：`  2. No`；光标所在的一行带 `❯`（Claude）或 `›`（Codex），由分组 2 标出。
	numberedRow = regexp.MustCompile(`^(\s*)([❯›]\s*)?(\d{1,2})\.\s+(\S.*)$`)
	// 不编号列表的光标行：`❯ No, exit`。
	plainCursor = regexp.MustCompile(`^(\s*)❯\s+(\S.*)$`)
	// 选择器把名称和说明排成两列，中间是一串空格。
	columnGap = regexp.MustCompile(`\s{2,}`)
	// 按键提示页脚：`Enter to confirm · Esc to cancel`、`Press enter to confirm or esc to cancel`、
	// `↑/↓ to navigate`。不含 Claude 工作中的 `esc to interrupt`：那不是对话框。
	footerPattern = regexp.MustCompile(`(?i)\b(?:enter to (?:confirm|select|submit|continue)|esc to (?:cancel|go back|exit|close))\b|↑/?↓ to (?:navigate|select|move)`)
	// Claude 计划批准框的页脚没有 Esc 提示，只有编辑器快捷键和计划文件路径：
	// `ctrl+g to edit in Vim · ~/.claude/plans/<名>.md`。
	planFooter = regexp.MustCompile(`(?i)^\s*ctrl\+g to edit in .+ · \S+/plans/[^/\s]+\.md$`)
	// 多选题的勾选框：`[ ] Red`、`[x] Blue`、`☐ Green`。
	checkboxPattern = regexp.MustCompile(`^(?:\[[ xX✓✔]\]|[☐☑☒◻◼])\s`)
	// 自由输入类选项（按 Claude 提问框的实际文案列白名单，整行精确匹配）：选中后键入的文字进入
	// 对话框自己的输入框。不能前缀匹配，否则“Other projects”之类的普通选项也会放行。
	freeTextPattern = regexp.MustCompile(`(?i)^(?:type something|type something else|other)\s*(?:\.|…|\.\.\.)?$`)
)

// 对话框往上最多看这么多行找选项与说明文字。
const (
	maxDialogContext = 20
	maxScanLines     = 40
)

// ParseDialog 认出画面底部的对话框，认不出返回 nil。
//
// 只认确定的形态，选项必须在画面底部：
//   - 最后几行里有按键提示页脚（Claude 的选择框、Codex 的审批框；页脚下方可以还有一两行状态，
//     如 `⏵⏵ accept edits on`），选项紧贴在页脚上方，中间只有空行；
//   - 或者没有页脚，带光标的编号选项在画面最底部（下方至多两行状态），且上方有对话框顶边
//     （横线、边框、▔▔▔▔），如 Claude 的权限确认、Rewind、多题提问的确认页。
//
// Claude 计划批准框的页脚是 `ctrl+g to edit in … · …/plans/<名>.md`；全屏渲染画在画面最底下的
// 会话名横线不算对话框的一部分。Claude 带预览的提问框最底下是不编号的“Chat about this”，
// 选项右边的预览框与备注提示不算选项（见 parsePreview）。Claude 多选题在自由项下方多一行不编号的
// “Submit”或“Next”（见 parseMultiQuestion）。
//
// 选项或页脚下方出现横线或提示符（输入框、Shell、Codex 的输入行）时不算：输入框里的草稿、
// Codex 历史里回显的 `› 1. …`、Shell 输出都不会被当成对话框。认不出时调用方用 LooksLikeDialog
// 兜底，宁可不发送。
func ParseDialog(ansi string) *Dialog {
	lines := screenLines(ansi)
	if lines.inputBoxAtBottom() {
		return nil
	}
	if footer := lines.footerLine(); footer >= 0 {
		region := trimDialogTail(lines.plain[:footer])
		if len(region) == 0 {
			return nil
		}
		dialog, preview := parsePreview(lines.raw[:len(region)])
		multi := parseMultiQuestion(region)
		switch {
		case preview:
			dialog = dialog.classify(false)
		case multi != nil:
			dialog = multi
		case !hasNumberedCursor(region):
			return parseUnnumbered(region).classify(false)
		default:
			dialog = parseNumbered(region, false).classify(planFooter.MatchString(lines.plain[footer]))
		}
		if dialog != nil && dialog.Kind == KindPlan {
			dialog.pinPlan(region)
		}
		if dialog != nil && dialog.Kind == KindQuestion {
			var tab int
			dialog.Header, tab = lines.questionHeader(len(region), dialog.Lines)
			if dialog.Action != nil && tab >= 0 {
				dialog.pinTab(tab)
			}
		}
		return dialog
	}
	region := lines.aboveStatus()
	if !hasNumberedCursor(region) {
		return nil
	}
	return parseNumbered(region, true).classify(false)
}

// LooksLikeDialog：画面底部像是有一个对话框（最后几行里有按键提示页脚，或底部有带光标的编号选项），
// 不管 ParseDialog 认不认得出。用于发送前兜底：认不出但像对话框时也不打字。
func LooksLikeDialog(ansi string) bool {
	lines := screenLines(ansi)
	if lines.inputBoxAtBottom() {
		return false
	}
	return lines.footerLine() >= 0 || hasNumberedCursor(lines.aboveStatus())
}

// screenView 是去掉边框左右竖线、末尾空行与边框底边后的纯文本行；dim 标出整行都是灰字的行，
// raw 是对应的带 ANSI 原始行。
type screenView struct {
	plain []string
	dim   []bool
	raw   []string
	// boxBottom：被去掉的末尾里有边框底边 `╰──╯`（输入框或对话框的边框画到了最后一行）。
	boxBottom bool
}

func screenLines(ansi string) screenView {
	plain, raw := splitLines(ansi)
	lines := screenView{plain: make([]string, len(plain)), dim: make([]bool, len(plain))}
	for i, line := range plain {
		lines.plain[i] = unbox(line)
		lines.dim[i] = wholeLineDim(raw[i])
	}
	end := len(trimDialogTail(lines.plain))
	// 全屏渲染的 Claude 在对话框下方画一条带会话名的横线（输入框在时它是输入框的上沿）。
	// 画面最底下的这条线不属于对话框，去掉后按没有它处理。
	if end > 0 && isSessionRule(lines.plain[end-1]) {
		end = len(trimDialogTail(lines.plain[:end-1]))
	}
	for _, line := range lines.plain[end:] {
		lines.boxBottom = lines.boxBottom || isBoxBottom(line)
	}
	lines.plain, lines.dim, lines.raw = lines.plain[:end], lines.dim[:end], raw[:end]
	return lines
}

// tabLine：提问框顶上的标签行，多题时是 `←  ☒ 测试框架  ☐ 类型注解  ✔ Submit  →`，单题时只有 `☐ 输出格式`。
var tabLine = regexp.MustCompile(`^(?:←\s*)?[☐☒✔]\s`)

// questionHeader 取标签行里带背景色的那一项作为这一题的 header，tab 是这一项在标签行里排第几（从 0 起）：
// 从选项区往上找第一行属于说明的标签行。高亮的是“✔ Submit”、或画面没有颜色（纯文本）时 header 为空；
// 认不出高亮时 tab 为 -1。
func (lines screenView) questionHeader(end int, context []string) (header string, tab int) {
	for i := end - 1; i >= 0; i-- {
		text := strings.TrimSpace(lines.plain[i])
		if !tabLine.MatchString(text) || !slices.Contains(context, text) {
			continue
		}
		runs, _ := styleRuns(lines.raw[i], sgrState{})
		var before, highlighted strings.Builder
		for _, run := range runs {
			if run.background {
				highlighted.WriteString(run.text)
				continue
			}
			if highlighted.Len() > 0 {
				break
			}
			before.WriteString(run.text)
		}
		header = strings.TrimSpace(highlighted.String())
		if header == "" {
			return "", -1
		}
		for _, r := range before.String() {
			if strings.ContainsRune("☐☒✔", r) {
				tab++
			}
		}
		if !strings.HasPrefix(header, "☐") && !strings.HasPrefix(header, "☒") {
			return "", tab
		}
		return strings.TrimSpace(strings.TrimLeft(header, "☐☒")), tab
	}
	return "", -1
}

// pinTab 让多选题的指纹也覆盖标签行里高亮的是第几题：相邻两题的题目和选项可能一字不差，翻页前后
// 指纹不变，作答就会以为没翻过去。只有带 ANSI 的画面认得出高亮。
func (d *Dialog) pinTab(tab int) {
	hash := sha256.New()
	hash.Write([]byte(d.Fingerprint + "\x00t" + strconv.Itoa(tab)))
	d.Fingerprint = hex.EncodeToString(hash.Sum(nil))[:16]
}

// wholeLineDim：一行里所有可见字符都是 dim（Claude 底部状态行的画法）。
func wholeLineDim(raw string) bool {
	visible := false
	runs, _ := styleRuns(raw, sgrState{})
	for _, run := range runs {
		if strings.TrimSpace(run.text) == "" {
			continue
		}
		if !run.dim {
			return false
		}
		visible = true
	}
	return visible
}

// 页脚或选项下方允许出现的 Agent 状态行（Claude 与 Codex 的实际形态）。其他任何文字——尤其是
// Shell 提示符——都说明对话框已经不在了（例如 Ctrl+C 退出后画面残留的旧对话框）。
var agentStatusPattern = regexp.MustCompile(`^(?:⏵|⏸|\? for shortcuts)|shift\+tab to cycle|⏎ send|ctrl\+c to exit`)

func (lines screenView) agentStatus(i int) bool {
	return lines.dim[i] || agentStatusPattern.MatchString(strings.TrimSpace(lines.plain[i]))
}

// 页脚在最后这么多行非空文字里找。
const footerReach = 4

// footerLine 返回页脚所在行：在最后几行里，且下方只有空行与 Agent 状态行；没有时为 -1。
func (lines screenView) footerLine() int {
	for i, seen := len(lines.plain)-1, 0; i >= 0 && seen < footerReach; i-- {
		line := lines.plain[i]
		if strings.TrimSpace(line) == "" || isBoxBottom(line) {
			continue
		}
		if footerPattern.MatchString(line) || planFooter.MatchString(line) {
			return i
		}
		if !lines.agentStatus(i) {
			return -1
		}
		seen++
	}
	return -1
}

// aboveStatus 去掉底部的空行与 Agent 状态行，返回其上方的部分。
func (lines screenView) aboveStatus() []string {
	end := len(lines.plain)
	for end > 0 && (strings.TrimSpace(lines.plain[end-1]) == "" || isBoxBottom(lines.plain[end-1]) || lines.agentStatus(end-1)) {
		end--
	}
	return trimDialogTail(lines.plain[:end])
}

// inputBoxAtBottom：画面底部（下方只有状态行）是 Claude 的输入框——上下两条边线包住、第一行以
// `❯`/`>`/`!` 开头。输入框里的草稿即使形如 `❯ 1. …` 也不是对话框。
func (lines screenView) inputBoxAtBottom() bool {
	// bottom 是输入框下沿所在的行号；边框底边画到最后一行时它已被去掉，下沿视为在末尾之后。
	bottom := len(lines.plain)
	if !lines.boxBottom {
		for bottom > 0 && (strings.TrimSpace(lines.plain[bottom-1]) == "" || lines.agentStatus(bottom-1)) {
			bottom--
		}
		if bottom == 0 || !isEdge(lines.plain[bottom-1]) {
			return false
		}
		bottom--
	}
	for top := bottom - 1; top >= max(0, bottom-maxScanLines); top-- {
		if isEdge(lines.plain[top]) {
			if top+1 >= bottom {
				return false
			}
			first := strings.TrimSpace(lines.plain[top+1])
			return strings.HasPrefix(first, "❯") || strings.HasPrefix(first, ">") || strings.HasPrefix(first, "!")
		}
	}
	return false
}

// trimDialogTail 去掉末尾的空行和对话框边框的底边 `╰──╯`。
func trimDialogTail(lines []string) []string {
	end := len(lines)
	for end > 0 && (strings.TrimSpace(lines[end-1]) == "" || isBoxBottom(lines[end-1])) {
		end--
	}
	return lines[:end]
}

func isBoxBottom(line string) bool {
	return strings.HasPrefix(strings.TrimSpace(line), "╰") && isBoxEdge(line)
}

// hasNumberedCursor：选项区本身（从底部往上的编号选项与缩进的说明行，可隔一条分隔线）里有带光标的
// 编号行。遇到空段、顶边或不属于选项的文字即停。
func hasNumberedCursor(lines []string) bool {
	for i := len(lines) - 1; i >= max(0, len(lines)-maxScanLines); i-- {
		line := lines[i]
		if match := numberedRow.FindStringSubmatch(line); match != nil {
			if match[2] != "" {
				return true
			}
			continue
		}
		if strings.TrimSpace(line) == "" || isEdge(line) {
			// 分隔线（可隔着空行）上方紧挨着编号选项时跳过；单纯的空段或顶边说明选项区到此为止。
			j, separator := i, false
			for j >= 0 && (strings.TrimSpace(lines[j]) == "" || isEdge(lines[j])) {
				separator = separator || isEdge(lines[j])
				j--
			}
			if !separator || j < 0 || !numberedRow.MatchString(lines[j]) {
				return false
			}
			i = j + 1
			continue
		}
		if len(line)-len(strings.TrimLeft(line, " ")) < 3 {
			return false
		}
	}
	return false
}

// isEdge：对话框的边线（横线、带标签的横线、边框顶/底边、▔▔▔▔）。
func isEdge(line string) bool {
	return isRule(line) || isBoxEdge(line)
}

type optionRow struct {
	line        int
	index       int
	label       string
	selected    bool
	checked     bool
	description string
}

// parseNumbered 从选项区底部往上收集连续的编号选项（直到编号 1）。选项下方可以有缩进更深的
// 说明行；空行、边线或缩进不够的文字都结束选项区。唯一的例外是 Claude 提问框在最后的
// “Chat about this”前画的一条分隔线：它上方紧挨着前一个编号时跳过。
// requireEdge：没有页脚时，对话框上方必须有顶边。
func parseNumbered(lines []string, requireEdge bool) *Dialog {
	start := max(0, len(lines)-maxScanLines)
	width := 0
	for _, line := range lines {
		width = max(width, cells(line))
	}
	var rows []optionRow
	below := len(lines)
	for i := len(lines) - 1; i >= start; i-- {
		line := lines[i]
		if strings.TrimSpace(line) == "" {
			break
		}
		if isEdge(line) {
			// 分隔线（上方可隔着空行）紧挨着前一个编号时跳过，否则是对话框顶边。
			prev := i - 1
			for prev >= start && strings.TrimSpace(lines[prev]) == "" {
				prev--
			}
			if len(rows) == 0 || prev < start || below != i+1 {
				break
			}
			above := numberedRow.FindStringSubmatch(lines[prev])
			if index, _ := strconv.Atoi(valueAt(above, 3)); above == nil || index != rows[0].index-1 {
				break
			}
			i, below = prev+1, prev+1
			continue
		}
		match := numberedRow.FindStringSubmatch(line)
		if match == nil {
			continue // 说明行，归属在遇到它上方的选项时检查
		}
		index, _ := strconv.Atoi(match[3])
		if len(rows) > 0 && index != rows[0].index-1 {
			break
		}
		description, ok := optionDetails(line, lines[i+1:below], utf8.RuneCountInString(match[1]+match[2]), width)
		if !ok {
			return nil
		}
		rows = append([]optionRow{{line: i, index: index, label: strings.TrimSpace(match[4]), selected: match[2] != "", description: description}}, rows...)
		below = i
		if index == 1 {
			break
		}
	}
	if len(rows) < 2 || rows[0].index != 1 || selectedCount(rows) != 1 {
		return nil
	}
	return build(lines, rows, true, requireEdge)
}

// optionDetails 检查 option 下方这些行都属于它，并取出说明。属于它的是说明行（缩进比编号所在列
// 更深）或折行的续行（缩进可以与编号列对齐，但上一行几乎占满画面宽度）；缩进不够又不像折行时
// 无法确定，返回 false。选项文字的续行不算说明，说明的续行接回同一行，多行说明用换行连接。
// 说明是单独一段文字，从第一行起就另起一行：按词折行只在说明内部的行之间判断，而且 Ink 折出来的
// 续行和上一行对齐在同一列，缩进不同或不够深的行都不是它的续行。
func optionDetails(option string, lines []string, numberColumn, width int) (string, bool) {
	var parts []string
	previous := option
	for _, line := range lines {
		filled := fillsWidth(previous, width)
		text := strings.TrimSpace(line)
		deeper := indent(line) > numberColumn
		word := len(parts) > 0 && deeper && indent(line) == indent(previous) && wordWrapped(previous, text, width)
		previous = line
		switch {
		case !filled && !deeper:
			return "", false
		case filled && len(parts) > 0:
			parts[len(parts)-1] = joinWrapped(parts[len(parts)-1], text)
		case filled:
		case word:
			parts[len(parts)-1] += " " + text
		default:
			parts = append(parts, text)
		}
	}
	return strings.Join(parts, "\n"), true
}

// indent 是一行开头的空格数。
func indent(line string) int {
	return len(line) - len(strings.TrimLeft(line, " "))
}

// fillsWidth：一行几乎占满画面宽度（以最宽的一行为准，按列计），下一行是它的折行续行。
func fillsWidth(line string, width int) bool {
	return cells(line) >= width-12
}

// wordWrapped：Ink 只在空格处断行，下一行的第一个词接在上一行后面放不下时是在这里换的行，
// 原文是一个空格。比一行还长的词会接着上一行硬折，不会整个挪到下一行：第一个词几乎占满一行
// 时是新起的一段。去掉的边框竖线让上一行少算一列，再留一列余量。
func wordWrapped(previous, next string, width int) bool {
	word, _, _ := strings.Cut(next, " ")
	return word != "" && !fillsWidth(word, width) && cells(previous)+1+cells(word) > width-2
}

func valueAt(match []string, index int) string {
	if index < len(match) {
		return match[index]
	}
	return ""
}

func selectedCount(rows []optionRow) int {
	n := 0
	for _, row := range rows {
		if row.selected {
			n++
		}
	}
	return n
}

var (
	// Claude 多选题的选项标签：`[ ] lint`、`[✔] lint`。
	multiCheckbox = regexp.MustCompile(`^\[([ ✔])\] (\S.*)$`)
	// 多选题自由项下方的动作行，缩进与选项标签对齐；光标在它上面时是 `❯    Submit`。
	multiAction = regexp.MustCompile(`^\s*(❯)?\s*(Submit|Next)$`)
)

// parseMultiQuestion 认 Claude 的多选题（Claude Code 2.1.311、2.1.331 实测）：选项区从底部往上依次是
// 编号的“Chat about this”、一条分隔线、不编号的“Submit”/“Next”，再往上是从 1 起连续、带勾选框的
// 编号选项，最后一项是没有说明的自由项。光标可以停在任何一项或动作行上，合计恰好一处。认不出返回 nil。
func parseMultiQuestion(lines []string) *Dialog {
	n := len(lines)
	if n < 5 {
		return nil
	}
	chat := numberedRow.FindStringSubmatch(lines[n-1])
	action := multiAction.FindStringSubmatch(lines[n-3])
	if chat == nil || chat[4] != "Chat about this" || !isRule(lines[n-2]) || action == nil {
		return nil
	}
	chatIndex, _ := strconv.Atoi(chat[3])
	width := 0
	for _, line := range lines {
		width = max(width, cells(line))
	}
	var rows []optionRow
	below := n - 3
	for i := n - 4; i >= max(0, n-maxScanLines) && (len(rows) == 0 || rows[0].index > 1); i-- {
		line := lines[i]
		if strings.TrimSpace(line) == "" || isEdge(line) {
			return nil
		}
		match := numberedRow.FindStringSubmatch(line)
		if match == nil {
			continue // 说明行，归属在遇到它上方的选项时检查
		}
		index, _ := strconv.Atoi(match[3])
		box := multiCheckbox.FindStringSubmatch(match[4])
		if box == nil || index != chatIndex-1-len(rows) {
			return nil
		}
		description, ok := optionDetails(line, lines[i+1:below], utf8.RuneCountInString(match[1]+match[2]), width)
		if !ok {
			return nil
		}
		rows = append([]optionRow{{line: i, index: index, label: box[2], selected: match[2] != "", checked: box[1] == "✔", description: description}}, rows...)
		below = i
	}
	if len(rows) < 2 || rows[0].index != 1 {
		return nil
	}
	cursors := selectedCount(rows)
	if action[1] != "" {
		cursors++
	}
	if chat[2] != "" {
		cursors++
	}
	free := &rows[len(rows)-1]
	if free.description != "" || cursors != 1 {
		return nil
	}
	// 自由项的标签是占位文字（和单选题一样按 freeTextPattern 认，各版本的写法不完全一样）；打了字时
	// 标签原地换成打的字。用户正好打了这几个字时当成没打。
	input := free.label
	if freeTextPattern.MatchString(input) {
		input = ""
	}
	free.checked = free.checked && input != ""
	freeIndex := free.index
	rows = append(rows, optionRow{line: n - 1, index: chatIndex, label: "Chat about this", selected: chat[2] != ""})
	dialog := build(lines, rows, true, false)
	dialog.Kind, dialog.Multiple, dialog.FreeIndex, dialog.ChatIndex = KindQuestion, true, freeIndex, chatIndex
	dialog.FreeInput, dialog.Action = input, &Action{Label: action[2], Selected: action[1] != ""}
	dialog.freeColumn, dialog.width = cells(strings.TrimSuffix(lines[free.line], free.label)), width
	for _, row := range rows {
		if row.checked {
			dialog.Checked = append(dialog.Checked, row.index)
		}
	}
	// 指纹不含勾选、自由项里的字和光标：终端里勾一下不换掉卡片，由作答前的状态核对挡住。标签行里
	// 这一题答过后 ☐ 变成 ☒，统一成一个符号；高亮的是第几题由 ParseDialog 补进指纹（见 pinTab）。
	unify := strings.NewReplacer("☒", "☐")
	hash := sha256.New()
	hash.Write([]byte(unify.Replace(dialog.Title)))
	for _, line := range dialog.Lines {
		hash.Write([]byte("\x00l" + unify.Replace(line)))
	}
	for _, option := range dialog.Options[:len(dialog.Options)-2] {
		hash.Write([]byte("\x00o" + strconv.Itoa(option.Index) + "\x00" + option.Label))
	}
	hash.Write([]byte("\x00m" + strconv.Itoa(freeIndex) + "\x00" + strconv.Itoa(chatIndex) + "\x00" + action[2]))
	dialog.Fingerprint = hex.EncodeToString(hash.Sum(nil))[:16]
	return dialog
}

// parseUnnumbered 认不编号的列表：光标行 `❯ label` 与其余选项的文字对齐在同一列，连续排列。
// 折行的选项续行也对齐在这一列，与下一个选项无法区分：有选项几乎占满画面宽度时不出卡片。
func parseUnnumbered(lines []string) *Dialog {
	start := max(0, len(lines)-maxScanLines)
	cursor, indent := -1, 0
	for i := len(lines) - 1; i >= start; i-- {
		if strings.TrimSpace(lines[i]) == "" || isEdge(lines[i]) {
			break
		}
		if match := plainCursor.FindStringSubmatch(lines[i]); match != nil {
			cursor, indent = i, utf8.RuneCountInString(match[1])+2
			break
		}
	}
	if cursor < 0 {
		return nil
	}
	sibling := func(line string) bool {
		runes := []rune(line)
		return len(runes) > indent && strings.TrimSpace(string(runes[:indent])) == "" && runes[indent] != ' '
	}
	first := cursor
	for first-1 >= start && sibling(lines[first-1]) {
		first--
	}
	// 光标行以下到选项区末尾必须都是兄弟选项。
	for i := cursor + 1; i < len(lines); i++ {
		if !sibling(lines[i]) {
			return nil
		}
	}
	last := len(lines) - 1
	if first == last {
		return nil
	}
	width := 0
	for _, line := range lines {
		width = max(width, cells(line))
	}
	var rows []optionRow
	for i := first; i <= last; i++ {
		if i < last && fillsWidth(lines[i], width) {
			return nil
		}
		label := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(lines[i]), "❯"))
		rows = append(rows, optionRow{line: i, index: i - first + 1, label: label, selected: i == cursor})
	}
	return build(lines, rows, false, false)
}

var (
	// 带预览的提问框最底下不编号的“Chat about this”，光标在它上面时带 ❯。
	previewChat = regexp.MustCompile(`^\s*(❯\s*)?Chat about this$`)
	// 带预览的编号选项：标签的第一个词放不下时编号后面是空的，标签整个折到下一行。
	previewOption = regexp.MustCompile(`^(\s*)(❯\s*)?(\d{1,2})\.(?:\s+(\S.*))?$`)
	previewTop    = regexp.MustCompile(`^┌─+┐$`)
	previewBottom = regexp.MustCompile(`^└─+┘$`)
)

// 预览框下的备注提示。按 n 写备注时它换成输入框，方向键不再移动光标、数字会打进备注。
const previewNotes = "Notes: press n to add notes"

// parsePreview 认带预览的提问框（Claude Code 2.1.311 实测）：选项右边是光标所在选项的预览框
// `┌─┐ │ │ └─┘`，框下（选项比框高时和选项同一行）是备注提示；选项不显示说明，标签在左列里
// 折行，续行比编号缩进更深；横线下的“Chat about this”不编号，光标移到它上面时最后一项的 ❯
// 还留着。preview：画面底部是“Chat about this”、上方有预览框，其他解析不适用；布局对不上或
// 正在写备注时 dialog 为 nil。raw 是选项区的原始行。
func parsePreview(raw []string) (dialog *Dialog, preview bool) {
	if len(raw) == 0 {
		return nil, false
	}
	// 预览框所在的行可能以 │ 开头，不能去掉竖线。
	lines := make([]string, len(raw))
	for i, line := range raw {
		lines[i] = strings.TrimRight(Plain(line), " \t")
	}
	chat := len(lines) - 1
	chatMatch := previewChat.FindStringSubmatch(lines[chat])
	if chatMatch == nil {
		return nil, false
	}
	rule := chat - 1
	for rule >= 0 && strings.TrimSpace(lines[rule]) == "" {
		rule--
	}
	if rule < 0 || !isRule(lines[rule]) {
		return nil, false
	}
	top := rule - 1
	for top >= max(0, rule-maxScanLines) && !isEdge(lines[top]) {
		top--
	}
	box, column := -1, 0
	for i := top + 1; i < rule && box < 0; i++ {
		if at := strings.LastIndex(lines[i], "┌"); at >= 0 && previewTop.MatchString(lines[i][at:]) && strings.HasSuffix(lines[i][:at], "  ") {
			box, column = i, cells(lines[i][:at])
			lines[i] = strings.TrimRight(lines[i][:at], " ")
		}
	}
	if box < 0 {
		return nil, false
	}
	bottom, notes := -1, 0
	for i := box + 1; i < rule; i++ {
		left, right, ok := cutCells(lines[i], column)
		switch {
		case !ok:
			return nil, true
		case bottom < 0 && previewBottom.MatchString(right):
			bottom = i
		case bottom < 0 && (utf8.RuneCountInString(right) < 2 || !strings.HasPrefix(right, "│") || !strings.HasSuffix(right, "│")):
			return nil, true
		case bottom >= 0 && right == previewNotes:
			notes++
		case bottom >= 0 && right != "":
			return nil, true
		}
		lines[i] = strings.TrimRight(left, " ")
	}
	if bottom < 0 || notes != 1 {
		return nil, true
	}

	last := rule - 1
	for last > top && strings.TrimSpace(lines[last]) == "" {
		last--
	}
	first := last
	for first-1 > top && strings.TrimSpace(lines[first-1]) != "" {
		first--
	}
	var rows []optionRow
	numberColumn := 0
	for i := first; i <= last; i++ {
		if match := previewOption.FindStringSubmatch(lines[i]); match != nil {
			index, _ := strconv.Atoi(match[3])
			if index != len(rows)+1 {
				return nil, true
			}
			rows = append(rows, optionRow{line: i, index: index, label: match[4], selected: match[2] != ""})
			numberColumn = utf8.RuneCountInString(match[1] + match[2])
			continue
		}
		if len(rows) == 0 || len(lines[i])-len(strings.TrimLeft(lines[i], " ")) <= numberColumn {
			return nil, true
		}
		rows[len(rows)-1].label = joinLabel(rows[len(rows)-1].label, strings.TrimSpace(lines[i]))
	}
	if len(rows) < 2 || slices.ContainsFunc(rows, func(row optionRow) bool { return row.label == "" }) {
		return nil, true
	}
	chatSelected, selected := chatMatch[1] != "", selectedCount(rows)
	switch {
	case chatSelected && (selected > 1 || selected == 1 && !rows[len(rows)-1].selected):
		return nil, true
	case chatSelected:
		rows[len(rows)-1].selected = false
	case selected != 1:
		return nil, true
	}
	rows = append(rows, optionRow{line: chat, index: len(rows) + 1, label: "Chat about this", selected: chatSelected})
	dialog = build(lines, rows, true, false)
	dialog.Preview, dialog.CursorUnsure = true, chatSelected && selected == 1
	return dialog, true
}

// cutCells 在第 n 列处把一行切成两段；全角字跨在这一列上时 ok 为 false。
func cutCells(line string, n int) (left, right string, ok bool) {
	col := 0
	for i, r := range line {
		if col >= n {
			return line[:i], line[i:], col == n
		}
		col += runeCells(r)
	}
	return line, "", col <= n
}

// joinLabel 接上选项标签在左列里的折行：Ink 在空格处换行，只有比一行还长的词才硬折，
// 中日韩文字之间的硬折不补空格。
func joinLabel(head, tail string) string {
	if head == "" {
		return tail
	}
	last, _ := utf8.DecodeLastRuneInString(head)
	first, _ := utf8.DecodeRuneInString(tail)
	if wide(last) && wide(first) {
		return head + tail
	}
	return head + " " + tail
}

// 多题提问确认页的固定文案，以及它逐题列出的 `● 问题`、`→ 回答` 行。
const reviewHeading = "Review your answers"

var reviewItem = regexp.MustCompile(`^[●→] `)

// build 补上选项上方的说明：一直往上到对话框顶边（横线或边框）为止；找不到顶边时
// 只取紧挨着选项的那一段，免得把上方 Agent 的回复当成说明。
func build(lines []string, rows []optionRow, numbered, requireEdge bool) *Dialog {
	top, bounded := max(0, rows[0].line-maxDialogContext), false
	for i := rows[0].line - 1; i >= top; i-- {
		if isEdge(lines[i]) {
			top, bounded = i+1, true
			break
		}
	}
	if !bounded {
		if requireEdge {
			return nil
		}
		top = unboundedTop(lines, rows[0].line, top)
	}

	// 终端折行的长句接回一行：上一行几乎占满画面宽度（以最宽的一行为准，按列计），或者下一行的
	// 第一个词接在上一行后面放不下、两行缩进又相同时（Ink 折出来的续行和上一行对齐），下一行是它的续行。
	width := 0
	for _, line := range lines {
		width = max(width, cells(line))
	}
	var context []string
	previous := ""
	for _, line := range lines[top:rows[0].line] {
		text := strings.TrimSpace(line)
		switch {
		case text == "" || isBoxEdge(line):
			previous = ""
			continue
		case previous != "" && fillsWidth(previous, width):
			context[len(context)-1] = joinWrapped(context[len(context)-1], text)
		case previous != "" && indent(line) == indent(previous) && wordWrapped(previous, text, width):
			context[len(context)-1] += " " + text
		default:
			context = append(context, text)
		}
		previous = line
	}
	dialog := &Dialog{Numbered: numbered, Lines: []string{}}
	// 标题取最后一行问句（信任目录提示末尾是“Security guide”链接），其余作说明行。确认页逐题列出的
	// 问题和回答不算：Claude Code 2.1.331 的确认页末尾没有“Ready to submit your answers?”，标题是
	// “Review your answers”。
	question := -1
	for i := len(context) - 1; i >= 0; i-- {
		if reviewItem.MatchString(context[i]) {
			continue
		}
		if strings.ContainsAny(context[i], "?？") || context[i] == reviewHeading {
			question = i
			break
		}
	}
	// 没有问句时（模型选择器、Rewind）第一行就是标题。
	if question < 0 && len(context) > 0 {
		question = 0
	}
	for i, text := range context {
		if i == question {
			dialog.Title = text
		} else {
			dialog.Lines = append(dialog.Lines, text)
		}
	}
	hash := sha256.New()
	hash.Write([]byte(dialog.Title))
	for _, line := range dialog.Lines {
		hash.Write([]byte("\x00l" + line))
	}
	for _, row := range rows {
		dialog.Options = append(dialog.Options, Option{Index: row.index, Label: columnGap.ReplaceAllString(row.label, " · "), Selected: row.selected, Description: row.description})
		dialog.Multiple = dialog.Multiple || checkboxPattern.MatchString(row.label)
		hash.Write([]byte("\x00o" + strconv.Itoa(row.index) + "\x00" + row.label))
	}
	if numbered {
		hash.Write([]byte("\x00numbered"))
	}
	dialog.Fingerprint = hex.EncodeToString(hash.Sum(nil))[:16]
	return dialog
}

// classify 按 Claude 对话框的固定文案（Claude Code 2.1.316 实测）填上种类，并标出光标是否停在
// 自由输入项上。标签命中 freeTextPattern 的照旧算；提问框里分隔线和“Chat about this”之上的
// 末项没有说明行时也算（“Type something.”，打字后标签被原地替换成已输入的文字；真实选项都带
// 说明，布局变了也不会把它们当成输入框）；多选题都不算。计划批准框认反馈项“Tell Claude what
// to change”（同样会被替换，靠下方的 shift+tab 提示认）。plan：页脚是计划批准框的页脚。
func (d *Dialog) classify(plan bool) *Dialog {
	if d == nil {
		return nil
	}
	cursor, last := d.Selected(), len(d.Options)-1
	freeLabel := cursor >= 0 && freeTextPattern.MatchString(d.Options[cursor].Label)
	switch {
	case plan && d.Numbered:
		d.Kind = KindPlan
		d.FreeText = cursor >= 0 && slices.Contains(strings.Split(d.Options[cursor].Description, "\n"), "shift+tab to approve with this feedback")
	case d.Numbered && last >= 2 && d.Options[last].Label == "Chat about this":
		d.Kind = KindQuestion
		d.ChatIndex = d.Options[last].Index
		// 带预览的布局不显示说明，也没有自由填写项：末项没有说明行不说明它是输入框。
		if d.Preview {
			break
		}
		d.FreeText = !d.Multiple && (freeLabel || (cursor == last-1 && d.Options[cursor].Description == ""))
		// 编号只认标签还是占位文字的那一项：没有说明的真实选项（或会话记录对不上时打过字的那一项）
		// 标成自由项，卡片就会把选它当成填字。打过字的自由项由前端按会话记录认。
		if free := d.Options[last-1]; freeTextPattern.MatchString(free.Label) {
			d.FreeIndex = free.Index
		}
	case d.Numbered && last == 1 && d.Options[0].Label == "Submit answers" && d.Options[1].Label == "Cancel" && (d.Title == reviewHeading || slices.Contains(d.Lines, reviewHeading)):
		d.Kind = KindReview
	case !d.Numbered && slices.ContainsFunc(d.Options, func(option Option) bool { return option.Label == "Yes, I trust this folder" }):
		d.Kind = KindTrust
	default:
		d.FreeText = freeLabel
	}
	return d
}

// pinPlan 让计划批准框的指纹也覆盖可见的计划正文：问句上方的横线把正文隔在说明之外，两份
// 不同的计划会得到同样的问句与选项，过时的卡片就会批准新计划。正文取问句上方横线与它上面
// 那条边线之间的行，去掉随滚动位置出没的 ↑/↓ 指示；光标移动不改变正文。没有横线隔开时
// 正文已经在说明里。
func (d *Dialog) pinPlan(lines []string) {
	end := len(lines) - 1
	for end >= 0 && !isEdge(lines[end]) {
		end--
	}
	if end < 0 {
		return
	}
	start := end - 1
	for start >= 0 && !isEdge(lines[start]) {
		start--
	}
	hash := sha256.New()
	hash.Write([]byte(d.Fingerprint))
	for _, line := range lines[start+1 : end] {
		hash.Write([]byte("\x00p" + strings.TrimSpace(strings.Trim(strings.TrimSpace(line), "↑↓"))))
	}
	d.Fingerprint = hex.EncodeToString(hash.Sum(nil))[:16]
}

// agentMarker：Agent 回复与工具调用的行首标记，说明文字不会越过它们。
var agentMarker = regexp.MustCompile(`^\s*[●•⏺]`)

// unboundedTop：对话框没有顶边时，从选项往上按段收集说明，收到问句所在的段为止（最多三段），
// 遇到 Agent 回复的行首标记就停。
func unboundedTop(lines []string, first, limit int) int {
	top := first
	for paragraphs := 0; paragraphs < 3; paragraphs++ {
		i := top - 1
		for i >= limit && strings.TrimSpace(lines[i]) == "" {
			i--
		}
		question := false
		for i >= limit && strings.TrimSpace(lines[i]) != "" {
			if agentMarker.MatchString(lines[i]) {
				return top
			}
			question = question || strings.ContainsAny(lines[i], "?？")
			i--
		}
		if i+1 == top {
			return top
		}
		top = i + 1
		if question {
			break
		}
	}
	return top
}

// joinWrapped 接上折行：中日韩文字之间不补空格。
func joinWrapped(head, tail string) string {
	last, _ := utf8.DecodeLastRuneInString(head)
	first, _ := utf8.DecodeRuneInString(tail)
	if wide(last) || wide(first) {
		return head + tail
	}
	return head + " " + tail
}

func wide(r rune) bool {
	return unicode.In(r, unicode.Han, unicode.Hiragana, unicode.Katakana, unicode.Hangul) || (r >= 0x3000 && r <= 0x303f) || (r >= 0xff00 && r <= 0xffef)
}

// cells 是一行在终端里占的列数（中日韩全角字、emoji 占两列）。
func cells(line string) int {
	n := 0
	for _, r := range line {
		n += runeCells(r)
	}
	return n
}

// runeCells 按 Unicode 东亚宽度取列数，emoji 属于宽字符。wide 只管折行拼接，不能用来数列：
// emoji 后面折行时空格要补回来。
func runeCells(r rune) int {
	switch width.LookupRune(r).Kind() {
	case width.EastAsianWide, width.EastAsianFullwidth:
		return 2
	}
	return 1
}
