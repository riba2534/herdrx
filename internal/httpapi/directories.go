package httpapi

import (
	"context"
	"net/http"
	"time"

	"github.com/riba2534/herdrx/internal/dirlist"
	"github.com/riba2534/herdrx/internal/herdr"
)

// The remote listing times out first; this only bounds a stuck transport.
const directoryFetchTimeout = dirlist.Timeout + 2*time.Second

// hostDirectories lists the subdirectories of one directory on the host for
// the new-session picker. Only directory names come back; nothing is stored.
// Like hostLaunchers it runs a fixed program on the remote host, so the route
// requires the CSRF header.
func (a *API) hostDirectories(writer http.ResponseWriter, request *http.Request) {
	host, err := a.ownedHost(request)
	if err != nil {
		writeError(writer, http.StatusNotFound, "host_not_found", "主机不存在或无权访问")
		return
	}
	var input dirlist.Request
	if err := decodeJSON(request, &input); err != nil || !dirlist.ValidPath(input.Path) {
		writeError(writer, http.StatusBadRequest, "invalid_path", "目录须以 / 或 ~/ 开头，不超过 4096 字节，且不能包含换行或控制字符")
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
	result := dirlist.Unsupported(dirlist.ReasonUnsupportedAgent)
	if lister, ok := endpoint.(herdr.DirectoryEndpoint); ok {
		listCtx, cancel := context.WithTimeout(request.Context(), directoryFetchTimeout)
		defer cancel()
		if result, err = lister.Directories(listCtx, input); err != nil {
			result = dirlist.Unsupported(dirlist.ReasonReadFailed)
		}
	}
	writeJSON(writer, http.StatusOK, result)
}
