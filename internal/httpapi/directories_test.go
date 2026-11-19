package httpapi

import (
	"context"
	"errors"
	"net/http"
	"testing"

	"github.com/riba2534/herdrx/internal/dirlist"
)

func (e *sessionTestEndpoint) Directories(_ context.Context, request dirlist.Request) (dirlist.Result, error) {
	e.discoveries.Add(1)
	e.mu.Lock()
	e.listed = append(e.listed, request)
	e.mu.Unlock()
	if e.listErr != nil {
		return dirlist.Unsupported(dirlist.ReasonReadFailed), e.listErr
	}
	return dirlist.Found(dirlist.Listing{Path: "/srv", Home: "/home/u", Entries: []dirlist.Entry{{Name: "app"}, {Name: "lib", Link: true}}}), nil
}

func (f *sessionFixture) directories(t *testing.T, body any, want int) map[string]any {
	t.Helper()
	return requestJSON(t, f.client, "POST", f.url("session-host", "/directories"), f.csrf, body, want)
}

func TestDirectoriesListsSubdirectoryNames(t *testing.T) {
	f := newSessionFixture(t)
	result := f.directories(t, map[string]any{"path": "/srv", "hidden": true}, 200)
	entries, _ := result["entries"].([]any)
	if result["supported"] != true || result["path"] != "/srv" || result["home"] != "/home/u" || len(entries) != 2 {
		t.Fatalf("result = %v", result)
	}
	if link := entries[1].(map[string]any); link["name"] != "lib" || link["link"] != true {
		t.Fatalf("entries = %v", entries)
	}
	if got := f.endpoint.listed; len(got) != 1 || got[0] != (dirlist.Request{Path: "/srv", Hidden: true}) {
		t.Fatalf("listed %+v", got)
	}
	// A broken transport is a result, not an HTTP error.
	f.endpoint.listErr = errors.New("broken pipe")
	if failed := f.directories(t, map[string]any{"path": "~"}, 200); failed["supported"] != false || failed["reason"] != dirlist.ReasonReadFailed {
		t.Fatalf("failed = %v", failed)
	}
}

func TestDirectoriesRejectsABadPathBeforeReachingTheHost(t *testing.T) {
	f := newSessionFixture(t)
	for _, body := range []any{map[string]any{"path": "relative"}, map[string]any{"path": "/a\nb"}, map[string]any{"path": "/srv", "extra": 1}} {
		if result := f.directories(t, body, 400); result["code"] != "invalid_path" {
			t.Fatalf("%v: %v", body, result)
		}
	}
	if f.pool.opened.Load() != 0 {
		t.Fatal("a refused request reached the host")
	}
}

func TestDirectoriesRequiresTheCSRFHeaderAndTheOwner(t *testing.T) {
	f := newSessionFixture(t)
	if result := requestJSON(t, f.client, "POST", f.url("session-host", "/directories"), "", map[string]any{}, http.StatusForbidden); result["code"] != "csrf_failed" {
		t.Fatalf("result = %v", result)
	}
	other := f.addMemberHost(t)
	if result := requestJSON(t, f.client, "POST", f.url(other, "/directories"), f.csrf, map[string]any{}, 404); result["code"] != "host_not_found" {
		t.Fatalf("result = %v", result)
	}
	if f.pool.opened.Load() != 0 || f.endpoint.discoveries.Load() != 0 {
		t.Fatal("a refused request reached the host")
	}
}
