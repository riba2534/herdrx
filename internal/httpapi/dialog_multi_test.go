package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/riba2534/herdrx/internal/store"
)

// multiTUI 按 Claude Code 2.1.311、2.1.331 实测的按键规则模拟多选页：数字切换对应项、光标不动；光标在
// 自由项上时数字和文字都打进去并自动勾上；动作行上数字没反应；↓ 依次经过选项、自由项、动作行、Chat，
// 第 1 项上按 ↑ 绕到自由项；动作行或 Chat 上回车、或者按 Chat 的编号都会离开这一页，画面换成 after。
type multiTUI struct {
	labels  []string
	action  string
	checked map[int]bool
	free    string
	cursor  int // 第几行，同 multiCursor
	after   string
	left    string // 怎么离开的：action 或 chat
	// pages 大于 0 时标签行上有这么多道一字不差的题（带 ANSI 高亮第 page 道），动作行上回车翻到下一道，
	// 最后一道才离开。
	pages, page int
}

func newMultiTUI(action string, checked ...int) *multiTUI {
	m := &multiTUI{labels: []string{"lint", "typecheck", "unit test", "e2e"}, action: action, checked: map[int]bool{}, cursor: 1, after: idleScreen}
	for _, index := range checked {
		m.checked[index] = true
	}
	return m
}

func (m *multiTUI) freeIndex() int { return len(m.labels) + 1 }

func (m *multiTUI) press(keys []string, text string) string {
	free := m.freeIndex()
	if m.left != "" {
		return m.after
	}
	if text != "" && m.cursor == free {
		m.free += text
		m.checked[free] = true
	}
	for _, key := range keys {
		switch {
		case key == "Up" && m.cursor == 1:
			m.cursor = free
		case key == "Up":
			m.cursor--
		case key == "Down":
			m.cursor = min(m.cursor+1, free+2)
		case key == "Enter" && m.cursor == free+1 && m.page+1 < m.pages:
			m.page, m.checked, m.free, m.cursor = m.page+1, map[int]bool{}, "", 1
		case key == "Enter" && m.cursor == free+1:
			m.left = "action"
		case key == "Enter" && m.cursor == free+2:
			m.left = "chat"
		case key == "Enter":
			m.checked[m.cursor] = !m.checked[m.cursor]
		case m.cursor == free:
			m.free += key
			m.checked[free] = true
		case m.cursor == free+1:
		case key == strconv.Itoa(free+1):
			m.left = "chat"
		default:
			index, _ := strconv.Atoi(key)
			m.checked[index] = !m.checked[index]
		}
	}
	return m.screen()
}

func (m *multiTUI) screen() string {
	if m.left != "" {
		return m.after
	}
	free := m.freeIndex()
	row := func(index int, label string) string {
		prefix, box := "  ", "[ ]"
		if m.cursor == index {
			prefix = "❯ "
		}
		if m.checked[index] {
			box = "[✔]"
		}
		return prefix + strconv.Itoa(index) + ". " + box + " " + label
	}
	tabs := "←  ☐ 检查项  ✔ Submit  →"
	if m.pages > 0 {
		tabs = "← "
		for page := range m.pages {
			if page == m.page {
				tabs += "\x1b[48;2;177;185;249m ☐ 检查项 \x1b[0m"
			} else {
				tabs += " ☐ 检查项 "
			}
		}
		tabs += " ✔ Submit  →"
	}
	rows := []string{promptRule, tabs, "", "这次要跑哪些检查？", ""}
	for i, label := range m.labels {
		rows = append(rows, row(i+1, label), "         "+label+" 的说明")
	}
	freeLabel, action, chat := m.free, "     "+m.action, "  "+strconv.Itoa(free+1)+". Chat about this"
	if freeLabel == "" {
		freeLabel = "Type something"
	}
	if m.cursor == free+1 {
		action = "❯    " + m.action
	}
	if m.cursor == free+2 {
		chat = "❯ " + chat[2:]
	}
	rows = append(rows, row(free, freeLabel), action, promptRule, chat, "", "Enter to select · ↑/↓ to navigate · ctrl+g to edit in Vim · Esc to cancel")
	return promptScreen(rows...)
}

func newMultiFixture(t *testing.T, tui *multiTUI) *promptFixture {
	t.Helper()
	f := newPromptFixture(t, tui.screen())
	f.endpoint.tui = tui.press
	return f
}

// locked 在测试端点的锁里读模型，按键都在这把锁里改模型。
func (f *promptFixture) locked(read func()) {
	f.endpoint.mu.Lock()
	defer f.endpoint.mu.Unlock()
	read()
}

// multiBody 照卡片的做法组请求：base 取 GET /dialog 读到的勾选和文字。
func (f *promptFixture) multiBody(t *testing.T, checked []int, freeText, then string) map[string]any {
	t.Helper()
	dialog := f.dialog(t)
	if dialog == nil || dialog["multiple"] != true || dialog["action"] == nil {
		t.Fatalf("dialog=%v", dialog)
	}
	return map[string]any{"fingerprint": dialog["fingerprint"], "base": map[string]any{"checked": dialog["checked"], "free_text": dialog["free_text"]}, "checked": checked, "free_text": freeText, "then": then}
}

func (f *promptFixture) multi(t *testing.T, body map[string]any, want int) map[string]any {
	t.Helper()
	return postJSON(t, f.client, f.url("/dialog/multi"), f.csrf, body, want)
}

// 按编号从小到大逐个切换勾选，再从光标处 ↓ 到动作行回车。“Next”和“Submit”一样。
func TestMultiAnswerTogglesWithDigitsAndAdvances(t *testing.T) {
	for _, action := range []string{"Submit", "Next"} {
		t.Run(action, func(t *testing.T) {
			tui := newMultiTUI(action, 1)
			f := newMultiFixture(t, tui)
			if result := f.multi(t, f.multiBody(t, []int{3, 2}, "", "advance"), 200); result["ok"] != true {
				t.Fatalf("result=%v", result)
			}
			if got := strings.Join(keysSent(f), ","); got != `["1"],["2"],["3"],["Down"],["Down"],["Down"],["Down"],["Down"],["Enter"]` {
				t.Fatalf("keys=%s", got)
			}
			f.locked(func() {
				if tui.left != "action" || tui.checked[1] || !tui.checked[2] || !tui.checked[3] || tui.checked[4] {
					t.Fatalf("tui=%+v", tui)
				}
			})
			if len(f.endpoint.callsOf("pane.send_input")) != 0 {
				t.Fatal("nothing was meant to be typed")
			}
		})
	}
}

// 相邻两题一字不差：按「Next」后标签行的高亮挪到下一题，指纹跟着变，算翻过去了。
func TestMultiAnswerAdvancesToAnIdenticalNextPage(t *testing.T) {
	tui := newMultiTUI("Next")
	tui.pages = 2
	f := newMultiFixture(t, tui)
	first := f.dialog(t)["fingerprint"]
	if result := f.multi(t, f.multiBody(t, []int{1}, "", "advance"), 200); result["ok"] != true {
		t.Fatalf("result=%v", result)
	}
	f.locked(func() {
		if tui.page != 1 || tui.left != "" || tui.checked[1] {
			t.Fatalf("tui=%+v", tui)
		}
	})
	if second := f.dialog(t)["fingerprint"]; second == first {
		t.Fatalf("both pages have fingerprint %v", first)
	}
}

// 光标在自由项或动作行上时数字不切换勾选：先 ↑ 到最后一个真实选项。
func TestMultiAnswerMovesOffTheFreeOptionFirst(t *testing.T) {
	for cursor, keys := range map[int]string{
		5: `["Up"],["2"],["Down"],["Down"],["Enter"]`,
		6: `["Up"],["Up"],["2"],["Down"],["Down"],["Enter"]`,
		7: `["Up"],["Up"],["Up"],["2"],["Down"],["Down"],["Enter"]`,
	} {
		t.Run(strconv.Itoa(cursor), func(t *testing.T) {
			tui := newMultiTUI("Submit")
			tui.cursor = cursor
			f := newMultiFixture(t, tui)
			f.multi(t, f.multiBody(t, []int{2}, "", "advance"), 200)
			if got := strings.Join(keysSent(f), ","); got != keys {
				t.Fatalf("keys=%s", got)
			}
		})
	}
}

// 空的自由项：移过去只打字不带回车（回车会取消勾）；勾选先按，那时光标不在自由项上。
func TestMultiAnswerTypesIntoTheEmptyFreeOption(t *testing.T) {
	tui := newMultiTUI("Submit")
	f := newMultiFixture(t, tui)
	f.multi(t, f.multiBody(t, []int{1, 5}, "smoke 冒烟", "advance"), 200)
	if got := strings.Join(keysSent(f), ","); got != `["1"],["Down"],["Down"],["Down"],["Down"],["Down"],["Enter"]` {
		t.Fatalf("keys=%s", got)
	}
	if got := strings.Join(sentTexts(f.endpoint), ","); got != `smoke 冒烟|[]` {
		t.Fatalf("sends=%s", got)
	}
	f.locked(func() {
		if tui.free != "smoke 冒烟" || !tui.checked[1] || !tui.checked[5] || tui.left != "action" {
			t.Fatalf("tui=%+v", tui)
		}
	})
	entries, err := f.db.ListAudit(context.Background(), store.AuditFilter{Page: store.Page{Limit: 20}, Action: "pane.dialog_answer"})
	if err != nil || len(entries) != 1 {
		t.Fatalf("entries=%+v err=%v", entries, err)
	}
	for _, want := range []string{`"multiple":true`, `"toggle":[1]`, `"free_chars":8`, `"then":"advance"`} {
		if !strings.Contains(string(entries[0].Details), want) {
			t.Fatalf("audit=%s", entries[0].Details)
		}
	}
	if strings.Contains(string(entries[0].Details), "smoke") {
		t.Fatalf("the audit must not keep the text: %s", entries[0].Details)
	}
}

// 自由项里打的字一行放不下（按画面宽度估算，中文字算两列）：一个键都不按，说明最多能打多少；
// 正好放得下的照常打。
func TestMultiAnswerRefusesFreeTextWiderThanTheLine(t *testing.T) {
	tui := newMultiTUI("Submit")
	f := newMultiFixture(t, tui)
	for _, text := range []string{strings.Repeat("a", 30), strings.Repeat("冒", 15)} {
		result := f.multi(t, f.multiBody(t, []int{1, 5}, text, "advance"), 400)
		if result["code"] != "free_text_too_long" || !strings.Contains(result["error"].(string), "最多约 29 个英文字符") {
			t.Fatalf("%s: result=%v", text, result)
		}
	}
	if len(keysSent(f)) != 0 || len(f.endpoint.callsOf("pane.send_input")) != 0 {
		t.Fatalf("keys=%q", keysSent(f))
	}
	fits := strings.Repeat("冒", 14) + "a"
	f.multi(t, f.multiBody(t, []int{1, 5}, fits, "advance"), 200)
	f.locked(func() {
		if tui.free != fits || tui.left != "action" {
			t.Fatalf("tui=%+v", tui)
		}
	})
}

// 终端里已经填了字：只能用编号勾或不勾，不能改字。
func TestMultiAnswerKeepsTextAlreadyInTheTerminal(t *testing.T) {
	tui := newMultiTUI("Submit", 5)
	tui.free = "已有"
	f := newMultiFixture(t, tui)
	if result := f.multi(t, f.multiBody(t, []int{5}, "改掉", "advance"), 400); result["code"] != "invalid_request" {
		t.Fatalf("result=%v", result)
	}
	f.multi(t, f.multiBody(t, nil, "已有", "advance"), 200)
	if got := strings.Join(keysSent(f), ","); got != `["5"],["Down"],["Down"],["Down"],["Down"],["Down"],["Enter"]` {
		t.Fatalf("keys=%s", got)
	}
	f.locked(func() {
		if tui.free != "已有" || tui.checked[5] {
			t.Fatalf("tui=%+v", tui)
		}
	})
}

// 勾着但没字的自由项不进答案：卡片按没勾提交，不为它按键。
func TestMultiAnswerLeavesAnEmptyCheckedFreeOption(t *testing.T) {
	tui := newMultiTUI("Submit", 5)
	f := newMultiFixture(t, tui)
	body := f.multiBody(t, []int{2}, "", "advance")
	if base := body["base"].(map[string]any); base["checked"] != nil {
		t.Fatalf("base=%v", base)
	}
	f.multi(t, body, 200)
	if got := strings.Join(keysSent(f), ","); got != `["2"],["Down"],["Down"],["Down"],["Down"],["Down"],["Enter"]` {
		t.Fatalf("keys=%s", got)
	}
}

// Chat：光标不在自由项上时按 Chat 的编号，勾选不提交。
func TestMultiAnswerChat(t *testing.T) {
	tui := newMultiTUI("Next", 1)
	tui.cursor = 5
	f := newMultiFixture(t, tui)
	if result := f.multi(t, f.multiBody(t, []int{1, 2}, "", "chat"), 400); result["code"] != "invalid_request" {
		t.Fatalf("result=%v", result)
	}
	f.multi(t, f.multiBody(t, []int{1}, "", "chat"), 200)
	if got := strings.Join(keysSent(f), ","); got != `["Up"],["6"]` {
		t.Fatalf("keys=%s", got)
	}
	f.locked(func() {
		if tui.left != "chat" {
			t.Fatalf("tui=%+v", tui)
		}
	})
}

// 真实画面：光标在“Next”上、勾选不变，只按一次回车，翻到确认页。
func TestMultiAnswerOnTheRecordedScreen(t *testing.T) {
	f := newPromptFixture(t, claudeScreen(t, "question-multiselect-next"))
	review := claudeScreen(t, "question-multi-submit")
	f.endpoint.tui = func([]string, string) string { return review }
	body := f.multiBody(t, []int{1}, "", "advance")
	if base := body["base"].(map[string]any); !slices.Equal(base["checked"].([]any), []any{1.0}) {
		t.Fatalf("base=%v", base)
	}
	f.multi(t, body, 200)
	if got := strings.Join(keysSent(f), ","); got != `["Enter"]` {
		t.Fatalf("keys=%s", got)
	}
}

// 作答前核对：终端里的勾选或字变了、换了一题、对话框没了，一个键都不按。
func TestMultiAnswerChecksTheScreenBeforePressing(t *testing.T) {
	tui := newMultiTUI("Submit", 1)
	f := newMultiFixture(t, tui)
	body := f.multiBody(t, []int{2}, "", "advance")
	f.locked(func() { f.endpoint.screen = tui.press([]string{"3"}, "") })
	if result := f.multi(t, body, 409); result["code"] != "dialog_changed" || !strings.Contains(result["error"].(string), "终端里的勾选") {
		t.Fatalf("result=%v", result)
	}
	f.endpoint.setScreen(claudeScreen(t, "question-multiselect-second"))
	if result := f.multi(t, body, 409); result["code"] != "dialog_changed" {
		t.Fatalf("result=%v", result)
	}
	f.endpoint.setScreen(claudeScreen(t, "question-multi"))
	if result := f.multi(t, body, 409); result["code"] != "dialog_changed" {
		t.Fatalf("result=%v", result)
	}
	f.endpoint.setScreen(idleScreen)
	if result := f.multi(t, body, 409); result["code"] != "dialog_gone" {
		t.Fatalf("result=%v", result)
	}
	if len(keysSent(f)) != 0 || len(f.endpoint.callsOf("pane.send_input")) != 0 {
		t.Fatalf("keys=%q", keysSent(f))
	}
}

func TestMultiAnswerRejectsBadInputWithoutPressing(t *testing.T) {
	f := newMultiFixture(t, newMultiTUI("Submit"))
	body := func(edit func(map[string]any)) map[string]any {
		value := f.multiBody(t, []int{1}, "", "advance")
		edit(value)
		return value
	}
	for name, tc := range map[string]struct {
		body map[string]any
		code string
	}{
		"then":             {body(func(b map[string]any) { b["then"] = "submit" }), "invalid_request"},
		"newline":          {body(func(b map[string]any) { b["checked"], b["free_text"] = []int{5}, "a\nb" }), "invalid_request"},
		"padded":           {body(func(b map[string]any) { b["checked"], b["free_text"] = []int{5}, "a " }), "invalid_request"},
		"text unchecked":   {body(func(b map[string]any) { b["free_text"] = "smoke" }), "invalid_request"},
		"checked no text":  {body(func(b map[string]any) { b["checked"] = []int{5} }), "invalid_request"},
		"chat option":      {body(func(b map[string]any) { b["checked"] = []int{6} }), "invalid_option"},
		"zero":             {body(func(b map[string]any) { b["checked"] = []int{0} }), "invalid_option"},
		"no fingerprint":   {body(func(b map[string]any) { delete(b, "fingerprint") }), "invalid_request"},
		"long fingerprint": {body(func(b map[string]any) { b["fingerprint"] = strings.Repeat("a", 65) }), "invalid_request"},
	} {
		if result := f.multi(t, tc.body, 400); result["code"] != tc.code {
			t.Errorf("%s: result=%v", name, result)
		}
	}
	postJSON(t, f.client, f.url("/dialog/multi"), "", f.multiBody(t, []int{1}, "", "advance"), 403)
	if len(keysSent(f)) != 0 || len(f.endpoint.callsOf("pane.send_input")) != 0 {
		t.Fatalf("keys=%q", keysSent(f))
	}
}

// 编号超过 9：数字键有歧义，不按。
func TestMultiAnswerRefusesMoreThanNineNumbers(t *testing.T) {
	tui := newMultiTUI("Submit")
	tui.labels = append(tui.labels, "a", "b", "c", "d", "e")
	f := newMultiFixture(t, tui)
	if result := f.multi(t, f.multiBody(t, []int{1}, "", "advance"), 409); result["code"] != "dialog_unanswerable" {
		t.Fatalf("result=%v", result)
	}
	if len(keysSent(f)) != 0 {
		t.Fatalf("keys=%q", keysSent(f))
	}
}

// 按键过程中终端里有人按了别的数字：这一步核对不上就停，剩下的不按。
func TestMultiAnswerStopsWhenTheScreenDisagrees(t *testing.T) {
	tui := newMultiTUI("Submit")
	f := newMultiFixture(t, tui)
	f.endpoint.tui = func(keys []string, text string) string {
		if slices.Equal(keys, []string{"2"}) {
			tui.press([]string{"4"}, "")
		}
		return tui.press(keys, text)
	}
	result := f.multi(t, f.multiBody(t, []int{1, 2, 3}, "", "advance"), 409)
	if result["code"] != "answer_partial" || !slices.Equal(result["done"].([]any), []any{"勾选 1"}) || !strings.Contains(result["error"].(string), "已经确认按好的：勾选 1。勾选 2 之后") {
		t.Fatalf("result=%v", result)
	}
	if got := strings.Join(keysSent(f), ","); got != `["1"],["2"]` {
		t.Fatalf("keys=%s", got)
	}
}

// 按键报错：结果不确定，不重按。
func TestMultiAnswerKeyFailureIsNotRetried(t *testing.T) {
	f := newMultiFixture(t, newMultiTUI("Submit"))
	f.endpoint.keysErr = errors.New("timeout")
	if result := f.multi(t, f.multiBody(t, []int{1, 2}, "", "advance"), 502); result["code"] != "answer_unknown" {
		t.Fatalf("result=%v", result)
	}
	if len(keysSent(f)) != 1 {
		t.Fatalf("keys=%q", keysSent(f))
	}
}

// 按键中途访问被撤销：停在当前这一步。
func TestMultiAnswerStopsWhenAccessIsRevoked(t *testing.T) {
	f := newMultiFixture(t, newMultiTUI("Submit"))
	presses := 0
	f.endpoint.beforeKeys = func() {
		if presses++; presses == 2 {
			f.revoke(t)
		}
	}
	if result := f.multi(t, f.multiBody(t, []int{1, 2}, "", "advance"), 502); result["code"] != "answer_unknown" {
		t.Fatalf("result=%v", result)
	}
	if got := strings.Join(keysSent(f), ","); got != `["1"]` {
		t.Fatalf("keys were pressed after revocation: %s", got)
	}
}

// 浏览器在按键中途断开：照样按完。
func TestMultiAnswerCompletesWhenTheBrowserLeaves(t *testing.T) {
	tui := newMultiTUI("Submit")
	f := newMultiFixture(t, tui)
	body := f.multiBody(t, []int{2}, "", "advance")
	ctx, cancel := context.WithCancel(t.Context())
	f.endpoint.beforeKeys = func() { cancel() }
	encoded, _ := json.Marshal(body)
	request, _ := http.NewRequestWithContext(ctx, http.MethodPost, f.url("/dialog/multi"), strings.NewReader(string(encoded)))
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Origin", "http://example.test")
	request.Header.Set("X-CSRF-Token", f.csrf)
	if response, err := f.client.Do(request); err == nil {
		response.Body.Close()
	}
	deadline := time.Now().Add(10 * time.Second)
	left := ""
	for left == "" && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
		f.locked(func() { left = tui.left })
	}
	if got := strings.Join(keysSent(f), ","); left != "action" || got != `["2"],["Down"],["Down"],["Down"],["Down"],["Down"],["Enter"]` {
		t.Fatalf("left=%q keys=%s", left, got)
	}
}

// 两个浏览器同时提交同一张卡片：按 pane 串行，后一个读到的是翻页之后的画面，什么都不按。
func TestConcurrentMultiAnswersPressOnce(t *testing.T) {
	f := newMultiFixture(t, newMultiTUI("Submit"))
	body := f.multiBody(t, []int{2}, "", "advance")
	results := make(chan map[string]any, 2)
	for range 2 {
		go func() { results <- requestJSONNoFatal(f.client, f.url("/dialog/multi"), f.csrf, body) }()
	}
	first, second := <-results, <-results
	if !slices.Contains([]any{first["code"], second["code"]}, "dialog_gone") || (first["ok"] != true && second["ok"] != true) {
		t.Fatalf("first=%v second=%v", first, second)
	}
	if got := strings.Join(keysSent(f), ","); got != `["2"],["Down"],["Down"],["Down"],["Down"],["Down"],["Enter"]` {
		t.Fatalf("keys=%s", got)
	}
}
