package agent

import (
	"encoding/json"
	"io"

	"github.com/riba2534/herdrx/internal/fileview"
)

// FileCommand is the exec name for the chat view's file preview. Like
// DirsCommand it takes no arguments: the path arrives as JSON on stdin.
const FileCommand = fileview.Command

// ServeFile answers one preview request read from r.
func ServeFile(r io.Reader, w io.Writer) error {
	raw, err := io.ReadAll(io.LimitReader(r, fileview.MaxRequest+1))
	if err != nil {
		return err
	}
	encoder := json.NewEncoder(w)
	encoder.SetEscapeHTML(false) // every < and & in source text would grow sixfold
	return encoder.Encode(fileview.Serve(raw))
}
