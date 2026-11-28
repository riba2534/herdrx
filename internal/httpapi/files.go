package httpapi

import (
	"context"
	"net/http"
	"time"

	"github.com/riba2534/herdrx/internal/fileview"
	"github.com/riba2534/herdrx/internal/herdr"
)

// The remote read times out first; this only bounds a stuck transport.
const fileFetchTimeout = fileview.Timeout + 2*time.Second

// hostFile reads one text file on the host for the chat view's preview. The
// path comes in the body so it stays out of URLs and access logs. The content
// is never stored: a successful read is audited by path and size only.
func (a *API) hostFile(writer http.ResponseWriter, request *http.Request) {
	host, err := a.ownedHost(request)
	if err != nil {
		writeError(writer, http.StatusNotFound, "host_not_found", "主机不存在或无权访问")
		return
	}
	var input fileview.Request
	if err := decodeJSON(request, &input); err != nil || !fileview.ValidPath(input.Path) {
		writeError(writer, http.StatusBadRequest, "invalid_path", "文件路径须以 / 或 ~/ 开头，不超过 4096 字节，且不能包含换行或控制字符")
		return
	}
	connectCtx, cancel := context.WithTimeout(request.Context(), a.config.HostDialTimeout)
	endpoint, err := a.hosts.Open(connectCtx, host)
	cancel()
	if err != nil {
		writeHostConnectionError(writer, err)
		return
	}
	defer endpoint.Close()
	result := fileview.Unsupported(fileview.ReasonUnsupportedAgent)
	if reader, ok := endpoint.(herdr.FileEndpoint); ok {
		readCtx, cancel := context.WithTimeout(request.Context(), fileFetchTimeout)
		defer cancel()
		if result, err = reader.File(readCtx, input); err != nil {
			result = fileview.Unsupported(fileview.ReasonReadFailed)
		}
	}
	if result.Supported && result.Error == "" {
		a.audit(request, "file.previewed", "host", host.ID, map[string]any{"path": result.Path, "size": result.Size, "truncated": result.Truncated})
	}
	writer.Header().Set("Cache-Control", "no-store")
	writeJSON(writer, http.StatusOK, result)
}
