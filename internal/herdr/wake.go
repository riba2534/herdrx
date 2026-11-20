package herdr

import (
	"context"
	"encoding/json"

	"github.com/riba2534/herdrx/internal/agent"
	"golang.org/x/crypto/ssh"
)

// serveWakes 向受控端登记这条连接，并答复它反向开来的唤醒 channel。旧受控端拒绝登记，只是收不到唤醒。
func serveWakes(client *ssh.Client, wake func(context.Context, agent.WakeRequest) agent.WakeReply) {
	channels := client.HandleChannelOpen(agent.WakeChannelType)
	if channels == nil {
		return
	}
	go func() {
		for newChannel := range channels {
			go answerWake(newChannel, wake)
		}
	}()
	go func() { _, _, _ = client.SendRequest(agent.WakeRegisterRequest, true, nil) }()
}

func answerWake(newChannel ssh.NewChannel, wake func(context.Context, agent.WakeRequest) agent.WakeReply) {
	var request agent.WakeRequest
	if err := json.Unmarshal(newChannel.ExtraData(), &request); err != nil {
		_ = newChannel.Reject(ssh.Prohibited, "invalid wake request")
		return
	}
	channel, requests, err := newChannel.Accept()
	if err != nil {
		return
	}
	defer channel.Close()
	go ssh.DiscardRequests(requests)
	// 唤醒会往终端里输入，连接断了也不能半途取消。
	_ = json.NewEncoder(channel).Encode(wake(context.Background(), request))
}
