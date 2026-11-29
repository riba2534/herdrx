package hostruntime

import (
	"context"
	"errors"
	"io"
	"testing"

	"github.com/riba2534/herdrx/internal/herdr"
)

type claudeLogTestEndpoint struct {
	testEndpoint
	chunk herdr.ClaudeLogChunk
	err   error
}

func (e *claudeLogTestEndpoint) ClaudeLog(context.Context, string, string, int64) (herdr.ClaudeLogChunk, error) {
	return e.chunk, e.err
}

func TestSharedHandleForwardsClaudeLog(t *testing.T) {
	endpoint := &claudeLogTestEndpoint{chunk: herdr.ClaudeLogChunk{Data: []byte("{}\n"), Size: 3, Identity: "1:2"}}
	_, handle := openShared(t, endpoint)
	reader, ok := herdr.AsClaudeLogEndpoint(handle)
	if !ok {
		t.Fatal("shared handle hides the claude log")
	}
	if got, err := reader.ClaudeLog(context.Background(), "/srv/proj", "sess", 0); err != nil || string(got.Data) != "{}\n" || got.Identity != "1:2" {
		t.Fatalf("got %+v err %v", got, err)
	}
	// A missing log keeps the shared transport.
	endpoint.err = herdr.ErrClaudeLogMissing
	if _, err := reader.ClaudeLog(context.Background(), "/srv/proj", "sess", 0); !errors.Is(err, herdr.ErrClaudeLogMissing) || endpoint.closes.Load() != 0 {
		t.Fatalf("err %v closes %d", err, endpoint.closes.Load())
	}
	endpoint.err = io.EOF
	if _, err := reader.ClaudeLog(context.Background(), "/srv/proj", "sess", 0); err != io.EOF || endpoint.closes.Load() != 1 {
		t.Fatalf("err %v closes %d", err, endpoint.closes.Load())
	}
	_, plain := openShared(t, new(testEndpoint))
	reader, _ = herdr.AsClaudeLogEndpoint(plain)
	if _, err := reader.ClaudeLog(context.Background(), "/srv/proj", "sess", 0); !errors.Is(err, herdr.ErrClaudeLogUnsupported) {
		t.Fatalf("plain err %v", err)
	}
}
