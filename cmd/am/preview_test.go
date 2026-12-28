package main

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestLoginPreviewIsReadOnly(t *testing.T) {
	account := "scan"
	calls := 0
	n := node{context.Background(), func(ctx context.Context, in io.Reader, args ...string) ([]byte, error) {
		calls++
		switch strings.Join(args[3:], " ") {
		case "exec fixed-id interva-observe status":
			return []byte(fmt.Sprintf(`{"account":%q,"client":"running"}`, account)), nil
		case "exec fixed-id interva-observe qr":
			return []byte("synthetic"), nil
		}
		t.Fatalf("unexpected operation: %v", args)
		return nil, nil
	}}
	ch := make(chan string, 1)
	h := n.loginHandler(&containerState{ID: "fixed-id"}, ch)
	request := func(method, host, site, origin string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		req := httptest.NewRequest(method, "http://"+host+"/state", nil)
		req.Header.Set("Sec-Fetch-Site", site)
		req.Header.Set("Origin", origin)
		h.ServeHTTP(w, req)
		return w
	}
	for _, r := range []*httptest.ResponseRecorder{
		request("POST", loginAddress, "same-origin", ""),
		request("GET", "example.invalid", "same-origin", ""),
		request("GET", loginAddress, "cross-site", ""),
		request("GET", loginAddress, "same-origin", "https://example.invalid"),
	} {
		if r.Code != http.StatusForbidden {
			t.Fatal(r.Code)
		}
	}
	if calls != 0 {
		t.Fatal("unauthorized request reached the container")
	}
	for _, state := range []string{"scan", "confirm", "attention", "ready"} {
		account = state
		r := request("GET", loginAddress, "same-origin", "")
		if r.Code != 200 || !strings.Contains(r.Header().Get("Cache-Control"), "no-store") {
			t.Fatal(r.Code)
		}
		if strings.Contains(r.Body.String(), `"qr"`) != (state == "scan") {
			t.Fatal(r.Body.String())
		}
	}
	if calls != 5 || len(ch) != 1 || <-ch != "ready" {
		t.Fatal("bad lifecycle")
	}
}
