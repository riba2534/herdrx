package agentcli

import (
	"context"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/riba2534/herdrx/internal/secure"
	"github.com/riba2534/herdrx/internal/tunnel"
	"github.com/tailscale/tailcat"
	"tailscale.com/tailcfg"
	"tailscale.com/types/logger"
)

func TestEnrollmentSelectionFallsBackWithoutPublishingUnreachableRegion(t *testing.T) {
	public := &tailcfg.DERPRegion{RegionID: 1, RegionCode: "public", Nodes: []*tailcfg.DERPNode{{HostName: "8.8.8.8"}}}
	cfg := Config{Node: *tailcat.NewPrivateKey()}
	cfg.Node.Public.Region = []*tailcfg.DERPRegion{public}
	bootstrap := &tunnel.RelayBootstrap{Workbench: "https://127.0.0.1", Token: strings.Repeat("x", 43)}
	region, status := selectEnrollmentRelay(context.Background(), cfg, bootstrap, nil)
	if region != public || !strings.HasPrefix(status, "public fallback:") {
		t.Fatalf("fallback=%v status=%s", region, status)
	}
	if cfg.Node.Public.Region[0] != public {
		t.Fatal("selection mutated persisted region before enrollment")
	}
	workbench := &tailcfg.DERPRegion{RegionID: 901, RegionCode: "herdrx", Nodes: []*tailcfg.DERPNode{{HostName: "127.0.0.1"}}}
	cfg.Node.Public.Region = []*tailcfg.DERPRegion{workbench}
	if region, _ = selectEnrollmentRelay(context.Background(), cfg, bootstrap, nil); region != nil {
		t.Fatal("fallback reused the unreachable workbench")
	}
	if region, status = selectEnrollmentRelay(context.Background(), cfg, nil, nil); region != workbench || status != "" {
		t.Fatal("plain connect unexpectedly migrated an existing region")
	}
	// A new host that setup did not pin: plain connect leaves the choice to
	// Tailcat, which picks a public DERP node.
	cfg.Node.Public.Region = nil
	if region, status = selectEnrollmentRelay(context.Background(), cfg, nil, nil); region != nil || status != "" {
		t.Fatalf("unpinned plain connect: region=%v status=%q", region, status)
	}
}

func TestEndpointSelectionNeverFallsBackToPublicRelays(t *testing.T) {
	public := &tailcfg.DERPRegion{RegionID: 1, RegionCode: "public", Nodes: []*tailcfg.DERPNode{{HostName: "8.8.8.8"}}}
	cfg := Config{Node: *tailcat.NewPrivateKey()}
	cfg.Node.Public.Region = []*tailcfg.DERPRegion{public}
	bootstrap := &tunnel.RelayBootstrap{Workbench: "https://127.0.0.1", Token: strings.Repeat("x", 43)}
	region, status, err := selectWorkbenchRelay(context.Background(), cfg, bootstrap, nil)
	if err == nil || region != nil || status != "" || !strings.Contains(err.Error(), "no public relay was used") {
		t.Fatalf("endpoint refresh fell back: region=%v status=%q err=%v", region, status, err)
	}
}

func TestSameWorkbenchRelayComparesHostNameAndPort(t *testing.T) {
	region := &tailcfg.DERPRegion{RegionID: 901, Nodes: []*tailcfg.DERPNode{{HostName: "workbench.example.com", IPv4: "203.0.113.10"}}}
	for _, tc := range []struct {
		workbench string
		same      bool
	}{
		{"https://workbench.example.com", true},
		{"https://workbench.example.com:443", true},
		{"https://workbench.example.com:8443", false},
		{"https://other.example.com", false},
		{"https://203.0.113.10", false},
	} {
		if got := sameWorkbenchRelay(region, &tunnel.RelayBootstrap{Workbench: tc.workbench}); got != tc.same {
			t.Errorf("%s: same=%v", tc.workbench, got)
		}
	}
	region.Nodes[0].DERPPort = 8443
	if !sameWorkbenchRelay(region, &tunnel.RelayBootstrap{Workbench: "https://workbench.example.com:8443"}) {
		t.Error("explicit DERP port did not match")
	}
	region.Nodes[0].STUNOnly = true
	if sameWorkbenchRelay(region, &tunnel.RelayBootstrap{Workbench: "https://workbench.example.com:8443"}) {
		t.Error("STUN-only node counted as the relay")
	}
	if sameWorkbenchRelay(nil, &tunnel.RelayBootstrap{Workbench: "https://workbench.example.com"}) {
		t.Error("an unpinned enrollment matched a workbench")
	}
}

type relayFixture struct {
	t      *testing.T
	server *IPCServer
	store  *StateStore
	sock   string
	region *tailcfg.DERPRegion
}

func newRelayFixture(t *testing.T, configDir string) *relayFixture {
	t.Helper()
	dm := tunnel.RunTestDERPAndSTUN(t, logger.Discard, "127.0.0.1")
	runtimeDir := shortTempDir(t)
	node := tailcat.NewPrivateKey()
	node.Public.Region = []*tailcfg.DERPRegion{dm.Regions[1]}
	hostPrivate, _, err := secure.GenerateSSHKey("relay-host")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(configDir, "config.json")
	if err := SafeSaveConfig(path, Config{Version: 1, Node: *node, SSHHostPrivate: string(hostPrivate), SetupID: "agent-relay"}); err != nil {
		t.Fatal(err)
	}
	store, err := NewStateStore(path)
	if err != nil {
		t.Fatal(err)
	}
	server := NewIPCServer(Environment{ConfigDir: configDir, RuntimeDir: runtimeDir, HomeDir: runtimeDir}, store)
	if err := server.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = server.Close() })
	return &relayFixture{t: t, server: server, store: store, sock: filepath.Join(runtimeDir, "control.sock"), region: dm.Regions[1]}
}

func (f *relayFixture) connect(endpoint string, relay *tunnel.RelayBootstrap) (ConnectResult, error) {
	var res ConnectResult
	err := ClientCallIPC(f.sock, "POST", endpoint, connectRequest{Relay: relay}, &res)
	return res, err
}

// live reports whether the enrollment issued as res is still the one served.
func (f *relayFixture) live(res ConnectResult) bool {
	f.server.mu.Lock()
	served := f.server.ephemServer != nil && f.server.activeConnStr == res.ConnectionString
	f.server.mu.Unlock()
	saved, _ := f.store.Snapshot()
	return served && saved.Enrollment.EnrollmentID == res.EnrollmentID
}

func TestConnectWithFailedWorkbenchFallsBackToThePinnedRelay(t *testing.T) {
	f := newRelayFixture(t, shortTempDir(t))
	// Fails before any network I/O: the command's relay ticket is malformed.
	broken := &tunnel.RelayBootstrap{Workbench: "https://workbench.example.com", Token: "expired"}
	res, err := f.connect("/connect", broken)
	if err != nil || !strings.HasPrefix(res.ConnectionString, "herdrx://v1/") || !strings.HasPrefix(res.Relay, "public fallback:") {
		t.Fatalf("explicit workbench did not fall back: %+v %v", res, err)
	}
	saved, _ := f.store.Snapshot()
	if region := regionFromConfig(saved); region == nil || region.Nodes[0].HostName != f.region.Nodes[0].HostName || region.Nodes[0].DERPPort != f.region.Nodes[0].DERPPort || !f.live(res) {
		t.Fatalf("fallback enrollment is not served on the pinned relay: %+v", region)
	}
}

func TestCachedEnrollmentIsReusedOnlyForTheSameRelay(t *testing.T) {
	f := newRelayFixture(t, shortTempDir(t))
	first, err := f.connect("/connect", nil)
	if err != nil {
		t.Fatal(err)
	}
	before, _ := f.store.Snapshot()
	// The cached string is pinned to this relay's host name and port: reuse it.
	same := &tunnel.RelayBootstrap{Workbench: "https://" + f.region.Nodes[0].HostName + ":" + strconv.Itoa(f.region.Nodes[0].DERPPort), Token: strings.Repeat("x", 43)}
	if again, err := f.connect("/connect", same); err != nil || again.ConnectionString != first.ConnectionString {
		t.Fatalf("same relay was not reused: %v", err)
	}
	other := &tunnel.RelayBootstrap{Workbench: "https://workbench.example.com", Token: strings.Repeat("x", 43)}
	rejected, err := f.connect("/connect", other)
	if err == nil || rejected.ConnectionString != "" || !strings.Contains(err.Error(), "--renew") || !strings.Contains(err.Error(), "127.0.0.1:"+strconv.Itoa(f.region.Nodes[0].DERPPort)) {
		t.Fatalf("a string on another relay answered a workbench request: %v", err)
	}
	if after, _ := f.store.Snapshot(); !f.live(first) || after.Binding.Epoch != before.Binding.Epoch {
		t.Fatal("rejected reuse changed the existing enrollment")
	}
	if again, err := f.connect("/connect", nil); err != nil || again.ConnectionString != first.ConnectionString {
		t.Fatalf("plain connect no longer reuses the unexpired enrollment: %v", err)
	}
}

func TestRenewRevokesThePendingStringBeforeRelaySelection(t *testing.T) {
	f := newRelayFixture(t, shortTempDir(t))
	if _, err := f.connect("/connect", nil); err != nil {
		t.Fatal(err)
	}
	before, _ := f.store.Snapshot()
	// Make the fallback relay unusable so the renewed string cannot be issued.
	if _, err := f.store.Update(func(c *Config) error { c.Node.Public.Region[0].RegionID = 0; return nil }); err != nil {
		t.Fatal(err)
	}
	broken := &tunnel.RelayBootstrap{Workbench: "https://workbench.example.com", Token: "expired"}
	res, err := f.connect("/connect?renew=true", broken)
	if err == nil || res.ConnectionString != "" || !strings.Contains(err.Error(), "was revoked") {
		t.Fatalf("failed renew: %+v %v", res, err)
	}
	after, _ := f.store.Snapshot()
	f.server.mu.Lock()
	served := f.server.ephemServer != nil || f.server.activeConnStr != ""
	f.server.mu.Unlock()
	if served || after.Enrollment.EnrollmentID != "" || after.Binding.Status != "none" || after.Binding.Epoch <= before.Binding.Epoch {
		t.Fatalf("--renew left the old string usable: served=%v enrollment=%q binding=%+v", served, after.Enrollment.EnrollmentID, after.Binding)
	}
}

func TestRenewThatCannotPersistSaysTheOldStringIsStillValid(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root ignores directory permissions")
	}
	configDir := shortTempDir(t)
	f := newRelayFixture(t, configDir)
	first, err := f.connect("/connect", nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(configDir, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(configDir, 0o700) })
	res, err := f.connect("/connect?renew=true", nil)
	if err == nil || res.ConnectionString != "" || !strings.Contains(err.Error(), "still valid") || !strings.Contains(err.Error(), "herdrx unpair") {
		t.Fatalf("unsaved revocation: %+v %v", res, err)
	}
	if !f.live(first) {
		t.Fatal("listener closed although the revocation was not saved; a restart would revive it")
	}
}
