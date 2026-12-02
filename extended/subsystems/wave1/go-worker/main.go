package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"sync/atomic"
	"syscall"
	"time"
)

const defaultIterations = 2_000_000
const defaultDelayMs = 10

type cpuRequest struct {
	Iterations *int64 `json:"iterations"`
}

type ioRequest struct {
	DelayMs *int64 `json:"delayMs"`
}

type cpuResult struct {
	digest     uint32
	durationMs float64
}

type cpuWorkItem struct {
	iterations uint32
	done       chan cpuResult
}

func envString(name, fallback string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return fallback
}

func envInt(name string, fallback int) int {
	if v := os.Getenv(name); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			return n
		}
	}
	return fallback
}

func cpuKernel(iterations uint32) uint32 {
	h := uint32(0x811c9dc5)
	for i := uint32(0); i < iterations; i++ {
		h ^= i
		h *= 0x01000193
		h ^= h >> 13
	}
	return h
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func decodeOptionalJSON(r *http.Request, dst any) error {
	body, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		return err
	}
	if len(body) == 0 {
		return nil
	}
	return json.Unmarshal(body, dst)
}

func main() {
	port := envString("PORT", "8000")
	workerMode := envString("WORKER_MODE", "native-pool")
	poolSize := envInt("WORKER_POOL_SIZE", 4)

	var cpuCompleted atomic.Int64
	var ioCompleted atomic.Int64
	var activeWorkers atomic.Int64

	cpuQueue := make(chan cpuWorkItem, 4096)
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()

	if workerMode != "in-process" {
		for i := 0; i < poolSize; i++ {
			go func() {
				for {
					select {
					case <-ctx.Done():
						return
					case item := <-cpuQueue:
						activeWorkers.Add(1)
						started := time.Now()
						digest := cpuKernel(item.iterations)
						elapsed := float64(time.Since(started).Nanoseconds()) / 1e6
						activeWorkers.Add(-1)
						cpuCompleted.Add(1)
						item.done <- cpuResult{digest: digest, durationMs: elapsed}
					}
				}
			}()
		}
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /up", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true})
	})

	mux.HandleFunc("POST /jobs/cpu", func(w http.ResponseWriter, r *http.Request) {
		var req cpuRequest
		if err := decodeOptionalJSON(r, &req); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid json"})
			return
		}
		iterations := uint32(defaultIterations)
		if req.Iterations != nil && *req.Iterations >= 0 {
			iterations = uint32(*req.Iterations)
		}

		var res cpuResult
		if workerMode == "in-process" {
			activeWorkers.Add(1)
			started := time.Now()
			digest := cpuKernel(iterations)
			elapsed := float64(time.Since(started).Nanoseconds()) / 1e6
			activeWorkers.Add(-1)
			cpuCompleted.Add(1)
			res = cpuResult{digest: digest, durationMs: elapsed}
		} else {
			done := make(chan cpuResult, 1)
			cpuQueue <- cpuWorkItem{iterations: iterations, done: done}
			res = <-done
		}

		writeJSON(w, http.StatusOK, map[string]any{
			"ok":         true,
			"mode":       workerMode,
			"iterations": iterations,
			"digest":     res.digest,
			"durationMs": res.durationMs,
		})
	})

	mux.HandleFunc("POST /jobs/io", func(w http.ResponseWriter, r *http.Request) {
		var req ioRequest
		if err := decodeOptionalJSON(r, &req); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid json"})
			return
		}
		delayMs := int64(defaultDelayMs)
		if req.DelayMs != nil && *req.DelayMs >= 0 {
			delayMs = *req.DelayMs
		}

		activeWorkers.Add(1)
		started := time.Now()
		time.Sleep(time.Duration(delayMs) * time.Millisecond)
		elapsed := float64(time.Since(started).Nanoseconds()) / 1e6
		activeWorkers.Add(-1)
		ioCompleted.Add(1)

		writeJSON(w, http.StatusOK, map[string]any{
			"ok":         true,
			"delayMs":    delayMs,
			"durationMs": elapsed,
		})
	})

	mux.HandleFunc("GET /stats", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"cpuCompleted":  cpuCompleted.Load(),
			"ioCompleted":   ioCompleted.Load(),
			"activeWorkers": activeWorkers.Load(),
			"workerMode":    workerMode,
		})
	})

	srv := &http.Server{
		Addr:              "0.0.0.0:" + port,
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
	}

	go func() {
		<-ctx.Done()
		shutCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutCtx)
	}()

	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Fatalf("server failed: %v", err)
	}
}
