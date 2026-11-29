package tunnel

import (
	"bytes"
	"context"
	"crypto/tls"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/tailscale/tailcat"
	"tailscale.com/derp"
	"tailscale.com/derp/derphttp"
	"tailscale.com/net/netmon"
	"tailscale.com/net/stun"
	"tailscale.com/tailcfg"
	"tailscale.com/types/key"
	"tailscale.com/types/logger"
)

func TestManagedRelayAdmitsRegisteredNodesAndForwardsPackets(t *testing.T) {
	a, b := key.NewNode(), key.NewNode()
	r, err := NewManagedRelay(func(_ context.Context, node key.NodePublic) bool { return node == a.Public() || node == b.Public() })
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	server := httptest.NewUnstartedServer(r)
	server.Config.TLSNextProto = map[string]func(*http.Server, *tls.Conn, http.Handler){}
	server.StartTLS()
	defer server.Close()
	port := server.Listener.Addr().(*net.TCPAddr).Port
	DefaultSSRFValidator.AllowPrivateEndpoint(netip.MustParseAddrPort("127.0.0.1:" + strconv.Itoa(port)))
	defer DefaultSSRFValidator.ClearAllowed()
	region := &tailcfg.DERPRegion{RegionID: 901, Nodes: []*tailcfg.DERPNode{{Name: "local", RegionID: 901, HostName: "127.0.0.1", IPv4: "127.0.0.1", IPv6: "none", DERPPort: port, STUNPort: -1, InsecureForTests: true}}}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if result := ProbeDERPRegionWithKey(ctx, region, key.NewNode()); result[0].Reachable {
		t.Fatal("unregistered node passed admission")
	}
	if result := ProbeDERPRegionWithKey(ctx, region, r.ProbeKey); !result[0].Reachable {
		t.Fatalf("self probe failed: %+v", result)
	}
	monitor := netmon.NewStatic()
	defer monitor.Close()
	connect := func(identity key.NodePrivate) *derphttp.Client {
		t.Helper()
		c := derphttp.NewRegionClient(identity, logger.Discard, monitor, func() *tailcfg.DERPRegion { return region })
		t.Cleanup(func() { _ = c.Close() })
		stop := context.AfterFunc(ctx, func() { _ = c.Close() })
		t.Cleanup(func() { stop() })
		if err := c.Connect(ctx); err != nil {
			t.Fatal(err)
		}
		message, err := c.Recv()
		if _, ok := message.(derp.ServerInfoMessage); err != nil || !ok {
			t.Fatalf("admission: %T %v", message, err)
		}
		return c
	}
	first, second := connect(a), connect(b)
	packet := bytes.Repeat([]byte("encrypted-tunnel-packet"), 1024)
	if err := first.Send(b.Public(), packet); err != nil {
		t.Fatal(err)
	}
	for {
		message, err := second.Recv()
		if err != nil {
			t.Fatal(err)
		}
		if received, ok := message.(derp.ReceivedPacket); ok {
			if received.Source != a.Public() || !bytes.Equal(received.Data, packet) {
				t.Fatal("relay corrupted packet or source")
			}
			break
		}
	}
}

func TestManagedRelaySTUNReportsObservedSource(t *testing.T) {
	r, err := NewManagedRelay(func(context.Context, key.NodePublic) bool { return false })
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	port, err := r.ListenSTUN("127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	c, err := net.Dial("udp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(time.Second))
	id := stun.NewTxID()
	if _, err := c.Write(stun.Request(id)); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 1024)
	n, err := c.Read(buf)
	if err != nil {
		t.Fatal(err)
	}
	received, source, err := stun.ParseResponse(buf[:n])
	if err != nil || received != id || source.String() != c.LocalAddr().String() {
		t.Fatalf("STUN source mismatch: %v %v", source, err)
	}
}

func TestWorkbenchRegionRejectsNonPublicOrUnverifiedOrigins(t *testing.T) {
	for _, origin := range []string{"http://8.8.8.8", "https://127.0.0.1", "https://10.0.0.1", "https://[::1]", "https://169.254.169.254", "https://100.64.1.1", "https://198.18.0.1", "https://user@8.8.8.8", "https://8.8.8.8/path", "https://8.8.8.8?redirect=other", "https://8.8.8.8#fragment"} {
		if _, err := WorkbenchRegion(origin, -1); err == nil {
			t.Errorf("accepted %s", origin)
		}
	}
	region, err := WorkbenchRegion("https://8.8.8.8:8443", 3478)
	if err != nil {
		t.Fatal(err)
	}
	n := region.Nodes[0]
	if n.IPv4 != "8.8.8.8" || n.IPv6 != "none" || n.DERPPort != 8443 || n.InsecureForTests || n.STUNPort != 3478 {
		t.Fatalf("incorrect pinned region: %+v", n)
	}
}

func TestWorkbenchCommandPinsPublicAddressWhenLocalDNSReturnsSyntheticIP(t *testing.T) {
	previous := DefaultSSRFValidator
	DefaultSSRFValidator = NewSSRFValidator()
	defer func() { DefaultSSRFValidator = previous }()
	DefaultSSRFValidator.lookupIP = func(context.Context, string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("198.18.1.10")}, nil
	}
	if _, err := WorkbenchRegion("https://workbench.example.com", -1); err == nil {
		t.Fatal("synthetic DNS address was treated as a public relay")
	}
	region, err := workbenchRegionAt("https://workbench.example.com", -1, "8.8.8.8")
	if err != nil {
		t.Fatal(err)
	}
	node := region.Nodes[0]
	if node.IPv4 != "8.8.8.8" || node.IPv6 != "none" || node.HostName != "workbench.example.com" || node.InsecureForTests || node.CertName != "" {
		t.Fatalf("pinned address lost TLS hostname verification: %+v", node)
	}
	for _, address := range []string{"198.18.1.10", "127.0.0.1", "10.0.0.1", "100.64.1.1", "::1", "fe80::1%eth0", "hostname.example.com"} {
		if _, err := workbenchRegionAt("https://workbench.example.com", -1, address); err == nil {
			t.Errorf("accepted non-public command address %s", address)
		}
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

// swapResolver gives DefaultSSRFValidator a fixed DNS answer for the test.
func swapResolver(t *testing.T, answer ...string) {
	t.Helper()
	previous := DefaultSSRFValidator
	DefaultSSRFValidator = NewSSRFValidator()
	t.Cleanup(func() { DefaultSSRFValidator = previous })
	DefaultSSRFValidator.lookupIP = func(context.Context, string) ([]netip.Addr, error) {
		ips := make([]netip.Addr, len(answer))
		for i, ip := range answer {
			ips[i] = netip.MustParseAddr(ip)
		}
		return ips, nil
	}
}

// registerWithFakeWorkbench runs the registration against a workbench that
// serves its relay pinned to 8.8.8.8 and a handshake that always succeeds.
func registerWithFakeWorkbench(t *testing.T) (*tailcfg.DERPNode, string, string) {
	t.Helper()
	served := `{"RegionID":901,"Nodes":[{"Name":"herdrx","HostName":"workbench.example.com","IPv4":"8.8.8.8","IPv6":"none","DERPPort":443,"STUNPort":-1}]}`
	pinned, probed := "", ""
	network := relayNetwork{
		transport: func(n *tailcfg.DERPNode) http.RoundTripper {
			pinned = n.IPv4
			return roundTripFunc(func(req *http.Request) (*http.Response, error) {
				if req.URL.String() != "https://workbench.example.com/api/relay/register" || req.Header.Get("Authorization") != "Bearer "+strings.Repeat("x", 43) {
					t.Errorf("unexpected registration request %s", req.URL)
				}
				return &http.Response{StatusCode: http.StatusOK, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(served)), Request: req}, nil
			})
		},
		probe: func(_ context.Context, region *tailcfg.DERPRegion, _ key.NodePrivate) []DERPProbe {
			probed = region.Nodes[0].IPv4
			return []DERPProbe{{Reachable: true}}
		},
	}
	bootstrap := RelayBootstrap{Workbench: "https://workbench.example.com", Token: strings.Repeat("x", 43), Address: "8.8.8.8"}
	region, err := network.register(context.Background(), bootstrap, nil, key.NewNode())
	if err != nil {
		t.Fatal(err)
	}
	return region.Nodes[0], pinned, probed
}

func TestRegisteredWorkbenchRelayIsPublishedByName(t *testing.T) {
	swapResolver(t, "8.8.8.8", "2001:4860:4860::8888")
	node, pinned, probed := registerWithFakeWorkbench(t)
	if pinned != "8.8.8.8" || probed != "8.8.8.8" || node.IPv4 != "" || node.IPv6 != "none" || node.HostName != "workbench.example.com" || node.DERPPort != 443 || node.CertName != "" {
		t.Fatalf("pinned=%q probe=%q published relay keeps a fixed address or lost its origin: %+v", pinned, probed, node)
	}
}

func TestRegisteredWorkbenchRelayKeepsTheVerifiedIPWhenLocalDNSDisagrees(t *testing.T) {
	for name, answer := range map[string][]string{
		"fake-ip proxy":         {"198.18.1.10"},
		"fake-ip alongside":     {"8.8.8.8", "198.18.1.10"},
		"moved or split view":   {"203.0.113.9"},
		"only the other family": {"2001:4860:4860::8888"},
	} {
		t.Run(name, func(t *testing.T) {
			swapResolver(t, answer...)
			node, _, _ := registerWithFakeWorkbench(t)
			if node.IPv4 != "8.8.8.8" || node.IPv6 != "none" || node.HostName != "workbench.example.com" {
				t.Fatalf("the relay was published by a name this host resolves elsewhere: %+v", node)
			}
		})
	}
}

func TestDialAddressRejectsSyntheticDNSLikeTheRelayOffer(t *testing.T) {
	node := tailcat.NewPrivateKey()
	address := func(ipv4 string) string {
		node.Public.Region = []*tailcfg.DERPRegion{{RegionID: 901, Nodes: []*tailcfg.DERPNode{{Name: "herdrx", HostName: "workbench.example.com", IPv4: ipv4, IPv6: "none", DERPPort: 443, STUNPort: -1}}}}
		return string(node.Public.Addr())
	}
	swapResolver(t, "198.18.1.10")
	if _, err := WorkbenchRegion("https://workbench.example.com", -1); err == nil {
		t.Fatal("offer accepted a synthetic DNS answer")
	}
	if _, err := DefaultSSRFValidator.ValidateDialAddr(address("")); err == nil || !strings.Contains(err.Error(), "198.18.0.0/15") {
		t.Fatalf("dial accepted a synthetic DNS answer the offer refuses: %v", err)
	}
	if _, err := DefaultSSRFValidator.ValidateDialAddr(address("198.19.0.1")); err == nil {
		t.Fatal("dial accepted a synthetic literal address")
	}
	swapResolver(t, "8.8.8.8")
	dial, err := DefaultSSRFValidator.ValidateDialAddr(address(""))
	if err != nil {
		t.Fatal(err)
	}
	ci, err := tailcat.ParseAddr(tailcat.Addr(dial))
	if err != nil || ci.Region[0].Nodes[0].IPv4 != "8.8.8.8" {
		t.Fatalf("public answer not pinned: %v", err)
	}
}

// The remote host validates regions with the same rule: setup --derp-config,
// the region a workbench serves, and a doctor probe of a name-published relay.
func TestDERPRegionRejectsSyntheticDNSOnTheRemoteHostToo(t *testing.T) {
	region := func(ipv4 string) []byte {
		return []byte(`{"RegionID":901,"Nodes":[{"Name":"herdrx","HostName":"workbench.example.com","IPv4":"` + ipv4 + `","IPv6":"none","DERPPort":443,"STUNPort":-1}]}`)
	}
	swapResolver(t, "198.18.1.10")
	if _, err := ParseDERPConfig(region("")); err == nil || !strings.Contains(err.Error(), "this machine's local DNS resolved DERP host workbench.example.com to 198.18.1.10") || !strings.Contains(err.Error(), "fake-IP") {
		t.Fatalf("remote host pinned a fake-IP DNS answer: %v", err)
	}
	if _, err := ParseDERPConfig(region("198.19.0.1")); err == nil || !strings.Contains(err.Error(), "pinned to 198.19.0.1") {
		t.Fatalf("remote host accepted a synthetic literal address: %v", err)
	}
	// A real IP pinned by --relay-address still works next to the fake answer.
	pinned, err := ParseDERPConfig(region("8.8.8.8"))
	if err != nil || pinned.Nodes[0].IPv4 != "8.8.8.8" {
		t.Fatalf("pinned real IP refused: %v", err)
	}
	if probe := ProbeDERPRegion(context.Background(), &tailcfg.DERPRegion{RegionID: 901, Nodes: []*tailcfg.DERPNode{{Name: "herdrx", HostName: "workbench.example.com", IPv6: "none", DERPPort: 443, STUNPort: -1}}}); probe[0].Reachable || !strings.Contains(probe[0].Error, "fake-IP") {
		t.Fatalf("doctor probe dialed a fake-IP DNS answer: %+v", probe)
	}
}
