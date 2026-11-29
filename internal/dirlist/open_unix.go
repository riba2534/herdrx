//go:build unix

package dirlist

import (
	"os"
	"syscall"
)

// openDirectory opens directories only. With O_DIRECTORY a FIFO, a device or
// a regular file fails in open itself with ENOTDIR (not_directory): a FIFO
// never waits for a writer and a device is never opened. O_NONBLOCK is a
// second guard. Python's os.scandir opens the same way (opendir passes both
// flags), so the two readers agree.
func openDirectory(path string) (*os.File, error) {
	return os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK|syscall.O_DIRECTORY, 0)
}
