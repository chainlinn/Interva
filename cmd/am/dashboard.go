package main

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"sync"
	"time"
)

//go:embed dashboard.html
var dashboard []byte

const dashboardAddress = "127.0.0.1:8815"

// The dashboard has exactly two GET endpoints. No task bodies, results, login images or settings.
func dashboardHandler(host string, call runner) http.Handler {
	var mu sync.Mutex
	var updated time.Time
	var state []byte
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "private, no-store")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'")
		origin := r.Header.Get("Origin")
		if r.Method != "GET" || r.Host != dashboardAddress || r.URL.RawQuery != "" || (origin != "" && origin != "http://"+dashboardAddress) {
			http.Error(w, "forbidden", 403)
			return
		}
		if r.URL.Path == "/" {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Write(dashboard)
			return
		}
		if r.URL.Path != "/state" || r.Header.Get("Sec-Fetch-Site") == "cross-site" {
			http.NotFound(w, r)
			return
		}
		mu.Lock()
		if time.Since(updated) > 3*time.Second {
			ctx, cancel := context.WithTimeout(r.Context(), 12*time.Second)
			defer cancel()
			result, err := execute(ctx, options{command: "status", host: host}, call)
			result.OK = err == nil
			if err != nil {
				result.Error = err.Error()
			}
			state, _ = json.Marshal(result)
			updated = time.Now()
		}
		out := state
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.Write(out)
	})
}

func serveDashboard(ctx context.Context, o options, stderr io.Writer) int {
	ln, err := net.Listen("tcp4", dashboardAddress)
	if err != nil {
		fmt.Fprintln(stderr, "dashboard_unavailable")
		return 1
	}
	server := &http.Server{Handler: dashboardHandler(o.host, transport(o.host)), ReadHeaderTimeout: 4 * time.Second, IdleTimeout: 15 * time.Second, WriteTimeout: 20 * time.Second}
	stop := context.AfterFunc(ctx, func() { server.Close() })
	defer stop()
	fmt.Fprintln(stderr, "Interva · http://"+dashboardAddress+"/")
	if err = server.Serve(ln); !errors.Is(err, http.ErrServerClosed) {
		return 1
	}
	return 0
}
