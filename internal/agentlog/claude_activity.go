package agentlog

import (
	"bytes"
	"regexp"
	"strings"
	"time"
)

const (
	claudeCronLifetime = 7 * 24 * time.Hour // 循环任务 7 天后自动过期；不知道何时触发的一次性任务也按它算
	claudeWakeupMin    = time.Minute        // ScheduleWakeup 的延时被夹在 60–3600 秒
	claudeWakeupMax    = time.Hour
)

// 旧版 Claude 不写 origin，其他会话发来的消息只能靠这句前缀认。
const claudePeerPrefix = "Another Claude session sent a message"

// 协作与定时信号只出现在带这些字面的行里：其他会话的消息（origin 为 peer，或旧版的前缀）和几个工具的调用。
// 其余的行占会话记录的绝大多数，不做 JSON 解析；还在等结果的调用另看 tool_result。
var (
	claudeActivityMarkers  = [][]byte{[]byte(`"peer"`), []byte(claudePeerPrefix), []byte("SendMessage"), []byte("CronCreate"), []byte("CronDelete"), []byte("ScheduleWakeup")}
	claudeToolResultMarker = []byte(`"tool_result"`)
)

// CronCreate 的结果里没有 toolUseResult 时，从「Scheduled recurring job <id> (…)」里取任务 id。
var claudeCronJob = regexp.MustCompile(`\bjob ([0-9a-f]{8})\b`)

// ClaudeActivity 是从 Claude 会话记录里扫出的协作与定时信号：手动休眠前据此判断 Claude 退出后
// 会不会收不到其他会话的消息、错过自己排的定时任务。逐行喂给 Scan，状态跨分块保留。
// 不在工具结果正文里找协作标签：grep 输出、粘贴的日志里都可能出现同样的字样。
type ClaudeActivity struct {
	// LastPeer 是最近一次给其他会话发消息、或收到其他会话消息的时间。
	LastPeer time.Time
	crons    map[string]claudeCron
	calls    map[string]claudeCall // 还没看到结果的定时类工具调用，按 tool_use id
	wakeup   time.Time             // 最近一次 ScheduleWakeup 排到的时刻，停掉后为零
}

type claudeCron struct {
	recurring bool
	created   time.Time
	next      time.Time // 一次性任务的触发时刻，未知为零
}

type claudeCall struct {
	name   string
	cron   claudeCron
	target string // CronDelete 要删的任务 id
}

// Scan 处理一行 JSONL；不认识的行直接忽略。
func (a *ClaudeActivity) Scan(line []byte) {
	if !a.relevant(line) {
		return
	}
	record := parseJSONObject(string(line))
	if record == nil {
		return
	}
	if a.calls == nil {
		a.crons, a.calls = make(map[string]claudeCron), make(map[string]claudeCall)
	}
	at, _ := time.Parse(time.RFC3339, parseTimestamp(record["timestamp"]))
	switch extractString(record["type"]) {
	case RoleAssistant:
		for _, item := range claudeContentItems(record) {
			if extractString(item["type"]) == "tool_use" {
				a.toolUse(item, at)
			}
		}
	case RoleUser:
		origin := asRecord(record["origin"])
		if extractString(origin["kind"]) == "peer" || origin == nil && strings.HasPrefix(rawString(asRecord(record["message"])["content"]), claudePeerPrefix) {
			a.peer(at)
		}
		for _, item := range claudeContentItems(record) {
			if extractString(item["type"]) == "tool_result" {
				a.toolResult(item, asRecord(record["toolUseResult"]))
			}
		}
	case "attachment":
		// Claude 工作中收到的消息被并入当前轮，写成 queued_command。
		attachment := asRecord(record["attachment"])
		if extractString(attachment["type"]) == "queued_command" && extractString(asRecord(attachment["origin"])["kind"]) == "peer" {
			a.peer(at)
		}
	}
}

// relevant：这一行可能带着协作或定时信号，值得解析。
func (a *ClaudeActivity) relevant(line []byte) bool {
	if len(a.calls) > 0 && bytes.Contains(line, claudeToolResultMarker) {
		return true
	}
	for _, marker := range claudeActivityMarkers {
		if bytes.Contains(line, marker) {
			return true
		}
	}
	return false
}

// Scheduled 报告 now 时会话里还有没触发的定时任务：没删掉的 CronCreate（循环任务未满 7 天，
// 一次性任务没到点，时刻未知时也按 7 天算；没看到结果的也算），或还没到点的 ScheduleWakeup。
func (a *ClaudeActivity) Scheduled(now time.Time) bool {
	if now.Before(a.wakeup) {
		return true
	}
	for _, call := range a.calls {
		if call.name == "CronCreate" && call.cron.pending(now) {
			return true
		}
	}
	for _, cron := range a.crons {
		if cron.pending(now) {
			return true
		}
	}
	return false
}

func (c claudeCron) pending(now time.Time) bool {
	if c.recurring || c.next.IsZero() {
		return now.Before(c.created.Add(claudeCronLifetime))
	}
	return now.Before(c.next)
}

func (a *ClaudeActivity) peer(at time.Time) {
	if at.After(a.LastPeer) {
		a.LastPeer = at
	}
}

func (a *ClaudeActivity) toolUse(item map[string]any, at time.Time) {
	input := asRecord(item["input"])
	id := extractString(item["id"])
	switch name := extractString(item["name"]); name {
	case "SendMessage":
		a.peer(at)
	case "CronCreate":
		recurring, set := input["recurring"].(bool)
		a.calls[id] = claudeCall{name: name, cron: claudeCron{recurring: recurring || !set, created: at}}
	case "CronDelete":
		a.calls[id] = claudeCall{name: name, target: extractString(input["id"])}
	case "ScheduleWakeup":
		// 新的一次替换旧的；结果里的 scheduledFor 更准，没有结果就按入参估。
		a.wakeup = time.Time{}
		if !isTrue(input["stop"]) {
			seconds, _ := input["delaySeconds"].(float64)
			a.wakeup = at.Add(min(max(time.Duration(seconds*float64(time.Second)), claudeWakeupMin), claudeWakeupMax))
			a.calls[id] = claudeCall{name: name}
		}
	}
}

func (a *ClaudeActivity) toolResult(item, detail map[string]any) {
	id := extractString(item["tool_use_id"])
	call, ok := a.calls[id]
	if !ok {
		return
	}
	delete(a.calls, id)
	if isTrue(item["is_error"]) {
		return
	}
	switch call.name {
	case "CronCreate":
		job := extractString(detail["id"])
		if match := claudeCronJob.FindStringSubmatch(toolResultOutput(item["content"])); job == "" && match != nil {
			job = match[1]
		}
		if job == "" {
			job = id // 认不出任务 id 就删不掉，只能等它过期
		}
		cron := call.cron
		if recurring, ok := detail["recurring"].(bool); ok {
			cron.recurring = recurring
		}
		if next, ok := safeInt(detail["nextFireAt"]); ok && next > 0 {
			cron.next = time.UnixMilli(next)
		}
		a.crons[job] = cron
	case "CronDelete":
		target := extractString(detail["id"])
		if target == "" {
			target = call.target
		}
		delete(a.crons, target)
	case "ScheduleWakeup":
		if due, ok := safeInt(detail["scheduledFor"]); ok && due > 0 {
			a.wakeup = time.UnixMilli(due)
		}
	}
}

func claudeContentItems(record map[string]any) []map[string]any {
	content, _ := asRecord(record["message"])["content"].([]any)
	items := make([]map[string]any, 0, len(content))
	for _, value := range content {
		if item := asRecord(value); item != nil {
			items = append(items, item)
		}
	}
	return items
}
