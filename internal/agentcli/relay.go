package agentcli

import (
	"context"
	"fmt"
	"net/url"
	"strconv"
	"time"

	"github.com/riba2534/herdrx/internal/tunnel"
	"tailscale.com/tailcfg"
	"tailscale.com/types/key"
)

type connectRequest struct {
	Relay *tunnel.RelayBootstrap `json:"relay,omitempty"`
}

func relayProbePublic(cfg Config) string {
	if cfg.RelayProbePrivate.IsZero() {
		return ""
	}
	return cfg.RelayProbePrivate.Public().String()
}

func probeConfiguredRelay(ctx context.Context, cfg Config) []tunnel.DERPProbe {
	if cfg.RelayProbePrivate.IsZero() {
		return tunnel.ProbeDERPRegion(ctx, regionFromConfig(cfg))
	}
	return tunnel.ProbeDERPRegionWithKey(ctx, regionFromConfig(cfg), cfg.RelayProbePrivate)
}

func registerWorkbenchRelay(ctx context.Context, bootstrap tunnel.RelayBootstrap, nodes []key.NodePublic) (*tailcfg.DERPRegion, error) {
	ctx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	return tunnel.RegisterWorkbenchRelay(ctx, bootstrap, nodes, key.NewNode())
}

// selectWorkbenchRelay moves a bound endpoint only onto the workbench relay.
// When that relay fails the existing endpoint stays: falling back to a public
// relay here would silently migrate a working binding.
func selectWorkbenchRelay(ctx context.Context, cfg Config, bootstrap *tunnel.RelayBootstrap, nodes []key.NodePublic) (*tailcfg.DERPRegion, string, error) {
	if bootstrap == nil {
		return regionFromConfig(cfg), "", nil
	}
	region, err := registerWorkbenchRelay(ctx, *bootstrap, nodes)
	if err != nil {
		return nil, "", fmt.Errorf("workbench relay unavailable; no public relay was used and the existing connection was kept. Check the workbench HTTPS reverse proxy, then copy a new command from the website: %w", err)
	}
	return region, "workbench", nil
}

// selectEnrollmentRelay chooses once, before publishing the full Tailcat
// address. The controller consequently rendezvous at the same relay. It must
// never append independent, unmeshed public relays to the workbench region.
// A failed workbench relay falls back to the pinned public region, or to nil,
// which lets Tailcat pick a public DERP node; so does an unpinned plain connect.
func selectEnrollmentRelay(ctx context.Context, cfg Config, bootstrap *tunnel.RelayBootstrap, nodes []key.NodePublic) (*tailcfg.DERPRegion, string) {
	if bootstrap == nil {
		return regionFromConfig(cfg), ""
	}
	region, err := registerWorkbenchRelay(ctx, *bootstrap, nodes)
	if err == nil {
		return region, "workbench"
	}
	// Reuse a previously pinned public region when possible, but never keep
	// the very workbench relay whose reachability test just failed.
	fallback := regionFromConfig(cfg)
	u, _ := url.Parse(bootstrap.Workbench)
	if fallback != nil && u != nil {
		for _, node := range fallback.Nodes {
			if node != nil && (node.HostName == u.Hostname() || fallback.RegionCode == "herdrx") {
				fallback = nil
				break
			}
		}
	}
	return fallback, "public fallback: " + err.Error()
}

// sameWorkbenchRelay reports whether region is the relay a bootstrap names:
// one of its DERP nodes has the workbench's host name and port. The pinned IP
// may differ, since a relay can be published by name.
func sameWorkbenchRelay(region *tailcfg.DERPRegion, bootstrap *tunnel.RelayBootstrap) bool {
	u, err := url.Parse(bootstrap.Workbench)
	if region == nil || err != nil || u.Hostname() == "" {
		return false
	}
	port := 443
	if u.Port() != "" {
		if port, err = strconv.Atoi(u.Port()); err != nil {
			return false
		}
	}
	for _, node := range region.Nodes {
		if node == nil || node.STUNOnly {
			continue
		}
		nodePort := node.DERPPort
		if nodePort == 0 {
			nodePort = 443
		}
		if node.HostName == u.Hostname() && nodePort == port {
			return true
		}
	}
	return false
}

func describeRelay(region *tailcfg.DERPRegion) string {
	if region == nil || len(region.Nodes) == 0 || region.Nodes[0] == nil {
		return "an automatically selected public relay"
	}
	node := region.Nodes[0]
	port := node.DERPPort
	if port == 0 {
		port = 443
	}
	return "relay " + node.HostName + ":" + strconv.Itoa(port)
}
