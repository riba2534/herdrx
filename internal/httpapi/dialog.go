package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/riba2534/herdrx/internal/herdr"
	"github.com/riba2534/herdrx/internal/screenparse"
	"github.com/riba2534/herdrx/internal/store"
)

// 对话框卡片：服务端读一屏 pane（visible + ANSI），由 screenparse 认出底部的选择对话框。
// 回答前再读一次，指纹不等或对话框没了就拒绝，什么都不按；按键结果不确定也不重试。
// 认不出的对话框不出卡片，用户回终端操作。

// 读屏与回答的总预算。
const paneDialogTimeout = 15 * time.Second

// paneTarget 校验主机归属与 pane id；失败时已写好响应。
func (a *API) paneTarget(writer http.ResponseWriter, request *http.Request) (store.Host, string, bool) {
	host, err := a.ownedHost(request)
	if err != nil {
		writeError(writer, http.StatusNotFound, "host_not_found", "主机不存在或无权访问")
		return store.Host{}, "", false
	}
	// chi 会保留转义后的路径参数（真实 pane id 含 ':'）。
	paneID := chi.URLParam(request, "paneID")
	if request.URL.RawPath != "" {
		paneID, err = url.PathUnescape(paneID)
	}
	if err != nil || !safePaneID.MatchString(paneID) {
		writeError(writer, http.StatusBadRequest, "invalid_pane_id", "终端编号无效，请刷新工作台后重试")
		return store.Host{}, "", false
	}
	return host, paneID, true
}

// readVisibleScreen 读 pane 当前可见的一屏，保留颜色（dim 用来区分灰字建议与草稿）。
func readVisibleScreen(ctx context.Context, endpoint herdr.Endpoint, paneID string) (string, error) {
	raw, err := endpoint.Call(ctx, "pane.read", map[string]any{"pane_id": paneID, "source": "visible", "format": "ansi", "strip_ansi": false})
	if err != nil {
		return "", err
	}
	var result struct {
		Read struct {
			Text string `json:"text"`
		} `json:"read"`
	}
	if err := json.Unmarshal(raw, &result); err != nil {
		return "", err
	}
	return result.Read.Text, nil
}

// openPaneScreen 打开主机连接并读一屏；失败时已写好响应。成功时调用方负责关闭 endpoint。
func (a *API) openPaneScreen(ctx context.Context, writer http.ResponseWriter, host store.Host, paneID string) (herdr.Endpoint, string, bool) {
	endpoint, err := a.hosts.Open(ctx, host)
	if err != nil {
		writeHostConnectionError(writer, err)
		return nil, "", false
	}
	text, err := readVisibleScreen(ctx, endpoint, paneID)
	if err != nil {
		endpoint.Close()
		writeError(writer, http.StatusBadGateway, "pane_read_failed", "读取终端画面失败，什么都没有发送。请检查主机连接后重试，或直接在终端里操作")
		return nil, "", false
	}
	return endpoint, text, true
}

func (a *API) paneDialog(writer http.ResponseWriter, request *http.Request) {
	host, paneID, ok := a.paneTarget(writer, request)
	if !ok {
		return
	}
	ctx, cancel := context.WithTimeout(request.Context(), paneDialogTimeout)
	defer cancel()
	endpoint, text, ok := a.openPaneScreen(ctx, writer, host, paneID)
	if !ok {
		return
	}
	defer endpoint.Close()
	writer.Header().Set("Cache-Control", "no-store")
	// 只有认出了 Claude 多选页（有动作行）的多选题出卡片，走 /dialog/multi 作答。looks_like_dialog
	// 让前端在出不了卡片时也提示去终端、不按 Esc。
	dialog := screenparse.ParseDialog(text)
	if dialog != nil && dialog.Multiple && dialog.Action == nil {
		dialog = nil
	}
	writeJSON(writer, http.StatusOK, map[string]any{"dialog": dialog, "input_ready": screenparse.HasInputBox(text), "looks_like_dialog": screenparse.LooksLikeDialog(text)})
}

// dialogKeys 是选中编号为 index 的选项要按的键：编号对话框直接按数字；否则从当前光标
// 位置按若干次上/下再回车。编号超过一位数时同样走方向键。没有这个选项时返回 nil。带预览的
// 提问框不一次发完这些键，而是逐格核对（见 answerPreview），这里只用来确认有这个选项。
func dialogKeys(dialog *screenparse.Dialog, index int) []string {
	target, current := dialog.Find(index), dialog.Selected()
	if target < 0 {
		return nil
	}
	// 超过 9 个选项时数字键有歧义，一律走方向键。光标停在自由输入项上时数字会被打进输入框，
	// 带预览的提问框里数字只移动光标，同样走方向键。
	if dialog.Numbered && !dialog.Preview && len(dialog.Options) <= 9 && !dialog.FreeText {
		return []string{strconv.Itoa(index)}
	}
	if current < 0 {
		return nil
	}
	var keys []string
	for ; current < target; current++ {
		keys = append(keys, "Down")
	}
	for ; current > target; current-- {
		keys = append(keys, "Up")
	}
	return append(keys, "Enter")
}

// paneLocks 是按 key（host+pane）分开的互斥锁；等锁可以随 context 放弃，没人用的锁随即删除。
type paneLocks struct {
	mu    sync.Mutex
	locks map[string]*paneLock
}

type paneLock struct {
	held  chan struct{}
	users int
}

func (l *paneLocks) lock(ctx context.Context, key string) (func(), error) {
	l.mu.Lock()
	if l.locks == nil {
		l.locks = make(map[string]*paneLock)
	}
	entry := l.locks[key]
	if entry == nil {
		entry = &paneLock{held: make(chan struct{}, 1)}
		l.locks[key] = entry
	}
	entry.users++
	l.mu.Unlock()
	leave := func() {
		l.mu.Lock()
		if entry.users--; entry.users == 0 {
			delete(l.locks, key)
		}
		l.mu.Unlock()
	}
	select {
	case entry.held <- struct{}{}:
		return func() { <-entry.held; leave() }, nil
	case <-ctx.Done():
		leave()
		return nil, ctx.Err()
	}
}

func (a *API) answerPaneDialog(writer http.ResponseWriter, request *http.Request) {
	host, paneID, ok := a.paneTarget(writer, request)
	if !ok {
		return
	}
	var input struct {
		Fingerprint string `json:"fingerprint"`
		OptionIndex int    `json:"option_index"`
	}
	if err := decodeJSON(request, &input); err != nil || input.Fingerprint == "" || len(input.Fingerprint) > 64 || input.OptionIndex < 1 {
		writeError(writer, http.StatusBadRequest, "invalid_request", "回答内容无效，请刷新卡片后重新选择")
		return
	}
	ctx, cancel := context.WithTimeout(request.Context(), paneDialogTimeout)
	defer cancel()
	// 读屏核对到按键之间按 pane 串行：两个浏览器同时作答时，后一个要读到前一个按键之后的画面，
	// 不然两次都通过核对，第二次按键会落到下一题上。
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
	if dialog == nil {
		writeError(writer, http.StatusConflict, "dialog_gone", "对话框已经关闭（可能已在电脑上回答），这次什么都没有按")
		return
	}
	if dialog.Fingerprint != input.Fingerprint {
		writeError(writer, http.StatusConflict, "dialog_changed", "对话框已变化，请重新选择")
		return
	}
	if dialog.Multiple {
		writeError(writer, http.StatusConflict, "dialog_unanswerable", "这是多选对话框，请在终端里操作")
		return
	}
	keys := dialogKeys(dialog, input.OptionIndex)
	if keys == nil {
		writeError(writer, http.StatusBadRequest, "invalid_option", "没有这个选项，请刷新卡片后重新选择")
		return
	}
	// 按键序列不随浏览器断开截断，但随访问授权撤销停止。带预览的提问框逐格读屏核对，预算按多选题算。
	timeout := paneDialogTimeout
	if dialog.Preview {
		timeout = paneMultiTimeout
	}
	keysCtx, releaseKeys, err := a.inputContext(request, host.ID, timeout)
	if err != nil {
		a.authenticationError(writer, err)
		return
	}
	defer releaseKeys()
	a.audit(request.WithContext(keysCtx), "pane.dialog_answer", "host", host.ID, map[string]any{"pane_id": paneID, "option_index": input.OptionIndex})
	if dialog.Preview {
		answerPreview(keysCtx, writer, endpoint, paneID, dialog, input.OptionIndex)
		return
	}
	if _, err := endpoint.Call(keysCtx, "pane.send_keys", map[string]any{"pane_id": paneID, "keys": keys}); err != nil {
		writeError(writer, http.StatusBadGateway, "answer_unknown", "按键结果不确定，不会自动重试。请先查看终端再决定下一步")
		return
	}
	writeJSON(writer, http.StatusOK, map[string]any{"ok": true})
}

// answerPreview 回答带预览的提问框：数字键在这里只移动光标，光标停在哪一项靠读屏才知道，所以不一次
// 发完方向键和回车，而是一格一格移过去、每格都核对，光标确认落在 index 上以后才按回车。对不上就停在
// 半路，不回车，也不重按。
func answerPreview(ctx context.Context, writer http.ResponseWriter, endpoint herdr.Endpoint, paneID string, dialog *screenparse.Dialog, index int) {
	steps := &stepAnswer{ctx: ctx, endpoint: endpoint, paneID: paneID, dialog: dialog}
	err := steps.previewTo(index)
	if err == nil {
		_, err = endpoint.Call(ctx, "pane.send_keys", map[string]any{"pane_id": paneID, "keys": []string{"Enter"}})
	}
	var mismatch *stepMismatch
	switch {
	case err == nil:
		writeJSON(writer, http.StatusOK, map[string]any{"ok": true})
	case errors.As(err, &mismatch):
		writeError(writer, http.StatusConflict, "answer_partial", "移动光标后终端画面和预期不一致，没有按回车，这一题还没有选。请打开终端查看光标位置后再选")
	default:
		writeError(writer, http.StatusBadGateway, "answer_unknown", "按键结果不确定，不会自动重试。请先查看终端再决定下一步")
	}
}

// previewTo 在带预览的提问框里用 ↑/↓ 一格一格把光标移到编号 index，每格都读屏核对：还是这一题
// （指纹不变）、光标正好落在下一格。开头最后一项和“Chat about this”同时带 ❯ 时（见 CursorUnsure）
// 分不清光标在哪：按在 Chat 上算先往上移一格，核对光标落在最后一项上，确定了位置再接着移；光标其实
// 在最后一项时这一格会落到倒数第二项，核对不上就停。
func (m *stepAnswer) previewTo(index int) error {
	fingerprint := m.dialog.Fingerprint
	at := func(index int) func(*screenparse.Dialog) bool {
		return func(dialog *screenparse.Dialog) bool {
			if dialog == nil || !dialog.Preview || dialog.Fingerprint != fingerprint {
				return false
			}
			cursor := dialog.Selected()
			return cursor >= 0 && dialog.Options[cursor].Index == index
		}
	}
	cursor := m.dialog.Options[m.dialog.Selected()].Index
	if m.dialog.CursorUnsure {
		if err := m.press("移动光标", []string{"Up"}, "", at(cursor-1)); err != nil {
			return err
		}
		cursor--
	}
	for cursor != index {
		key, next := "Down", cursor+1
		if cursor > index {
			key, next = "Up", cursor-1
		}
		if err := m.press("移动光标", []string{key}, "", at(next)); err != nil {
			return err
		}
		cursor = next
	}
	return nil
}
