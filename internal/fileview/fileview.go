// Package fileview reads one text file on a remote host, for the file preview
// in the chat view.
//
// The request is JSON on stdin and never reaches a command line. Local hosts
// and the Tailcat daemon run Read; basic SSH hosts run the same logic in
// python3 (SSHCommand). Only regular UTF-8 files are read, at most MaxContent
// bytes of each.
package fileview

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
	"unicode/utf8"

	"github.com/riba2534/herdrx/internal/dirlist"
)

const (
	// Command is the exact exec name the Tailcat access daemon accepts.
	Command = "herdrx-file"
	// MaxContent caps the bytes of one file that leave the host.
	MaxContent = 1 << 20
	// binaryProbe is how far into a file a NUL byte marks it as binary.
	binaryProbe = 8 << 10
	// MaxRequest and MaxResponse bound what either side reads. JSON escapes a
	// control character in six bytes, so a MaxContent file of them still fits.
	MaxRequest  = 8 << 10
	MaxResponse = 6<<20 + 64<<10
	// Timeout bounds one read on the remote host, transport included.
	Timeout = 8 * time.Second
)

// Machine-readable reasons, matching FilePreview.reason in web/src/types.ts.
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

// Request is what the workbench sends. Path is absolute, "~" or "~/...".
type Request struct {
	Path string `json:"path"`
}

// File is the wire reply. Path is the file with symlinks resolved, Size the
// whole file, Content its first MaxContent bytes at most.
type File struct {
	Path      string `json:"path"`
	Size      int64  `json:"size"`
	Truncated bool   `json:"truncated,omitempty"`
	Content   string `json:"content"`
	Error     string `json:"error,omitempty"` // one of fileErrors
}

var fileErrors = []string{"bad_request", "home_unavailable", "not_found", "not_file", "denied", "binary", "read_failed"}

// Result is FilePreview in web/src/types.ts: a failure to read at all is
// Supported false with a Reason, never an HTTP error.
type Result struct {
	Supported bool   `json:"supported"`
	Reason    string `json:"reason,omitempty"`
	File
}

func Unsupported(reason string) Result {
	return Result{Reason: reason}
}

// Found keeps only what a preview can hold, whatever the remote side sent.
func Found(file File) Result {
	if file.Error != "" && !slices.Contains(fileErrors, file.Error) || file.Error == "" && !absolute(file.Path) {
		file.Error = "read_failed"
	}
	if file.Error != "" {
		file = File{Error: file.Error}
	}
	return Result{Supported: true, File: file}
}

func absolute(path string) bool { return strings.HasPrefix(path, "/") && dirlist.ValidPath(path) }

// ValidPath reports whether a request path is well formed. Unlike a
// directory listing, an empty path names nothing.
func ValidPath(path string) bool { return path != "" && dirlist.ValidPath(path) }

// Serve answers one raw request the way pythonReader does.
func Serve(raw []byte) File {
	var request Request
	trimmed := bytes.TrimSpace(raw)
	if len(raw) > MaxRequest || !utf8.Valid(raw) || len(trimmed) > 0 && json.Unmarshal(trimmed, &request) != nil {
		return File{Error: "bad_request"}
	}
	return Read(request)
}

// Read reads one file on this machine.
func Read(request Request) File {
	if !ValidPath(request.Path) {
		return File{Error: "bad_request"}
	}
	target := request.Path
	if target == "~" || strings.HasPrefix(target, "~/") {
		home, err := os.UserHomeDir()
		if err != nil || !strings.HasPrefix(home, "/") {
			return File{Error: "home_unavailable"}
		}
		target = home + strings.TrimPrefix(target, "~")
	}
	resolved, err := filepath.EvalSymlinks(filepath.Clean(target))
	if err != nil {
		return File{Error: failure(err)}
	}
	if !absolute(resolved) {
		return File{Error: "read_failed"}
	}
	// The type is checked before the open: opening a device can act on it (a
	// tape rewinds, a watchdog arms, a modem hangs up), and opening a terminal
	// can make it the daemon's controlling terminal.
	if info, err := os.Stat(resolved); err != nil {
		return File{Error: failure(err)}
	} else if !info.Mode().IsRegular() {
		return File{Error: "not_file"}
	}
	if beforeOpen != nil {
		beforeOpen(resolved)
	}
	// The path can be swapped between the two: O_NOCTTY never takes a terminal
	// as the controlling one, O_NONBLOCK opens a FIFO without waiting for a
	// writer, and the fstat below refuses whatever was opened unless it is a
	// regular file.
	file, err := os.OpenFile(resolved, os.O_RDONLY|syscall.O_NOCTTY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return File{Error: failure(err)}
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return File{Error: failure(err)}
	}
	if !info.Mode().IsRegular() {
		return File{Error: "not_file"}
	}
	content, err := io.ReadAll(io.LimitReader(file, MaxContent+1))
	if err != nil {
		return File{Error: failure(err)}
	}
	truncated := len(content) > MaxContent
	if truncated {
		content = dropSplitRune(content[:MaxContent])
	}
	if bytes.IndexByte(content[:min(len(content), binaryProbe)], 0) >= 0 || !utf8.Valid(content) {
		return File{Error: "binary"}
	}
	return File{Path: resolved, Size: info.Size(), Truncated: truncated, Content: string(content)}
}

// beforeOpen runs between the type check and the open; tests swap the file
// there.
var beforeOpen func(path string)

// dropSplitRune drops a character the MaxContent cut split in two.
func dropSplitRune(content []byte) []byte {
	for i := len(content) - 1; i >= 0 && i >= len(content)-utf8.UTFMax; i-- {
		if utf8.RuneStart(content[i]) {
			if !utf8.FullRune(content[i:]) {
				return content[:i]
			}
			break
		}
	}
	return content
}

func failure(err error) string {
	switch {
	case errors.Is(err, fs.ErrNotExist), errors.Is(err, syscall.ENOTDIR):
		return "not_found"
	case errors.Is(err, fs.ErrPermission):
		return "denied"
	}
	return "read_failed"
}

// pythonReader is Serve for basic SSH hosts. Keep the two in step:
// TestPythonReaderMatchesServe compares them. The decoder is not final on a
// truncated file, so it drops a split character as dropSplitRune does. The
// reply is framed by dirlist.ReplyBegin and dirlist.ReplyEnd.
const pythonReader = `import codecs, json, os, signal, stat, sys

MAX_CONTENT = 1048576
BINARY_PROBE = 8192
MAX_REQUEST = 8192
ERRORS = (FileNotFoundError, "not_found"), (NotADirectoryError, "not_found"), (PermissionError, "denied")


def control(text):
    return any(ord(c) < 32 or 127 <= ord(c) < 160 for c in text)


def valid_path(path):
    try:
        encoded = path.encode("utf-8")
    except UnicodeEncodeError:
        return False
    if path == "" or len(encoded) > 4096 or control(path):
        return False
    return path.startswith("/") or path == "~" or path.startswith("~/")


def failure(error):
    for kind, reason in ERRORS:
        if isinstance(error, kind):
            return reason
    return "read_failed"


def preview():
    result = {"path": "", "size": 0, "content": ""}
    raw = sys.stdin.buffer.read(MAX_REQUEST + 1)
    try:
        if len(raw) > MAX_REQUEST:
            raise ValueError("request")
        request = json.loads(raw.decode("utf-8").strip() or "{}")
        if request is None:
            request = {}
        path = request.get("path")
        path = "" if path is None else path
        if not isinstance(path, str) or not valid_path(path):
            raise ValueError("request")
    except (ValueError, AttributeError):
        result["error"] = "bad_request"
        return result
    if path == "~" or path.startswith("~/"):
        home = os.environ.get("HOME", "")
        if not home.startswith("/"):
            result["error"] = "home_unavailable"
            return result
        path = home + path[1:]
    try:
        resolved = os.path.realpath(os.path.normpath(path))
        if not valid_path(resolved):
            result["error"] = "read_failed"
            return result
        if not stat.S_ISREG(os.stat(resolved).st_mode):
            result["error"] = "not_file"
            return result
        fd = os.open(resolved, os.O_RDONLY | os.O_NOCTTY | os.O_NONBLOCK)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode):
                result["error"] = "not_file"
                return result
            chunks, total = [], 0
            while total <= MAX_CONTENT:
                chunk = os.read(fd, MAX_CONTENT + 1 - total)
                if not chunk:
                    break
                chunks.append(chunk)
                total += len(chunk)
        finally:
            os.close(fd)
    except OSError as error:
        result["error"] = failure(error)
        return result
    data = b"".join(chunks)
    truncated = len(data) > MAX_CONTENT
    try:
        if b"\x00" in data[:BINARY_PROBE]:
            raise ValueError("binary")
        content = codecs.getincrementaldecoder("utf-8")().decode(data[:MAX_CONTENT], final=not truncated)
    except ValueError:
        result["error"] = "binary"
        return result
    result.update(path=resolved, size=info.st_size, content=content)
    if truncated:
        result["truncated"] = True
    return result


signal.alarm(10)
sys.stdout.buffer.write(b"\x1eherdrx-reply\x1e" + json.dumps(preview(), ensure_ascii=False).encode("utf-8") + b"\x1eherdrx-end\x1e")
`

// SSHCommand runs pythonReader through the login shell of a basic SSH host.
// Base64 has no quote or shell syntax, so one pair of single quotes is enough.
// -I: isolated, so a json.py or base64.py in the remote home (the working
// directory), PYTHONPATH and user site-packages cannot stand in for the
// standard library. -B: no bytecode cache, which Apple's python3 writes under
// the user's ~/Library.
var SSHCommand = "python3 -I -B -c 'import base64;exec(base64.b64decode(\"" +
	base64.StdEncoding.EncodeToString([]byte(pythonReader)) + "\").decode())'"
