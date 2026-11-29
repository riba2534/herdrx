package agentlog

import (
	"strconv"
	"strings"
	"testing"
	"time"
)

func scanActivity(lines ...string) *ClaudeActivity {
	var activity ClaudeActivity
	for _, line := range lines {
		activity.Scan([]byte(line))
	}
	return &activity
}

func TestClaudeActivityPeer(t *testing.T) {
	cases := []struct {
		name string
		line string
		peer bool
	}{
		{"sent", `{"type":"assistant","timestamp":"2026-11-20T10:00:00.000Z","message":{"content":[{"type":"tool_use","id":"t1","name":"SendMessage","input":{"to":"main","message":"hi"}}]}}`, true},
		{"received", `{"type":"user","isMeta":true,"timestamp":"2026-11-20T10:00:00.000Z","origin":{"kind":"peer","from":"uds:/tmp/example.sock"},"message":{"content":"Another Claude session sent a message:\n<cross-session-message from=\"uds:/tmp/example.sock\">hi</cross-session-message>"}}`, true},
		{"received mid-turn", `{"type":"attachment","timestamp":"2026-11-20T10:00:00.000Z","attachment":{"type":"queued_command","commandMode":"prompt","isMeta":true,"origin":{"kind":"peer"},"prompt":"<cross-session-message from=\"uds:/tmp/example.sock\">hi</cross-session-message>"}}`, true},
		{"old version", `{"type":"user","timestamp":"2026-11-20T10:00:00.000Z","message":{"content":"Another Claude session sent a message: <teammate-message teammate_id=\"example\">hi</teammate-message>"}}`, true},
		{"human paste", `{"type":"user","timestamp":"2026-11-20T10:00:00.000Z","origin":{"kind":"human"},"message":{"content":"Another Claude session sent a message: <cross-session-message>hi</cross-session-message>"}}`, false},
		{"human mid-turn", `{"type":"attachment","timestamp":"2026-11-20T10:00:00.000Z","attachment":{"type":"queued_command","commandMode":"prompt","origin":{"kind":"human"},"prompt":"hi"}}`, false},
		{"task notification", `{"type":"user","isMeta":true,"timestamp":"2026-11-20T10:00:00.000Z","origin":{"kind":"task-notification"},"message":{"content":"<task-notification>done</task-notification>"}}`, false},
		{"quoted in tool result", `{"type":"user","timestamp":"2026-11-20T10:00:00.000Z","message":{"content":[{"type":"tool_result","tool_use_id":"t9","content":"Another Claude session sent a message: <cross-session-message>"}]}}`, false},
	}
	at := time.Date(2026, 11, 20, 10, 0, 0, 0, time.UTC)
	for _, test := range cases {
		activity := scanActivity(test.line)
		if got := activity.LastPeer.Equal(at); got != test.peer {
			t.Errorf("%s: LastPeer = %v, want peer %v", test.name, activity.LastPeer, test.peer)
		}
	}
}

func TestClaudeActivityLastPeerIsLatest(t *testing.T) {
	activity := scanActivity(
		`{"type":"assistant","timestamp":"2026-11-20T12:00:00.000Z","message":{"content":[{"type":"tool_use","id":"t1","name":"SendMessage","input":{}}]}}`,
		`{"type":"user","timestamp":"2026-11-20T11:00:00.000Z","origin":{"kind":"peer"},"message":{"content":"x"}}`,
	)
	if want := time.Date(2026, 11, 20, 12, 0, 0, 0, time.UTC); !activity.LastPeer.Equal(want) {
		t.Fatalf("LastPeer = %v, want %v", activity.LastPeer, want)
	}
}

func cronCreate(id, input string) string {
	return `{"type":"assistant","timestamp":"2026-11-20T10:00:00.000Z","message":{"content":[{"type":"tool_use","id":"` + id + `","name":"CronCreate","input":` + input + `}]}}`
}

func toolResult(id, text, detail string, failed bool) string {
	errorFlag := ""
	if failed {
		errorFlag = `,"is_error":true`
	}
	return `{"type":"user","timestamp":"2026-11-20T10:00:01.000Z","toolUseResult":` + detail + `,"message":{"content":[{"type":"tool_result","tool_use_id":"` + id + `","content":"` + text + `"` + errorFlag + `}]}}`
}

func cronDelete(id, job string) string {
	return `{"type":"assistant","timestamp":"2026-11-20T11:00:00.000Z","message":{"content":[{"type":"tool_use","id":"` + id + `","name":"CronDelete","input":{"id":"` + job + `"}}]}}`
}

func TestClaudeActivityCron(t *testing.T) {
	created := time.Date(2026, 11, 20, 10, 0, 0, 0, time.UTC)
	recurring := cronCreate("t1", `{"cron":"0 9 * * *","prompt":"x","recurring":true}`)
	recurringResult := toolResult("t1", "Scheduled recurring job c5afa1e2 (Every day at 9:00 AM).", `{"id":"c5afa1e2","recurring":true,"durable":false,"nextFireAt":1795251600000}`, false)
	cases := []struct {
		name  string
		lines []string
		now   time.Time
		want  bool
	}{
		{"recurring", []string{recurring, recurringResult}, created.Add(6 * 24 * time.Hour), true},
		{"recurring expired", []string{recurring, recurringResult}, created.Add(7*24*time.Hour + time.Second), false},
		{"deleted", []string{recurring, recurringResult, cronDelete("t2", "c5afa1e2"), toolResult("t2", "Cancelled job c5afa1e2.", `{"id":"c5afa1e2"}`, false)}, created.Add(time.Hour), false},
		{"delete failed", []string{recurring, recurringResult, cronDelete("t2", "c5afa1e2"), toolResult("t2", "no such job", `null`, true)}, created.Add(time.Hour), true},
		{"delete without result", []string{recurring, recurringResult, cronDelete("t2", "c5afa1e2")}, created.Add(time.Hour), true},
		{"id from text", []string{recurring, toolResult("t1", "Scheduled recurring job ee62f18c (Every 2 hours at :23).", `null`, false),
			cronDelete("t2", "ee62f18c"), toolResult("t2", "Cancelled job ee62f18c.", `null`, false)}, created.Add(time.Hour), false},
		{"other job deleted", []string{recurring, recurringResult, cronDelete("t2", "0000aaaa"), toolResult("t2", "Cancelled job 0000aaaa.", `{"id":"0000aaaa"}`, false)}, created.Add(time.Hour), true},
		{"create failed", []string{recurring, toolResult("t1", "invalid cron", `null`, true)}, created.Add(time.Hour), false},
		{"create without result", []string{recurring}, created.Add(time.Hour), true},
		{"recurring by default", []string{cronCreate("t1", `{"cron":"*/5 * * * *","prompt":"x"}`), toolResult("t1", "Scheduled recurring job 1234abcd.", `null`, false)}, created.Add(3 * 24 * time.Hour), true},
		{"one-shot before", []string{cronCreate("t1", `{"cron":"30 14 20 11 *","prompt":"x","recurring":false}`),
			toolResult("t1", "Scheduled one-shot job 1234abcd.", `{"id":"1234abcd","recurring":false,"nextFireAt":1795185000000}`, false)}, time.UnixMilli(1795185000000).Add(-time.Minute), true},
		{"one-shot fired", []string{cronCreate("t1", `{"cron":"30 14 20 11 *","prompt":"x","recurring":false}`),
			toolResult("t1", "Scheduled one-shot job 1234abcd.", `{"id":"1234abcd","recurring":false,"nextFireAt":1795185000000}`, false)}, time.UnixMilli(1795185000000).Add(time.Minute), false},
		{"one-shot unknown time", []string{cronCreate("t1", `{"cron":"30 14 20 11 *","prompt":"x","recurring":false}`), toolResult("t1", "Scheduled one-shot job 1234abcd.", `null`, false)}, created.Add(6 * 24 * time.Hour), true},
		// 不知道何时触发的一次性任务和循环任务一样 7 天后算过期，免得会话永远不能休眠。
		{"one-shot unknown time expired", []string{cronCreate("t1", `{"cron":"30 14 20 11 *","prompt":"x","recurring":false}`), toolResult("t1", "Scheduled one-shot job 1234abcd.", `null`, false)}, created.Add(7*24*time.Hour + time.Second), false},
		{"one-shot without result expired", []string{cronCreate("t1", `{"cron":"30 14 20 11 *","prompt":"x","recurring":false}`)}, created.Add(7*24*time.Hour + time.Second), false},
	}
	for _, test := range cases {
		if got := scanActivity(test.lines...).Scheduled(test.now); got != test.want {
			t.Errorf("%s: Scheduled = %v, want %v", test.name, got, test.want)
		}
	}
}

func scheduleWakeup(id, input string) string {
	return `{"type":"assistant","timestamp":"2026-11-20T10:00:00.000Z","message":{"content":[{"type":"tool_use","id":"` + id + `","name":"ScheduleWakeup","input":` + input + `}]}}`
}

func TestClaudeActivityWakeup(t *testing.T) {
	at := time.Date(2026, 11, 20, 10, 0, 0, 0, time.UTC)
	due := at.Add(1818 * time.Second)
	armed := []string{scheduleWakeup("w1", `{"delaySeconds":1800,"prompt":"x","reason":"y"}`),
		toolResult("w1", "Next wakeup scheduled", `{"scheduledFor":`+strconv.FormatInt(due.UnixMilli(), 10)+`,"clampedDelaySeconds":1800}`, false)}
	stop := []string{scheduleWakeup("w2", `{"stop":true}`), toolResult("w2", "Loop stopped", `{"scheduledFor":0,"stopped":true,"cancelledWakeups":1}`, false)}
	cases := []struct {
		name  string
		lines []string
		now   time.Time
		want  bool
	}{
		{"pending", armed, due.Add(-time.Second), true},
		{"due", armed, due, false},
		{"stopped", append(append([]string{}, armed...), stop...), at.Add(time.Minute), false},
		{"without result", armed[:1], at.Add(29 * time.Minute), true},
		{"clamped", []string{scheduleWakeup("w1", `{"delaySeconds":99999,"prompt":"x"}`)}, at.Add(time.Hour + time.Second), false},
	}
	for _, test := range cases {
		if got := scanActivity(test.lines...).Scheduled(test.now); got != test.want {
			t.Errorf("%s: Scheduled = %v, want %v", test.name, got, test.want)
		}
	}
}

// 会话记录里绝大多数行和协作、定时无关，不做 JSON 解析。
func TestClaudeActivitySkipsUnrelatedLinesWithoutDecoding(t *testing.T) {
	line := []byte(`{"type":"assistant","timestamp":"2026-11-20T10:00:00.000Z","message":{"content":[{"type":"text","text":"` + strings.Repeat("ok ", 2000) + `"}]}}`)
	var activity ClaudeActivity
	if allocs := testing.AllocsPerRun(20, func() { activity.Scan(line) }); allocs != 0 {
		t.Fatalf("an unrelated line was decoded: %v allocations", allocs)
	}
	// 还在等结果的调用：它的 tool_result 照样要读。
	activity.Scan([]byte(cronCreate("t1", `{"cron":"0 9 * * *","prompt":"x"}`)))
	activity.Scan([]byte(toolResult("t1", "invalid cron", `null`, true)))
	if activity.Scheduled(time.Date(2026, 11, 20, 11, 0, 0, 0, time.UTC)) {
		t.Fatal("the failed CronCreate was not matched with its result")
	}
}

func TestClaudeActivityIgnoresNoise(t *testing.T) {
	activity := scanActivity("", "not json", `{"type":"summary"}`, strings.Repeat("x", 10))
	if !activity.LastPeer.IsZero() || activity.Scheduled(time.Now()) {
		t.Fatalf("activity = %+v", activity)
	}
}
