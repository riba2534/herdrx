package agent

import (
	"encoding/json"
	"io"

	"github.com/riba2534/herdrx/internal/dirlist"
)

// DirsCommand is the exec name for the new-session directory picker. Like
// TranscriptCommand it takes no arguments: the path arrives as JSON on stdin,
// and only subdirectory names go back.
const DirsCommand = dirlist.Command

// ServeDirs answers one listing request read from r.
func ServeDirs(r io.Reader, w io.Writer) error {
	raw, err := io.ReadAll(io.LimitReader(r, dirlist.MaxRequest+1))
	if err != nil {
		return err
	}
	return json.NewEncoder(w).Encode(dirlist.Serve(raw))
}
