package agent

import (
	"bytes"
	"context"
	"errors"
	"io"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

// stuckReads replaces the reader of a kind with one that blocks until
// released, and records how many ran and how many ran at once.
type stuckReads struct {
	release    chan struct{}
	releaseAll func()
	mu         sync.Mutex
	running    int
	peak       int
	started    int
}

func (s *stuckReads) counts() (started, peak int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.started, s.peak
}

// waitForFreeSlots waits until every stuck read has handed its slot back.
func waitForFreeSlots(t *testing.T) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for len(remoteReadSlots) > 0 {
		if time.Now().After(deadline) {
			t.Fatal("read slots were not handed back")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func stubRemoteRead(t *testing.T, kind string, timeout time.Duration) *stuckReads {
	t.Helper()
	stuck := &stuckReads{release: make(chan struct{})}
	var once sync.Once
	stuck.releaseAll = func() { once.Do(func() { close(stuck.release) }) }
	saved, savedTimeout := remoteReaders[kind], remoteReadTimeout
	remoteReaders[kind] = remoteReader{maxRequest: saved.maxRequest, read: func(context.Context, []byte) ([]byte, uint32) {
		stuck.mu.Lock()
		stuck.started++
		stuck.running++
		stuck.peak = max(stuck.peak, stuck.running)
		stuck.mu.Unlock()
		<-stuck.release
		stuck.mu.Lock()
		stuck.running--
		stuck.mu.Unlock()
		return []byte("late output\n"), 0
	}}
	remoteReadTimeout = timeout
	t.Cleanup(func() {
		stuck.releaseAll()
		waitForFreeSlots(t)
		remoteReaders[kind], remoteReadTimeout = saved, savedTimeout
	})
	return stuck
}

type remoteReadRun struct {
	status         uint32
	stdout, stderr string
}

func serveSoon(t *testing.T, kind, request string) remoteReadRun {
	t.Helper()
	done := make(chan remoteReadRun, 1)
	go func() {
		var stdout, stderr bytes.Buffer
		status := ServeRemoteRead(context.Background(), kind, strings.NewReader(request), &stdout, &stderr)
		done <- remoteReadRun{status, stdout.String(), stderr.String()}
	}()
	select {
	case run := <-done:
		return run
	case <-time.After(5 * time.Second):
		t.Fatalf("%s: the read outlived its time limit", kind)
		return remoteReadRun{}
	}
}

// A read stuck on a dead mount cannot be cancelled. The client still gets an
// explicit timeout, and what the read writes afterwards never reaches it.
func TestServeRemoteReadTimesOut(t *testing.T) {
	stuck := stubRemoteRead(t, "file", 100*time.Millisecond)
	run := serveSoon(t, "file", `{"path":"/mnt/nfs/a.md"}`)
	if run.status != ExitRemoteReadTimeout || run.stdout != "" || !strings.Contains(run.stderr, "did not finish in time") {
		t.Fatalf("run %+v", run)
	}
	if started, _ := stuck.counts(); started != 1 {
		t.Fatalf("started %d reads", started)
	}
}

// At most remoteReadLimit reads run at once, stuck or not. A read beyond that
// waits for a slot within the same time limit and never starts if none frees.
func TestServeRemoteReadBoundsConcurrentReads(t *testing.T) {
	stuck := stubRemoteRead(t, "dirs", 300*time.Millisecond)
	var wg sync.WaitGroup
	for range remoteReadLimit + 3 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if run := serveSoon(t, "dirs", `{"path":"~"}`); run.status != ExitRemoteReadTimeout {
				t.Errorf("run %+v", run)
			}
		}()
	}
	wg.Wait()
	if started, peak := stuck.counts(); peak != remoteReadLimit || started != remoteReadLimit {
		t.Fatalf("peak %d started %d, want %d", peak, started, remoteReadLimit)
	}
	// The stuck reads still hold every slot, so a new read times out too.
	if run := serveSoon(t, "dirs", `{"path":"~"}`); run.status != ExitRemoteReadTimeout {
		t.Fatalf("run %+v", run)
	}
	if started, _ := stuck.counts(); started != remoteReadLimit {
		t.Fatalf("started %d", started)
	}
	stuck.releaseAll()
	waitForFreeSlots(t)
	if run := serveSoon(t, "file", `{"path":"/nonexistent/a.md"}`); run.status != 0 || !strings.Contains(run.stdout, `"error":"not_found"`) {
		t.Fatalf("after release: %+v", run)
	}
}

// A client that never finishes its request only holds its own channel: the
// read slots go to reads that have their request.
func TestServeRemoteReadTakesASlotOnlyWithTheRequest(t *testing.T) {
	saved := remoteReadTimeout
	remoteReadTimeout = 300 * time.Millisecond
	t.Cleanup(func() { remoteReadTimeout = saved })
	var wg sync.WaitGroup
	for range remoteReadLimit {
		reader, writer := io.Pipe()
		t.Cleanup(func() { _ = writer.Close() })
		wg.Add(1)
		go func() {
			defer wg.Done()
			ServeRemoteRead(context.Background(), "file", reader, io.Discard, io.Discard)
		}()
	}
	time.Sleep(50 * time.Millisecond)
	if run := serveSoon(t, "file", `{"path":"/nonexistent/a.md"}`); run.status != 0 || !strings.Contains(run.stdout, `"error":"not_found"`) {
		t.Fatalf("run %+v", run)
	}
	wg.Wait()
}

// Both daemons hand file, dirs and agents to ServeRemoteRead. This one is the
// legacy listener; tunnel tests cover the formal endpoint.
func TestSSHServerBoundsEachRemoteRead(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	_, server, clientConfig, _, _ := setupTestSSH(t, true, false)
	client, err := dialLocalTCP(t, server, clientConfig)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	for _, command := range []string{FileCommand, DirsCommand, AgentsCommand} {
		t.Run(command, func(t *testing.T) {
			kind, _ := ParseCommand(command)
			stubRemoteRead(t, kind.Internal, 100*time.Millisecond)
			session, err := client.NewSession()
			if err != nil {
				t.Fatal(err)
			}
			defer session.Close()
			var stdout, stderr bytes.Buffer
			session.Stdin, session.Stdout, session.Stderr = strings.NewReader(`{"path":"~"}`), &stdout, &stderr
			err = session.Run(command)
			var exit *ssh.ExitError
			if !errors.As(err, &exit) || exit.ExitStatus() != ExitRemoteReadTimeout || stdout.Len() != 0 || !strings.Contains(stderr.String(), "did not finish in time") {
				t.Fatalf("err %v stdout %q stderr %q", err, stdout.String(), stderr.String())
			}
		})
	}
}

// The legacy listener refuses an unknown command with the parse error and a
// revoked connection with nothing: neither reads as the formal endpoint's
// notice of a connection it no longer accepts.
func TestClassifyRefusal(t *testing.T) {
	for notice, want := range map[string]ExecRefusal{
		"connection epoch expired or agent revoked\n":   RefusedAccess,
		"command prohibited before binding is active\n": RefusedAccess,
		"command is not allowed\n":                      RefusedCommand,
		"":                                              RefusedCommand,
	} {
		if got := ClassifyRefusal([]byte(notice)); got != want {
			t.Fatalf("%q: %v, want %v", notice, got, want)
		}
	}
	_, server, clientConfig, _, _ := setupTestSSH(t, true, false)
	client, err := dialLocalTCP(t, server, clientConfig)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	session, err := client.NewSession()
	if err != nil {
		t.Fatal(err)
	}
	defer session.Close()
	stderr, err := session.StderrPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := session.Start("herdrx-from-the-future"); err == nil {
		t.Fatal("the listener ran an unknown command")
	}
	if notice, _ := io.ReadAll(stderr); len(notice) == 0 || ClassifyRefusal(notice) != RefusedCommand {
		t.Fatalf("notice %q", notice)
	}
}
