package hostruntime

import (
	"context"
	"io"
	"testing"

	"github.com/riba2534/herdrx/internal/dirlist"
	"github.com/riba2534/herdrx/internal/herdr"
)

type directoryTestEndpoint struct {
	testEndpoint
	err error
}

func (e *directoryTestEndpoint) Directories(context.Context, dirlist.Request) (dirlist.Result, error) {
	return dirlist.Found(dirlist.Listing{Path: "/srv", Entries: []dirlist.Entry{}}), e.err
}

func TestSharedHandleForwardsDirectories(t *testing.T) {
	endpoint := new(directoryTestEndpoint)
	_, handle := openShared(t, endpoint)
	lister, ok := handle.(herdr.DirectoryEndpoint)
	if !ok {
		t.Fatal("shared handle hides the directory listing")
	}
	if got, err := lister.Directories(context.Background(), dirlist.Request{}); err != nil || got.Path != "/srv" {
		t.Fatalf("got %+v err %v", got, err)
	}
	endpoint.err = io.EOF
	if _, err := lister.Directories(context.Background(), dirlist.Request{}); err != io.EOF || endpoint.closes.Load() != 1 {
		t.Fatalf("err %v closes %d", err, endpoint.closes.Load())
	}
}

func TestSharedHandleWithoutDirectoriesIsUnsupported(t *testing.T) {
	_, handle := openShared(t, new(testEndpoint))
	got, err := handle.(herdr.DirectoryEndpoint).Directories(context.Background(), dirlist.Request{})
	if err != nil || got.Supported || got.Reason != dirlist.ReasonUnsupportedAgent || got.Entries == nil {
		t.Fatalf("got %+v err %v", got, err)
	}
}
