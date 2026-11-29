package herdr

import (
	"context"
	"fmt"
	"os"
	"strconv"
	"strings"
	"testing"

	"github.com/riba2534/herdrx/internal/agentlog"
)

// 同一行里的多条记录不拆到两页；单独一行就超过上限时整行算已读，只返回上限内的部分并计入 skipped。
func TestWholeLinePageKeepsLinesWholeWithinLimits(t *testing.T) {
	entry := func(start int64) agentlog.RangeEntry {
		return agentlog.RangeEntry{Start: start, End: start + 1, Record: &agentlog.Record{}}
	}
	// 行 0 有 1 条，行 10 有 3 条，行 20 有 1 条。
	records := []agentlog.RangeEntry{entry(0), entry(10), entry(10), entry(10), entry(20)}
	sizes := []int{1, 1, 1, 1, 1}
	if first, last, keep := wholeLinePage(records, sizes, 0, 2, false); first != 0 || last != 1 || keep != 1 {
		t.Fatalf("forward cut inside a line = %d %d %d", first, last, keep)
	}
	if first, last, keep := wholeLinePage(records, sizes, 2, 5, true); first != 4 || last != 5 || keep != 5 {
		t.Fatalf("backward cut inside a line = %d %d %d", first, last, keep)
	}
	// 只有一行且超过记录数上限：整行算已读，返回上限内的条目。
	huge := make([]agentlog.RangeEntry, transcriptPageRecords+50)
	hugeSizes := make([]int, len(huge))
	for index := range huge {
		huge[index] = entry(0)
		hugeSizes[index] = 1
	}
	first, last, keep := wholeLinePage(huge, hugeSizes, 0, transcriptPageRecords, false)
	if first != 0 || last != len(huge) || keep != transcriptPageRecords {
		t.Fatalf("oversized line = %d %d %d", first, last, keep)
	}
	// 字节上限同样生效。
	for index := range hugeSizes {
		hugeSizes[index] = transcriptMaxResponseBytes / 4
	}
	if _, _, keep := wholeLinePage(huge, hugeSizes, 0, 3, false); keep != 4 {
		t.Fatalf("byte-limited keep = %d", keep)
	}
}

func TestTraexOversizedLineHonorsThePageLimit(t *testing.T) {
	home := t.TempDir()
	cwd := "/srv/proj"
	const sessionID = "12121212-2222-4333-8444-555555555555"
	items := make([]string, 0, transcriptPageRecords+40)
	for index := 0; index < cap(items); index++ {
		items = append(items, `{"type":"message","id":"u`+strconv.Itoa(index)+`","role":"user","content":[{"type":"input_text","text":"q`+strconv.Itoa(index)+`"}]}`)
	}
	writeLines(t, traexSessionPath(home, "2026/10/30", "rollout-2026-10-30T00-00-00-"+sessionID), []string{
		`{"type":"session_meta","payload":{"id":"` + sessionID + `","cwd":"` + cwd + `"}}`,
		`{"type":"history_mutation","payload":{"operation":"append","items":[` + strings.Join(items, ",") + `]}}`,
	})
	files := &localTranscriptFS{home: home}
	codec := newTranscriptCodecForTest(t)
	scope := TranscriptScope{PaneID: "p", Agent: agentlog.AgentTraex, CWD: cwd,
		Evidence: &AgentSession{Source: "herdr:codex", Agent: "codex", Kind: "id", Value: sessionID}}
	page := readTranscript(context.Background(), files, codec, scope, TranscriptRequest{})
	if page.Binding != ChatBindingVerified || len(page.Messages) != transcriptPageRecords || page.Truncated != 40 || page.Skipped != 0 {
		t.Fatalf("messages %d truncated %d skipped %d binding %q reason %q", len(page.Messages), page.Truncated, page.Skipped, page.Binding, page.Reason)
	}
	next := readTranscript(context.Background(), files, codec, scope, TranscriptRequest{Session: page.Session, Cursor: page.NextCursor})
	if len(next.Messages) != 0 {
		t.Fatalf("the oversized line was served twice: %d", len(next.Messages))
	}
}

// 正向轮询的游标停在一条比一页窗口还长的行之前：越过这一行并计入 Truncated，之后的记录照常到达。
func TestTranscriptForwardPollSkipsAnOversizedLine(t *testing.T) {
	ctx := context.Background()
	home := t.TempDir()
	files := &localTranscriptFS{home: home}
	codec := newTranscriptCodecForTest(t)
	cwd := "/srv/app"
	path := claudeSessionPath(home, cwd, "sess-long")
	writeLines(t, path, []string{claudeUser("u1", cwd, "start")})
	token := mustCandidates(t, readTranscript(ctx, files, codec, claudeScope(cwd), TranscriptRequest{}), 1).Candidates[0].ID
	initial := readTranscript(ctx, files, codec, claudeScope(cwd), TranscriptRequest{Session: token})
	before := nextOffset(t, codec, initial.NextCursor)

	long := claudeAssistant("a1", cwd, strings.Repeat("x", 300<<10))
	appendRaw(t, path, long+"\n"+claudeAssistant("a2", cwd, "after the long line")+"\n")
	page := readTranscript(ctx, files, codec, claudeScope(cwd), TranscriptRequest{Session: token, Cursor: initial.NextCursor})
	if !page.Supported || page.Truncated != 1 || len(page.Messages) != 0 || !page.HasMore {
		t.Fatalf("poll over the long line: supported %v reason %q truncated %d messages %d has_more %v", page.Supported, page.Reason, page.Truncated, len(page.Messages), page.HasMore)
	}
	if after := nextOffset(t, codec, page.NextCursor); after != before+int64(len(long)+1) {
		t.Fatalf("cursor = %d, want just past the long line at %d", after, before+int64(len(long)+1))
	}
	next := readTranscript(ctx, files, codec, claudeScope(cwd), TranscriptRequest{Session: token, Cursor: page.NextCursor})
	if len(next.Messages) != 1 || next.Messages[0].ID != "a2" || next.Truncated != 0 {
		t.Fatalf("record after the long line: reason %q messages %+v truncated %d", next.Reason, next.Messages, next.Truncated)
	}
}

// 还在写的超长行没有换行：不前进也不降级；超过总量上限仍找不到换行才报读取上限。
func TestTranscriptForwardPollOverAnUnfinishedOrHugeLine(t *testing.T) {
	ctx := context.Background()
	for _, tc := range []struct {
		name   string
		tail   string
		reason string
	}{
		{name: "unfinished", tail: `{"type":"assistant","message":{"content":"` + strings.Repeat("x", 300<<10)},
		{name: "beyond the cap", tail: claudeAssistant("a1", "/srv/app", strings.Repeat("x", transcriptLongLineMaxBytes)) + "\n", reason: ChatReasonReadLimitExceeded},
	} {
		t.Run(tc.name, func(t *testing.T) {
			home := t.TempDir()
			files := &localTranscriptFS{home: home}
			codec := newTranscriptCodecForTest(t)
			cwd := "/srv/app"
			path := claudeSessionPath(home, cwd, "sess-long")
			writeLines(t, path, []string{claudeUser("u1", cwd, "start")})
			token := mustCandidates(t, readTranscript(ctx, files, codec, claudeScope(cwd), TranscriptRequest{}), 1).Candidates[0].ID
			initial := readTranscript(ctx, files, codec, claudeScope(cwd), TranscriptRequest{Session: token})
			appendRaw(t, path, tc.tail)
			page := readTranscript(ctx, files, codec, claudeScope(cwd), TranscriptRequest{Session: token, Cursor: initial.NextCursor})
			if page.Reason != tc.reason {
				t.Fatalf("reason = %q, want %q", page.Reason, tc.reason)
			}
			if tc.reason == "" && (page.HasMore || page.Truncated != 0 || nextOffset(t, codec, page.NextCursor) != nextOffset(t, codec, initial.NextCursor)) {
				t.Fatalf("unfinished line moved the cursor: has_more %v truncated %d", page.HasMore, page.Truncated)
			}
		})
	}
}

// 首屏的最后一行就超过窗口：不能显示成「还没有记录」，previous_cursor 放在这一行开头，更早的记录照常翻到。
func TestTranscriptFirstScreenBehindAnOversizedLine(t *testing.T) {
	ctx := context.Background()
	long := claudeAssistant("a2", "/srv/app", strings.Repeat("x", 300<<10))
	for _, tc := range []struct {
		name      string
		tail      string
		truncated int
	}{
		{name: "complete", tail: long + "\n", truncated: 1},
		{name: "unfinished", tail: long[:len(long)-2]},
	} {
		t.Run(tc.name, func(t *testing.T) {
			home := t.TempDir()
			files := &localTranscriptFS{home: home}
			codec := newTranscriptCodecForTest(t)
			cwd := "/srv/app"
			path := claudeSessionPath(home, cwd, "sess-long")
			writeLines(t, path, []string{claudeUser("u1", cwd, "start"), claudeAssistant("a1", cwd, "answer")})
			info, err := os.Stat(path)
			if err != nil {
				t.Fatal(err)
			}
			appendRaw(t, path, tc.tail)
			token := mustCandidates(t, readTranscript(ctx, files, codec, claudeScope(cwd), TranscriptRequest{}), 1).Candidates[0].ID
			page := readTranscript(ctx, files, codec, claudeScope(cwd), TranscriptRequest{Session: token})
			if !page.Supported || page.Truncated != tc.truncated || page.PrevCursor == "" || !page.HasMore {
				t.Fatalf("first screen: supported %v reason %q truncated %d previous %v has_more %v", page.Supported, page.Reason, page.Truncated, page.PrevCursor != "", page.HasMore)
			}
			if at := nextOffset(t, codec, page.PrevCursor); at != info.Size() {
				t.Fatalf("previous cursor = %d, want the long line start %d", at, info.Size())
			}
			earlier := readTranscript(ctx, files, codec, claudeScope(cwd), TranscriptRequest{Session: token, Before: page.PrevCursor})
			if len(earlier.Messages) != 2 || earlier.Messages[0].ID != "u1" || earlier.HasMore {
				t.Fatalf("earlier page: reason %q messages %+v has_more %v", earlier.Reason, earlier.Messages, earlier.HasMore)
			}
		})
	}
}

// 压缩边界前后各有一行超过反向窗口（一页加对齐余量）的记录：从首屏一路「加载更早」翻到文件开头，
// 每一轮提问都翻得到，压缩提示出现，两行各计一次 Truncated。
func TestTranscriptBackwardPagingCrossesOversizedLines(t *testing.T) {
	ctx := context.Background()
	const before, after = 400, 150
	pad := strings.Repeat("x", 700)
	long := strings.Repeat("y", transcriptInitialWindowBytes+transcriptAlignProbeBytes+1024)
	for _, tc := range []struct {
		name      string
		oversized bool
	}{{name: "plain"}, {name: "oversized lines", oversized: true}} {
		t.Run(tc.name, func(t *testing.T) {
			home := t.TempDir()
			files := &localTranscriptFS{home: home}
			codec := newTranscriptCodecForTest(t)
			cwd := "/srv/app"
			var lines []string
			turn := func(label string) {
				lines = append(lines, claudeUser(label+"-q", cwd, label+" "+pad), claudeAssistant(label+"-a", cwd, label+" "+pad))
			}
			for index := 0; index < before; index++ {
				turn(fmt.Sprintf("pre-%03d", index))
				if tc.oversized && index == before/2 {
					lines = append(lines, claudeAssistant("long-pre", cwd, long))
				}
			}
			lines = append(lines,
				`{"type":"system","subtype":"compact_boundary","content":"Conversation compacted","uuid":"boundary-1","timestamp":"2026-09-13T05:00:00.000Z","cwd":"`+cwd+`"}`,
				`{"type":"user","isCompactSummary":true,"uuid":"summary-1","timestamp":"2026-09-13T05:00:01.000Z","cwd":"`+cwd+`","message":{"role":"user","content":"summary"}}`)
			for index := 0; index < after; index++ {
				turn(fmt.Sprintf("post-%03d", index))
				if tc.oversized && index == 20 {
					lines = append(lines, claudeAssistant("long-post", cwd, long))
				}
			}
			writeLines(t, claudeSessionPath(home, cwd, "sess-compact"), lines)
			token := mustCandidates(t, readTranscript(ctx, files, codec, claudeScope(cwd), TranscriptRequest{}), 1).Candidates[0].ID
			page := readTranscript(ctx, files, codec, claudeScope(cwd), TranscriptRequest{Session: token})
			seen := map[string]bool{}
			truncated := 0
			for pages := 1; ; pages++ {
				if !page.Supported {
					t.Fatalf("page %d: reason %q", pages, page.Reason)
				}
				for _, message := range page.Messages {
					seen[message.ID] = true
				}
				truncated += page.Truncated
				if page.PrevCursor == "" {
					break
				}
				if pages > 50 {
					t.Fatal("backward paging did not terminate")
				}
				page = readTranscript(ctx, files, codec, claudeScope(cwd), TranscriptRequest{Session: token, Before: page.PrevCursor})
			}
			missing := 0
			for index := 0; index < before; index++ {
				if !seen[fmt.Sprintf("pre-%03d-q", index)] {
					missing++
				}
			}
			for index := 0; index < after; index++ {
				if !seen[fmt.Sprintf("post-%03d-q", index)] {
					missing++
				}
			}
			want := 0
			if tc.oversized {
				want = 2
			}
			if missing != 0 || !seen["boundary-1"] || truncated != want || page.HasMore {
				t.Fatalf("missing prompts %d, boundary %v, truncated %d (want %d), last page has_more %v", missing, seen["boundary-1"], truncated, want, page.HasMore)
			}
		})
	}
}
