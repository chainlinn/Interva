package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os/exec"
	"testing"
)

func TestDoctor(t *testing.T) {
	for _, tt := range []struct {
		name    string
		server  engine
		failure error
		want    string
	}{
		{"ready", engine{"linux", "amd64", "29"}, nil, ""},
		{"missing", engine{}, exec.ErrNotFound, "docker_cli_missing"},
		{"permission", engine{}, errors.New("private details"), "docker_unreachable"},
		{"wrong platform", engine{"linux", "arm64", "29"}, nil, "unsupported_docker_platform"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			var out, stderr bytes.Buffer
			code := run([]string{"doctor", "--json"}, &out, &stderr, func(context.Context) (engine, error) { return tt.server, tt.failure })
			var got result
			if err := json.Unmarshal(out.Bytes(), &got); err != nil {
				t.Fatal(err)
			}
			if got.Error != tt.want || got.OK != (tt.want == "") || got.OK != (code == 0) || stderr.Len() != 0 || bytes.Contains(out.Bytes(), []byte("private details")) {
				t.Fatalf("code %d, response %s", code, out.String())
			}
		})
	}
}

func TestVersionAndUsageNeverConnect(t *testing.T) {
	var out, stderr bytes.Buffer
	if run([]string{"version", "--json"}, &out, &stderr, nil) != 0 || !json.Valid(out.Bytes()) {
		t.Fatal(out.String())
	}
	if run([]string{"unknown"}, &out, &stderr, nil) != 2 {
		t.Fatal("expected argument error")
	}
}
