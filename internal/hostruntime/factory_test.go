package hostruntime

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/agiledragon/gomonkey/v2"
	"github.com/riba2534/herdrx/internal/config"
	"github.com/riba2534/herdrx/internal/herdr"
	"github.com/riba2534/herdrx/internal/secure"
	"github.com/riba2534/herdrx/internal/store"
	"github.com/tailscale/tailcat"
	"io"
	"net"
	"net/netip"
	"reflect"
	"slices"
	"sync/atomic"
	"tailscale.com/tailcfg"
	"tailscale.com/types/key"
	"testing"
	"time"
)

type testEndpoint struct {
	closes  atomic.Int32
	closing chan struct{}
	unblock chan struct{}
}

func (e *testEndpoint) Snapshot(ctx context.Context) (herdr.Snapshot, error) {
	if ctx.Err() != nil {
		return herdr.Snapshot{}, io.EOF
	}
	return herdr.Snapshot{}, nil
}
func (e *testEndpoint) Call(context.Context, string, any) (json.RawMessage, error) { return nil, nil }
func (e *testEndpoint) OpenTerminal(context.Context, herdr.TerminalOpen) (herdr.TerminalProcess, error) {
	return nil, nil
}
func (e *testEndpoint) StageImage(context.Context, string, io.Reader) (string, error) { return "", nil }
func (e *testEndpoint) Close() error {
	e.closes.Add(1)
	if e.closing != nil {
		close(e.closing)
		<-e.unblock
	}
	return nil
}

func TestSharedTransportLifetime(t *testing.T) {
	endpoint := new(testEndpoint)
	var dials atomic.Int32
	f := &Factory{Config: config.Config{HostIdleTimeout: 30 * time.Millisecond}, dial: func(context.Context, store.Host) (herdr.Endpoint, error) { dials.Add(1); return endpoint, nil }}
	defer f.Close()
	host := store.Host{ID: "one", Transport: "ssh"}
	first, err := f.Open(context.Background(), host)
	if err != nil {
		t.Fatal(err)
	}
	second, err := f.Open(context.Background(), host)
	if err != nil {
		t.Fatal(err)
	}
	first.Close()
	first.Close()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	second.Snapshot(ctx)
	if endpoint.closes.Load() != 0 {
		t.Fatal("one consumer canceled another consumer's transport")
	}
	second.Close()
	third, err := f.Open(context.Background(), host)
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(50 * time.Millisecond)
	if endpoint.closes.Load() != 0 || dials.Load() != 1 {
		t.Fatal("idle timer closed an active consumer")
	}
	third.Close()
	deadline := time.Now().Add(time.Second)
	for endpoint.closes.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if endpoint.closes.Load() != 1 {
		t.Fatal("unused transport did not close exactly once")
	}
	f.Close()
	if _, err = f.Open(context.Background(), host); err != net.ErrClosed {
		t.Fatalf("closed factory accepted a connection: %v", err)
	}
}

func TestTransportCloseDoesNotHoldFactoryLock(t *testing.T) {
	slow := &testEndpoint{closing: make(chan struct{}), unblock: make(chan struct{})}
	f := &Factory{dial: func(_ context.Context, h store.Host) (herdr.Endpoint, error) {
		if h.ID == "slow" {
			return slow, nil
		}
		return new(testEndpoint), nil
	}}
	defer f.Close()
	handle, err := f.Open(context.Background(), store.Host{ID: "slow", Transport: "ssh"})
	if err != nil {
		t.Fatal(err)
	}
	defer handle.Close()
	done := make(chan struct{})
	go func() { f.CloseHost("slow"); close(done) }()
	<-slow.closing
	other := make(chan error, 1)
	go func() {
		h, err := f.Open(context.Background(), store.Host{ID: "other", Transport: "ssh"})
		if h != nil {
			h.Close()
		}
		other <- err
	}()
	select {
	case err := <-other:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Error("slow network close blocked other hosts")
	}
	close(slow.unblock)
	<-done
}

func TestChangedCredentialRejectsInFlightTransport(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	endpoint := new(testEndpoint)
	f := &Factory{dial: func(context.Context, store.Host) (herdr.Endpoint, error) {
		close(started)
		<-release
		return endpoint, nil
	}}
	defer f.Close()
	finished := make(chan error, 1)
	go func() {
		h, err := f.Open(context.Background(), store.Host{ID: "changed", Transport: "ssh"})
		if h != nil {
			h.Close()
		}
		finished <- err
	}()
	<-started
	f.CloseHost("changed")
	close(release)
	if err := <-finished; err == nil {
		t.Fatal("transport using obsolete authentication entered cache")
	}
	awaitPool(t, func() bool { return endpoint.closes.Load() == 1 })
}

func TestTailcatDialRevalidatesTheSignedAddress(t *testing.T) {
	dir := t.TempDir()
	db, err := store.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	vault, err := secure.OpenVault(dir, "")
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if err := db.CreateUser(ctx, store.User{ID: "relay-owner", Email: "relay@example.test", DisplayName: "Relay", Role: "admin", PasswordHash: "fixture-only"}); err != nil {
		t.Fatal(err)
	}
	node := tailcat.NewPrivateKey()
	address := func(ipv4 string) string {
		node.Public.Region = []*tailcfg.DERPRegion{{RegionID: 1, Nodes: []*tailcfg.DERPNode{{HostName: "relay.example.test", IPv4: ipv4, IPv6: "none", DERPPort: 443, STUNPort: -1}}}}
		return string(node.Public.Addr())
	}
	// The cached dial address still holds the IP resolved at pairing time.
	secret, _ := json.Marshal(TailcatCredential{NodePrivate: key.NewNode(), SSHPrivate: "fixture-only", FormalTailcatAddr: address(""), DialFormalAddr: address("203.0.113.10")})
	ciphertext, err := SealCredential(vault, "relay-owner", "relay-credential", "tailcat", secret)
	if err != nil {
		t.Fatal(err)
	}
	if err := db.CreateCredential(ctx, store.Credential{ID: "relay-credential", OwnerID: "relay-owner", Kind: "tailcat", Ciphertext: ciphertext}); err != nil {
		t.Fatal(err)
	}
	host := store.Host{ID: "relay-host", OwnerID: "relay-owner", Name: "Relay", Transport: "tailcat", Port: 22, CredentialID: "relay-credential"}
	if err := db.CreateHost(ctx, host); err != nil {
		t.Fatal(err)
	}
	answers := []string{"203.0.113.20", "203.0.113.30"}
	lookups := 0
	patches := gomonkey.ApplyMethodFunc(reflect.TypeOf(net.DefaultResolver), "LookupNetIP", func(context.Context, string, string) ([]netip.Addr, error) {
		answer := answers[min(lookups, len(answers)-1)]
		lookups++
		return []netip.Addr{netip.MustParseAddr(answer)}, nil
	})
	defer patches.Reset()
	var dialed []string
	patches.ApplyFunc(dialTailcatSSH, func(_ context.Context, address string, _ key.NodePrivate) (*tailcat.Client, net.Conn, error) {
		ci, err := tailcat.ParseAddr(tailcat.Addr(address))
		if err != nil {
			return nil, nil, err
		}
		dialed = append(dialed, ci.Region[0].Nodes[0].IPv4)
		return nil, nil, errors.New("dial stopped by test")
	})
	f := &Factory{Store: db, Vault: vault}
	defer f.Close()
	for range answers {
		if _, err := f.openUncached(ctx, host); err == nil {
			t.Fatal("stopped dial reported success")
		}
	}
	if !slices.Equal(dialed, answers) {
		t.Fatalf("dials did not follow the relay's current DNS: %v", dialed)
	}
}
