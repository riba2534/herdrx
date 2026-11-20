package agent

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
)

// 唤醒休眠的会话：工作台连上受控端后发一次登记请求，受控端记下这条连接；`herdrx wake` 经本机 IPC 让受控端
// 在登记过的连接上反向开一个 channel，由工作台按这条连接所属的主机去唤醒。受控端不自己往终端里输入。
const (
	WakeRegisterRequest = "wake-register@herdrx"
	WakeChannelType     = "wake@herdrx"
)

// wakeOpenTimeout 是在一条连接上开 channel 的上限；连接已经断了却没关时换下一条。
const wakeOpenTimeout = 5 * time.Second

// ErrNoWakeConnection：没有登记过的工作台连接，或都开不了 channel。
var ErrNoWakeConnection = errors.New("no workbench connection accepts wake requests")

// WakeRequest 指认要唤醒的会话：会话编号，或旧 uds 地址里的 Claude 进程号。
type WakeRequest struct {
	SessionID string `json:"session_id,omitempty"`
	PID       int    `json:"pid,omitempty"`
}

// WakeReply 是工作台的答复；Code 为空时会话醒着，SessionID 是它的会话编号。Code 为 awake 时工作台什么都没做：
// 旧地址所属的会话已经不在休眠，SessionID 是这个会话，它在不在运行要调用方在本机看。
type WakeReply struct {
	SessionID string `json:"session_id,omitempty"`
	Code      string `json:"code,omitempty"`
	Message   string `json:"message,omitempty"`
}

// WakeRelay 记着登记过的工作台连接，新的在后。
type WakeRelay struct {
	mu    sync.Mutex
	conns []ssh.Conn
}

// Register 记下一条连接，返回的函数在连接结束时撤销登记。
func (r *WakeRelay) Register(conn ssh.Conn) func() {
	r.mu.Lock()
	r.conns = append(r.conns, conn)
	r.mu.Unlock()
	return func() {
		r.mu.Lock()
		defer r.mu.Unlock()
		for index, item := range r.conns {
			if item == conn {
				r.conns = append(r.conns[:index], r.conns[index+1:]...)
				return
			}
		}
	}
}

// Wake 从最新登记的连接开始，交给第一条能开 channel 的连接，等工作台答复。
func (r *WakeRelay) Wake(ctx context.Context, request WakeRequest) (WakeReply, error) {
	payload, err := json.Marshal(request)
	if err != nil {
		return WakeReply{}, err
	}
	r.mu.Lock()
	conns := append([]ssh.Conn(nil), r.conns...)
	r.mu.Unlock()
	for index := len(conns) - 1; index >= 0; index-- {
		channel, err := openWakeChannel(ctx, conns[index], payload)
		if err != nil {
			if ctx.Err() != nil {
				return WakeReply{}, ctx.Err()
			}
			continue
		}
		defer channel.Close()
		stop := context.AfterFunc(ctx, func() { _ = channel.Close() })
		defer stop()
		var reply WakeReply
		if err := json.NewDecoder(io.LimitReader(channel, 64<<10)).Decode(&reply); err != nil {
			if ctx.Err() != nil {
				return WakeReply{}, ctx.Err()
			}
			return WakeReply{}, err
		}
		return reply, nil
	}
	return WakeReply{}, ErrNoWakeConnection
}

func openWakeChannel(ctx context.Context, conn ssh.Conn, payload []byte) (ssh.Channel, error) {
	ctx, cancel := context.WithTimeout(ctx, wakeOpenTimeout)
	defer cancel()
	type opened struct {
		channel ssh.Channel
		err     error
	}
	result := make(chan opened, 1)
	go func() {
		channel, requests, err := conn.OpenChannel(WakeChannelType, payload)
		if err == nil {
			go ssh.DiscardRequests(requests)
		}
		result <- opened{channel, err}
	}()
	select {
	case item := <-result:
		return item.channel, item.err
	case <-ctx.Done():
		go func() {
			if item := <-result; item.err == nil {
				_ = item.channel.Close()
			}
		}()
		return nil, ctx.Err()
	}
}
