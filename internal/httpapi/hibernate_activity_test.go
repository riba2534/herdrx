package httpapi

import (
	"context"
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

// A session last in touch with another one longer ago than the window hibernates as usual.
func TestHibernateAfterTheCollaborationWindow(t *testing.T) {
	shortenHibernationWaits(t, 2*time.Second)
	f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
	f.endpoint.log = []byte(peerLine(time.Now().Add(-hibernationCollabWindow-time.Minute)) + "\n")
	f.hibernate(t, 200)
	if row, err := f.row(t); err != nil || row.State != store.HibernationHibernated {
		t.Fatalf("row %+v, %v", row, err)
	}
}

// brokenLogEndpoint loses the connection while reading the log.
type brokenLogEndpoint struct{ herdr.Endpoint }

func (brokenLogEndpoint) ClaudeLog(context.Context, string, string, int64) (herdr.ClaudeLogChunk, error) {
	return herdr.ClaudeLogChunk{}, io.EOF
}

func TestHibernateRefusesALogItCannotGet(t *testing.T) {
	for _, test := range []struct {
		name     string
		endpoint func(*hibernateTestEndpoint) herdr.Endpoint
		status   int
		code     string
	}{
		{"no log capability", func(e *hibernateTestEndpoint) herdr.Endpoint { return struct{ herdr.Endpoint }{e} }, 409, "log_unsupported"},
		{"transfer failed", func(e *hibernateTestEndpoint) herdr.Endpoint { return brokenLogEndpoint{e} }, 502, "log_read_failed"},
	} {
		t.Run(test.name, func(t *testing.T) {
			f := newHibernateFixture(t, claudeScreen(t, "idle-accept-edits"))
			f.pool.endpoint = test.endpoint(f.endpoint)
			if got := f.hibernate(t, test.status); got["code"] != test.code {
				t.Fatalf("reply %v", got)
			}
			if inputs := f.endpoint.inputs(); len(inputs) != 0 {
				t.Fatalf("typed %v", inputs)
			}
			if details := f.auditDetails(t); details["result"] != test.code || details["session_id"] != hibernateTestSession || details["pane_id"] != "w1:p2" {
				t.Fatalf("audit %v", details)
			}
		})
	}
}
