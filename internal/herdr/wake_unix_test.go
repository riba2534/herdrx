//go:build linux || darwin

package herdr

import (
	"context"
	"errors"
	"net"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/riba2534/herdrx/internal/agent"
	"github.com/riba2534/herdrx/internal/secure"
	"github.com/riba2534/herdrx/internal/store"
	"github.com/riba2534/herdrx/internal/testpaths"
	"github.com/tailscale/tailcat"
	"golang.org/x/crypto/ssh"
)

// dialWakeDaemon 连一个已配对的受控端；relay 为 nil 时它像旧受控端一样拒绝登记。
func dialWakeDaemon(t *testing.T, relay *agent.WakeRelay, wake func(context.Context, agent.WakeRequest) agent.WakeReply) *SSHEndpoint {
	t.Helper()
	private, public, err := secure.GenerateSSHKey("wake-client")
	if err != nil {
		t.Fatal(err)
	}
	hostPrivate, _, err := secure.GenerateSSHKey("wake-host")
	if err != nil {
		t.Fatal(err)
	}
	hostKey, err := ssh.ParsePrivateKey(hostPrivate)
	if err != nil {
		t.Fatal(err)
	}
	agentConfig := agent.Config{Version: 1, Node: *tailcat.NewPrivateKey(), Paired: true, SSHHostPrivate: string(hostPrivate), AuthorizedSSHKey: strings.TrimSpace(string(public))}
	agentConfig.AllowedNodeKey = string(agentConfig.Node.Public.Addr())
	configPath := filepath.Join(testpaths.ShortTempDir(t), "agent.json")
	if err := agent.Save(configPath, agentConfig); err != nil {
		t.Fatal(err)
	}
	daemon, err := agent.NewSSHServer(configPath, agentConfig)
	if err != nil {
		t.Fatal(err)
	}
	if relay != nil {
		daemon.SetWakeRelay(relay)
	}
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
			go daemon.Handle(conn)
		}
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	host := store.Host{Transport: "tailcat", Hostname: "127.0.0.1", Port: listener.Addr().(*net.TCPAddr).Port, Username: "test", AuthMethod: "private_key", HostKey: strings.TrimSpace(string(ssh.MarshalAuthorizedKey(hostKey.PublicKey())))}
	endpoint, err := DialSSHEndpoint(ctx, SSHOptions{Host: host, Secret: private, Wake: wake})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = endpoint.Close() })
	return endpoint
}

func TestWakesReachTheHandlerOfTheConnectionTheyArriveOn(t *testing.T) {
	relay := &agent.WakeRelay{}
	dialWakeDaemon(t, relay, func(_ context.Context, request agent.WakeRequest) agent.WakeReply {
		return agent.WakeReply{SessionID: request.SessionID, Message: "first"}
	})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for {
		reply, err := relay.Wake(ctx, agent.WakeRequest{SessionID: "sess-1"})
		if err == nil {
			if reply.SessionID != "sess-1" || reply.Message != "first" {
				t.Fatalf("reply = %+v", reply)
			}
			return
		}
		if !errors.Is(err, agent.ErrNoWakeConnection) {
			t.Fatal(err)
		}
		select {
		case <-ctx.Done():
			t.Fatal("the connection never registered")
		case <-time.After(10 * time.Millisecond):
		}
	}
}

func TestOldDaemonRefusingWakeRegistrationKeepsTheEndpointUsable(t *testing.T) {
	called := make(chan struct{}, 1)
	endpoint := dialWakeDaemon(t, nil, func(context.Context, agent.WakeRequest) agent.WakeReply {
		called <- struct{}{}
		return agent.WakeReply{}
	})
	ok, _, err := endpoint.client.(cryptoSSHClient).SendRequest(agent.WakeRegisterRequest, true, nil)
	if err != nil || ok {
		t.Fatalf("register on an old daemon = %v, %v", ok, err)
	}
	if endpoint.socketPath == "" {
		t.Fatal("endpoint lost its Herdr socket")
	}
	session, err := endpoint.client.NewSession()
	if err != nil {
		t.Fatalf("endpoint unusable after the refused registration: %v", err)
	}
	_ = session.Close()
	select {
	case <-called:
		t.Fatal("an old daemon delivered a wake")
	default:
	}
}
