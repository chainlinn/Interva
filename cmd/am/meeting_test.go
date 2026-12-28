package main

import (
	"bytes"
	"context"
	"encoding/json"
	"image"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestMeetingFlags(t *testing.T) {
	for _, args := range [][]string{{"login", "--json"}, {"up", "--meeting", "--host", "worker"}, {"screenshot", "--output", "test.png"}} {
		if _, err := parse(args); err != nil {
			t.Fatal(args, err)
		}
	}
	for _, args := range [][]string{{"login", "--agree"}, {"up", "--meeting", "--image", "other:v1"}, {"screenshot"}, {"screenshot", "--output", "-"}} {
		if _, err := parse(args); err == nil {
			t.Fatal(args)
		}
	}
}

func TestStatusAndJSONLoginNeverReadQRorAgree(t *testing.T) {
	for _, pair := range [][2]string{{"status", "consent"}, {"login", "consent"}, {"login", "scan"}, {"login", "ready"}} {
		count := 0
		n := node{context.Background(), func(ctx context.Context, in io.Reader, args ...string) ([]byte, error) {
			count++
			switch args[3] {
			case "container":
				return []byte(`{"Name":"/interva-default","Id":"managed-id","Config":{"Labels":{"io.interva.managed-by":"am","io.interva.instance":"default","io.interva.role":"runtime","io.interva.client":"wemeet"}},"State":{"Status":"running","Health":{"Status":"healthy"}}}`), nil
			case "exec":
				if strings.Join(args[4:], " ") != "managed-id interva-observe "+pair[0] {
					t.Fatal(args)
				}
				return json.Marshal(map[string]string{"client": "running", "account": pair[1], "ignored": "DO_NOT_EXPOSE"})
			}
			t.Fatalf("unexpected command %v", args)
			return nil, nil
		}}
		var c *containerState
		var err error
		if pair[0] == "login" {
			c, _, err = n.session(options{command: "login", json: true})
		} else {
			c, err = n.container()
			if err == nil {
				err = n.observe(c, "status")
			}
		}
		if err != nil || count != 2 || c.Account != pair[1] {
			t.Fatalf("%v %v", c, err)
		}
		output, _ := json.Marshal(c)
		if bytes.Contains(output, []byte("DO_NOT_EXPOSE")) {
			t.Fatal(string(output))
		}
	}
}

func TestPrivateScreen(t *testing.T) {
	var buf bytes.Buffer
	if err := png.Encode(&buf, image.NewGray(image.Rect(0, 0, 1280, 800))); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "new.png")
	if err := saveScreen(path, buf.Bytes()[:40]); err == nil {
		t.Fatal("saved invalid image")
	}
	if err := saveScreen(path, buf.Bytes()); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatal(info, err)
	}
	if err := saveScreen(path, buf.Bytes()); err == nil {
		t.Fatal("overwrote file")
	}
}

func TestTerminalQR(t *testing.T) {
	var buf bytes.Buffer
	if err := png.Encode(&buf, image.NewGray(image.Rect(0, 0, 57, 57))); err != nil {
		t.Fatal(err)
	}
	grid, err := terminalQR(buf.Bytes())
	if err != nil || strings.Count(grid, "\n") != 29 {
		t.Fatal(err)
	}
	if _, err := terminalQR([]byte("bad image")); err == nil {
		t.Fatal("accepted malformed QR")
	}
}
