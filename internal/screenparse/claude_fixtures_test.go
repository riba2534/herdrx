package screenparse

import (
	"encoding/json"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"
)

// testdata/*.ansi.txt 是 Claude Code 2.1.316 全屏渲染（CLAUDE_CODE_NO_FLICKER=1）、免授权启动时
// `pane.read --format ansi` 读到的真实画面，用户名与主机名已脱敏。全屏渲染时对话框下方是一条带
// 会话名的横线（plan-dialog 时会话还没起名，没有这条线）。
func fixture(t *testing.T, name string) string {
	t.Helper()
	data, err := os.ReadFile("testdata/" + name + ".ansi.txt")
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

const (
	tabsUnanswered = "←  ☐ 测试框架  ☐ 类型注解  ✔ Submit  →"
	planTitle      = "Claude has written up a plan and is ready to execute. Would you like to proceed?"
	planBypass     = "Yes, and switch to BYPASS PERMISSIONS (no further prompts) for this session"
	planFeedback   = "shift+tab to approve with this feedback"
	wrappedTitle   = "天气预报说周六上午多云、下午转晴，周日全天可能有阵雨，参考的是 weather.example.com 的预报，我们想安排一次轻松的户外活动，最好路程不要太远、中途能随时休息，你觉得下面哪一种安排最合适？"
)

func TestParseDialogClaudeFixtures(t *testing.T) {
	cases := []struct {
		name     string
		kind     string
		title    string
		lines    []string
		options  []Option
		numbered bool
		freeText bool
	}{
		{"question-multi", KindQuestion, "测试框架用 pytest 还是 unittest？", []string{tabsUnanswered}, []Option{
			{1, "pytest", true, "使用 pytest 作为测试框架"}, {2, "unittest", false, "使用 unittest 作为测试框架"}, {3, "Type something.", false, ""}, {4, "Chat about this", false, ""},
		}, true, false},
		{"question-multi-step2", KindQuestion, "要不要加类型注解？", []string{"←  ☒ 测试框架  ☐ 类型注解  ✔ Submit  →"}, []Option{
			{1, "要", true, "给函数加上类型注解"}, {2, "不要", false, "不加类型注解"}, {3, "Type something.", false, ""}, {4, "Chat about this", false, ""},
		}, true, false},
		// 确认页没有按键提示页脚。
		{"question-multi-submit", KindReview, "Ready to submit your answers?", []string{
			"←  ☒ 测试框架  ☒ 类型注解  ✔ Submit  →", "Review your answers", "● 测试框架用 pytest 还是 unittest？", "→ pytest", "● 要不要加类型注解？", "→ 要",
		}, []Option{{1, "Submit answers", true, ""}, {2, "Cancel", false, ""}}, true, false},
		// Claude Code 2.1.331 本机录制，只留对话框区域：确认页末尾没有“Ready to submit your answers?”，
		// 有题没答时的提示也换了文案。
		{"question-multi-submit-v331", KindReview, reviewHeading, []string{
			"←  ☒ 语言  ☒ 平台  ✔ Submit  →", "● 主要用哪种语言？", "→ Rust", "● 要支持哪些平台？", "→ Linux, Windows, BSD",
		}, []Option{{1, "Submit answers", true, ""}, {2, "Cancel", false, ""}}, true, false},
		{"question-multi-submit-v331-unanswered", KindReview, reviewHeading, []string{
			"←  ☐ 颜色  ☒ 尺寸  ✔ Submit  →", "⚠ Some questions are unanswered", "● 选哪个尺寸？", "→ L",
		}, []Option{{1, "Submit answers", true, ""}, {2, "Cancel", false, ""}}, true, false},
		{"question-typesomething", KindQuestion, "输出格式用 json 还是 yaml？", []string{"☐ 输出格式"}, []Option{
			{1, "json", false, "输出格式用 JSON"}, {2, "yaml", false, "输出格式用 YAML"}, {3, "Type something.", true, ""}, {4, "Chat about this", false, ""},
		}, true, true},
		// 打的字原地替换了“Type something.”。
		{"question-typed", KindQuestion, "输出格式用 json 还是 yaml？", []string{"☐ 输出格式"}, []Option{
			{1, "json", false, "输出格式用 JSON"}, {2, "yaml", false, "输出格式用 YAML"}, {3, "toml", true, ""}, {4, "Chat about this", false, ""},
		}, true, true},
		// Claude Code 2.1.311 本机录制，问句左侧有一道竖线。第一项说明在全角字中间硬折；问句和第三项
		// 说明在空格处折行，上一行离右边还很远（下一个词放不下）。
		{"question-wrapped", KindQuestion, wrappedTitle, []string{"☐ 周末安排"}, []Option{
			{1, "公园野餐", true, "周六下午去附近的公园野餐，带上折叠桌椅和遮阳伞，路程短、随时可以回家休息，适合老人和小朋友一起参加，也方便根据天气临时调整出发时间。"},
			{2, "湖边骑行", false, "沿湖边绿道骑行十公里左右，中途有补给点和休息亭。"},
			{3, "植物园散步", false, "上午去植物园看看温室和花展，园内有观光车，走累了可以坐车，记得带上保温杯和 snacks，下午早点回家避开晚高峰的人流和车流。"},
			{4, "室内博物馆", false, "周日去室内博物馆，不受阵雨影响。"},
			{5, "Type something.", false, ""}, {6, "Chat about this", false, ""},
		}, true, false},
		// Claude Code 2.1.311 本机录制（非全屏），标签里有占两列的 emoji。
		{"question-emoji", KindQuestion, "图标用哪套？", []string{"←  ☒ 主题  ☐ 图标  ✔ Submit  →"}, []Option{
			{1, "📁 文件夹图标", true, "用文件夹图形表示目录与分组"}, {2, "🚀 火箭图标", false, "用火箭图形表示启动与动作类入口"}, {3, "纯文字", false, "不使用图标，只显示文字标签"},
			{4, "Type something.", false, ""}, {5, "Chat about this", false, ""},
		}, true, false},
		// 计划批准框的页脚只有编辑器快捷键和计划文件路径；计划正文在横线上方，不进说明。
		{"plan-dialog", KindPlan, planTitle, []string{}, []Option{
			{1, planBypass, true, ""}, {2, "Yes, manually approve edits", false, ""}, {3, "Tell Claude what to change", false, planFeedback},
		}, true, false},
		{"plan-feedback", KindPlan, planTitle, []string{}, []Option{
			{1, planBypass, false, ""}, {2, "Yes, manually approve edits", false, ""}, {3, "Tell Claude what to change", true, planFeedback},
		}, true, true},
		{"plan-feedback-typed", KindPlan, planTitle, []string{}, []Option{
			{1, planBypass, false, ""}, {2, "Yes, manually approve edits", false, ""}, {3, "请顺便加上类型注解", true, planFeedback},
		}, true, true},
		{"trust", KindTrust, "Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source project, or work from your team). If not, take a moment to review what's in this folder first.", []string{
			"Accessing workspace:", "/tmp/herdrx-spike/proj3", "Claude Code'll be able to read, edit, and execute files here.", "Security guide",
		}, []Option{{1, "No, exit", true, ""}, {2, "Yes, I trust this folder", false, ""}}, false, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			text := fixture(t, tc.name)
			dialog := ParseDialog(text)
			if dialog == nil {
				t.Fatal("dialog not recognized")
			}
			if dialog.Kind != tc.kind || dialog.Title != tc.title || !reflect.DeepEqual(dialog.Lines, tc.lines) || dialog.Numbered != tc.numbered || dialog.FreeText != tc.freeText || dialog.Multiple {
				t.Fatalf("kind=%q title=%q lines=%q numbered=%v free=%v multiple=%v", dialog.Kind, dialog.Title, dialog.Lines, dialog.Numbered, dialog.FreeText, dialog.Multiple)
			}
			if !reflect.DeepEqual(dialog.Options, tc.options) {
				t.Fatalf("options=%+v", dialog.Options)
			}
			// 提问框夹具的末两项都是自由填写项和“Chat about this”。打过字的自由填写项标签换成了打的字，
			// 和没有说明的真实选项分不开，不给编号（光标在它上面时照样放行发送）。
			free, chat := 0, 0
			if tc.kind == KindQuestion {
				chat = len(tc.options)
				if freeTextPattern.MatchString(tc.options[chat-2].Label) {
					free = chat - 1
				}
			}
			if dialog.FreeIndex != free || dialog.ChatIndex != chat {
				t.Fatalf("free index=%d chat index=%d", dialog.FreeIndex, dialog.ChatIndex)
			}
			if !LooksLikeDialog(text) || HasDraft(text) || HasInputBox(text) {
				t.Fatal("the send guard disagrees with the parser")
			}
			plain := ParseDialog(Plain(text))
			if plain == nil || plain.Fingerprint != dialog.Fingerprint || plain.Kind != dialog.Kind || plain.FreeText != dialog.FreeText || plain.FreeIndex != dialog.FreeIndex || plain.ChatIndex != dialog.ChatIndex {
				t.Fatalf("plain text parsed differently: %+v", plain)
			}
		})
	}
}

// 提问框的 header 是标签行里带背景色的那一项；确认页高亮的是“✔ Submit”，没有 header。纯文本
// 画面认不出高亮，header 为空（指纹一致已在上面的用例里比过）。
func TestClaudeQuestionHeader(t *testing.T) {
	for name, want := range map[string]string{"question-multi": "测试框架", "question-multi-step2": "类型注解", "question-multi-submit": "", "question-multi-submit-v331": "", "question-typesomething": "输出格式", "question-typed": "输出格式", "question-wrapped": "周末安排", "question-emoji": "图标"} {
		t.Run(name, func(t *testing.T) {
			text := fixture(t, name)
			if dialog := ParseDialog(text); dialog == nil || dialog.Header != want {
				t.Fatalf("dialog=%+v", dialog)
			}
			if plain := ParseDialog(Plain(text)); plain == nil || plain.Header != "" {
				t.Fatalf("plain text: %+v", plain)
			}
		})
	}
	encoded, _ := json.Marshal(ParseDialog(fixture(t, "question-multi")))
	if !strings.Contains(string(encoded), `"header":"测试框架"`) {
		t.Fatalf("json=%s", encoded)
	}
}

// 确认页里自己填的回答带问号，也不会被当成标题。
func TestReviewAnswerWithAQuestionMarkIsNotTheTitle(t *testing.T) {
	text := Plain(fixture(t, "question-multi-submit-v331"))
	if !strings.Contains(text, "→ Linux, Windows, BSD") {
		t.Fatal("answer not on the screen")
	}
	dialog := ParseDialog(strings.Replace(text, "→ Linux, Windows, BSD", "→ 还没想好？", 1))
	if dialog == nil || dialog.Kind != KindReview || dialog.Title != reviewHeading || !slices.Contains(dialog.Lines, "→ 还没想好？") {
		t.Fatalf("dialog=%+v", dialog)
	}
}

// 带预览的提问框（选项带 preview）：question-preview 是 Ubuntu 上读到的画面，文字换成了中性内容、
// 显示宽度不变；其余是 Claude Code 2.1.311 本机录制（非全屏）。选项右边是当前选项的预览框，框下的
// `Notes: press n to add notes` 可能和选项排在同一行；选项不显示说明，标签在左列里折行；横线下的
// “Chat about this”不编号，光标移到它上面时最后一项的 ❯ 还留着。这种布局没有自由填写项。
func TestClaudePreviewQuestion(t *testing.T) {
	const layoutTabs = "←  ☐ 布局  ☐ 配色  ☐ 字号  ✔ Submit  →"
	layout := func(cursor int) []Option {
		options := []Option{{1, "单栏 (Recommended)", false, ""}, {2, "双栏", false, ""}, {3, "三栏", false, ""}, {4, "Chat about this", false, ""}}
		options[cursor].Selected = true
		return options
	}
	cases := []struct {
		name, title, header string
		lines               []string
		options             []Option
	}{
		{"question-preview", "资料已经收到并整理好了（共12页，9个模块，约28张图）。首页原型想要哪种界面风格？", "界面风格", []string{"←  ☐ 界面风格  ☐ 页面长度  ☐ 字号  ✔ Submit  →"}, []Option{
			{1, "卡片网格布局 (Recommended)", true, ""}, {2, "极简留白风", false, ""}, {3, "图文杂志风", false, ""}, {4, "Chat about this", false, ""},
		}},
		{"question-preview-first", "首页用哪种布局？", "布局", []string{layoutTabs}, layout(0)},
		{"question-preview-chat", "首页用哪种布局？", "布局", []string{layoutTabs}, layout(3)},
		{"question-preview-last", "配色用哪种？", "配色", []string{"←  ☒ 布局  ☐ 配色  ☐ 字号  ✔ Submit  →"}, []Option{
			{1, "浅色", false, ""}, {2, "深色", false, ""}, {3, "跟随系统", false, ""}, {4, "高对比", true, ""}, {5, "Chat about this", false, ""},
		}},
		{"question-preview-single", "图标风格选哪种？", "图标", []string{"☐ 图标"}, []Option{
			{1, "手绘风格图标，笔触粗细不一 (Recommended)", true, ""}, {2, "线性图标", false, ""}, {3, "面性图标", false, ""}, {4, "双色图标", false, ""}, {5, "Chat about this", false, ""},
		}},
		// 标签里的 emoji 占两列，按一列算就切不到预览框的左边。
		{"question-preview-emoji", "界面主题选哪个？", "主题", []string{"←  ☐ 主题  ☐ 图标  ✔ Submit  →"}, []Option{
			{1, "🎨 彩色主题 (Recommended)", false, ""}, {2, "🌙 夜间主题", false, ""}, {3, "✅ 简洁主题", true, ""}, {4, "浅色 ⭐ 主题", false, ""}, {5, "Chat about this", false, ""},
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			text := fixture(t, tc.name)
			dialog := ParseDialog(text)
			if dialog == nil {
				t.Fatal("dialog not recognized")
			}
			if dialog.Kind != KindQuestion || dialog.Title != tc.title || !reflect.DeepEqual(dialog.Lines, tc.lines) || !dialog.Numbered || !dialog.Preview || dialog.FreeText || dialog.Multiple || dialog.Header != tc.header {
				t.Fatalf("dialog=%+v", dialog)
			}
			if !reflect.DeepEqual(dialog.Options, tc.options) {
				t.Fatalf("options=%+v", dialog.Options)
			}
			// 末项没有说明行也不是自由填写项。
			if dialog.FreeIndex != 0 || dialog.ChatIndex != len(tc.options) {
				t.Fatalf("free index=%d chat index=%d", dialog.FreeIndex, dialog.ChatIndex)
			}
			if !LooksLikeDialog(text) || HasDraft(text) || HasInputBox(text) {
				t.Fatal("the send guard disagrees with the parser")
			}
			plain := ParseDialog(Plain(text))
			if plain == nil || plain.Fingerprint != dialog.Fingerprint || plain.Selected() != dialog.Selected() || plain.ChatIndex != dialog.ChatIndex || !plain.Preview || plain.Header != "" {
				t.Fatalf("plain text parsed differently: %+v", plain)
			}
		})
	}
	// 光标移动换掉了预览框的内容，指纹不变。
	if first, chat := ParseDialog(fixture(t, "question-preview-first")), ParseDialog(fixture(t, "question-preview-chat")); first == nil || chat == nil || first.Fingerprint != chat.Fingerprint {
		t.Fatal("moving the cursor changed the fingerprint")
	}
	// 最后一项和 Chat 同时带 ❯：按光标在 Chat 上算，但标出分不清；只有 Chat 带 ❯ 时是确定的。
	for name, unsure := range map[string]bool{"question-preview-chat": true, "question-preview-first": false, "question-preview-last": false} {
		if dialog := ParseDialog(fixture(t, name)); dialog == nil || dialog.CursorUnsure != unsure {
			t.Fatalf("%s: %+v", name, dialog)
		}
	}
	lone := strings.Replace(Plain(fixture(t, "question-preview-chat")), "❯ 3. 三栏", "  3. 三栏", 1)
	if dialog := ParseDialog(lone); dialog == nil || dialog.CursorUnsure || dialog.Selected() != 3 {
		t.Fatalf("only Chat marked: %+v", dialog)
	}
	// 按 n 写备注时方向键不移动光标、数字会打进备注：不出卡片，发送照样拦。
	notes := fixture(t, "question-preview-notes")
	if dialog := ParseDialog(notes); dialog != nil || !LooksLikeDialog(notes) {
		t.Fatalf("notes being edited: %+v", dialog)
	}
}

// 空闲与工作中的全屏画面（输入框、自定义状态栏、模式行、spinner 行）没有对话框，发送也不拦。
func TestClaudeIdleAndWorkingScreensAreNotDialogs(t *testing.T) {
	for _, name := range []string{"idle", "working-1", "working-2", "working-3", "working-4", "working-5", "working-6"} {
		t.Run(name, func(t *testing.T) {
			text := fixture(t, name)
			if dialog := ParseDialog(text); dialog != nil {
				t.Fatalf("dialog=%+v", dialog)
			}
			if LooksLikeDialog(text) || HasDraft(text) {
				t.Fatal("an idle input box was flagged")
			}
			if !HasInputBox(text) {
				t.Fatal("the input box was not recognized")
			}
		})
	}
	// 输入框里的编号草稿：会话名横线是输入框的上沿，不是对话框底部的那条线。
	draft := strings.Replace(Plain(fixture(t, "idle")), "\n❯  \n", "\n❯ 1. fix the parser\n  2. add tests\n", 1)
	if !strings.Contains(draft, "add tests") {
		t.Fatal("draft not inserted")
	}
	if ParseDialog(draft) != nil || !HasDraft(draft) {
		t.Fatal("a numbered draft under the session rule was treated as a dialog")
	}
}

// 忙时排着队：spinner 上方是排队的消息和「Queued · ctrl+enter to send now」，输入框里是反显首字加灰字的
// 占位，发送照常放行。照 2.1.326 的排法从 working-3 改出。
func TestClaudeQueuedScreenIsNotADialogOrDraft(t *testing.T) {
	text := fixture(t, "working-3")
	spinner := "\n\x1b[0m\x1b[38;2;215;119;87m* Wibblin"
	queued := "\n\x1b[0m\x1b[38;2;153;153;153m\x1b[48;2;55;55;55m❯ run the tests next\x1b[0m\x1b[48;2;55;55;55m   \x1b[0m" +
		"\n\x1b[0m\x1b[38;2;153;153;153m  ⎿  Queued · ctrl+enter to send now\x1b[0m\n"
	input := "❯ \x1b[0m\x1b[7m \x1b[0m"
	if !strings.Contains(text, spinner) || !strings.Contains(text, input) {
		t.Fatal("fixture changed")
	}
	text = strings.Replace(text, spinner, queued+spinner, 1)
	text = strings.Replace(text, input, "❯ \x1b[0m\x1b[7mP\x1b[0m\x1b[2mress up to edit queued messages\x1b[0m", 1)
	if dialog := ParseDialog(text); dialog != nil {
		t.Fatalf("dialog=%+v", dialog)
	}
	if LooksLikeDialog(text) || HasDraft(text) || !HasInputBox(text) {
		t.Fatal("a queued screen was flagged")
	}
}

// 光标的位置决定能不能把文字直接送进对话框：只有提问框的自由输入项与计划的反馈项可以。
// 光标移动不改变指纹。
func TestClaudeDialogFreeTextFollowsTheCursor(t *testing.T) {
	// 认不出（光标没挪成）时直接失败；没挪动时各处对 Selected 的断言会失败。
	moved := func(name, from, to string) *Dialog {
		t.Helper()
		text := strings.Replace(Plain(fixture(t, name)), from, strings.Replace(from, "❯", " ", 1), 1)
		dialog := ParseDialog(strings.Replace(text, to, strings.Replace(to, " ", "❯", 1), 1))
		if dialog == nil {
			t.Fatalf("%s: dialog not recognized after moving the cursor", name)
		}
		return dialog
	}
	original := ParseDialog(fixture(t, "question-typed"))
	offTyped := moved("question-typed", "❯ 3. toml", "  1. json")
	if offTyped.FreeText || offTyped.Selected() != 0 || offTyped.Fingerprint != original.Fingerprint {
		t.Fatalf("cursor on a regular option: %+v", offTyped)
	}
	// 光标在横线下的“Chat about this”上：它是选项，不是输入框里的草稿。
	chat := moved("question-multi", "❯ 1. pytest", "  4. Chat about this")
	if chat.Kind != KindQuestion || chat.FreeText || chat.Selected() != 3 {
		t.Fatalf("cursor on chat: %+v", chat)
	}
	toSlot := moved("question-multi", "❯ 1. pytest", "  3. Type something.")
	if !toSlot.FreeText {
		t.Fatalf("cursor on the free-text slot: %+v", toSlot)
	}
	offFeedback := moved("plan-feedback-typed", "❯ 3. 请顺便加上类型注解", "  2. Yes, manually approve edits")
	if offFeedback.Kind != KindPlan || offFeedback.FreeText || offFeedback.Selected() != 1 {
		t.Fatalf("cursor off the plan feedback: %+v", offFeedback)
	}
	if planCursor := moved("plan-feedback", "❯ 3. Tell Claude", "  1. Yes, and switch"); planCursor.Selected() != 0 || planCursor.Fingerprint != ParseDialog(fixture(t, "plan-feedback")).Fingerprint {
		t.Fatalf("moving the cursor in the plan dialog changed the fingerprint: %+v", planCursor)
	}
}

// 计划正文在问句上方的横线之外：指纹必须覆盖它，否则两份计划的问句与选项相同，过时的卡片会
// 批准另一份计划。滚动指示 ↓ 出没不改变指纹。
func TestPlanFingerprintCoversThePlanBody(t *testing.T) {
	replace := func(text, old, new string) string {
		t.Helper()
		if strings.Count(text, old) != 1 {
			t.Fatalf("%q is not on the screen exactly once", old)
		}
		return strings.Replace(text, old, new, 1)
	}
	feedback := Plain(fixture(t, "plan-feedback"))
	base := ParseDialog(feedback)
	other := ParseDialog(replace(feedback, "plus 保持不变。", "plus 改名为 add。"))
	if other == nil || other.Kind != KindPlan || other.Title != base.Title || !reflect.DeepEqual(other.Options, base.Options) || other.Fingerprint == base.Fingerprint {
		t.Fatalf("a different plan body kept the fingerprint: %+v", other)
	}
	if ParseDialog(fixture(t, "plan-dialog")).Fingerprint == base.Fingerprint {
		t.Fatal("two different plans share a fingerprint")
	}
	for name, text := range map[string]string{"plan-feedback": feedback, "plan-dialog": Plain(fixture(t, "plan-dialog"))} {
		if without := ParseDialog(replace(text, "↓", "")); without == nil || without.Fingerprint != ParseDialog(text).Fingerprint {
			t.Fatalf("%s: the scroll indicator changed the fingerprint", name)
		}
	}
}

// 提问框末项按位置算自由输入，前提是它没有说明行：真实选项都带说明。布局变了、末项变成真实
// 选项时，光标停在它上面不能放行发送。标签本身是“Type something.”时照旧算。
func TestQuestionSlotWithADescriptionIsNotFreeText(t *testing.T) {
	real := ParseDialog(realOptionAboveChat(Plain(fixture(t, "question-multi"))))
	if real == nil || real.Kind != KindQuestion || real.Selected() != 1 || real.Options[1].Description == "" || real.FreeText {
		t.Fatalf("a real option above “Chat about this”: %+v", real)
	}
	// 没有分隔线、“Type something.”带说明：位置判定不成立，标签照旧算。
	lines := strings.Split(Plain(fixture(t, "question-typesomething")), "\n")
	i := slices.Index(lines, "❯ 3. Type something.")
	if i < 0 {
		t.Fatal("free-text option not on the screen")
	}
	lines[i+1] = "     enter your own format"
	described := ParseDialog(strings.Join(lines, "\n"))
	if described == nil || described.Kind != KindQuestion || described.Options[2].Description != "enter your own format" || !described.FreeText {
		t.Fatalf("the free-text label with a description: %+v", described)
	}
}

// realOptionAboveChat 去掉 question-multi 的“Type something.”和它下面的分隔线，让带说明的
// unittest 紧挨着“Chat about this”，光标停在它上面。
func realOptionAboveChat(text string) string {
	lines := strings.Split(text, "\n")
	if i := slices.Index(lines, "  3. Type something."); i >= 0 {
		lines = slices.Delete(lines, i, i+2)
	}
	return strings.NewReplacer("  4. Chat about this", "  3. Chat about this", "❯ 1. pytest", "  1. pytest", "  2. unittest", "❯ 2. unittest").Replace(strings.Join(lines, "\n"))
}

// Claude 多选题：question-multiselect* 是 Claude Code 2.1.311 本机录制（-v331 是 2.1.331），只留对话框
// 区域。自由项下方是不编号的“Submit”（最后一题）或“Next”；标签去掉勾选框，勾选、自由项里的字和
// 动作行单独给出。
func TestClaudeMultiSelectQuestion(t *testing.T) {
	const (
		checksTitle = "这次要跑哪些检查？"
		checksTabs  = "←  ☒ 检查项  ✔ Submit  →"
	)
	checks := func(cursor int, free string) []Option {
		options := []Option{{1, "lint", false, "代码风格检查"}, {2, "typecheck", false, "类型检查"}, {3, "unit test", false, "单元测试"}, {4, "e2e", false, "端到端测试"}, {5, free, false, ""}, {6, "Chat about this", false, ""}}
		if cursor > 0 {
			options[cursor-1].Selected = true
		}
		return options
	}
	platforms := func(cursor int) []Option {
		options := []Option{{1, "Linux", false, "服务器"}, {2, "macOS", false, "开发机"}, {3, "Windows", false, "桌面用户"}, {4, "Type something", false, ""}, {5, "Chat about this", false, ""}}
		options[cursor-1].Selected = true
		return options
	}
	cases := []struct {
		name, title, header, tabs string
		options                   []Option
		checked                   []int
		input                     string
		action                    Action
	}{
		{"question-multiselect", checksTitle, "检查项", "←  ☐ 检查项  ✔ Submit  →", checks(1, "Type something"), nil, "", Action{"Submit", false}},
		{"question-multiselect-v331", checksTitle, "检查项", "←  ☐ 检查项  ✔ Submit  →", checks(1, "Type something"), nil, "", Action{"Submit", false}},
		{"question-multiselect-checked", checksTitle, "检查项", checksTabs, checks(1, "Type something"), []int{1, 3}, "", Action{"Submit", false}},
		{"question-multiselect-free-cursor", checksTitle, "检查项", checksTabs, checks(5, "Type something"), []int{1, 2}, "", Action{"Submit", false}},
		// 打的字原地替换了“Type something”，自由项自动勾上。
		{"question-multiselect-typed", checksTitle, "检查项", checksTabs, checks(5, "smoke 冒烟"), []int{1, 2, 5}, "smoke 冒烟", Action{"Submit", false}},
		{"question-multiselect-on-submit", checksTitle, "检查项", checksTabs, checks(0, "smoke 冒烟"), []int{1, 2, 5}, "smoke 冒烟", Action{"Submit", true}},
		// 先多选后单选的第 1 题，光标在“Next”上；自由项勾着但没打字，不进答案，不算勾上。
		{"question-multiselect-next", "喜欢哪些颜色？", "颜色", "←  ☒ 颜色  ☐ 尺寸  ✔ Submit  →", []Option{
			{1, "红", false, "暖色"}, {2, "绿", false, "自然"}, {3, "蓝", false, "冷色"}, {4, "Type something", false, ""}, {5, "Chat about this", false, ""},
		}, []int{1}, "", Action{"Next", true}},
		// 先单选后多选的第 2 题，多题时页脚是“Tab/Arrow keys to navigate”。
		{"question-multiselect-second", "要支持哪些平台？", "平台", "←  ☒ 语言  ☐ 平台  ✔ Submit  →", platforms(1), nil, "", Action{"Submit", false}},
		{"question-multiselect-chat", "要支持哪些平台？", "平台", "←  ☒ 语言  ☒ 平台  ✔ Submit  →", platforms(5), []int{1, 3}, "", Action{"Submit", false}},
	}
	fingerprints := map[string]string{}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			text := fixture(t, tc.name)
			dialog := ParseDialog(text)
			if dialog == nil {
				t.Fatal("dialog not recognized")
			}
			if dialog.Kind != KindQuestion || !dialog.Multiple || !dialog.Numbered || dialog.FreeText || dialog.Preview || dialog.Title != tc.title || !reflect.DeepEqual(dialog.Lines, []string{tc.tabs}) || dialog.Header != tc.header {
				t.Fatalf("dialog=%+v", dialog)
			}
			if !reflect.DeepEqual(dialog.Options, tc.options) {
				t.Fatalf("options=%+v", dialog.Options)
			}
			if !slices.Equal(dialog.Checked, tc.checked) || dialog.FreeInput != tc.input || dialog.Action == nil || *dialog.Action != tc.action {
				t.Fatalf("checked=%v input=%q action=%+v", dialog.Checked, dialog.FreeInput, dialog.Action)
			}
			if dialog.FreeIndex != len(tc.options)-1 || dialog.ChatIndex != len(tc.options) {
				t.Fatalf("free index=%d chat index=%d", dialog.FreeIndex, dialog.ChatIndex)
			}
			if !LooksLikeDialog(text) || HasDraft(text) || HasInputBox(text) {
				t.Fatal("the send guard disagrees with the parser")
			}
			// 纯文本认不出高亮的是第几题，指纹里少这一项（见 TestMultiSelectFingerprintFollowsTheHighlightedTab）。
			plain := ParseDialog(Plain(text))
			if plain == nil || plain.Fingerprint == dialog.Fingerprint || !slices.Equal(plain.Checked, dialog.Checked) || plain.FreeInput != dialog.FreeInput || *plain.Action != *dialog.Action || plain.Header != "" {
				t.Fatalf("plain text parsed differently: %+v", plain)
			}
			fingerprints[tc.name] = dialog.Fingerprint
		})
	}
	// 勾选、打字、移动光标和版本都不改变指纹；换一题会变。
	for _, name := range []string{"question-multiselect-v331", "question-multiselect-checked", "question-multiselect-free-cursor", "question-multiselect-typed", "question-multiselect-on-submit"} {
		if fingerprints[name] != fingerprints["question-multiselect"] {
			t.Errorf("%s changed the fingerprint", name)
		}
	}
	if fingerprints["question-multiselect-chat"] != fingerprints["question-multiselect-second"] || fingerprints["question-multiselect-second"] == fingerprints["question-multiselect"] {
		t.Error("the fingerprint does not follow the question")
	}
	// 同一题从“Next”变成“Submit”（后面的题没了）也算换了一页。
	next := Plain(fixture(t, "question-multiselect-next"))
	if !strings.Contains(next, "❯    Next") {
		t.Fatal("Next not on the screen")
	}
	if submit := ParseDialog(strings.Replace(next, "❯    Next", "❯    Submit", 1)); submit == nil || submit.Fingerprint == fingerprints["question-multiselect-next"] {
		t.Fatalf("swapping Next for Submit kept the fingerprint: %+v", submit)
	}

	encoded, _ := json.Marshal(ParseDialog(fixture(t, "question-multiselect-on-submit")))
	for _, want := range []string{`"multiple":true`, `"checked":[1,2,5]`, `"free_text":"smoke 冒烟"`, `"action":{"label":"Submit","selected":true}`} {
		if !strings.Contains(string(encoded), want) {
			t.Fatalf("json=%s", encoded)
		}
	}
	encoded, _ = json.Marshal(ParseDialog(fixture(t, "question-multi")))
	for _, field := range []string{"multiple", "checked", "free_text", "action"} {
		if strings.Contains(string(encoded), `"`+field+`"`) {
			t.Fatalf("a single-select question must omit %s: %s", field, encoded)
		}
	}
}

// 相邻两题题目和选项一字不差时，标签行里高亮的是第几题让指纹不同：翻到下一题要认得出来。
func TestMultiSelectFingerprintFollowsTheHighlightedTab(t *testing.T) {
	const highlight, reset = "\x1b[38;2;0;0;0m\x1b[48;2;177;185;249m", "\x1b[0m"
	lines := strings.Split(fixture(t, "question-multiselect-second"), "\n")
	tabs := slices.IndexFunc(lines, func(line string) bool { return strings.Contains(line, "✔ Submit  →") })
	if tabs < 0 {
		t.Fatal("tab line not on the screen")
	}
	page := func(line string) *Dialog {
		edited := slices.Clone(lines)
		edited[tabs] = line
		return ParseDialog(strings.Join(edited, "\n"))
	}
	first := page("← " + highlight + " ☐ 平台 " + reset + " ☐ 平台  ✔ Submit  →")
	second := page("←  ☒ 平台 " + highlight + " ☐ 平台 " + reset + " ✔ Submit  →")
	if first == nil || second == nil || first.Action == nil || second.Action == nil || first.Header != "平台" || second.Header != "平台" {
		t.Fatalf("first=%+v second=%+v", first, second)
	}
	if !reflect.DeepEqual(first.Lines, []string{"←  ☐ 平台  ☐ 平台  ✔ Submit  →"}) || first.Title != second.Title || first.Fingerprint == second.Fingerprint {
		t.Fatalf("pages share a fingerprint: first=%+v second=%+v", first, second)
	}
	// 同一页里移动光标、勾选不换指纹。
	if again := page("← " + highlight + " ☐ 平台 " + reset + " ☒ 平台  ✔ Submit  →"); again == nil || again.Fingerprint != first.Fingerprint {
		t.Fatalf("again=%+v", again)
	}
}

// 布局对不上的多选页不当成 Claude 多选题：自由项带说明、光标不止一处。
func TestClaudeMultiSelectQuestionNeedsTheLayout(t *testing.T) {
	text := Plain(fixture(t, "question-multiselect-on-submit"))
	for name, edit := range map[string][2]string{
		"described free option": {"  5. [✔] smoke 冒烟\n", "  5. [✔] smoke 冒烟\n         自己填\n"},
		"two cursors":           {"  1. [✔] lint", "❯ 1. [✔] lint"},
	} {
		if !strings.Contains(text, edit[0]) {
			t.Fatalf("%s: %q not on the screen", name, edit[0])
		}
		if dialog := ParseDialog(strings.Replace(text, edit[0], edit[1], 1)); dialog != nil && dialog.Action != nil {
			t.Fatalf("%s: dialog=%+v", name, dialog)
		}
	}
}

// 自由项的占位文字和单选题一样按 freeTextPattern 认：带句号、省略号或写成“Other”都算没打字。
func TestClaudeMultiSelectPlaceholderVariants(t *testing.T) {
	text := Plain(fixture(t, "question-multiselect-free-cursor"))
	if !strings.Contains(text, "❯ 5. [ ] Type something\n") {
		t.Fatal("placeholder not on the screen")
	}
	for _, label := range []string{"Type something.", "Type something…", "type something else", "Other"} {
		dialog := ParseDialog(strings.Replace(text, "❯ 5. [ ] Type something\n", "❯ 5. [✔] "+label+"\n", 1))
		if dialog == nil || dialog.Action == nil || dialog.FreeInput != "" || slices.Contains(dialog.Checked, 5) {
			t.Fatalf("%s: %+v", label, dialog)
		}
	}
	if dialog := ParseDialog(strings.Replace(text, "❯ 5. [ ] Type something\n", "❯ 5. [✔] Other projects\n", 1)); dialog == nil || dialog.FreeInput != "Other projects" || !slices.Contains(dialog.Checked, 5) {
		t.Fatalf("typed text: %+v", dialog)
	}
}

// 自由项里还能打多少列：画面宽度减去编号和勾选框，再留一列光标、一列余量；中文字和 emoji 占两列。
func TestClaudeMultiSelectFreeTextRoom(t *testing.T) {
	for _, name := range []string{"question-multiselect", "question-multiselect-free-cursor", "question-multiselect-typed"} {
		dialog := ParseDialog(fixture(t, name))
		if dialog == nil || dialog.FreeTextRoom() != 119-len("  5. [ ] ")-2 {
			t.Fatalf("%s: room=%d", name, dialog.FreeTextRoom())
		}
	}
	dialog := ParseDialog(fixture(t, "question-multiselect"))
	if !dialog.FreeTextFits(strings.Repeat("a", 108)) || dialog.FreeTextFits(strings.Repeat("a", 109)) || !dialog.FreeTextFits(strings.Repeat("冒", 54)) || dialog.FreeTextFits(strings.Repeat("冒", 54)+"a") {
		t.Fatal("the room is counted in cells")
	}
	if single := ParseDialog(fixture(t, "question-multi")); single == nil || single.FreeTextRoom() != 0 {
		t.Fatalf("a single-select question has no multi-select free item: %+v", single)
	}
}

// 多选题的末项不是自由输入：卡片和发送都不接。
func TestClaudeMultiSelectQuestionIsNotFreeText(t *testing.T) {
	multi := ParseDialog(screen(rule, " ☐ Toppings", "", "Which toppings?", "", "  1. [ ] Cheese", "  2. [x] Basil", "❯ 3. [ ] Type something.", rule, "  4. Chat about this", "", "Enter to select · Space to toggle · Esc to cancel"))
	if multi == nil || multi.Kind != KindQuestion || !multi.Multiple || multi.FreeText {
		t.Fatalf("multi-select question: %+v", multi)
	}
}

// 计划页脚只认带计划文件路径的那一种；别的 `ctrl+g` 提示不是页脚。
func TestPlanFooterNeedsThePlanFile(t *testing.T) {
	plan := func(footer string) string {
		return screen(rule, " Would you like to proceed?", "", " ❯ 1. Yes", "   2. No", "", " "+footer)
	}
	if dialog := ParseDialog(plan("ctrl+g to edit in Vim · ~/.claude/plans/a-b.md")); dialog == nil || dialog.Kind != KindPlan {
		t.Fatalf("plan footer: %+v", dialog)
	}
	if dialog := ParseDialog(plan("ctrl+g to edit in VS Code · /srv/claude/plans/a.md")); dialog == nil || dialog.Kind != KindPlan {
		t.Fatalf("editor with a space: %+v", dialog)
	}
	for _, footer := range []string{"ctrl+g to edit in Vim", "ctrl+g to edit in Vim · notes/a.md", "ctrl+g to edit in Vim · ~/.claude/plans/a.md and more"} {
		if dialog := ParseDialog(plan(footer)); dialog != nil {
			t.Fatalf("%q: dialog=%+v", footer, dialog)
		}
	}
}

// 说明行：多行用换行连接，几乎占满宽度的说明折行接回同一行，选项文字的折行不算说明。
func TestOptionDescriptions(t *testing.T) {
	wide := strings.Repeat("─", 50)
	dialog := ParseDialog(screen(
		wide,
		"Pick one?",
		"",
		"❯ 1. Alpha",
		"     first line",
		"     second line",
		"  2. Beta option whose label runs all the way to the edge",
		"     of the screen",
		"  3. Gamma",
		"     a description that runs all the way to the edge of",
		"     the screen",
		"",
		"Enter to select · Esc to cancel",
	))
	if dialog == nil {
		t.Fatal("dialog not recognized")
	}
	want := []Option{{1, "Alpha", true, "first line\nsecond line"}, {2, "Beta option whose label runs all the way to the edge", false, ""}, {3, "Gamma", false, "a description that runs all the way to the edge of the screen"}}
	if !reflect.DeepEqual(dialog.Options, want) {
		t.Fatalf("options=%+v", dialog.Options)
	}
	// 缩进不比编号列深、又不是折行续行的行，归属无法确定：不出卡片。
	if stray := ParseDialog(screen(rule, " Proceed?", " ❯ 1. Yes", "   stray text", "   2. No", "", " Esc to cancel")); stray != nil {
		t.Fatalf("stray line under an option: %+v", stray)
	}
	// 说明不进指纹；没有说明时 JSON 里不出现 description，不是 Claude 对话框时不出现 kind。
	encoded, _ := json.Marshal(ParseDialog(permissionPrompt))
	if strings.Contains(string(encoded), "description") || strings.Contains(string(encoded), "kind") {
		t.Fatalf("json=%s", encoded)
	}
	encoded, _ = json.Marshal(ParseDialog(fixture(t, "question-multi")).Options[0])
	if string(encoded) != `{"index":1,"label":"pytest","selected":true,"description":"使用 pytest 作为测试框架"}` {
		t.Fatalf("json=%s", encoded)
	}
}
