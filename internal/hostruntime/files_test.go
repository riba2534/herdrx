package hostruntime

import (
	"context"
	"io"
	"testing"

	"github.com/riba2534/herdrx/internal/fileview"
	"github.com/riba2534/herdrx/internal/herdr"
)

type fileTestEndpoint struct {
	testEndpoint
	err error
}

func (e *fileTestEndpoint) File(context.Context, fileview.Request) (fileview.Result, error) {
	return fileview.Found(fileview.File{Path: "/srv/notes.md", Content: "# 标题\n"}), e.err
}

func TestSharedHandleForwardsFile(t *testing.T) {
	endpoint := new(fileTestEndpoint)
	_, handle := openShared(t, endpoint)
	reader, ok := handle.(herdr.FileEndpoint)
	if !ok {
		t.Fatal("shared handle hides the file preview")
	}
	if got, err := reader.File(context.Background(), fileview.Request{}); err != nil || got.Path != "/srv/notes.md" {
		t.Fatalf("got %+v err %v", got, err)
	}
	endpoint.err = io.EOF
	if _, err := reader.File(context.Background(), fileview.Request{}); err != io.EOF || endpoint.closes.Load() != 1 {
		t.Fatalf("err %v closes %d", err, endpoint.closes.Load())
	}
}

func TestSharedHandleWithoutFileIsUnsupported(t *testing.T) {
	_, handle := openShared(t, new(testEndpoint))
	got, err := handle.(herdr.FileEndpoint).File(context.Background(), fileview.Request{})
	if err != nil || got != fileview.Unsupported(fileview.ReasonUnsupportedAgent) {
		t.Fatalf("got %+v err %v", got, err)
	}
}
