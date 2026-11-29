package hostruntime

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/riba2534/herdrx/internal/config"
	"github.com/riba2534/herdrx/internal/herdr"
	"github.com/riba2534/herdrx/internal/store"
)

func awaitPool(t *testing.T, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for !condition() {
		if time.Now().After(deadline) {
			t.Fatal("pool did not reach expected state")
		}
		time.Sleep(time.Millisecond)
	}
}
func TestConcurrentObserversShareDialAndCancelIndependently(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	var calls atomic.Int32
	endpoint := new(testEndpoint)
	f := &Factory{dial: func(ctx context.Context, _ store.Host) (herdr.Endpoint, error) {
		if calls.Add(1) == 1 {
			close(started)
		}
		select {
		case <-release:
			return endpoint, nil
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}}
	defer f.Close()
	host := store.Host{ID: "shared", Transport: "ssh"}
	canceled, cancel := context.WithCancel(context.Background())
	first := make(chan error, 1)
	go func() { _, err := f.Open(canceled, host); first <- err }()
	<-started
	const observers = 64
	results := make(chan herdr.Endpoint, observers)
	errs := make(chan error, observers)
	for range observers {
		go func() { h, err := f.Open(context.Background(), host); results <- h; errs <- err }()
	}
	awaitPool(t, func() bool { f.mu.Lock(); defer f.mu.Unlock(); return f.flights[host.ID].waiters == observers+1 })
	cancel()
	if err := <-first; !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	close(release)
	for range observers {
		h := <-results
		if err := <-errs; err != nil {
			t.Fatal(err)
		}
		h.Close()
	}
	if calls.Load() != 1 {
		t.Fatalf("duplicate dials: %d", calls.Load())
	}
	stats := f.Stats()
	if stats.Idle != 1 || stats.Active != 0 || stats.Pending != 0 {
		t.Fatalf("reference leak: %+v", stats)
	}
}

func TestLastObserverCancellationCancelsDial(t *testing.T) {
	started, stopped := make(chan struct{}), make(chan struct{})
	f := &Factory{dial: func(ctx context.Context, _ store.Host) (herdr.Endpoint, error) {
		close(started)
		<-ctx.Done()
		close(stopped)
		return nil, ctx.Err()
	}}
	defer f.Close()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { _, err := f.Open(ctx, store.Host{ID: "last", Transport: "ssh"}); done <- err }()
	<-started
	cancel()
	if err := <-done; !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	select {
	case <-stopped:
	case <-time.After(time.Second):
		t.Fatal("abandoned dial kept running")
	}
	if stats := f.Stats(); stats.Pending != 0 || stats.Connections != 0 {
		t.Fatalf("abandoned flight retained: %+v", stats)
	}
}

func TestPoolBoundsDialsAndConnections(t *testing.T) {
	var active, peak atomic.Int32
	release := make(chan struct{})
	f := &Factory{Config: config.Config{HostDialConcurrency: 3, MaxHostConnections: 10}, dial: func(ctx context.Context, _ store.Host) (herdr.Endpoint, error) {
		n := active.Add(1)
		defer active.Add(-1)
		for previous := peak.Load(); n > previous; previous = peak.Load() {
			if peak.CompareAndSwap(previous, n) {
				break
			}
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-release:
			return new(testEndpoint), nil
		}
	}}
	defer f.Close()
	var wg sync.WaitGroup
	var mu sync.Mutex
	var handles []herdr.Endpoint
	var rejected atomic.Int32
	for i := range 100 {
		wg.Go(func() {
			h, err := f.Open(context.Background(), store.Host{ID: fmt.Sprint(i), Transport: "ssh"})
			if err != nil {
				if DescribeError(err).Code != "host_capacity" {
					t.Errorf("unexpected error: %v", err)
				}
				rejected.Add(1)
				return
			}
			mu.Lock()
			handles = append(handles, h)
			mu.Unlock()
		})
	}
	awaitPool(t, func() bool { return f.Stats().Pending == 10 && rejected.Load() == 90 })
	if f.Stats().Dialing > 3 {
		t.Fatal("too many simultaneous dials")
	}
	close(release)
	wg.Wait()
	if len(handles) != 10 || peak.Load() > 3 || rejected.Load() != 90 {
		t.Fatalf("bad limits: accepted=%d rejected=%d peak=%d", len(handles), rejected.Load(), peak.Load())
	}
	handles[0].Close()
	next, err := f.Open(context.Background(), store.Host{ID: "evict-idle", Transport: "ssh"})
	if err != nil {
		t.Fatal(err)
	}
	if f.Stats().Connections != 10 {
		t.Fatal("idle eviction exceeded capacity")
	}
	next.Close()
	for _, h := range handles {
		h.Close()
	}
}

func TestDialDeadlineAndBackoff(t *testing.T) {
	var calls atomic.Int32
	f := &Factory{Config: config.Config{HostDialTimeout: 20 * time.Millisecond}, dial: func(ctx context.Context, _ store.Host) (herdr.Endpoint, error) {
		calls.Add(1)
		<-ctx.Done()
		return nil, ctx.Err()
	}}
	defer f.Close()
	host := store.Host{ID: "slow", Transport: "ssh"}
	start := time.Now()
	if _, err := f.Open(context.Background(), host); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
	if time.Since(start) > time.Second {
		t.Fatal("dial deadline not enforced")
	}
	for range 10 {
		if _, err := f.Open(context.Background(), host); err == nil || DescribeError(err).RetryAfter <= 0 {
			t.Fatal("missing backoff", err)
		}
	}
	if calls.Load() != 1 {
		t.Fatal("outage caused repeated dials")
	}
	f.CloseHost(host.ID)
	if _, err := f.Open(context.Background(), host); err == nil {
		t.Fatal("unexpected success")
	}
	if calls.Load() != 2 {
		t.Fatal("configuration change did not reset backoff")
	}
}

func TestHostKeyFailureRequiresConfigurationChange(t *testing.T) {
	var calls atomic.Int32
	f := &Factory{dial: func(context.Context, store.Host) (herdr.Endpoint, error) {
		calls.Add(1)
		return nil, &herdr.UnknownHostKeyError{Fingerprint: "test"}
	}}
	defer f.Close()
	host := store.Host{ID: "unknown", Transport: "ssh"}
	for range 3 {
		_, err := f.Open(context.Background(), host)
		var unknown *herdr.UnknownHostKeyError
		if !errors.As(err, &unknown) || !DescribeError(err).Permanent {
			t.Fatal(err)
		}
	}
	if calls.Load() != 1 {
		t.Fatal("untrusted identity was repeatedly retried")
	}
	f.CloseHost(host.ID)
	_, _ = f.Open(context.Background(), host)
	if calls.Load() != 2 {
		t.Fatal("trust update did not unblock connection")
	}
}

func TestPollerGetsLastFailureWhileRedialingInBackground(t *testing.T) {
	var calls atomic.Int32
	results := make(chan error)
	endpoint := new(testEndpoint)
	f := &Factory{dial: func(ctx context.Context, _ store.Host) (herdr.Endpoint, error) {
		calls.Add(1)
		select {
		case err := <-results:
			if err != nil {
				return nil, err
			}
			return endpoint, nil
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}}
	defer f.Close()
	host := store.Host{ID: "down", Transport: "ssh"}
	go func() { results <- errors.New("dial tcp: connection refused") }()
	if _, err := f.Open(context.Background(), host); err == nil || DescribeError(err).Code != "host_unreachable" {
		t.Fatal(err)
	}
	f.mu.Lock()
	failure := f.failures[host.ID]
	failure.until = time.Now() // Let the backoff pass.
	f.failures[host.ID] = failure
	f.mu.Unlock()
	start := time.Now()
	for range 3 {
		if _, err := f.OpenUnlessFailing(context.Background(), host); err == nil || DescribeError(err).Code != "host_unreachable" {
			t.Fatal("poller should get the last failure", err)
		}
	}
	if time.Since(start) > time.Second {
		t.Fatal("poller waited on a failing host")
	}
	awaitPool(t, func() bool { return calls.Load() == 2 && f.Stats().Pending == 1 })
	results <- nil
	awaitPool(t, func() bool { return f.Stats().Idle == 1 })
	handle, err := f.OpenUnlessFailing(context.Background(), host)
	if err != nil {
		t.Fatal(err)
	}
	handle.Close()
	if calls.Load() != 2 {
		t.Fatalf("recovered host was dialed again: %d", calls.Load())
	}
}

func TestPollerDeadlineLeavesDialRunning(t *testing.T) {
	var calls atomic.Int32
	release := make(chan struct{})
	f := &Factory{dial: func(ctx context.Context, _ store.Host) (herdr.Endpoint, error) {
		calls.Add(1)
		select {
		case <-release:
			return nil, errors.New("dial tcp: connection refused")
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}}
	defer f.Close()
	host := store.Host{ID: "dying", Transport: "ssh"}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if _, err := f.OpenUnlessFailing(ctx, host); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
	if stats := f.Stats(); stats.Pending != 1 {
		t.Fatalf("the poller's deadline canceled the dial: %+v", stats)
	}
	bounded, stop := context.WithTimeout(context.Background(), 2*time.Second)
	defer stop()
	start := time.Now()
	if _, err := f.OpenUnlessFailing(bounded, host); err == nil || errors.Is(err, context.DeadlineExceeded) || time.Since(start) > time.Second {
		t.Fatal("poller waited on an overdue dial", err)
	}
	explicit := make(chan error, 1)
	go func() { _, err := f.Open(context.Background(), host); explicit <- err }()
	awaitPool(t, func() bool { f.mu.Lock(); defer f.mu.Unlock(); return f.flights[host.ID].waiters == 1 })
	close(release)
	if err := <-explicit; err == nil || DescribeError(err).Code != "host_unreachable" {
		t.Fatal(err)
	}
	if _, err := f.OpenUnlessFailing(context.Background(), host); err == nil || DescribeError(err).Code != "host_unreachable" {
		t.Fatal("the dial outcome was not recorded", err)
	}
	if calls.Load() != 1 {
		t.Fatalf("duplicate dials: %d", calls.Load())
	}
}

func TestUnobservedDialEndpointIdlesOut(t *testing.T) {
	endpoint := new(testEndpoint)
	release := make(chan struct{})
	f := &Factory{Config: config.Config{HostIdleTimeout: 20 * time.Millisecond}, dial: func(context.Context, store.Host) (herdr.Endpoint, error) {
		<-release
		return endpoint, nil
	}}
	defer f.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Millisecond)
	defer cancel()
	if _, err := f.OpenUnlessFailing(ctx, store.Host{ID: "late", Transport: "ssh"}); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
	close(release)
	awaitPool(t, func() bool { return endpoint.closes.Load() == 1 && f.Stats().Connections == 0 })
}

func TestShortExplicitOpenDoesNotTurnPollersAway(t *testing.T) {
	endpoint := new(testEndpoint)
	release := make(chan struct{})
	f := &Factory{dial: func(ctx context.Context, _ store.Host) (herdr.Endpoint, error) {
		select {
		case <-release:
			return endpoint, nil
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}}
	defer f.Close()
	host := store.Host{ID: "slow", Transport: "ssh"}
	waiting := make(chan error, 1)
	go func() {
		handle, err := f.Open(context.Background(), host)
		if err == nil {
			handle.Close()
		}
		waiting <- err
	}()
	awaitPool(t, func() bool { return f.Stats().Pending == 1 })
	short, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if _, err := f.Open(short, host); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
	// The dial is still young: a poller waits on it like any observer.
	polled := make(chan error, 1)
	go func() {
		bounded, stop := context.WithTimeout(context.Background(), 2*time.Second)
		defer stop()
		handle, err := f.OpenUnlessFailing(bounded, host)
		if err == nil {
			handle.Close()
		}
		polled <- err
	}()
	awaitPool(t, func() bool {
		f.mu.Lock()
		defer f.mu.Unlock()
		flight := f.flights[host.ID]
		return flight != nil && flight.waiters == 2
	})
	close(release)
	if err := <-polled; err != nil {
		t.Fatal("a short explicit Open turned the poller away:", err)
	}
	if err := <-waiting; err != nil {
		t.Fatal(err)
	}
}

func TestDialTimeoutExplainsWhatToCheck(t *testing.T) {
	f := &Factory{Config: config.Config{HostDialTimeout: 20 * time.Millisecond}, dial: func(ctx context.Context, _ store.Host) (herdr.Endpoint, error) {
		<-ctx.Done()
		return nil, fmt.Errorf("connect tailcat agent: %w", ctx.Err())
	}}
	defer f.Close()
	_, err := f.Open(context.Background(), store.Host{ID: "silent", Transport: "tailcat"})
	if detail := DescribeError(err); err == nil || detail.Code != "host_unavailable" || !strings.Contains(detail.Error(), "连接远程主机超时") || !strings.Contains(detail.Error(), "context deadline exceeded") {
		t.Fatalf("dial timeout: %v", err)
	}
	// A caller whose own deadline passes while the dial still runs is not
	// told that the host timed out.
	g := &Factory{dial: func(ctx context.Context, _ store.Host) (herdr.Endpoint, error) {
		<-ctx.Done()
		return nil, ctx.Err()
	}}
	defer g.Close()
	short, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	_, err = g.Open(short, store.Host{ID: "busy", Transport: "tailcat"})
	if !errors.Is(err, context.DeadlineExceeded) || strings.Contains(DescribeError(err).Error(), "连接远程主机超时") {
		t.Fatalf("caller deadline read as a host timeout: %v", DescribeError(err))
	}
}
