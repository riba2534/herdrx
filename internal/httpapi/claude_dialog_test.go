package httpapi

import (
	"context"
	"errors"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/riba2534/herdrx/internal/screenparse"
)

// claudeScreen 读 screenparse 的真实全屏画面夹具（Claude Code 2.1.316，已脱敏）。
func claudeScreen(t *testing.T, name string) string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "screenparse", "testdata", name+".ansi.txt"))
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

// 卡片接口原样带出对话框种类、选项说明，以及自由填写项和“Chat about this”的编号。
func TestPaneDialogCarriesKindAndDescriptions(t *testing.T) {
	f := newPromptFixture(t, claudeScreen(t, "question-multi"))
	dialog := f.dialog(t)
	options, _ := dialog["options"].([]any)
	if dialog["kind"] != "question" || dialog["title"] != "测试框架用 pytest 还是 unittest？" || len(options) != 4 || dialog["free_index"] != 3.0 || dialog["chat_index"] != 4.0 {
		t.Fatalf("dialog=%v", dialog)
	}
	if first := options[0].(map[string]any); first["label"] != "pytest" || first["description"] != "使用 pytest 作为测试框架" {
		t.Fatalf("first option=%v", first)
	}
	if last := options[3].(map[string]any); last["label"] != "Chat about this" {
		t.Fatalf("last option=%v", last)
	} else if _, present := last["description"]; present {
		t.Fatalf("an option without a description must omit the field: %v", last)
	}
	f.endpoint.setScreen(dialogScreen)
	plain := f.dialog(t)
	for _, key := range []string{"kind", "free_index", "chat_index"} {
		if _, present := plain[key]; present {
			t.Fatalf("a dialog Claude did not draw must omit %s: %v", key, plain)
		}
	}
}

// 认不出的对话框（带预览的提问框正在写备注）不出卡片，但告诉前端画面像对话框：前端据此提示去终端，
// 并锁住 Esc 和 Shift+Tab。
func TestPaneDialogSaysTheScreenLooksLikeADialog(t *testing.T) {
	f := newPromptFixture(t, claudeScreen(t, "question-preview-notes"))
	if result := requestJSON(t, f.client, "GET", f.url("/dialog"), "", nil, 200); result["dialog"] != nil || result["looks_like_dialog"] != true {
		t.Fatalf("result=%v", result)
	}
	f.endpoint.setScreen(claudeScreen(t, "question-preview"))
	if result := requestJSON(t, f.client, "GET", f.url("/dialog"), "", nil, 200); result["dialog"] == nil || result["looks_like_dialog"] != true {
		t.Fatalf("result=%v", result)
	}
	f.endpoint.setScreen(claudeScreen(t, "idle"))
	if result := requestJSON(t, f.client, "GET", f.url("/dialog"), "", nil, 200); result["dialog"] != nil || result["looks_like_dialog"] != false {
		t.Fatalf("result=%v", result)
	}
}

// 带编号的按数字键，信任目录（不带编号）从当前光标用方向键移动后回车。
func TestDialogAnswerPressesTheRightKeysForClaudeDialogs(t *testing.T) {
	cases := []struct {
		screen string
		option int
		keys   string
	}{
		{"question-multi", 2, `["2"]`},
		{"question-multi", 4, `["4"]`},
		// 光标停在自由输入项上（打没打字都一样）：数字会进输入框，从光标处用方向键移过去。
		{"question-typesomething", 1, `["Up","Up","Enter"]`},
		{"question-typed", 4, `["Down","Enter"]`},
		{"plan-feedback", 1, `["Up","Up","Enter"]`},
		{"plan-feedback-typed", 3, `["Enter"]`},
		{"question-multi-submit", 1, `["1"]`},
		{"plan-dialog", 1, `["1"]`},
		{"plan-dialog", 3, `["3"]`},
		{"trust", 2, `["Down","Enter"]`},
		{"trust", 1, `["Enter"]`},
	}
	for _, tc := range cases {
		t.Run(tc.screen+"/"+strconv.Itoa(tc.option), func(t *testing.T) {
			f := newPromptFixture(t, claudeScreen(t, tc.screen))
			f.answer(t, f.dialog(t)["fingerprint"], tc.option, 200)
			if got := strings.Join(keysSent(f), ","); got != tc.keys {
				t.Fatalf("keys=%s want %s", got, tc.keys)
			}
		})
	}
}

// previewTUI 按 Claude Code 2.1.311 带预览的提问框模拟按键，画面取自真实夹具（纯文本），只挪光标：
// ↑/↓ 在选项和不编号的“Chat about this”之间移动（第 1 项上 ↑、Chat 上 ↓ 不动），数字键只移动光标，
// 回车选中光标所在的一项，画面换成 after。光标在 Chat 上时最后一项的 ❯ 还留着；ghost 让光标停在
// 最后一项时也画成这样，模拟单看画面分不清光标在哪的情形。
type previewTUI struct {
	lines  []string
	rows   map[int]int // 选项编号 → 行号
	chat   int         // “Chat about this”所在行
	count  int         // 选项个数，Chat 是 count+1
	cursor int
	ghost  bool
	chosen int
	after  string
}

var (
	previewRowPattern  = regexp.MustCompile(`^(?:❯ |  )(\d+)\.`)
	previewChatPattern = regexp.MustCompile(`^(?:❯ |  )Chat about this$`)
)

func newPreviewTUI(t *testing.T, name string) *previewTUI {
	t.Helper()
	tui := &previewTUI{lines: strings.Split(screenparse.Plain(claudeScreen(t, name)), "\n"), rows: map[int]int{}, chat: -1, after: idleScreen}
	// 选项在“Chat about this”上方那条横线和再往上一条横线之间。
	rules := 0
	for i := len(tui.lines) - 1; i >= 0 && rules < 2; i-- {
		line := strings.TrimRight(tui.lines[i], " ")
		switch {
		case previewChatPattern.MatchString(line):
			tui.chat = i
		case tui.chat >= 0 && strings.HasPrefix(line, "────"):
			rules++
		case tui.chat >= 0 && rules == 1:
			if match := previewRowPattern.FindStringSubmatch(line); match != nil {
				index, _ := strconv.Atoi(match[1])
				tui.rows[index] = i
				tui.count = max(tui.count, index)
				if strings.HasPrefix(line, "❯") && tui.cursor == 0 {
					tui.cursor = index
				}
			}
		}
	}
	if strings.HasPrefix(tui.lines[tui.chat], "❯") {
		tui.cursor = tui.count + 1
	}
	if tui.chat < 0 || tui.count < 2 || tui.cursor == 0 {
		t.Fatalf("%s: chat=%d count=%d cursor=%d", name, tui.chat, tui.count, tui.cursor)
	}
	return tui
}

func (p *previewTUI) press(keys []string, _ string) string {
	for _, key := range keys {
		switch {
		case p.chosen != 0:
		case key == "Up" && p.cursor > 1:
			p.cursor--
		case key == "Down" && p.cursor <= p.count:
			p.cursor++
		case key == "Enter":
			p.chosen = p.cursor
		default:
			if index, err := strconv.Atoi(key); err == nil && index >= 1 && index <= p.count {
				p.cursor = index
			}
		}
	}
	return p.screen()
}

func (p *previewTUI) screen() string {
	if p.chosen != 0 {
		return p.after
	}
	onChat := p.cursor == p.count+1 || (p.ghost && p.cursor == p.count)
	mark := func(line string, on bool) string {
		rest := strings.TrimPrefix(strings.TrimPrefix(line, "❯ "), "  ")
		if on {
			return "❯ " + rest
		}
		return "  " + rest
	}
	lines := slices.Clone(p.lines)
	for index, row := range p.rows {
		lines[row] = mark(lines[row], index == p.cursor || (index == p.count && onChat))
	}
	lines[p.chat] = mark(lines[p.chat], onChat)
	return strings.Join(lines, "\n")
}

func newPreviewFixture(t *testing.T, tui *previewTUI) *promptFixture {
	t.Helper()
	f := newPromptFixture(t, tui.screen())
	f.endpoint.tui = tui.press
	return f
}

// 带预览的提问框里数字键只移动光标：从光标处一格一格用方向键移过去，每格都读屏核对，到位后才回车。
// 光标在 Chat 上时最后一项也带 ❯，分不清光标在哪：先往上移一格核对落在最后一项，再接着移。
func TestPreviewAnswerMovesOneVerifiedStepAtATime(t *testing.T) {
	cases := []struct {
		screen string
		option int
		keys   string
	}{
		{"question-preview", 1, `["Enter"]`},
		{"question-preview", 2, `["Down"],["Enter"]`},
		{"question-preview", 4, `["Down"],["Down"],["Down"],["Enter"]`},
		{"question-preview-chat", 1, `["Up"],["Up"],["Up"],["Enter"]`},
		{"question-preview-chat", 3, `["Up"],["Enter"]`},
		{"question-preview-chat", 4, `["Up"],["Down"],["Enter"]`},
		{"question-preview-last", 4, `["Enter"]`},
		{"question-preview-last", 1, `["Up"],["Up"],["Up"],["Enter"]`},
		{"question-preview-single", 5, `["Down"],["Down"],["Down"],["Down"],["Enter"]`},
	}
	for _, tc := range cases {
		t.Run(tc.screen+"/"+strconv.Itoa(tc.option), func(t *testing.T) {
			tui := newPreviewTUI(t, tc.screen)
			f := newPreviewFixture(t, tui)
			if result := f.answer(t, f.dialog(t)["fingerprint"], tc.option, 200); result["ok"] != true {
				t.Fatalf("result=%v", result)
			}
			if got := strings.Join(keysSent(f), ","); got != tc.keys {
				t.Fatalf("keys=%s want %s", got, tc.keys)
			}
			f.locked(func() {
				if tui.chosen != tc.option {
					t.Fatalf("chose %d, want %d", tui.chosen, tc.option)
				}
			})
		})
	}
}

// 画面上最后一项和 Chat 同时带 ❯、光标其实在最后一项：往上一格落到了倒数第二项，和预期不符，停下不回车。
func TestPreviewAnswerStopsWhenTheCursorWasNotWhereItLooked(t *testing.T) {
	for _, option := range []int{1, 3, 4} {
		t.Run(strconv.Itoa(option), func(t *testing.T) {
			tui := newPreviewTUI(t, "question-preview-chat")
			tui.cursor, tui.ghost = tui.count, true
			f := newPreviewFixture(t, tui)
			result := f.answer(t, f.dialog(t)["fingerprint"], option, 409)
			if result["code"] != "answer_partial" || !strings.Contains(result["error"].(string), "没有按回车") {
				t.Fatalf("result=%v", result)
			}
			if got := strings.Join(keysSent(f), ","); got != `["Up"]` {
				t.Fatalf("keys=%s", got)
			}
			f.locked(func() {
				if tui.chosen != 0 {
					t.Fatalf("chose %d", tui.chosen)
				}
			})
		})
	}
}

// 移到半路终端里有人也按了方向键、或者换了一题：这一格核对不上就停，剩下的不按，不回车。
func TestPreviewAnswerStopsWhenTheScreenDisagrees(t *testing.T) {
	t.Run("cursor", func(t *testing.T) {
		tui := newPreviewTUI(t, "question-preview")
		f := newPreviewFixture(t, tui)
		f.endpoint.tui = func(keys []string, text string) string {
			tui.press([]string{"Down"}, "")
			return tui.press(keys, text)
		}
		if result := f.answer(t, f.dialog(t)["fingerprint"], 4, 409); result["code"] != "answer_partial" {
			t.Fatalf("result=%v", result)
		}
		if got := strings.Join(keysSent(f), ","); got != `["Down"]` {
			t.Fatalf("keys=%s", got)
		}
	})
	t.Run("question", func(t *testing.T) {
		f := newPreviewFixture(t, newPreviewTUI(t, "question-preview"))
		other := newPreviewTUI(t, "question-preview-last")
		f.endpoint.tui = func(keys []string, text string) string { return other.press(keys, text) }
		if result := f.answer(t, f.dialog(t)["fingerprint"], 3, 409); result["code"] != "answer_partial" {
			t.Fatalf("result=%v", result)
		}
		if got := strings.Join(keysSent(f), ","); got != `["Down"]` {
			t.Fatalf("keys=%s", got)
		}
	})
}

// 移光标的按键报错：结果不确定，不重按，也不回车。
func TestPreviewAnswerKeyFailureIsNotRetried(t *testing.T) {
	f := newPreviewFixture(t, newPreviewTUI(t, "question-preview"))
	f.endpoint.keysErr = errors.New("timeout")
	if result := f.answer(t, f.dialog(t)["fingerprint"], 3, 502); result["code"] != "answer_unknown" {
		t.Fatalf("result=%v", result)
	}
	if got := strings.Join(keysSent(f), ","); got != `["Down"]` {
		t.Fatalf("keys=%s", got)
	}
}

// 光标停在提问框的自由输入项（含打字后被替换的那一项）或计划的反馈项上时，文字直接送进对话框；
// 其余 Claude 对话框照常拦截，什么都不打。
func TestPromptGuardOnClaudeDialogs(t *testing.T) {
	for _, name := range []string{"question-typesomething", "question-typed", "plan-feedback", "plan-feedback-typed"} {
		t.Run("allows "+name, func(t *testing.T) {
			f := newPromptFixture(t, claudeScreen(t, name))
			f.prompt(t, map[string]any{"text": "请顺便加上类型注解", "submit": true, "client_msg_id": "m1"}, 200)
			if got := strings.Join(sentTexts(f.endpoint), ","); got != `请顺便加上类型注解|[],|["Enter"]` {
				t.Fatalf("sends=%q", got)
			}
		})
	}
	for _, name := range []string{"question-multi", "question-multi-step2", "question-multi-submit", "plan-dialog", "trust", "question-preview", "question-preview-last", "question-preview-chat"} {
		t.Run("refuses "+name, func(t *testing.T) {
			f := newPromptFixture(t, claudeScreen(t, name))
			result := f.prompt(t, map[string]any{"text": "1", "submit": true, "client_msg_id": "m1", "force": true}, 409)
			if dialog, _ := result["dialog"].(map[string]any); result["code"] != "pane_dialog" || dialog == nil || dialog["kind"] == nil {
				t.Fatalf("result=%v", result)
			}
			if len(f.endpoint.callsOf("pane.send_input")) != 0 {
				t.Fatal("text was typed into a dialog")
			}
		})
	}
	for _, name := range []string{"idle", "working-1"} {
		t.Run("sends into "+name, func(t *testing.T) {
			f := newPromptFixture(t, claudeScreen(t, name))
			f.prompt(t, map[string]any{"text": "继续", "submit": true, "client_msg_id": "m1"}, 200)
		})
	}
}

// Claude 多选题（真实画面，光标在自由项上也一样）：发送照样拒绝、不带卡片；卡片接口出多选卡片，
// 一键作答被拒绝，要走 /dialog/multi。
func TestPromptAndDialogOnClaudeMultiSelect(t *testing.T) {
	for _, name := range []string{"question-multiselect", "question-multiselect-typed"} {
		t.Run(name, func(t *testing.T) {
			screen := claudeScreen(t, name)
			f := newPromptFixture(t, screen)
			result := f.prompt(t, map[string]any{"text": "1", "submit": true, "client_msg_id": "m1", "force": true}, 409)
			if _, present := result["dialog"]; result["code"] != "pane_dialog" || present || !strings.Contains(result["error"].(string), "多选对话框") {
				t.Fatalf("result=%v", result)
			}
			dialog := f.dialog(t)
			if action, _ := dialog["action"].(map[string]any); dialog["kind"] != "question" || dialog["multiple"] != true || action["label"] != "Submit" || dialog["free_index"] != 5.0 || dialog["chat_index"] != 6.0 {
				t.Fatalf("dialog=%v", dialog)
			}
			if result := f.answer(t, dialog["fingerprint"], 1, 409); result["code"] != "dialog_unanswerable" {
				t.Fatalf("answer=%v", result)
			}
			if len(f.endpoint.callsOf("pane.send_input")) != 0 || len(keysSent(f)) != 0 {
				t.Fatal("something was typed into a multi-select dialog")
			}
		})
	}
}

// 布局变了、“Chat about this”上面是带说明的真实选项：光标停在它上面时照常拦截发送。
func TestPromptRefusesARealOptionAboveChat(t *testing.T) {
	lines := strings.Split(screenparse.Plain(claudeScreen(t, "question-multi")), "\n")
	if i := slices.Index(lines, "  3. Type something."); i >= 0 {
		lines = slices.Delete(lines, i, i+2) // 去掉“Type something.”和它下面的分隔线
	}
	screen := strings.NewReplacer("  4. Chat about this", "  3. Chat about this", "❯ 1. pytest", "  1. pytest", "  2. unittest", "❯ 2. unittest").Replace(strings.Join(lines, "\n"))
	if dialog := screenparse.ParseDialog(screen); dialog == nil || dialog.Kind != screenparse.KindQuestion || dialog.Selected() != 1 || dialog.FreeIndex != 0 || dialog.ChatIndex != 3 {
		t.Fatalf("dialog=%+v", dialog)
	}
	f := newPromptFixture(t, screen)
	if result := f.prompt(t, map[string]any{"text": "1", "submit": true, "client_msg_id": "m1"}, 409); result["code"] != "pane_dialog" {
		t.Fatalf("result=%v", result)
	}
	if len(f.endpoint.callsOf("pane.send_input")) != 0 {
		t.Fatal("text was typed into a dialog")
	}
}

// 两个浏览器同时作答同一个对话框：读屏核对到按键之间按 pane 串行，后一个读到的是前一个按键
// 之后的下一题，指纹不符，什么都不按。
func TestConcurrentAnswersPressKeysOnce(t *testing.T) {
	f := newPromptFixture(t, claudeScreen(t, "question-multi"))
	fingerprint := f.dialog(t)["fingerprint"]
	next := claudeScreen(t, "question-multi-step2")
	var once sync.Once
	f.endpoint.beforeKeys = func() {
		once.Do(func() {
			// 给另一个请求读屏的机会（不串行时它会在这时读到还没变的画面），然后这次按键生效。
			deadline := time.Now().Add(500 * time.Millisecond)
			for len(f.endpoint.callsOf("pane.read")) < 3 && time.Now().Before(deadline) {
				time.Sleep(5 * time.Millisecond)
			}
			f.endpoint.setScreen(next)
		})
	}
	results := make(chan map[string]any, 2)
	for range 2 {
		go func() {
			results <- requestJSONNoFatal(f.client, f.url("/dialog/answer"), f.csrf, map[string]any{"fingerprint": fingerprint, "option_index": 1})
		}()
	}
	first, second := <-results, <-results
	if len(keysSent(f)) != 1 {
		t.Fatalf("keys=%q", keysSent(f))
	}
	if !slices.Contains([]any{first["code"], second["code"]}, "dialog_changed") || (first["ok"] != true && second["ok"] != true) {
		t.Fatalf("first=%v second=%v", first, second)
	}
}

// 锁只管同一个 pane：一个 pane 的按键卡住时，另一个 pane 照常作答。
func TestAnswersOnDifferentPanesDoNotWait(t *testing.T) {
	f := newPromptFixture(t, claudeScreen(t, "question-multi"))
	fingerprint := f.dialog(t)["fingerprint"]
	entered, release := make(chan struct{}), make(chan struct{})
	var first atomic.Bool
	f.endpoint.beforeKeys = func() {
		// 只卡住第一次按键；sync.Once 会让后来的调用也等着，不能用。
		if first.CompareAndSwap(false, true) {
			close(entered)
			<-release
		}
	}
	defer close(release)
	go requestJSONNoFatal(f.client, f.url("/dialog/answer"), f.csrf, map[string]any{"fingerprint": fingerprint, "option_index": 1})
	<-entered
	other := make(chan map[string]any, 1)
	go func() {
		other <- requestJSONNoFatal(f.client, f.server+"/api/hosts/prompt-host/panes/"+url.PathEscape("w1:p2")+"/dialog/answer", f.csrf, map[string]any{"fingerprint": fingerprint, "option_index": 2})
	}()
	select {
	case result := <-other:
		if result["ok"] != true {
			t.Fatalf("other pane=%v", result)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("an answer on another pane waited for this pane's lock")
	}
}

// 作答锁按 host+pane 分开、等锁可以放弃，用完即删。
func TestPaneLocks(t *testing.T) {
	var locks paneLocks
	unlock, err := locks.lock(t.Context(), "h\x00p1")
	if err != nil {
		t.Fatal(err)
	}
	other, err := locks.lock(t.Context(), "h\x00p2")
	if err != nil {
		t.Fatal("another pane waited for the first pane's lock")
	}
	other()
	ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	if _, err := locks.lock(ctx, "h\x00p1"); err == nil {
		t.Fatal("the same pane was locked twice")
	}
	unlock()
	again, err := locks.lock(t.Context(), "h\x00p1")
	if err != nil {
		t.Fatal(err)
	}
	again()
	if len(locks.locks) != 0 {
		t.Fatalf("locks left behind: %v", locks.locks)
	}
}

// 光标停在自由输入项上时不按数字键。
func TestDialogKeysFromAFreeTextCursor(t *testing.T) {
	dialog := &screenparse.Dialog{Numbered: true, FreeText: true, Options: []screenparse.Option{{Index: 1}, {Index: 2}, {Index: 3, Selected: true}, {Index: 4}}}
	if got := strings.Join(dialogKeys(dialog, 1), ","); got != "Up,Up,Enter" {
		t.Fatalf("keys=%s", got)
	}
	if got := strings.Join(dialogKeys(dialog, 4), ","); got != "Down,Enter" {
		t.Fatalf("keys=%s", got)
	}
}
