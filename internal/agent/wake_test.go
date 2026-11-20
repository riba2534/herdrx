package agent

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

// answerWakes 扮演工作台：接受唤醒 channel，用 reply 答复。
func answerWakes(t *testing.T, client *ssh.Client, reply func(WakeRequest) WakeReply) {
	t.Helper()
	channels := client.HandleChannelOpen(WakeChannelType)
	go func() {
		for newChannel := range channels {
			var request WakeRequest
			_ = json.Unmarshal(newChannel.ExtraData(), &request)
			channel, requests, err := newChannel.Accept()
			if err != nil {
				continue
			}
			go ssh.DiscardRequests(requests)
			_ = json.NewEncoder(channel).Encode(reply(request))
			_ = channel.Close()
		}
	}()
}

func waitNoWakeConnection(t *testing.T, relay *WakeRelay) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		relay.mu.Lock()
		count := len(relay.conns)
		relay.mu.Unlock()
		if count == 0 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%d connections stayed registered", count)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestLegacyServerRelaysWakesOnlyOverPairedConnections(t *testing.T) {
	_, server, clientConfig, _, _ := setupTestSSH(t, true, false)
	relay := &WakeRelay{}
	server.SetWakeRelay(relay)

	older, err := dialLocalTCP(t, server, clientConfig)
	if err != nil {
		t.Fatal(err)
	}
	defer older.Close()
	answerWakes(t, older, func(WakeRequest) WakeReply { return WakeReply{Code: "older"} })
	if ok, _, err := older.SendRequest(WakeRegisterRequest, true, nil); err != nil || !ok {
		t.Fatalf("register = %v, %v", ok, err)
	}
	newer, err := dialLocalTCP(t, server, clientConfig)
	if err != nil {
		t.Fatal(err)
	}
	answerWakes(t, newer, func(request WakeRequest) WakeReply { return WakeReply{SessionID: request.SessionID} })
	if ok, _, err := newer.SendRequest(WakeRegisterRequest, true, nil); err != nil || !ok {
		t.Fatalf("register = %v, %v", ok, err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if reply, err := relay.Wake(ctx, WakeRequest{SessionID: "sess-1"}); err != nil || reply.SessionID != "sess-1" || reply.Code != "" {
		t.Fatalf("newest connection: %+v, %v", reply, err)
	}
	_ = newer.Close()
	deadline := time.Now().Add(3 * time.Second)
	for {
		reply, err := relay.Wake(ctx, WakeRequest{SessionID: "sess-1"})
		if err == nil && reply.Code == "older" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("after the newest closed: %+v, %v", reply, err)
		}
		time.Sleep(10 * time.Millisecond)
	}
	_ = older.Close()
	waitNoWakeConnection(t, relay)
	if _, err := relay.Wake(ctx, WakeRequest{SessionID: "sess-1"}); !errors.Is(err, ErrNoWakeConnection) {
		t.Fatalf("no connection: %v", err)
	}
}

func TestLegacyServerRefusesWakeRegistrationBeforePairing(t *testing.T) {
	_, server, clientConfig, _, _ := setupTestSSH(t, false, false)
	relay := &WakeRelay{}
	server.SetWakeRelay(relay)
	client, err := dialLocalTCP(t, server, clientConfig)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	answerWakes(t, client, func(WakeRequest) WakeReply { return WakeReply{} })
	if ok, _, err := client.SendRequest(WakeRegisterRequest, true, nil); err != nil || ok {
		t.Fatalf("unpaired register = %v, %v", ok, err)
	}
	if ok, _, err := client.SendRequest("keepalive@herdrx", true, nil); err != nil || ok {
		t.Fatalf("other request = %v, %v", ok, err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if _, err := relay.Wake(ctx, WakeRequest{SessionID: "sess-1"}); !errors.Is(err, ErrNoWakeConnection) {
		t.Fatalf("wake over an unpaired connection: %v", err)
	}
}
