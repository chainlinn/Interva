package main

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"sync"
	"time"
)

//go:embed login.html
var loginPage []byte

const loginAddress = "127.0.0.1:8814"

// This short-lived view is read-only. Never expose a desktop, action endpoint or URL payload.
func (n node) loginHandler(c *containerState, done chan<- string) http.Handler {
	var lock sync.Mutex
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store, private")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'")
		if r.Method != http.MethodGet || r.Host != loginAddress || r.URL.RawQuery != "" {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if r.URL.Path == "/" {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Write(loginPage)
			return
		}
		origin := r.Header.Get("Origin")
		if r.URL.Path != "/state" || r.Header.Get("Sec-Fetch-Site") != "same-origin" || (origin != "" && origin != "http://"+loginAddress) {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if !lock.TryLock() {
			http.Error(w, "busy", http.StatusTooManyRequests)
			return
		}
		defer lock.Unlock()
		w.Header().Set("Content-Type", "application/json")
		// Observe only the exact instance that initiated this preview.
		current := *c
		if err := n.observe(&current, "status"); err != nil {
			http.Error(w, "offline", http.StatusServiceUnavailable)
			return
		}
		result := struct {
			Account string `json:"account"`
			QR      []byte `json:"qr,omitempty"`
		}{Account: current.Account}
		if current.Account == "scan" {
			img, err := n.docker("exec", current.ID, "interva-observe", "qr")
			if err == nil {
				result.QR = img
			}
		}
		if err := json.NewEncoder(w).Encode(result); err == nil && current.Account == "ready" {
			select {
			case done <- current.Account:
			default:
			}
		}
	})
}

func (n node) preview(c *containerState) error {
	ln, err := net.Listen("tcp4", loginAddress)
	if err != nil {
		return errors.New("login_view_unavailable")
	}
	done := make(chan string, 1)
	server := &http.Server{Handler: n.loginHandler(c, done), ReadHeaderTimeout: 4 * time.Second, IdleTimeout: 12 * time.Second, WriteTimeout: 22 * time.Second}
	exited := make(chan error, 1)
	go func() { exited <- server.Serve(ln) }()
	defer server.Close()
	fmt.Fprintln(os.Stderr, "企业微信只读预览 http://"+loginAddress+"/ ，最长 5 分钟。")
	select {
	case state := <-done:
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		server.Shutdown(ctx)
		c.Account = state
		return nil
	case <-n.ctx.Done():
		return n.ctx.Err()
	case <-exited:
		return errors.New("login_view_closed")
	}
}
