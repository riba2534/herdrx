// Package dirlist lists the subdirectories of one directory on a remote host,
// for the new-session directory picker.
//
// The request is JSON on stdin and never reaches a command line. Local hosts
// and the Tailcat daemon run List; basic SSH hosts run the same logic in
// python3 (SSHCommand). Only directory names leave the host, never file names.
package dirlist

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	// Command is the exact exec name the Tailcat access daemon accepts.
	Command = "herdrx-dirs"
	// MaxEntries caps the subdirectories in one listing, after sorting.
	MaxEntries = 1000
	// maxScan caps the directory entries read, so a huge directory stays cheap.
	maxScan = 20000
	// MaxRequest and MaxResponse bound what either side reads. 1000 names of
	// 255 bytes, JSON-escaped, stay under MaxResponse.
	MaxRequest  = 8 << 10
	MaxResponse = 1 << 20
	// Timeout bounds one listing on the remote host, transport included.
	Timeout = 8 * time.Second
	maxPath = 4096
)

// Machine-readable reasons, matching DirectoryListing.reason in web/src/types.ts.
const (
	ReasonUnsupportedAgent  = "unsupported_agent"
	ReasonPythonUnavailable = "python_unavailable"
	ReasonTimeout           = "timeout"
	ReasonReadFailed        = "read_failed"
	// ReasonRevoked: the Tailcat daemon no longer accepts this connection. Its
	// access was revoked, the connection belongs to an earlier pairing (the
	// epoch expired) or pairing has not finished; reconnecting the host helps,
	// upgrading does not.
	ReasonRevoked = "revoked"
)

// Request is what the workbench sends. Path is absolute, "~" or "~/...", or
// empty for the home directory.
type Request struct {
	Path   string `json:"path"`
	Hidden bool   `json:"hidden"`
}

type Entry struct {
	Name string `json:"name"`
	Link bool   `json:"link,omitempty"` // a symlink to a directory
}

// Listing is the wire reply. Path is the resolved directory: picking it never
// trips the new-session check that the shell opened where it was asked to.
type Listing struct {
	Path      string  `json:"path"`
	Home      string  `json:"home"`
	Entries   []Entry `json:"entries"`
	Truncated bool    `json:"truncated,omitempty"`
	Error     string  `json:"error,omitempty"` // one of listingErrors
}

var listingErrors = []string{"bad_request", "home_unavailable", "not_found", "not_directory", "denied", "read_failed"}

// Result is DirectoryListing in web/src/types.ts: a failure to list at all is
// Supported false with a Reason, never an HTTP error.
type Result struct {
	Supported bool   `json:"supported"`
	Reason    string `json:"reason,omitempty"`
	Listing
}

func Unsupported(reason string) Result {
	return Result{Reason: reason, Listing: Listing{Entries: []Entry{}}}
}

// Found keeps only what a listing can hold, whatever the remote side sent.
func Found(listing Listing) Result {
	entries := make([]Entry, 0, min(len(listing.Entries), MaxEntries))
	for _, entry := range listing.Entries {
		if validName(entry.Name) && len(entries) < MaxEntries {
			entries = append(entries, entry)
		}
	}
	listing.Entries = entries
	if !absolute(listing.Path) {
		listing.Path = ""
	}
	if !absolute(listing.Home) {
		listing.Home = ""
	}
	if listing.Error != "" && !slices.Contains(listingErrors, listing.Error) || listing.Error == "" && listing.Path == "" {
		listing.Error = "read_failed"
	}
	if listing.Error != "" {
		listing.Path, listing.Entries, listing.Truncated = "", []Entry{}, false
	}
	return Result{Supported: true, Listing: listing}
}

func absolute(path string) bool { return path != "" && ValidPath(path) && strings.HasPrefix(path, "/") }

// ValidPath reports whether a request path is well formed.
func ValidPath(path string) bool {
	if path == "" {
		return true
	}
	if len(path) > maxPath || !utf8.ValidString(path) || strings.ContainsFunc(path, unicode.IsControl) {
		return false
	}
	return strings.HasPrefix(path, "/") || path == "~" || strings.HasPrefix(path, "~/")
}

func validName(name string) bool {
	return name != "" && name != "." && name != ".." && len(name) <= 255 && utf8.ValidString(name) &&
		!strings.ContainsRune(name, '/') && !strings.ContainsFunc(name, unicode.IsControl)
}

// Serve answers one raw request the way pythonReader does.
func Serve(raw []byte) Listing {
	var request Request
	trimmed := bytes.TrimSpace(raw)
	if len(raw) > MaxRequest || !utf8.Valid(raw) || len(trimmed) > 0 && json.Unmarshal(trimmed, &request) != nil {
		listing := newListing()
		listing.Error = "bad_request"
		return listing
	}
	return List(request)
}

func newListing() Listing {
	home, err := os.UserHomeDir()
	if err != nil || !strings.HasPrefix(home, "/") {
		home = ""
	}
	return Listing{Home: home, Entries: []Entry{}}
}

// List runs one listing on this machine.
func List(request Request) Listing {
	listing := newListing()
	if !ValidPath(request.Path) {
		listing.Error = "bad_request"
		return listing
	}
	target := request.Path
	if target == "" || target == "~" || strings.HasPrefix(target, "~/") {
		if listing.Home == "" {
			listing.Error = "home_unavailable"
			return listing
		}
		target = listing.Home + strings.TrimPrefix(target, "~")
	}
	resolved, err := filepath.EvalSymlinks(filepath.Clean(target))
	if err != nil {
		listing.Error = failure(err)
		return listing
	}
	directory, err := openDirectory(resolved)
	if err != nil {
		listing.Error = failure(err)
		return listing
	}
	defer directory.Close()
	if info, err := directory.Stat(); err != nil || !info.IsDir() {
		listing.Error = "not_directory"
		return listing
	}
	scanned := 0
	for !listing.Truncated {
		batch, err := directory.ReadDir(512)
		for _, item := range batch {
			if scanned >= maxScan {
				listing.Truncated = true
				break
			}
			scanned++
			name := item.Name()
			if !validName(name) || !request.Hidden && strings.HasPrefix(name, ".") {
				continue
			}
			switch {
			case item.IsDir():
				listing.Entries = append(listing.Entries, Entry{Name: name})
			case item.Type()&fs.ModeSymlink != 0:
				if info, err := os.Stat(filepath.Join(resolved, name)); err == nil && info.IsDir() {
					listing.Entries = append(listing.Entries, Entry{Name: name, Link: true})
				}
			}
		}
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			listing.Error, listing.Entries, listing.Truncated = failure(err), []Entry{}, false
			return listing
		}
	}
	slices.SortFunc(listing.Entries, func(a, b Entry) int { return strings.Compare(a.Name, b.Name) })
	if len(listing.Entries) > MaxEntries {
		listing.Entries, listing.Truncated = listing.Entries[:MaxEntries], true
	}
	listing.Path = resolved
	return listing
}

func failure(err error) string {
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return "not_found"
	case errors.Is(err, syscall.ENOTDIR):
		return "not_directory"
	case errors.Is(err, fs.ErrPermission):
		return "denied"
	}
	return "read_failed"
}

// ReplyBegin and ReplyEnd frame what a python reader prints on a basic SSH
// host. The login shell there runs its startup files (.zshenv, a .bashrc that
// sshd sources) before python3 starts, and they print to the same stdout; an
// exit trap can print after it ends. Only the bytes between the frames are the
// reply. JSON escapes every control character, so the record separators in the
// frames never occur inside a reply.
const (
	ReplyBegin = "\x1eherdrx-reply\x1e"
	ReplyEnd   = "\x1eherdrx-end\x1e"
)

// Unframe returns the reply between the first ReplyBegin and the ReplyEnd
// after it, and false when either is missing.
func Unframe(data []byte) ([]byte, bool) {
	_, rest, found := bytes.Cut(data, []byte(ReplyBegin))
	if !found {
		return nil, false
	}
	reply, _, found := bytes.Cut(rest, []byte(ReplyEnd))
	return reply, found
}

// pythonReader is Serve for basic SSH hosts. Keep the two in step:
// TestPythonReaderMatchesServe compares them. The alarm ends a listing stuck
// on a dead mount after the workbench has stopped waiting. The frames are
// ReplyBegin and ReplyEnd.
const pythonReader = `import json, os, signal, sys

MAX_ENTRIES = 1000
MAX_SCAN = 20000
MAX_REQUEST = 8192
ERRORS = (FileNotFoundError, "not_found"), (NotADirectoryError, "not_directory"), (PermissionError, "denied")


def control(text):
    return any(ord(c) < 32 or 127 <= ord(c) < 160 for c in text)


def valid_name(name):
    try:
        encoded = name.encode("utf-8")
    except UnicodeEncodeError:
        return False
    return name not in ("", ".", "..") and "/" not in name and len(encoded) <= 255 and not control(name)


def valid_path(path):
    if path == "":
        return True
    if len(path.encode("utf-8")) > 4096 or control(path):
        return False
    return path.startswith("/") or path == "~" or path.startswith("~/")


def failure(error):
    for kind, reason in ERRORS:
        if isinstance(error, kind):
            return reason
    return "read_failed"


def listing():
    home = os.environ.get("HOME", "")
    if not home.startswith("/"):
        home = ""
    result = {"path": "", "home": home, "entries": []}
    raw = sys.stdin.buffer.read(MAX_REQUEST + 1)
    try:
        if len(raw) > MAX_REQUEST:
            raise ValueError("request")
        request = json.loads(raw.decode("utf-8").strip() or "{}")
        if request is None:
            request = {}
        path = request.get("path")
        hidden = request.get("hidden")
        path = "" if path is None else path
        hidden = False if hidden is None else hidden
        if not isinstance(path, str) or not isinstance(hidden, bool) or not valid_path(path):
            raise ValueError("request")
    except (ValueError, AttributeError):
        result["error"] = "bad_request"
        return result
    if path == "" or path == "~" or path.startswith("~/"):
        if not home:
            result["error"] = "home_unavailable"
            return result
        path = home + path[1:]
    entries = []
    try:
        resolved = os.path.realpath(os.path.normpath(path))
        scanned = 0
        with os.scandir(resolved) as items:
            for item in items:
                if scanned >= MAX_SCAN:
                    result["truncated"] = True
                    break
                scanned += 1
                name = item.name
                if not valid_name(name) or (not hidden and name.startswith(".")):
                    continue
                try:
                    if item.is_dir(follow_symlinks=False):
                        entries.append({"name": name})
                    elif item.is_symlink() and item.is_dir(follow_symlinks=True):
                        entries.append({"name": name, "link": True})
                except OSError:
                    pass
    except OSError as error:
        result.pop("truncated", None)
        result["error"] = failure(error)
        return result
    entries.sort(key=lambda entry: entry["name"].encode("utf-8"))
    if len(entries) > MAX_ENTRIES:
        entries = entries[:MAX_ENTRIES]
        result["truncated"] = True
    result["path"] = resolved
    result["entries"] = entries
    return result


signal.alarm(10)
sys.stdout.write("\x1eherdrx-reply\x1e" + json.dumps(listing()) + "\x1eherdrx-end\x1e")
`

// SSHCommand runs pythonReader through the login shell of a basic SSH host.
var SSHCommand = PythonSSHCommand(pythonReader)

// PythonSSHCommand runs a python reader through the login shell of a basic
// SSH host. Base64 has no quote or shell syntax, so one pair of single quotes
// is enough. -I: isolated, so a json.py or base64.py in the remote home (the
// working directory), PYTHONPATH and user site-packages cannot stand in for
// the standard library. -B: no bytecode cache, which Apple's python3 writes
// under the user's ~/Library.
func PythonSSHCommand(reader string) string {
	return "python3 -I -B -c 'import base64;exec(base64.b64decode(\"" +
		base64.StdEncoding.EncodeToString([]byte(reader)) + "\").decode())'"
}
