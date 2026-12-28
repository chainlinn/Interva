package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestVoiceOptions(t *testing.T) {
	for _, args := range [][]string{{"up", "--voice"}, {"ask", "--voice", "hello"}, {"task", "submit", "test", "--voice", "--require", "listen"}, {"audio", "status"}, {"audio", "test"}, {"audio", "relay"}, {"speak", "hello", "--style", "calm"}, {"listen", "--timeout", "60s"}, {"interrupt"}, {"transcribe", "--input", "test.wav"}} {
		o, err := parse(args)
		if err != nil {
			t.Fatalf("%v: %v", args, err)
		}
		switch o.command {
		case "up":
			if !o.voice || !o.agent || !o.meeting {
				t.Fatal("voice needs meeting and agent")
			}
		case "ask", "task submit":
			if !o.audio {
				t.Fatal("missing consent flag")
			}
		case "audio relay":
			if o.rpc {
				t.Fatal("host relay cannot use container RPC")
			}
		default:
			if !o.rpc || !isVoiceCommand(o.command) {
				t.Fatal(args)
			}
		}
	}
	for _, args := range [][]string{{"up", "--image", "other:v1", "--voice"}, {"audio", "relay", "--host", "vm"}, {"audio", "relay", "--json"}, {"listen", "--timeout", "1.5s"}, {"listen", "--timeout", "61s"}, {"speak", " "}, {"transcribe"}} {
		if _, err := parse(args); err == nil {
			t.Fatalf("unexpectedly accepted %q", args)
		}
	}
}

func TestRelayBoundary(t *testing.T) {
	wave := make([]byte, 64)
	copy(wave, "RIFF")
	binary.LittleEndian.PutUint32(wave[4:], uint32(len(wave)-8))
	copy(wave[8:], "WAVE")
	calls := 0
	h := voiceHandler(func(ctx context.Context, job speechRequest) ([]byte, error) {
		calls++
		if _, ok := ctx.Deadline(); !ok {
			t.Fatal("unbounded relay")
		}
		switch job.Text {
		case "":
			return []byte("ready\n"), nil
		case "invalid":
			return []byte("not audio"), nil
		case "fail":
			return nil, errors.New("private diagnostic")
		case "你好":
			if job.Style != "calm" {
				t.Fatal(job)
			}
			return wave, nil
		default:
			t.Fatal("unvalidated input reached HC")
			return nil, nil
		}
	})
	for _, tc := range []struct {
		method, path, body string
		code               int
	}{
		{"GET", "/health", "", 200},
		{"POST", "/speak", `{"text":"你好","style":"calm"}`, 200},
		{"GET", "/speak", "", 404},
		{"POST", "/run", "{}", 404},
		{"POST", "/speak", `{"text":"hi","url":"http://example.org"}`, 400},
		{"POST", "/speak", `{"text":"hi"}{}`, 400},
		{"POST", "/speak", `{"text":" "}`, 400},
		{"POST", "/speak", `{"text":"` + strings.Repeat("字", 241) + `"}`, 400},
		{"POST", "/speak", `{"text":"hi","style":"` + strings.Repeat("x", 121) + `"}`, 400},
		{"POST", "/speak", `{"text":"invalid"}`, 502},
		{"POST", "/speak", `{"text":"fail"}`, 502},
	} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body)))
		if w.Code != tc.code || strings.Contains(w.Body.String(), "private") || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatal(tc.path, w.Code, w.Body)
		}
		if tc.code == 200 && tc.path == "/speak" && (w.Header().Get("Content-Type") != "audio/wav" || !bytes.Equal(w.Body.Bytes(), wave)) {
			t.Fatal("wave mismatch")
		}
	}
	if calls != 4 {
		t.Fatal(calls)
	}
}

func TestRelayComputeTimeIsNotAudio(t *testing.T) {
	wave := make([]byte, 64)
	copy(wave, "RIFF")
	binary.LittleEndian.PutUint32(wave[4:], uint32(len(wave)-8))
	copy(wave[8:], "WAVE")
	frame := append([]byte("IVT1"), 0, 0, 4, 210)
	frame = append(frame, wave...)
	h := voiceHandler(func(context.Context, speechRequest) ([]byte, error) { return frame, nil })
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest("POST", "/speak", strings.NewReader(`{"text":"example"}`)))
	if w.Code != 200 || w.Header().Get("X-Interva-Compute-Ms") != "1234" || !bytes.Equal(w.Body.Bytes(), wave) {
		t.Fatal(w.Code, w.Header(), w.Body.Len())
	}
}

func TestRelayAllowsOneSuccessor(t *testing.T) {
	started := make(chan struct{}, 3)
	release := make(chan struct{})
	defer close(release)
	h := voiceHandler(func(ctx context.Context, job speechRequest) ([]byte, error) {
		started <- struct{}{}
		select {
		case <-release:
		case <-ctx.Done():
		}
		return nil, errors.New("stopped")
	})
	post := func() int {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest("POST", "/speak", strings.NewReader(`{"text":"test"}`)))
		return w.Code
	}
	for range 2 {
		go post()
		select {
		case <-started:
		case <-time.After(2 * time.Second):
			t.Fatal("successor blocked")
		}
	}
	result := make(chan int, 1)
	go func() { result <- post() }()
	select {
	case code := <-result:
		if code != 429 {
			t.Fatal(code)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("unbounded relay concurrency")
	}
}
