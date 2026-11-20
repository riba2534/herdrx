package httpapi

import (
	"context"
	"encoding/json"
	"io"
	"strings"
	"testing"
	"time"

	"github.com/riba2534/herdrx/internal/herdr"
	"github.com/riba2534/herdrx/internal/store"
)

// claudeLogReader serves data in pieces of at most limit bytes, like the
// endpoints' single-read cap; cancel fires after the given number of reads.
type claudeLogReader struct {
	data     []byte
	identity string
	limit    int
	reads    int
	cancelAt int
	cancel   context.CancelFunc
}

func (r *claudeLogReader) ClaudeLog(_ context.Context, _, _ string, offset int64) (herdr.ClaudeLogChunk, error) {
	if r.reads++; r.reads == r.cancelAt {
		r.cancel()
	}
	start := min(int(offset), len(r.data))
	return herdr.ClaudeLogChunk{Data: r.data[start:min(start+r.limit, len(r.data))], Size: int64(len(r.data)), Identity: r.identity}, nil
}

func peerLine(at time.Time) string {
	return `{"type":"user","timestamp":"` + at.UTC().Format(time.RFC3339Nano) + `","origin":{"kind":"peer"},"message":{"content":"x"}}`
}

func TestHibernationLogScanReadsOnlyCompleteLines(t *testing.T) {
	first, second := time.Date(2026, 11, 20, 9, 0, 0, 0, time.UTC), time.Date(2026, 11, 20, 10, 0, 0, 0, time.UTC)
	reader := &claudeLogReader{data: []byte(peerLine(first) + "\n" + peerLine(second)[:20]), identity: "a", limit: 256}
	log := &hibernationLog{sessionID: "s"}
	if done, err := log.scan(context.Background(), reader, "/srv/proj"); !done || err != nil || !log.activity.LastPeer.Equal(first) {
		t.Fatalf("partial: done %v err %v last %v", done, err, log.activity.LastPeer)
	}
	// The half-written line is read again once it is complete.
	reader.data = []byte(peerLine(first) + "\n" + peerLine(second) + "\n")
	if done, err := log.scan(context.Background(), reader, "/srv/proj"); !done || err != nil || !log.activity.LastPeer.Equal(second) || log.offset != int64(len(reader.data)) {
		t.Fatalf("complete: done %v err %v last %v offset %d", done, err, log.activity.LastPeer, log.offset)
	}
	// A replaced file is read from the start, without what the old one said.
	reader.data, reader.identity = []byte(`{"type":"user","timestamp":"2026-11-20T11:00:00.000Z","message":{"content":"x"}}`+"\n"), "b"
	if done, err := log.scan(context.Background(), reader, "/srv/proj"); !done || err != nil || !log.activity.LastPeer.IsZero() || log.offset != int64(len(reader.data)) {
		t.Fatalf("replaced: done %v err %v last %v offset %d", done, err, log.activity.LastPeer, log.offset)
	}
	// So is a file that got shorter.
	reader.data = []byte(peerLine(first) + "\n")
	reader.data = reader.data[:len(reader.data)/2]
	if done, err := log.scan(context.Background(), reader, "/srv/proj"); !done || err != nil || log.offset != 0 {
		t.Fatalf("truncated: done %v err %v offset %d", done, err, log.offset)
	}
}

func TestHibernationLogScanSkipsALineLongerThanOneRead(t *testing.T) {
	at := time.Date(2026, 11, 20, 10, 0, 0, 0, time.UTC)
	// The long line is itself a peer message: only its tail fits in a read, and it must not be parsed as one.
	long := peerLine(at.Add(-time.Hour))
	long = long[:len(long)-2] + strings.Repeat(" ", 300) + "}}"
	reader := &claudeLogReader{data: []byte(long + "\n" + peerLine(at) + "\n"), identity: "a", limit: 128}
	log := &hibernationLog{sessionID: "s"}
	if done, err := log.scan(context.Background(), reader, "/srv/proj"); !done || err != nil || !log.activity.LastPeer.Equal(at) || log.skipping {
		t.Fatalf("done %v err %v last %v skipping %v", done, err, log.activity.LastPeer, log.skipping)
	}
}

func TestHibernationLogScanStopsAtTheBudgetAndResumes(t *testing.T) {
	at := time.Date(2026, 11, 20, 10, 0, 0, 0, time.UTC)
	var data string
	for index := range 20 {
		data += peerLine(at.Add(time.Duration(index)*time.Minute)) + "\n"
	}
	ctx, cancel := context.WithCancel(context.Background())
	reader := &claudeLogReader{data: []byte(data), identity: "a", limit: 256, cancelAt: 2, cancel: cancel}
	log := &hibernationLog{sessionID: "s"}
	if done, err := log.scan(ctx, reader, "/srv/proj"); done || err != nil || log.offset == 0 {
		t.Fatalf("first round: done %v err %v offset %d", done, err, log.offset)
	}
	if done, err := log.scan(context.Background(), reader, "/srv/proj"); !done || err != nil || !log.activity.LastPeer.Equal(at.Add(19*time.Minute)) {
		t.Fatalf("second round: done %v err %v last %v", done, err, log.activity.LastPeer)
	}
}

func TestHibernateHostSparesCollaboratingAndScheduledSessions(t *testing.T) {
	shortenHibernationWaits(t, 2*time.Second)
	t0 := time.Now()
	sent := `{"type":"assistant","timestamp":"` + t0.Add(-2*time.Hour).UTC().Format(time.RFC3339Nano) + `","message":{"content":[{"type":"tool_use","id":"t1","name":"SendMessage","input":{"to":"main","message":"hi"}}]}}` + "\n"
	cron := `{"type":"assistant","timestamp":"` + t0.Add(-3*time.Hour).UTC().Format(time.RFC3339Nano) + `","message":{"content":[{"type":"tool_use","id":"t2","name":"CronCreate","input":{"cron":"7 * * * *","prompt":"check"}}]}}` + "\n"
	for _, test := range []struct {
		name   string
		log    []byte
		hours  int
		result string // 跳过时写进审计的原因；空串表示不审计
		exited bool
	}{
		{"collaborating", []byte(sent), 24, "collaborating", false},
		{"collaboration window passed", []byte(sent), 1, "", true},
		{"scheduled", []byte(cron), 24, "scheduled", false},
		{"log missing", nil, 24, "log_unavailable", false},
	} {
		t.Run(test.name, func(t *testing.T) {
			f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
			f.endpoint.log = test.log
			ctx := context.Background()
			if _, err := f.db.SetHibernationSettings(ctx, f.owner, f.host.ID, store.HibernationSettings{Enabled: true, IdleMinutes: 60, CollabHours: test.hours}); err != nil {
				t.Fatal(err)
			}
			loop := newHibernationState()
			visit := func(at time.Time) {
				t.Helper()
				hosts, err := f.db.HibernationHosts(ctx)
				if err != nil || len(hosts) != 1 {
					t.Fatalf("hosts %+v, %v", hosts, err)
				}
				f.api.hibernateHost(ctx, loop, hosts[0], at)
			}
			visit(t0)
			visit(t0.Add(61 * time.Minute))
			visit(t0.Add(62 * time.Minute)) // 跳过的会话在退避里，不再读记录、不再审计
			if _, err := f.row(t); (err == nil) != test.exited {
				t.Fatalf("row err %v, want exited %v", err, test.exited)
			}
			if !test.exited && len(f.endpoint.inputs()) != 0 {
				t.Fatalf("typed into a spared session: %v", f.endpoint.inputs())
			}
			var results []string
			for _, entry := range f.audits(t) {
				var details map[string]any
				if err := json.Unmarshal(entry.Details, &details); err != nil {
					t.Fatal(err)
				}
				if details["session_id"] != hibernateTestSession || details["pane_id"] != "w1:p2" {
					t.Fatalf("audit %s", entry.Details)
				}
				results = append(results, details["result"].(string))
			}
			want := []string{}
			if test.result != "" {
				want = append(want, test.result)
			}
			if test.exited {
				want = append(want, store.HibernationHibernated)
			}
			if strings.Join(results, ",") != strings.Join(want, ",") {
				t.Fatalf("audits %v, want %v", results, want)
			}
		})
	}
}

// brokenLogEndpoint loses the connection while reading the log.
type brokenLogEndpoint struct{ herdr.Endpoint }

func (brokenLogEndpoint) ClaudeLog(context.Context, string, string, int64) (herdr.ClaudeLogChunk, error) {
	return herdr.ClaudeLogChunk{}, io.EOF
}

func TestHibernationActivityAuditsALogItCannotGet(t *testing.T) {
	for _, test := range []struct {
		name     string
		endpoint func(*hibernateTestEndpoint) herdr.Endpoint
		reason   string
	}{
		{"missing", func(e *hibernateTestEndpoint) herdr.Endpoint { e.log = nil; return e }, "log_missing"},
		{"no log capability", func(e *hibernateTestEndpoint) herdr.Endpoint { return struct{ herdr.Endpoint }{e} }, "log_unsupported"},
		{"transfer failed", func(e *hibernateTestEndpoint) herdr.Endpoint { return brokenLogEndpoint{e} }, "read_failed"},
	} {
		t.Run(test.name, func(t *testing.T) {
			f := newHibernateFixture(t, "")
			snapshot, _ := f.endpoint.Snapshot(context.Background())
			if reason, until := f.api.hibernationActivity(context.Background(), newHibernationState(), f.host, hibernateOn, test.endpoint(f.endpoint), snapshot, f.candidate, time.Now()); reason != test.reason || until.IsZero() {
				t.Fatalf("reason %q until %v", reason, until)
			}
			audits := f.audits(t)
			if len(audits) != 1 {
				t.Fatalf("audits %d", len(audits))
			}
			var details map[string]any
			if err := json.Unmarshal(audits[0].Details, &details); err != nil {
				t.Fatal(err)
			}
			if details["result"] != "log_unavailable" || details["error_code"] != test.reason || details["session_id"] != hibernateTestSession || details["pane_id"] != "w1:p2" {
				t.Fatalf("audit %s", audits[0].Details)
			}
		})
	}
}
