package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestAgentFlags(t *testing.T) {
	o, err := parse([]string{"up", "--agent"})
	if err != nil || !o.agent || !o.meeting {
		t.Fatal(o, err)
	}
	o, err = parse([]string{"task", "submit", "--after", "60s", "--request-id", "r1", "--json", "检查登录"})
	if err != nil || !o.rpc || o.delay != time.Minute || o.requestID != "r1" || o.value != "检查登录" || !o.json {
		t.Fatal(o, err)
	}
	for _, args := range [][]string{
		{"task", "get", "id", "--json"}, {"task", "check", "--after", "10s"},
		{"ask", "--host", "server", "--json", "hello"}, {"model", "set", "--base-url", "https://example.org/v1", "--model", "example", "--key-stdin"},
		{"model", "test"}, {"model", "clear"}, {"tmeet", "status"}, {"tools"}, {"logs"}, {"ui"},
	} {
		if _, err := parse(args); err != nil {
			t.Fatal(args, err)
		}
	}
	for _, args := range [][]string{
		{"task", "submit", "--after", "-1s", "hello"}, {"task", "get"}, {"task", "submit", "--after", "60s", "--at", "2026-01-01T00:00:00Z", "x"},
		{"task", "file", "abc", "--file", "a.md"}, {"model", "set", "--key", "plaintext"}, {"tmeet", "login", "--json"},
		{"tmeet", "create"}, {"shell"}, {"up", "--agent", "--image", "abc:v1"},
	} {
		if _, err := parse(args); err == nil {
			t.Fatalf("accepted %v", args)
		}
	}
}

func TestGatewayUsesStdinOnly(t *testing.T) {
	key := "sensitive-test-value"
	n := node{context.Background(), func(ctx context.Context, in io.Reader, args ...string) ([]byte, error) {
		if strings.Contains(strings.Join(args, " "), key) {
			t.Fatal("key on command line")
		}
		data, _ := io.ReadAll(in)
		if !bytes.Contains(data, []byte(key)) {
			t.Fatal("missing key on stdin")
		}
		return []byte(`{"ok":false,"error":"sensitive-test-value"}`), nil
	}}
	_, err := n.rpc("owned", map[string]any{"op": "model set", "api_key": key})
	if err == nil || strings.Contains(err.Error(), key) {
		t.Fatal("unexpected remote error leakage")
	}
}

func TestDashboardReadOnly(t *testing.T) {
	calls := 0
	h := dashboardHandler("", func(ctx context.Context, in io.Reader, args ...string) ([]byte, error) { calls++; return nil, io.EOF })
	for _, method := range []string{"POST", "PUT", "DELETE"} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(method, "http://"+dashboardAddress+"/state", nil))
		if w.Code != 403 {
			t.Fatal(w.Code)
		}
	}
	for _, addr := range []string{"http://evil.invalid/state", "http://" + dashboardAddress + "/rpc", "http://" + dashboardAddress + "/state?op=login"} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("GET", addr, nil))
		if w.Code == 200 {
			t.Fatal(addr)
		}
	}
	if calls != 0 {
		t.Fatal("request reached runtime")
	}
	var a agentStatus
	if err := json.Unmarshal([]byte(`{"api_key":"sensitive","tasks":[{"text":"sensitive","result":"sensitive"}],"events":[{"args":"sensitive"}]}`), &a); err != nil {
		t.Fatal(err)
	}
	out, _ := json.Marshal(a)
	if bytes.Contains(out, []byte("sensitive")) {
		t.Fatal("dashboard serializes private fields")
	}
}
