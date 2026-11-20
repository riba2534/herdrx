package tunnel

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/riba2534/herdrx/internal/agent"
	"golang.org/x/crypto/ssh"
)

// The permanent Tailcat daemon has its own dispatcher: wake registration must
// work there too, and only for the active binding.
func TestPermanentServerRelaysWakesOnlyOverTheActiveBinding(t *testing.T) {
	relay := &agent.WakeRelay{}
	server, _, dial := permanentSSHFixture(t, false)
	server.wake = relay
	prepared, err := dial()
	if err != nil {
		t.Fatal(err)
	}
	defer prepared.Close()
	if ok, _, err := prepared.SendRequest(agent.WakeRegisterRequest, true, nil); err != nil || ok {
		t.Fatalf("prepared register = %v, %v", ok, err)
	}

	server, _, dial = permanentSSHFixture(t, true)
	server.wake = relay
	active, err := dial()
	if err != nil {
		t.Fatal(err)
	}
	defer active.Close()
	channels := active.HandleChannelOpen(agent.WakeChannelType)
	go func() {
		for newChannel := range channels {
			var request agent.WakeRequest
			_ = json.Unmarshal(newChannel.ExtraData(), &request)
			channel, requests, err := newChannel.Accept()
			if err != nil {
				continue
			}
			go ssh.DiscardRequests(requests)
			_ = json.NewEncoder(channel).Encode(agent.WakeReply{SessionID: request.SessionID})
			_ = channel.Close()
		}
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if _, err := relay.Wake(ctx, agent.WakeRequest{SessionID: "sess-1"}); !errors.Is(err, agent.ErrNoWakeConnection) {
		t.Fatalf("wake before registering: %v", err)
	}
	if ok, _, err := active.SendRequest(agent.WakeRegisterRequest, true, nil); err != nil || !ok {
		t.Fatalf("active register = %v, %v", ok, err)
	}
	if reply, err := relay.Wake(ctx, agent.WakeRequest{SessionID: "sess-1"}); err != nil || reply.SessionID != "sess-1" {
		t.Fatalf("wake = %+v, %v", reply, err)
	}
}
