package main

import (
	"bytes"
	"context"
	"crypto/rand"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"time"
)

//go:embed dashboard.html
var dashboard []byte

//go:embed settings.html
var settingsPage []byte

//go:embed interviews.html
var interviewsPage []byte

const dashboardAddress = "127.0.0.1:8815"

type uiOptions struct {
	listen, allow, hostname, cert, key string
	clients                            netip.Prefix
}

func (u *uiOptions) validate() error {
	addr, err := netip.ParseAddrPort(u.listen)
	if err != nil || !addr.Addr().Is4() || addr.Port() == 0 {
		return errors.New("invalid_ui_address")
	}
	if (u.cert == "") != (u.key == "") {
		return errors.New("invalid_tls_pair")
	}
	if u.hostname != "" && (!validHost.MatchString(u.hostname) || strings.Contains(u.hostname, "@")) {
		return errors.New("invalid_ui_hostname")
	}
	if u.allow != "" {
		prefix, e := netip.ParsePrefix(u.allow)
		if e != nil || !prefix.Addr().Is4() {
			return errors.New("invalid_ui_network")
		}
		u.clients = prefix
	}
	if !addr.Addr().IsLoopback() && !u.clients.IsValid() {
		return errors.New("ui_allow_required")
	}
	return nil
}

func (u uiOptions) accepts(r *http.Request) bool {
	if u.listen == "" {
		return r.Host == dashboardAddress
	}
	client, err := netip.ParseAddrPort(r.RemoteAddr)
	if err != nil || (!client.Addr().IsLoopback() && !u.clients.Contains(client.Addr().Unmap())) {
		return false
	}
	// Use the actual listener address, never forwarded host or origin headers.
	dest, ok := r.Context().Value(http.LocalAddrContextKey).(net.Addr)
	if !ok {
		return false
	}
	_, port, err := net.SplitHostPort(dest.String())
	if err != nil {
		return false
	}
	return r.Host == dest.String() || (u.hostname != "" && strings.EqualFold(r.Host, net.JoinHostPort(u.hostname, port)))
}

func dashboardHandler(host string, call runner) http.Handler {
	return uiOptions{}.handler(host, call)
}

// Settings and explicit controls use a per-process token on the same origin.
// The Docker target and permitted clients are fixed when the server starts.
func (u uiOptions) handler(host string, call runner) http.Handler {
	var mu sync.Mutex
	var updated time.Time
	var state []byte
	token := rand.Text()
	settings := bytes.ReplaceAll(settingsPage, []byte("__INTERVA_TOKEN__"), []byte(token))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "private, no-store")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'")
		origin := r.Header.Get("Origin")
		expected := "http://" + r.Host
		if r.TLS != nil {
			expected = "https://" + r.Host
		}
		w.Header().Set("Permissions-Policy", "camera=(), microphone=(self)")
		api := strings.HasPrefix(r.URL.Path, "/api/")
		if (r.Method != "GET" && !(api && r.Method == "POST")) || !u.accepts(r) || r.URL.RawQuery != "" || (origin != "" && origin != expected) || (r.Method == "POST" && origin == "") || (api && r.Header.Get("Sec-Fetch-Site") == "cross-site") {
			http.Error(w, "forbidden", 403)
			return
		}
		if api {
			handleSettings(w, r, token, call)
			return
		}
		if r.URL.Path == "/interviews" {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Write(bytes.ReplaceAll(interviewsPage, []byte("__INTERVA_TOKEN__"), []byte(token)))
			return
		}
		if r.URL.Path == "/settings" {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Write(settings)
			return
		}
		if r.URL.Path == "/" {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Write(bytes.ReplaceAll(dashboard, []byte("__INTERVA_TOKEN__"), []byte(token)))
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
	ln, err := net.Listen("tcp4", o.ui.listen)
	if err != nil {
		fmt.Fprintln(stderr, "dashboard_unavailable")
		return 1
	}
	server := &http.Server{Handler: o.ui.handler(o.host, transport(o.host)), ReadHeaderTimeout: 4 * time.Second, ReadTimeout: 45 * time.Second, IdleTimeout: 15 * time.Second, WriteTimeout: 300 * time.Second, MaxHeaderBytes: 8192}
	stop := context.AfterFunc(ctx, func() { server.Close() })
	defer stop()
	if o.ui.cert != "" {
		fmt.Fprintln(stderr, "Interva · https://"+o.ui.listen+"/")
		err = server.ServeTLS(ln, o.ui.cert, o.ui.key)
	} else {
		fmt.Fprintln(stderr, "Interva · http://"+o.ui.listen+"/")
		err = server.Serve(ln)
	}
	if !errors.Is(err, http.ErrServerClosed) {
		return 1
	}
	return 0
}
