//go:build !unix

package dirlist

import "os"

// openDirectory opens as usual where there is no O_DIRECTORY; the Stat after
// the open still refuses anything but a directory.
func openDirectory(path string) (*os.File, error) { return os.Open(path) }
