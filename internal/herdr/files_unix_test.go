//go:build linux || darwin

package herdr

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"github.com/riba2534/herdrx/internal/fileview"
	"github.com/riba2534/herdrx/internal/secure"
	"github.com/riba2534/herdrx/internal/store"
	"golang.org/x/crypto/ssh"
)

func TestFileOverEachTransport(t *testing.T) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 is not installed")
	}
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	content := "# 标题 <b>&\n"
	if err := os.WriteFile(filepath.Join(home, "notes.md"), []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	endpoints := map[string]FileEndpoint{
		"local":   &LocalEndpoint{},
		"ssh":     dialLauncherEndpoint(t, "ssh"),
		"tailcat": dialLauncherEndpoint(t, "tailcat"),
	}
	for name, endpoint := range endpoints {
		t.Run(name, func(t *testing.T) {
			result, err := endpoint.File(context.Background(), fileview.Request{Path: "~/notes.md"})
			want := fileview.Result{Supported: true, File: fileview.File{Path: filepath.Join(home, "notes.md"), Size: int64(len(content)), Content: content}}
			if err != nil || result != want {
				t.Fatalf("result %+v err %v", result, err)
			}
			missing, err := endpoint.File(context.Background(), fileview.Request{Path: home + "/nope.md"})
			if err != nil || missing != (fileview.Result{Supported: true, File: fileview.File{Error: "not_found"}}) {
				t.Fatalf("missing %+v err %v", missing, err)
			}
		})
	}
}

func TestFileWithoutPython(t *testing.T) {
	endpoint := dialLauncherEndpoint(t, "ssh")
	t.Setenv("PATH", t.TempDir())
	result, err := endpoint.File(context.Background(), fileview.Request{Path: "~/notes.md"})
	if err != nil || result != fileview.Unsupported(fileview.ReasonPythonUnavailable) {
		t.Fatalf("result %+v err %v", result, err)
	}
}

// dialFakeSSH connects an endpoint of the given transport to an SSH server
// that hands every exec request to answer, without the socket discovery a
// real dial runs first. answer replies to the request; the channel closes
// when it returns.
func dialFakeSSH(t *testing.T, transport string, answer func(conn *ssh.ServerConn, channel ssh.Channel, request *ssh.Request, command string)) *SSHEndpoint {
	t.Helper()
	hostPrivate, _, err := secure.GenerateSSHKey("fake-host")
	if err != nil {
		t.Fatal(err)
	}
	hostKey, err := ssh.ParsePrivateKey(hostPrivate)
	if err != nil {
		t.Fatal(err)
	}
	config := &ssh.ServerConfig{NoClientAuth: true}
	config.AddHostKey(hostKey)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go func() {
				server, channels, requests, err := ssh.NewServerConn(conn, config)
				if err != nil {
					_ = conn.Close()
					return
				}
				defer server.Close()
				go ssh.DiscardRequests(requests)
				for newChannel := range channels {
					channel, requests, err := newChannel.Accept()
					if err != nil {
						continue
					}
					go func() {
						defer channel.Close()
						for request := range requests {
							var payload struct{ Command string }
							if request.Type != "exec" || ssh.Unmarshal(request.Payload, &payload) != nil {
								_ = request.Reply(false, nil)
								continue
							}
							answer(server, channel, request, payload.Command)
							return
						}
					}()
				}
			}()
		}
	}()
	client, err := ssh.Dial("tcp", listener.Addr().String(), &ssh.ClientConfig{User: "test", HostKeyCallback: ssh.InsecureIgnoreHostKey(), Timeout: 5 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = client.Close() })
	return &SSHEndpoint{host: store.Host{Transport: transport}, client: cryptoSSHClient{client}}
}

func sendFakeExit(channel ssh.Channel, status uint32) {
	payload := make([]byte, 4)
	binary.BigEndian.PutUint32(payload, status)
	_, _ = channel.SendRequest("exit-status", false, payload)
}

// noisyLoginShell runs the command like sshd with a login shell whose startup
// files print to stdout before it, including text that looks like a reply,
// and whose exit trap prints after it.
func noisyLoginShell(_ *ssh.ServerConn, channel ssh.Channel, request *ssh.Request, command string) {
	_ = request.Reply(true, nil)
	shell := exec.Command("/bin/sh", "-c", `printf '%s\n' 'Welcome {"path":"/etc","home":"/","entries":[{"name":"etc"}]}'; trap 'echo "bye {}"' EXIT; `+command)
	shell.Stdin, shell.Stdout, shell.Stderr = channel, channel, channel.Stderr()
	status := uint32(0)
	var exit *exec.ExitError
	if err := shell.Run(); errors.As(err, &exit) {
		status = uint32(exit.ExitCode())
	} else if err != nil {
		status = 255
	}
	sendFakeExit(channel, status)
}

func TestFileOverANoisyLoginShell(t *testing.T) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 is not installed")
	}
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	content := "# 标题\n"
	if err := os.WriteFile(filepath.Join(home, "notes.md"), []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	result, err := dialFakeSSH(t, "ssh", noisyLoginShell).File(context.Background(), fileview.Request{Path: "~/notes.md"})
	want := fileview.Result{Supported: true, File: fileview.File{Path: filepath.Join(home, "notes.md"), Size: int64(len(content)), Content: content}}
	if err != nil || result != want {
		t.Fatalf("result %+v err %v", result, err)
	}
}

// refuseWith answers an exec request the way a daemon refuses one: a failed
// reply, then the notice on stderr and exit status 126.
func refuseWith(notice string) func(*ssh.ServerConn, ssh.Channel, *ssh.Request, string) {
	return func(_ *ssh.ServerConn, channel ssh.Channel, request *ssh.Request, _ string) {
		_ = request.Reply(false, nil)
		if notice != "" {
			_, _ = channel.Stderr().Write([]byte(notice))
			sendFakeExit(channel, 126)
		}
	}
}

// The same three cases through the real ssh library: its refusal error, the
// notice that follows a failed reply, and a connection that drops while the
// request waits for its answer.
func TestTailcatFileRefusalsOverTheWire(t *testing.T) {
	for _, tc := range []struct {
		name   string
		answer func(*ssh.ServerConn, ssh.Channel, *ssh.Request, string)
		reason string
	}{
		{"older daemon", refuseWith("command is not allowed\n"), fileview.ReasonUnsupportedAgent},
		{"legacy listener", refuseWith(""), fileview.ReasonUnsupportedAgent},
		{"revoked", refuseWith("connection epoch expired or agent revoked\n"), fileview.ReasonRevoked},
	} {
		result, err := dialFakeSSH(t, "tailcat", tc.answer).File(context.Background(), fileview.Request{Path: "/srv/a.md"})
		if err != nil || result != fileview.Unsupported(tc.reason) {
			t.Fatalf("%s: %+v %v", tc.name, result, err)
		}
	}
	dropped := func(conn *ssh.ServerConn, _ ssh.Channel, _ *ssh.Request, _ string) { _ = conn.Close() }
	result, err := dialFakeSSH(t, "tailcat", dropped).File(context.Background(), fileview.Request{Path: "/srv/a.md"})
	if !errors.Is(err, io.EOF) || result != fileview.Unsupported(fileview.ReasonReadFailed) {
		t.Fatalf("dropped: %+v %v", result, err)
	}
}
