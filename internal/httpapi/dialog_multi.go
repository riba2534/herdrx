package httpapi

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/riba2534/herdrx/internal/herdr"
	"github.com/riba2534/herdrx/internal/screenparse"
)

// 多选题作答：卡片在本地改好勾选和自由项的字，一次提交。数字键是切换，按两次就抵消，所以服务端
// 在 pane 锁里逐个按键，每按一个都读屏核对到位再按下一个；对不上就停，不重按。带预览的单选题
// 移动光标也走同一套逐键核对（见 dialog.go）。

const (
	// 读屏、核对与全部按键的总预算。
	paneMultiTimeout = 30 * time.Second
	// 每按一个键后隔多久读一次屏、最多等多久画面到位。
	stepPoll = 100 * time.Millisecond
	stepWait = 2 * time.Second
)

// multiCursor 是光标从上往下数在第几行：选项和自由项就是编号，动作行是自由项编号加一，Chat 再加一。
func multiCursor(dialog *screenparse.Dialog) int {
	if dialog.Action.Selected {
		return dialog.FreeIndex + 1
	}
	if i := dialog.Selected(); i < len(dialog.Options)-1 {
		return dialog.Options[i].Index
	}
	return dialog.FreeIndex + 2
}

// stepMismatch 表示某一步按下后画面没有变成预期的样子，step 是这一步。
type stepMismatch struct{ step string }

func (m *stepMismatch) Error() string { return m.step + " 之后终端画面和预期不一致" }

// stepAnswer 按键并逐步核对。dialog 是最近一次核对过的画面，done 是已经确认到位的步骤。
type stepAnswer struct {
	ctx      context.Context
	endpoint herdr.Endpoint
	paneID   string
	dialog   *screenparse.Dialog
	done     []string
}

// press 按键（text 不为空时改为打字，不带回车），再读屏等 want 成立。按键或读屏出错时原样返回，
// 表示结果不确定；画面一直对不上时返回 *stepMismatch。
func (m *stepAnswer) press(step string, keys []string, text string, want func(*screenparse.Dialog) bool) error {
	var err error
	if text != "" {
		_, err = m.endpoint.Call(m.ctx, "pane.send_input", map[string]any{"pane_id": m.paneID, "text": text, "keys": []string{}})
	} else {
		_, err = m.endpoint.Call(m.ctx, "pane.send_keys", map[string]any{"pane_id": m.paneID, "keys": keys})
	}
	if err != nil {
		return err
	}
	deadline := time.Now().Add(stepWait)
	for {
		select {
		case <-m.ctx.Done():
			return m.ctx.Err()
		case <-time.After(stepPoll):
		}
		screen, err := readVisibleScreen(m.ctx, m.endpoint, m.paneID)
		if err != nil {
			return err
		}
		if dialog := screenparse.ParseDialog(screen); want(dialog) {
			m.dialog = dialog
			return nil
		}
		if time.Now().After(deadline) {
			return &stepMismatch{step}
		}
	}
}

// still 要求还是同一页，勾选、自由项的字和光标正好是给定的样子。
func (m *stepAnswer) still(checked []int, input string, cursor int) func(*screenparse.Dialog) bool {
	fingerprint := m.dialog.Fingerprint
	return func(dialog *screenparse.Dialog) bool {
		return dialog != nil && dialog.Action != nil && dialog.Fingerprint == fingerprint && slices.Equal(dialog.Checked, checked) && dialog.FreeInput == input && multiCursor(dialog) == cursor
	}
}

// moveTo 用 ↑/↓ 一格一格把光标移到第 to 行（见 multiCursor），每格都核对。
func (m *stepAnswer) moveTo(to int) error {
	for cursor := multiCursor(m.dialog); cursor != to; cursor = multiCursor(m.dialog) {
		key, next := "Down", cursor+1
		if cursor > to {
			key, next = "Up", cursor-1
		}
		if err := m.press("移动光标", []string{key}, "", m.still(m.dialog.Checked, m.dialog.FreeInput, next)); err != nil {
			return err
		}
	}
	return nil
}

// leave 按完后要离开这一页：进了下一题或确认页（指纹变了），或者对话框没了。
func (m *stepAnswer) leave(step string, keys []string) error {
	fingerprint := m.dialog.Fingerprint
	return m.press(step, keys, "", func(dialog *screenparse.Dialog) bool {
		return dialog == nil || dialog.Fingerprint != fingerprint
	})
}

func (a *API) answerPaneMultiDialog(writer http.ResponseWriter, request *http.Request) {
	host, paneID, ok := a.paneTarget(writer, request)
	if !ok {
		return
	}
	var input struct {
		Fingerprint string `json:"fingerprint"`
		Base        struct {
			Checked  []int  `json:"checked"`
			FreeText string `json:"free_text"`
		} `json:"base"`
		Checked  []int  `json:"checked"`
		FreeText string `json:"free_text"`
		Then     string `json:"then"`
	}
	if err := decodeJSON(request, &input); err != nil || input.Fingerprint == "" || len(input.Fingerprint) > 64 || (input.Then != "advance" && input.Then != "chat") {
		writeError(writer, http.StatusBadRequest, "invalid_request", "回答内容无效，请刷新卡片后重新选择")
		return
	}
	for _, list := range []*[]int{&input.Base.Checked, &input.Checked} {
		slices.Sort(*list)
		*list = slices.Compact(*list)
	}
	switch {
	case strings.ContainsAny(input.FreeText, "\r\n") || strings.TrimSpace(input.FreeText) != input.FreeText:
		// 换行会提交整页；首尾空格读屏看不出来，核对不了。
		writeError(writer, http.StatusBadRequest, "invalid_request", "自己填写的内容不能换行，也不能以空格开头或结尾，请修改后重新提交")
		return
	case input.Then == "chat" && (!slices.Equal(input.Checked, input.Base.Checked) || input.FreeText != input.Base.FreeText):
		writeError(writer, http.StatusBadRequest, "invalid_request", "选「Chat about this」时勾选不会提交，请先撤销卡片上的改动")
		return
	}
	ctx, cancel := context.WithTimeout(request.Context(), paneMultiTimeout)
	defer cancel()
	unlock, err := a.prompts.answers.lock(ctx, host.ID+"\x00"+paneID)
	if err != nil {
		writeError(writer, http.StatusConflict, "dialog_busy", "另一次作答还没结束，这次什么都没有按。请刷新卡片后重试")
		return
	}
	defer unlock()
	endpoint, text, ok := a.openPaneScreen(ctx, writer, host, paneID)
	if !ok {
		return
	}
	defer endpoint.Close()
	dialog := screenparse.ParseDialog(text)
	switch {
	case dialog == nil:
		writeError(writer, http.StatusConflict, "dialog_gone", "对话框已经关闭（可能已在电脑上回答），这次什么都没有按")
		return
	case dialog.Action == nil || dialog.Fingerprint != input.Fingerprint:
		writeError(writer, http.StatusConflict, "dialog_changed", "对话框已变化，请重新选择")
		return
	case !slices.Equal(dialog.Checked, input.Base.Checked) || dialog.FreeInput != input.Base.FreeText:
		writeError(writer, http.StatusConflict, "dialog_changed", "终端里的勾选或文字变了，这次什么都没有按。卡片已按终端刷新，请核对后重新提交")
		return
	case dialog.ChatIndex > 9:
		writeError(writer, http.StatusConflict, "dialog_unanswerable", "选项超过 9 个，数字键有歧义，请在终端里操作")
		return
	}
	for _, index := range input.Checked {
		if index < 1 || index > dialog.FreeIndex {
			writeError(writer, http.StatusBadRequest, "invalid_option", "没有这个选项，请刷新卡片后重新选择")
			return
		}
	}
	// 终端里已经有的字只能勾或不勾；空的自由项打了字自动勾上，没字的勾不进答案，两头都要对上。
	typing := dialog.FreeInput == "" && input.FreeText != ""
	switch {
	case dialog.FreeInput != "" && input.FreeText != dialog.FreeInput:
		writeError(writer, http.StatusBadRequest, "invalid_request", "终端里已经填了字，卡片里不能改。要改请到终端里改")
		return
	case dialog.FreeInput == "" && slices.Contains(input.Checked, dialog.FreeIndex) != typing:
		writeError(writer, http.StatusBadRequest, "invalid_request", "自己填写的一项有字才算勾上，请刷新卡片后重新提交")
		return
	case typing && !dialog.FreeTextFits(input.FreeText):
		// 打进去才发现折了行就核对不了，还得到终端里删字：按画面宽度先估算，放不下一个键都不按。
		writeError(writer, http.StatusBadRequest, "free_text_too_long", "自己填写的内容太长，终端里这一行放不下（最多约 "+strconv.Itoa(dialog.FreeTextRoom())+" 个英文字符，中文字算两个），这次什么都没有按。请改短后重新提交，或到终端里填写")
		return
	}
	var toggles []int
	for index := 1; index <= dialog.FreeIndex; index++ {
		if slices.Contains(dialog.Checked, index) != slices.Contains(input.Checked, index) && !(typing && index == dialog.FreeIndex) {
			toggles = append(toggles, index)
		}
	}

	// 按键序列不随浏览器断开截断，但随访问授权撤销停止。
	keysCtx, releaseKeys, err := a.inputContext(request, host.ID, paneMultiTimeout)
	if err != nil {
		a.authenticationError(writer, err)
		return
	}
	defer releaseKeys()
	freeChars := 0
	if typing {
		freeChars = utf8.RuneCountInString(input.FreeText)
	}
	a.audit(request.WithContext(keysCtx), "pane.dialog_answer", "host", host.ID, map[string]any{"pane_id": paneID, "multiple": true, "toggle": toggles, "free_chars": freeChars, "then": input.Then})

	answer := &stepAnswer{ctx: keysCtx, endpoint: endpoint, paneID: paneID, dialog: dialog}
	err = func() error {
		// 数字键只在光标停在真实选项上时切换勾选：在自由项上会打进文字，在动作行上没反应。
		if (len(toggles) > 0 || input.Then == "chat") && multiCursor(dialog) >= dialog.FreeIndex {
			if err := answer.moveTo(dialog.FreeIndex - 1); err != nil {
				return err
			}
		}
		for _, index := range toggles {
			step := "勾选 " + strconv.Itoa(index)
			if slices.Contains(answer.dialog.Checked, index) {
				step = "取消勾选 " + strconv.Itoa(index)
			}
			checked := toggled(answer.dialog.Checked, index)
			if err := answer.press(step, []string{strconv.Itoa(index)}, "", answer.still(checked, answer.dialog.FreeInput, multiCursor(answer.dialog))); err != nil {
				return err
			}
			answer.done = append(answer.done, step)
		}
		if typing {
			if err := answer.moveTo(dialog.FreeIndex); err != nil {
				return err
			}
			// 不带回车：回车会取消自由项的勾。
			if err := answer.press("填写自己的答案", nil, input.FreeText, answer.still(toggled(answer.dialog.Checked, dialog.FreeIndex), input.FreeText, dialog.FreeIndex)); err != nil {
				return err
			}
			answer.done = append(answer.done, "填写自己的答案")
		}
		if input.Then == "chat" {
			return answer.leave("选「Chat about this」", []string{strconv.Itoa(dialog.ChatIndex)})
		}
		if err := answer.moveTo(dialog.FreeIndex + 1); err != nil {
			return err
		}
		return answer.leave("按「"+dialog.Action.Label+"」", []string{"Enter"})
	}()
	var mismatch *stepMismatch
	switch {
	case err == nil:
		writeJSON(writer, http.StatusOK, map[string]any{"ok": true})
	case errors.As(err, &mismatch):
		message := mismatch.Error() + "，剩下的没有按。请打开终端查看后接着处理"
		if len(answer.done) > 0 {
			message = "已经确认按好的：" + strings.Join(answer.done, "、") + "。" + message
		}
		writeJSON(writer, http.StatusConflict, map[string]any{"code": "answer_partial", "error": message, "done": answer.done})
	default:
		writeJSON(writer, http.StatusBadGateway, map[string]any{"code": "answer_unknown", "error": "按键结果不确定，不会自动重试。请先查看终端再决定下一步", "done": answer.done})
	}
}

// toggled 返回切换 index 之后的勾选（升序）。
func toggled(checked []int, index int) []int {
	if i := slices.Index(checked, index); i >= 0 {
		return slices.Delete(slices.Clone(checked), i, i+1)
	}
	out := append(slices.Clone(checked), index)
	slices.Sort(out)
	return out
}
