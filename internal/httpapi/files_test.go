package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"

	"github.com/riba2534/herdrx/internal/fileview"
	"github.com/riba2534/herdrx/internal/store"
)

func (e *sessionTestEndpoint) File(_ context.Context, request fileview.Request) (fileview.Result, error) {
	e.discoveries.Add(1)
	e.mu.Lock()
	e.previewed = append(e.previewed, request)
	e.mu.Unlock()
	return e.preview, e.previewErr
}

func (f *sessionFixture) previewFile(t *testing.T, body any, want int) map[string]any {
	t.Helper()
	return requestJSON(t, f.client, "POST", f.url("session-host", "/file"), f.csrf, body, want)
}

func (f *sessionFixture) previewAudits(t *testing.T) []store.AuditEntry {
	t.Helper()
	entries, err := f.db.ListAudit(context.Background(), store.AuditFilter{Page: store.Page{Limit: 20}, Action: "file.previewed"})
	if err != nil {
		t.Fatal(err)
	}
	return entries
}

func TestFilePreviewReturnsTheContentAndAuditsOnlyThePath(t *testing.T) {
	f := newSessionFixture(t)
	f.endpoint.preview = fileview.Found(fileview.File{Path: "/srv/notes.md", Size: 3 << 20, Truncated: true, Content: "# 标题 <b>&\n"})
	request, err := http.NewRequest(http.MethodPost, f.url("session-host", "/file"), strings.NewReader(`{"path":"~/notes.md"}`))
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Origin", "http://example.test")
	request.Header.Set("X-CSRF-Token", f.csrf)
	response, err := f.client.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	var result fileview.Result
	if err := json.NewDecoder(response.Body).Decode(&result); err != nil || response.StatusCode != 200 || response.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("status %d headers %v err %v", response.StatusCode, response.Header, err)
	}
	if result != f.endpoint.preview {
		t.Fatalf("result %+v", result)
	}
	if got := f.endpoint.previewed; len(got) != 1 || got[0] != (fileview.Request{Path: "~/notes.md"}) {
		t.Fatalf("previewed %+v", got)
	}
	entries := f.previewAudits(t)
	if len(entries) != 1 || entries[0].TargetType != "host" || entries[0].TargetID != "session-host" || string(entries[0].Details) != `{"path":"/srv/notes.md","size":3145728,"truncated":true}` {
		t.Fatalf("audit %+v", entries)
	}
	// A failed read is a result, not an HTTP error, and is not audited.
	f.endpoint.preview = fileview.Found(fileview.File{Error: "denied"})
	if denied := f.previewFile(t, map[string]any{"path": "/root/notes.md"}, 200); denied["supported"] != true || denied["error"] != "denied" || denied["content"] != "" {
		t.Fatalf("denied = %v", denied)
	}
	f.endpoint.previewErr = errors.New("broken pipe")
	if failed := f.previewFile(t, map[string]any{"path": "/srv/notes.md"}, 200); failed["supported"] != false || failed["reason"] != fileview.ReasonReadFailed {
		t.Fatalf("failed = %v", failed)
	}
	if entries := f.previewAudits(t); len(entries) != 1 {
		t.Fatalf("a failed read was audited: %+v", entries)
	}
}

func TestFilePreviewRejectsABadPathBeforeReachingTheHost(t *testing.T) {
	f := newSessionFixture(t)
	for _, body := range []any{map[string]any{"path": ""}, map[string]any{"path": "notes.md"}, map[string]any{"path": "/a\nb.md"}, map[string]any{"path": "/srv/notes.md", "extra": 1}} {
		if result := f.previewFile(t, body, 400); result["code"] != "invalid_path" {
			t.Fatalf("%v: %v", body, result)
		}
	}
	if f.pool.opened.Load() != 0 {
		t.Fatal("a refused request reached the host")
	}
}

func TestFilePreviewRequiresTheCSRFHeaderAndTheOwner(t *testing.T) {
	f := newSessionFixture(t)
	body := map[string]any{"path": "/srv/notes.md"}
	if result := requestJSON(t, f.client, "POST", f.url("session-host", "/file"), "", body, http.StatusForbidden); result["code"] != "csrf_failed" {
		t.Fatalf("result = %v", result)
	}
	other := f.addMemberHost(t)
	if result := requestJSON(t, f.client, "POST", f.url(other, "/file"), f.csrf, body, 404); result["code"] != "host_not_found" {
		t.Fatalf("result = %v", result)
	}
	if f.pool.opened.Load() != 0 || f.endpoint.discoveries.Load() != 0 {
		t.Fatal("a refused request reached the host")
	}
}
