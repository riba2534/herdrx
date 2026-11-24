package herdr

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/riba2534/herdrx/internal/agent"
	"github.com/riba2534/herdrx/internal/secure"
	"github.com/riba2534/herdrx/internal/store"
	"golang.org/x/crypto/ssh"
)

type UnknownHostKeyError struct {
	Key         string
	Fingerprint string
}

func (e *UnknownHostKeyError) Error() string {
	return "SSH host key confirmation required: " + e.Fingerprint
}

type SSHOptions struct {
	Host      store.Host
	Secret    []byte
	Timeout   time.Duration
	OnHostKey func(key, fingerprint string)
	// Wake 答复受控端经这条连接转来的唤醒请求；只有 Tailcat 接入设置。
	Wake func(context.Context, agent.WakeRequest) agent.WakeReply
}

type sshSession interface {
	Output(string) ([]byte, error)
	Start(string) error
	Wait() error
	Close() error
	StdinPipe() (io.WriteCloser, error)
	StdoutPipe() (io.Reader, error)
	StderrPipe() (io.Reader, error)
	setStderr(io.Writer)
}

type sshTransport interface {
	NewSession() (sshSession, error)
	DialContext(context.Context, string, string) (net.Conn, error)
	Close() error
}

type cryptoSSHClient struct{ *ssh.Client }
type cryptoSSHSession struct{ *ssh.Session }

func (c cryptoSSHClient) NewSession() (sshSession, error) {
	session, err := c.Client.NewSession()
	if err != nil {
		return nil, err
	}
	return cryptoSSHSession{session}, nil
}

func (s cryptoSSHSession) setStderr(w io.Writer) { s.Stderr = w }

type SSHEndpoint struct {
	host       store.Host
	client     sshTransport
	socketPath string
	extraClose io.Closer

	// 仅缓存「接入方式本身没有读取器」。命令失败、超时和空输出不能禁用共享主机的会话读取。
	// 见 transcript_ssh.go。
	transcriptMu          sync.Mutex
	transcriptUnsupported bool
	transcriptReason      string
	transcriptHome        string
	transcriptHomeReal    string
	transcriptHomeProbed  bool

	skills claudeSkillsCache
}

func DialSSHEndpoint(ctx context.Context, options SSHOptions) (*SSHEndpoint, error) {
	if options.Timeout == 0 {
		options.Timeout = 15 * time.Second
	}
	target := net.JoinHostPort(options.Host.Hostname, strconv.Itoa(options.Host.Port))
	if strings.TrimSpace(options.Host.ProxyJump) == "" {
		dialer := net.Dialer{Timeout: options.Timeout, KeepAlive: 15 * time.Second}
		networkConn, err := dialer.DialContext(ctx, "tcp", target)
		if err != nil {
			return nil, fmt.Errorf("dial SSH %s: %w", target, err)
		}
		return DialSSHOnConn(ctx, networkConn, target, options, nil)
	}
	return dialSSHViaProxyJump(ctx, options, target)
}

// dialSSHViaProxyJump connects to a single jump host, then opens a direct-tcpip
// channel to the target. This matches OpenSSH ProxyJump / `ssh -W %h:%p jump`
// for one hop. Jump auth reuses the target host credential.
func dialSSHViaProxyJump(ctx context.Context, options SSHOptions, target string) (*SSHEndpoint, error) {
	jump, err := ParseProxyJump(options.Host.ProxyJump)
	if err != nil {
		return nil, err
	}
	if jump.User == "" {
		jump.User = options.Host.Username
	}
	jumpAddr := net.JoinHostPort(jump.Host, strconv.Itoa(jump.Port))
	dialer := net.Dialer{Timeout: options.Timeout, KeepAlive: 15 * time.Second}
	jumpConn, err := dialer.DialContext(ctx, "tcp", jumpAddr)
	if err != nil {
		return nil, fmt.Errorf("dial SSH jump %s: %w", jumpAddr, err)
	}
	stopJumpDial := context.AfterFunc(ctx, func() { _ = jumpConn.Close() })
	auth, err := sshAuth(options.Host.AuthMethod, options.Secret)
	if err != nil {
		stopJumpDial()
		_ = jumpConn.Close()
		return nil, err
	}
	jumpConfig := &ssh.ClientConfig{
		User: jump.User, Auth: []ssh.AuthMethod{auth}, Timeout: options.Timeout,
		// v1 does not pin jump host keys; only the target host key is stored.
		HostKeyCallback: ssh.InsecureIgnoreHostKey(),
	}
	if deadlineConn, ok := jumpConn.(interface{ SetDeadline(time.Time) error }); ok {
		_ = deadlineConn.SetDeadline(time.Now().Add(options.Timeout))
	}
	jumpClientConn, channels, requests, err := ssh.NewClientConn(jumpConn, jumpAddr, jumpConfig)
	stopJumpDial()
	if err != nil {
		_ = jumpConn.Close()
		return nil, fmt.Errorf("SSH jump handshake %s: %w", jumpAddr, err)
	}
	if deadlineConn, ok := jumpConn.(interface{ SetDeadline(time.Time) error }); ok {
		_ = deadlineConn.SetDeadline(time.Time{})
	}
	jumpClient := ssh.NewClient(jumpClientConn, channels, requests)
	stopJump := context.AfterFunc(ctx, func() { _ = jumpClient.Close() })
	networkConn, err := jumpClient.DialContext(ctx, "tcp", target)
	stopJump()
	if err != nil {
		_ = jumpClient.Close()
		return nil, fmt.Errorf("dial SSH %s via jump %s: %w", target, jumpAddr, err)
	}
	return DialSSHOnConn(ctx, networkConn, target, options, jumpClient)
}

// ProxyJumpSpec is one OpenSSH-style ProxyJump hop: [user@]host[:port].
type ProxyJumpSpec struct {
	User string
	Host string
	Port int
}

// ParseProxyJump parses a single-hop ProxyJump string. Multi-hop (comma-separated)
// ProxyCommand scripts, and bare IPv6 without brackets are rejected.
func ParseProxyJump(spec string) (ProxyJumpSpec, error) {
	spec = strings.TrimSpace(spec)
	if spec == "" {
		return ProxyJumpSpec{}, fmt.Errorf("proxy_jump is empty")
	}
	if len(spec) > 300 || strings.ContainsAny(spec, " \t\r\n,/") || strings.ContainsFunc(spec, func(r rune) bool {
		return r < 32 || r == 127
	}) {
		return ProxyJumpSpec{}, fmt.Errorf("invalid proxy_jump (one hop like user@jump-host:22)")
	}
	user, hostPort := "", spec
	if at := strings.LastIndex(spec, "@"); at >= 0 {
		user, hostPort = spec[:at], spec[at+1:]
		if user == "" || strings.Contains(user, "@") || strings.ContainsFunc(user, func(r rune) bool { return r < 32 || r == 127 }) {
			return ProxyJumpSpec{}, fmt.Errorf("invalid proxy_jump user")
		}
		if len(user) > 128 {
			return ProxyJumpSpec{}, fmt.Errorf("invalid proxy_jump user")
		}
	}
	if hostPort == "" {
		return ProxyJumpSpec{}, fmt.Errorf("invalid proxy_jump host")
	}
	host, port := hostPort, 22
	if strings.HasPrefix(hostPort, "[") {
		end := strings.IndexByte(hostPort, ']')
		if end < 1 {
			return ProxyJumpSpec{}, fmt.Errorf("invalid proxy_jump IPv6 host")
		}
		host = hostPort[1:end]
		rest := hostPort[end+1:]
		if rest == "" {
			// ok, default port
		} else if strings.HasPrefix(rest, ":") {
			parsed, err := strconv.Atoi(rest[1:])
			if err != nil || parsed < 1 || parsed > 65535 {
				return ProxyJumpSpec{}, fmt.Errorf("invalid proxy_jump port")
			}
			port = parsed
		} else {
			return ProxyJumpSpec{}, fmt.Errorf("invalid proxy_jump host")
		}
	} else if colon := strings.LastIndex(hostPort, ":"); colon >= 0 {
		host = hostPort[:colon]
		parsed, err := strconv.Atoi(hostPort[colon+1:])
		if err != nil || parsed < 1 || parsed > 65535 {
			return ProxyJumpSpec{}, fmt.Errorf("invalid proxy_jump port")
		}
		port = parsed
	}
	host = strings.TrimSpace(host)
	if host == "" || len(host) > 253 || strings.ContainsAny(host, " @") {
		return ProxyJumpSpec{}, fmt.Errorf("invalid proxy_jump host")
	}
	return ProxyJumpSpec{User: user, Host: host, Port: port}, nil
}

func DialSSHOnConn(ctx context.Context, networkConn net.Conn, target string, options SSHOptions, extraClose io.Closer) (*SSHEndpoint, error) {
	if options.Timeout == 0 {
		options.Timeout = 15 * time.Second
	}
	stopDial := context.AfterFunc(ctx, func() { _ = networkConn.Close() })
	defer stopDial()
	auth, err := sshAuth(options.Host.AuthMethod, options.Secret)
	if err != nil {
		_ = networkConn.Close()
		if extraClose != nil {
			_ = extraClose.Close()
		}
		return nil, err
	}
	config := &ssh.ClientConfig{
		User: options.Host.Username, Auth: []ssh.AuthMethod{auth}, Timeout: options.Timeout,
		HostKeyCallback: hostKeyCallback(options.Host.HostKey, options.OnHostKey),
	}
	if deadlineConn, ok := networkConn.(interface{ SetDeadline(time.Time) error }); ok {
		_ = deadlineConn.SetDeadline(time.Now().Add(options.Timeout))
		defer deadlineConn.SetDeadline(time.Time{})
	}
	connection, channels, requests, err := ssh.NewClientConn(networkConn, target, config)
	if err != nil {
		_ = networkConn.Close()
		if extraClose != nil {
			_ = extraClose.Close()
		}
		return nil, fmt.Errorf("SSH handshake: %w", err)
	}
	client := ssh.NewClient(connection, channels, requests)
	endpoint := &SSHEndpoint{host: options.Host, client: cryptoSSHClient{client}, extraClose: extraClose}
	endpoint.socketPath, err = endpoint.locateSocket(ctx)
	if err != nil {
		_ = endpoint.Close()
		return nil, err
	}
	if options.Wake != nil {
		serveWakes(client, options.Wake)
	}
	return endpoint, nil
}

func sshAuth(method string, secret []byte) (ssh.AuthMethod, error) {
	switch method {
	case "saved_key", "private_key_bundle":
		var material secure.SSHKeyMaterial
		if err := json.Unmarshal(secret, &material); err != nil {
			return nil, fmt.Errorf("invalid saved SSH key")
		}
		signer, _, err := material.Parse()
		if err != nil {
			return nil, err
		}
		return ssh.PublicKeys(signer), nil
	case "password":
		if len(secret) == 0 {
			return nil, fmt.Errorf("SSH password is empty")
		}
		return ssh.Password(string(secret)), nil
	case "generated", "private_key":
		signer, err := ssh.ParsePrivateKey(secret)
		if err != nil {
			return nil, fmt.Errorf("parse SSH private key: %w", err)
		}
		return ssh.PublicKeys(signer), nil
	default:
		return nil, fmt.Errorf("unsupported SSH authentication method")
	}
}

func hostKeyCallback(expected string, onHostKey func(string, string)) ssh.HostKeyCallback {
	return func(_ string, _ net.Addr, key ssh.PublicKey) error {
		encoded := strings.TrimSpace(string(ssh.MarshalAuthorizedKey(key)))
		fingerprint := ssh.FingerprintSHA256(key)
		if expected == "" {
			if onHostKey != nil {
				onHostKey(encoded, fingerprint)
			}
			return &UnknownHostKeyError{Key: encoded, Fingerprint: fingerprint}
		}
		if subtleString(expected, encoded) {
			return nil
		}
		return fmt.Errorf("SSH host key changed: expected %s, received %s", fingerprintForEncoded(expected), fingerprint)
	}
}

func subtleString(left, right string) bool {
	if len(left) != len(right) {
		return false
	}
	var difference byte
	for index := range left {
		difference |= left[index] ^ right[index]
	}
	return difference == 0
}

func fingerprintForEncoded(encoded string) string {
	key, _, _, _, err := ssh.ParseAuthorizedKey([]byte(encoded))
	if err != nil {
		return "invalid stored key"
	}
	return ssh.FingerprintSHA256(key)
}

// Cancel only this channel request. A late channel is closed without affecting
// other users of the shared transport; its transport idle timeout bounds cleanup.
func (e *SSHEndpoint) newSession(ctx context.Context) (sshSession, error) {
	type result struct {
		session sshSession
		err     error
	}
	ready := make(chan result)
	go func() {
		session, err := e.client.NewSession()
		select {
		case ready <- result{session, err}:
		case <-ctx.Done():
			if session != nil {
				_ = session.Close()
			}
		}
	}()
	select {
	case value := <-ready:
		return value.session, value.err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (e *SSHEndpoint) locateSocket(ctx context.Context) (string, error) {
	session, err := e.newSession(ctx)
	if err != nil {
		return "", fmt.Errorf("open SSH session for socket discovery: %w", err)
	}
	defer session.Close()
	stop := context.AfterFunc(ctx, func() { _ = session.Close() })
	defer stop()
	var stderr limitedSSHLog
	session.setStderr(&stderr)
	output, err := session.Output(`sh -c 'printf "%s\n%s\n" "$HOME" "${XDG_CONFIG_HOME:-}"'`)
	if err != nil {
		return "", WithStderrTail(fmt.Errorf("discover remote config path: %w", err), "远程主机输出", stderr.String())
	}
	lines := strings.Split(strings.TrimRight(string(output), "\n"), "\n")
	if len(lines) == 0 || !strings.HasPrefix(lines[0], "/") {
		return "", fmt.Errorf("remote HOME is not an absolute path")
	}
	configRoot := ""
	if len(lines) > 1 {
		configRoot = strings.TrimSpace(lines[1])
	}
	if configRoot == "" {
		configRoot = strings.TrimRight(lines[0], "/") + "/.config"
	}
	if !strings.HasPrefix(configRoot, "/") {
		return "", fmt.Errorf("remote XDG_CONFIG_HOME is not an absolute path")
	}
	path := strings.TrimRight(configRoot, "/") + "/herdr"
	if e.host.SessionName != "" {
		if !publicID.MatchString(e.host.SessionName) {
			return "", fmt.Errorf("invalid herdr session name")
		}
		path += "/sessions/" + e.host.SessionName
	}
	return path + "/herdr.sock", nil
}

func (e *SSHEndpoint) Snapshot(ctx context.Context) (Snapshot, error) {
	result, err := e.Call(ctx, "session.snapshot", map[string]any{})
	if err != nil {
		return Snapshot{}, err
	}
	var wrapper struct {
		Snapshot Snapshot `json:"snapshot"`
	}
	if err := json.Unmarshal(result, &wrapper); err != nil {
		return Snapshot{}, fmt.Errorf("decode herdr snapshot: %w", err)
	}
	return wrapper.Snapshot, nil
}

func (e *SSHEndpoint) Call(ctx context.Context, method string, params any) (json.RawMessage, error) {
	conn, err := e.client.DialContext(ctx, "unix", e.socketPath)
	if err != nil {
		return nil, fmt.Errorf("forward remote herdr socket %s: %w", e.socketPath, err)
	}
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	if err := json.NewEncoder(conn).Encode(map[string]any{"id": "herdrx", "method": method, "params": params}); err != nil {
		return nil, fmt.Errorf("write remote herdr request: %w", err)
	}
	var response Response
	if err := json.NewDecoder(conn).Decode(&response); err != nil {
		return nil, fmt.Errorf("read remote herdr response: %w", err)
	}
	if response.Error != nil {
		return nil, fmt.Errorf("herdr %s: %w", method, response.Error)
	}
	return response.Result, nil
}

func (e *SSHEndpoint) OpenTerminal(ctx context.Context, open TerminalOpen) (TerminalProcess, error) {
	if !publicID.MatchString(open.PaneID) || (open.Mode != "observe" && open.Mode != "control") {
		return nil, fmt.Errorf("invalid terminal request")
	}
	if open.Cols < 10 || open.Cols > 1000 || open.Rows < 3 || open.Rows > 500 {
		return nil, fmt.Errorf("invalid terminal dimensions")
	}
	args := []string{"herdr"}
	if e.host.SessionName != "" {
		args = append(args, "--session", e.host.SessionName)
	}
	args = append(args, "terminal", "session", open.Mode, open.PaneID)
	if open.Takeover {
		args = append(args, "--takeover")
	}
	args = append(args, "--cols", strconv.Itoa(int(open.Cols)), "--rows", strconv.Itoa(int(open.Rows)))
	session, err := e.newSession(ctx)
	if err != nil {
		return nil, fmt.Errorf("open SSH terminal session: %w", err)
	}
	stdout, err := session.StdoutPipe()
	if err != nil {
		_ = session.Close()
		return nil, err
	}
	stdin, err := session.StdinPipe()
	if err != nil {
		_ = session.Close()
		return nil, err
	}
	stderr, err := session.StderrPipe()
	if err != nil {
		_ = session.Close()
		return nil, err
	}
	stopStart := context.AfterFunc(ctx, func() { _ = session.Close() })
	defer stopStart()
	if err := session.Start(terminalCommand(e.host.Transport, args)); err != nil {
		_ = session.Close()
		return nil, fmt.Errorf("start remote terminal session: %w", err)
	}
	process := &sshTerminal{session: session, stdin: stdin, stdout: stdout, stderr: stderr, done: make(chan struct{})}
	go process.captureStderr()
	go func() {
		select {
		case <-ctx.Done():
			_ = process.Close()
		case <-process.done:
		}
	}()
	return process, nil
}

func terminalCommand(transport string, args []string) string {
	command := strings.Join(args, " ") // All arguments are fixed tokens or validated IDs/numbers.
	if transport == "tailcat" {
		// The access daemon accepts this exact command grammar, without a shell.
		return command
	}
	if strings.Contains(command, " terminal session observe ") {
		// Herdr's read-only CLI does not read stdin. Closing an SSH channel
		// therefore leaves a quiet observer alive until it next writes output.
		// Watch channel EOF separately and stop only this observation process;
		// the Herdr server, PTY and pane task are independent processes. The
		// reader has no cleanup work: KILL also covers an early observer exit
		// racing with the reader's inherited shell signal/trap initialization.
		script := `PATH="${PATH:-/usr/bin:/bin}:$HOME/.local/bin:/usr/local/bin"; export PATH
observer=
reader=
cleanup() {
  if [ -n "$observer" ]; then kill "$observer" 2>/dev/null; wait "$observer" 2>/dev/null; fi
  if [ -n "$reader" ]; then kill -KILL "$reader" 2>/dev/null; wait "$reader" 2>/dev/null; fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
exec 3<&0
` + command + ` </dev/null 3<&- &
observer=$!
(trap - EXIT HUP INT TERM; while IFS= read -r ignored; do :; done; kill "$observer" 2>/dev/null) <&3 3<&- &
reader=$!
exec 3<&-
wait "$observer"
result=$?
observer=
exit "$result"`
		return "sh -c '" + strings.ReplaceAll(script, "'", "'\"'\"'") + "'"
	}
	// Non-interactive SSH often omits the installer's ~/.local/bin directory.
	// Preserve the host's PATH precedence and quote HOME inside the remote shell.
	return `sh -c 'PATH="${PATH:-/usr/bin:/bin}:$HOME/.local/bin:/usr/local/bin"; export PATH; exec ` + command + `'`
}

func (e *SSHEndpoint) StageImage(ctx context.Context, ext string, r io.Reader) (string, error) {
	session, err := e.newSession(ctx)
	if err != nil {
		return "", fmt.Errorf("open SSH session for stage-image: %w", err)
	}
	defer session.Close()
	stop := context.AfterFunc(ctx, func() { _ = session.Close() })
	defer stop()

	stdin, err := session.StdinPipe()
	if err != nil {
		return "", fmt.Errorf("open stdin pipe: %w", err)
	}
	stdout, err := session.StdoutPipe()
	if err != nil {
		return "", fmt.Errorf("open stdout pipe: %w", err)
	}
	var stderrBuf bytes.Buffer
	session.setStderr(&stderrBuf)

	var remoteCmd string
	if e.host.Transport == "tailcat" {
		remoteCmd = "herdrx-stage-image " + ext
	} else {
		randomBytes := make([]byte, 8)
		if _, err := rand.Read(randomBytes); err != nil {
			return "", fmt.Errorf("generate random bytes: %w", err)
		}
		filename := fmt.Sprintf("img_%d_%x.%s", time.Now().UnixMilli(), randomBytes, ext)
		remoteCmd = fmt.Sprintf(`sh -c 'dir="${XDG_CACHE_HOME:-$HOME/.cache}/herdrx/staging"; mkdir -p "$dir" && cat > "$dir/%s" && chmod 600 "$dir/%s" && printf "%%s/%%s\n" "$dir" "%s"'`, filename, filename, filename)
	}

	if err := session.Start(remoteCmd); err != nil {
		return "", fmt.Errorf("start remote stage-image command: %w", err)
	}

	const maxImageSize = 20 << 20 // 20MB
	limited := io.LimitReader(r, maxImageSize+1)
	written, copyErr := io.Copy(stdin, limited)
	_ = stdin.Close()
	if copyErr != nil {
		return "", fmt.Errorf("transfer image stream: %w", copyErr)
	}
	if written > maxImageSize {
		return "", fmt.Errorf("image exceeds maximum size of 20MB")
	}

	output, readErr := io.ReadAll(stdout)
	if err := session.Wait(); err != nil {
		errMsg := strings.TrimSpace(stderrBuf.String())
		if errMsg != "" {
			return "", fmt.Errorf("remote stage-image: %s", errMsg)
		}
		return "", fmt.Errorf("remote stage-image failed: %w", err)
	}
	if readErr != nil {
		return "", fmt.Errorf("read remote stage-image output: %w", readErr)
	}
	remotePath := strings.TrimSpace(string(output))
	if remotePath == "" {
		return "", fmt.Errorf("empty remote stage-image path")
	}
	return remotePath, nil
}

func (e *SSHEndpoint) Close() error {
	err := e.client.Close()
	if e.extraClose != nil {
		if extraErr := e.extraClose.Close(); err == nil {
			err = extraErr
		}
	}
	return err
}

type sshTerminal struct {
	session   sshSession
	stdin     io.WriteCloser
	stdout    io.Reader
	stderr    io.Reader
	stderrMu  sync.Mutex
	stderrBuf strings.Builder
	done      chan struct{}
	closeOnce sync.Once
	closeErr  error
}

func (p *sshTerminal) Stdout() io.Reader     { return p.stdout }
func (p *sshTerminal) Stdin() io.WriteCloser { return p.stdin }
func (p *sshTerminal) Wait() error {
	err := p.session.Wait()
	if err != nil && !errors.Is(err, io.EOF) {
		p.stderrMu.Lock()
		message := strings.TrimSpace(p.stderrBuf.String())
		p.stderrMu.Unlock()
		if message != "" {
			return fmt.Errorf("%w: %s", err, message)
		}
	}
	return err
}
func (p *sshTerminal) Close() error {
	p.closeOnce.Do(func() {
		_ = p.stdin.Close()
		p.closeErr = p.session.Close()
		if p.done != nil {
			close(p.done)
		}
	})
	return p.closeErr
}
func (p *sshTerminal) captureStderr() {
	scanner := bufio.NewScanner(p.stderr)
	for scanner.Scan() {
		p.stderrMu.Lock()
		if p.stderrBuf.Len() < 16*1024 {
			p.stderrBuf.WriteString(scanner.Text())
			p.stderrBuf.WriteByte('\n')
		}
		p.stderrMu.Unlock()
	}
}
