package herdr

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/riba2534/herdrx/internal/agentlog"
)

// ClaudeLogEndpoint 读 Claude 会话记录的原始字节。会话记录接口给的是解析后的对话，
// 去掉了其他会话发来的消息和工具结果的结构化字段；空闲休眠要靠它们查协作和定时任务。
type ClaudeLogEndpoint interface {
	ClaudeLog(ctx context.Context, cwd, sessionID string, offset int64) (ClaudeLogChunk, error)
}

// ClaudeLogChunk 是会话记录从 offset 起的一段，最多 transcriptMaxReadBytes。
type ClaudeLogChunk struct {
	Data     []byte
	Size     int64
	Identity string // 设备 + inode，文件被换掉时会变
}

var (
	ErrClaudeLogMissing     = errors.New("claude session log missing") // pane cwd 的项目目录下没有这个会话的记录
	ErrClaudeLogUnsupported = errors.New("claude session log is not readable on this transport")
)

func AsClaudeLogEndpoint(endpoint Endpoint) (ClaudeLogEndpoint, bool) {
	reader, ok := endpoint.(ClaudeLogEndpoint)
	return reader, ok
}

func (e *LocalEndpoint) ClaudeLog(ctx context.Context, cwd, sessionID string, offset int64) (ClaudeLogChunk, error) {
	home, err := os.UserHomeDir()
	if err != nil || !strings.HasPrefix(home, "/") {
		return ClaudeLogChunk{}, errTranscriptRoot
	}
	return readClaudeLog(ctx, &localTranscriptFS{home: filepath.Clean(home)}, cwd, sessionID, offset)
}

func (e *SSHEndpoint) ClaudeLog(ctx context.Context, cwd, sessionID string, offset int64) (ClaudeLogChunk, error) {
	if e.transcriptUnavailable() {
		return ClaudeLogChunk{}, ErrClaudeLogUnsupported
	}
	files := &sshTranscriptFS{endpoint: e}
	e.learnTranscriptHome(ctx, files)
	if files.transientErr != nil {
		return ClaudeLogChunk{}, files.transientErr
	}
	return readClaudeLog(ctx, files, cwd, sessionID, offset)
}

// readClaudeLog 按 pane cwd 的两种家目录写法找 `<项目目录>/<会话编号>.jsonl`，读 offset 起的一段。
func readClaudeLog(ctx context.Context, files transcriptFS, cwd, sessionID string, offset int64) (ClaudeLogChunk, error) {
	name := sessionID + ".jsonl"
	if !strings.HasPrefix(cwd, "/") || !agentlog.ClaudeSessionFile(name) {
		return ClaudeLogChunk{}, errTranscriptDenied
	}
	for _, spelling := range cwdSpellings(files, cwd) {
		results, err := files.Read(ctx, transcriptRootClaude, []transcriptReadSpec{{Rel: agentlog.ClaudeProjectDir(spelling) + "/" + name, Offset: offset, Length: transcriptMaxReadBytes}})
		if err != nil {
			return ClaudeLogChunk{}, err
		}
		if len(results) == 0 || errors.Is(results[0].Err, errTranscriptNotFound) {
			continue
		}
		if results[0].Err != nil {
			return ClaudeLogChunk{}, results[0].Err
		}
		return ClaudeLogChunk{Data: results[0].Data, Size: results[0].Size, Identity: results[0].Identity}, nil
	}
	return ClaudeLogChunk{}, ErrClaudeLogMissing
}
