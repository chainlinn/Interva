package main

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"
)

func TestDashboardLAN(t *testing.T) {
	for _, args := range [][]string{{"ui", "--listen", "0.0.0.0:8815"}, {"ui", "--allow", "bad"}, {"ui", "--listen", "0.0.0.0:0"}, {"ui", "--tls-key", "only"}, {"ui", "--hostname", "example.org:9000"}} {
		if _, err := parse(args); err == nil {
			t.Fatal(args)
		}
	}
	o, err := parse([]string{"ui", "--listen", "0.0.0.0:8815", "--allow", "192.0.2.50/32", "--hostname", "meeting.lan"})
	if err != nil {
		t.Fatal(err)
	}
	h := o.ui.handler("", nil)
	for _, tc := range []struct {
		client, host string
		status       int
	}{
		{"192.0.2.50:32000", "192.0.2.8:8815", 200}, {"192.0.2.50:32000", "meeting.lan:8815", 200}, {"192.0.2.50:32000", "untrusted.example:8815", 403}, {"192.0.2.51:32000", "192.0.2.8:8815", 403}, {"192.0.2.50:32000", "meeting.lan:80", 403},
	} {
		r := httptest.NewRequest("GET", "http://"+tc.host+"/settings", nil)
		r.RemoteAddr = tc.client
		r = r.WithContext(context.WithValue(r.Context(), http.LocalAddrContextKey, &net.TCPAddr{IP: net.ParseIP("192.0.2.8"), Port: 8815}))
		r.Header.Set("X-Forwarded-For", "192.0.2.50")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != tc.status {
			t.Fatal(tc, w.Code)
		}
	}
}

func TestSettingsRequireLocalOriginAndToken(t *testing.T) {
	calls := 0
	h := dashboardHandler("", func(context.Context, io.Reader, ...string) ([]byte, error) { calls++; return nil, io.EOF })
	base := "http://" + dashboardAddress
	page := httptest.NewRecorder()
	h.ServeHTTP(page, httptest.NewRequest("GET", base+"/settings", nil))
	m := regexp.MustCompile(`(?i)name=["']interva-token["']\s+content=["']([^"']+)["']`).FindStringSubmatch(page.Body.String())
	if len(m) != 2 || strings.Contains(page.Body.String(), "__INTERVA_TOKEN__") || len(m[1]) < 24 {
		t.Fatal("settings page lacks a dynamic token")
	}
	for _, tc := range []struct{ method, path, origin, token, typ string }{
		{"POST", "/api/model", base, "", "application/json"},
		{"POST", "/api/model", "", m[1], "application/json"},
		{"POST", "/api/model", "https://example.org", m[1], "application/json"},
		{"POST", "/api/model", base, m[1], "text/plain"},
		{"GET", "/api/settings", "", "", ""},
		{"GET", "/api/model-clear", base, m[1], "application/json"},
		{"POST", "/api/settings", base, m[1], "application/json"},
		{"POST", "/api/voice?debug=1", base, m[1], "application/json"},
	} {
		r := httptest.NewRequest(tc.method, base+tc.path, strings.NewReader("{}"))
		r.Header.Set("Origin", tc.origin)
		r.Header.Set("X-Interva-Token", tc.token)
		r.Header.Set("Content-Type", tc.typ)
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != http.StatusForbidden {
			t.Fatalf("%s %s: %d", tc.method, tc.path, w.Code)
		}
	}
	if calls != 0 {
		t.Fatal("invalid request reached Docker")
	}
}

func TestSettingsAllowlist(t *testing.T) {
	for _, path := range []string{"exec", "purge", "host init", "settings", "model set", "login", "/voice"} {
		if _, err := webOperation(path, map[string]any{}); err == nil {
			t.Fatal(path)
		}
	}
	for _, path := range []string{"task", "mic", "join"} {
		if _, err := webOperation(path, map[string]any{}); err == nil {
			t.Fatal(path)
		}
	}
	for _, tc := range []struct {
		path, op string
		values   map[string]any
	}{
		{"mic", "mic mute", map[string]any{"muted": true}},
		{"task", "ask", map[string]any{"kind": "ask"}},
		{"task", "task submit", map[string]any{"kind": "agent"}},
		{"task", "task check", map[string]any{"kind": "check"}},
		{"join", "join", map[string]any{"code": "123 456 789"}},
		{"model", "model configure", map[string]any{}},
		{"agent", "agent configure", map[string]any{}},
	} {
		tc.values["op"] = "shell"
		tc.values["host"] = "other"
		out, err := webOperation(tc.path, tc.values)
		if err != nil || out["op"] != tc.op || out["host"] != nil {
			t.Fatal(tc.path, err, out)
		}
		if tc.op == "join" && out["code"] != "123456789" {
			t.Fatal(out)
		}
	}
}

func TestInterviewAPIOnlyMapsExplicitActions(t *testing.T) {
	for _, op := range []string{"list", "config", "status", "configure", "cancel", "report", "control"} {
		request, err := webOperation("interview", map[string]any{"action": op, "command": "pause", "hint": "limited", "op": "model clear", "host": "other", "resume": "forbidden", "id": "x"})
		if err != nil || request["op"] != "interview "+op || request["host"] != nil || request["resume"] != nil {
			t.Fatal(op, request, err)
		}
		if op == "control" && request["action"] != "pause" {
			t.Fatal(request)
		}
	}
	for _, action := range []string{"submit", "exec", "shell", "model configure", ""} {
		if _, err := webOperation("interview", map[string]any{"action": action}); err == nil {
			t.Fatalf("accepted %s", action)
		}
	}
}

func TestVoicePreviewTransport(t *testing.T) {
	n := node{context.Background(), func(ctx context.Context, in io.Reader, args ...string) ([]byte, error) {
		if strings.Contains(strings.Join(args, " "), "sensitive") {
			t.Fatal("private input in argv")
		}
		raw, _ := io.ReadAll(in)
		if !strings.Contains(string(raw), "sensitive") {
			t.Fatal("missing request body")
		}
		if args[len(args)-1] == "preview" {
			return []byte("RIFF....WAVE" + strings.Repeat("X", 50)), nil
		}
		return []byte(`{"ok":true,"data":{"has_reference":true}}`), nil
	}}
	input := []byte(`{"text":"sensitive"}`)
	if _, clip, err := n.voiceConfig("id", "preview", input); err != nil || len(clip) < 44 {
		t.Fatal(err)
	}
	data, _, err := n.voiceConfig("id", "set", input)
	if err != nil || !json.Valid(data) || strings.Contains(string(data), "sensitive") {
		t.Fatal(err)
	}
}
