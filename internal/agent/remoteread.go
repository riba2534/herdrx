package agent

import (
	"bytes"
	"context"
	"io"
	"time"

	"github.com/riba2534/herdrx/internal/dirlist"
	"github.com/riba2534/herdrx/internal/fileview"
	"github.com/riba2534/herdrx/internal/launchers"
)

// 受控端上的三类远程读取（文件预览、目录列举、Agent 检测）共用一个时限和一个并发上限。
// 两个受控端服务（sshserver.go 的旧版监听和 tunnel 的正式端点）都经 ServeRemoteRead 分发，
// 名额是整个进程共用的。

// RemoteReadTimeout 是一次读取的时限，含排队，与工作台那一侧的 fileview.Timeout、
// dirlist.Timeout 一致。
const RemoteReadTimeout = 8 * time.Second

// remoteReadLimit 是整个受控端同时进行的读取上限。
const remoteReadLimit = 4

// ExitRemoteReadTimeout 是超时（含排队等不到名额）的退出码，同 launchers.ExitTimeout，
// 工作台据此报「读取超时」。
const ExitRemoteReadTimeout = launchers.ExitTimeout

var (
	remoteReadSlots   = make(chan struct{}, remoteReadLimit)
	remoteReadTimeout = RemoteReadTimeout // 测试改短
)

// remoteReader 读一次：request 是客户端从 stdin 发来的请求（Agent 检测没有请求），
// 返回要写给客户端的输出和退出码。
type remoteReader struct {
	maxRequest int // 0：不读 stdin
	read       func(ctx context.Context, request []byte) ([]byte, uint32)
}

// remoteReaders 按 ParseCommand 给出的 Internal 名字分发；测试换成会卡住的读取。
var remoteReaders = map[string]remoteReader{
	"file": {fileview.MaxRequest, func(_ context.Context, request []byte) ([]byte, uint32) {
		return bufferedReply(func(w io.Writer) error { return ServeFile(bytes.NewReader(request), w) })
	}},
	"dirs": {dirlist.MaxRequest, func(_ context.Context, request []byte) ([]byte, uint32) {
		return bufferedReply(func(w io.Writer) error { return ServeDirs(bytes.NewReader(request), w) })
	}},
	"agents": {0, func(ctx context.Context, _ []byte) ([]byte, uint32) {
		var output bytes.Buffer
		status := ServeAgents(ctx, &output)
		return output.Bytes(), status
	}},
}

func bufferedReply(serve func(io.Writer) error) ([]byte, uint32) {
	var output bytes.Buffer
	if err := serve(&output); err != nil {
		return nil, 1
	}
	return output.Bytes(), 0
}

// ServeRemoteRead 在 RemoteReadTimeout 内完成一次读取，把输出转给 stdout，返回退出码。
//
// 先在时限内读完请求，再占名额：慢客户端不占读取名额。读取在单独的 goroutine 里跑，输出先进
// 内存，按时完成才转给客户端；到时限立即在 stderr 说明，并以 ExitRemoteReadTimeout 退出，
// 之后读完的输出丢弃。名额占满时新请求在同一时限内排队，等不到名额同样报超时。
//
// 文件系统调用没法取消：卡在失联的 NFS 等挂载上的读取，goroutine 会一直留到系统调用返回，
// 它占着的名额也到那时才归还。所以这样留下的 goroutine 最多 remoteReadLimit 个，之后的读取
// 只会排队超时，不会继续堆积。Agent 检测由 ctx 结束子进程，不会留下。
func ServeRemoteRead(ctx context.Context, internal string, stdin io.Reader, stdout, stderr io.Writer) uint32 {
	reader, ok := remoteReaders[internal]
	if !ok {
		return 1
	}
	ctx, cancel := context.WithTimeout(ctx, remoteReadTimeout)
	defer cancel()
	type reply struct {
		output []byte
		status uint32
	}
	done := make(chan reply, 1)
	go func() {
		var request []byte
		if reader.maxRequest > 0 {
			raw, err := io.ReadAll(io.LimitReader(stdin, int64(reader.maxRequest)+1))
			if err != nil {
				done <- reply{status: 1}
				return
			}
			request = raw
		}
		select {
		case remoteReadSlots <- struct{}{}:
		case <-ctx.Done():
			return
		}
		defer func() { <-remoteReadSlots }()
		if ctx.Err() != nil {
			return // 名额和时限同时到：客户端已经收到超时
		}
		output, status := reader.read(ctx, request)
		done <- reply{output, status}
	}()
	select {
	case result := <-done:
		if _, err := stdout.Write(result.output); err != nil {
			return 1
		}
		return result.status
	case <-ctx.Done():
		_, _ = io.WriteString(stderr, "remote read did not finish in time; the host may be busy or a mount may be stuck\n")
		return ExitRemoteReadTimeout
	}
}
