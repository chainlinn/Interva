package main

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"
)

// The Docker host owns HC. Only the narrowly scoped speech socket is mounted in the container.
const voiceDir = "/var/lib/interva-tts"

//go:embed omni.py
var omniClient string

type speechRequest struct {
	Text      string   `json:"text,omitempty"`
	Style     string   `json:"style,omitempty"`
	Steps     *int     `json:"steps,omitempty"`
	CFG       *float64 `json:"cfg,omitempty"`
	Reference []byte   `json:"reference,omitempty"`
}

func synthesize(ctx context.Context, input speechRequest) ([]byte, error) {
	// All arguments are fixed. Neither text nor URLs are interpolated into commands.
	body, err := json.Marshal(input)
	if err != nil {
		return nil, err
	}
	cmd := exec.CommandContext(ctx, "hc", "exec", "--on", "omni", "--timeout", "115", "-i", "--", "python3", "-I", "-c", omniClient)
	cmd.Stdin = bytes.NewReader(body)
	cmd.WaitDelay = time.Second
	return cmd.Output()
}

func voiceHandler(call func(context.Context, speechRequest) ([]byte, error)) http.Handler {
	// The previous synthesis can still be draining after an interruption.
	// Allow one successor to reach the upstream model's serialized queue.
	busy := make(chan struct{}, 2)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		var job speechRequest
		limit := 8 * time.Second
		switch {
		case r.Method == "GET" && r.URL.Path == "/health":
		case r.Method == "POST" && r.URL.Path == "/speak":
			d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 12_000_000))
			d.DisallowUnknownFields()
			if d.Decode(&job) != nil || d.Decode(&struct{}{}) != io.EOF || strings.TrimSpace(job.Text) == "" || utf8.RuneCountInString(job.Text) > 240 || utf8.RuneCountInString(job.Style) > 120 ||
				(job.Steps != nil && (*job.Steps < 4 || *job.Steps > 20)) || (job.CFG != nil && (*job.CFG < 1 || *job.CFG > 4)) ||
				(job.Reference != nil && (len(job.Reference) < 44 || len(job.Reference) > 8<<20 || string(job.Reference[:4]) != "RIFF" || string(job.Reference[8:12]) != "WAVE")) {
				http.Error(w, "invalid_speech", 400)
				return
			}
			select {
			case busy <- struct{}{}:
				defer func() { <-busy }()
			default:
				http.Error(w, "busy", 429)
				return
			}
			limit = 118 * time.Second
		default:
			http.NotFound(w, r)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), limit)
		defer cancel()
		out, err := call(ctx, job)
		if err != nil {
			http.Error(w, "tts_unavailable", 502)
			return
		}
		if job.Text == "" {
			if strings.TrimSpace(string(out)) != "ready" {
				http.Error(w, "tts_unavailable", 502)
				return
			}
			w.Write([]byte("ready"))
			return
		}
		if len(out) >= 8 && string(out[:4]) == "IVT1" {
			elapsed := binary.BigEndian.Uint32(out[4:8])
			out = out[8:]
			if elapsed <= 120000 {
				w.Header().Set("X-Interva-Compute-Ms", fmt.Sprint(elapsed))
			}
		}
		if len(out) < 44 || len(out) > 12000000 || string(out[:4]) != "RIFF" || string(out[8:12]) != "WAVE" || int(binary.LittleEndian.Uint32(out[4:8])) != len(out)-8 {
			http.Error(w, "invalid_audio", 502)
			return
		}
		w.Header().Set("Content-Type", "audio/wav")
		w.Write(out)
	})
}

func serveVoiceRelay(ctx context.Context) error {
	if _, err := exec.LookPath("hc"); err != nil {
		return errors.New("hc_unavailable")
	}
	if err := os.MkdirAll(voiceDir, 0755); err != nil {
		return err
	}
	dir, err := os.Lstat(voiceDir)
	if err != nil || !dir.IsDir() || dir.Mode().Perm()&0022 != 0 || dir.Sys().(*syscall.Stat_t).Uid != 0 {
		return errors.New("invalid_relay_dir")
	}
	lock, err := os.Open(voiceDir)
	if err != nil {
		return err
	}
	defer lock.Close()
	if syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB) != nil {
		return errors.New("relay_already_running")
	}
	path := filepath.Join(voiceDir, "vox.sock")
	if info, err := os.Lstat(path); err == nil {
		if info.Mode()&os.ModeSocket == 0 {
			return errors.New("socket_path_in_use")
		}
		if err = os.Remove(path); err != nil {
			return err
		}
	}
	ln, err := net.Listen("unix", path)
	if err != nil {
		return err
	}
	defer ln.Close()
	if err := os.Chmod(path, 0600); err != nil {
		return err
	}
	if err := os.Chown(path, 10001, 10001); err != nil {
		return err
	}
	srv := http.Server{Handler: voiceHandler(synthesize), ReadHeaderTimeout: 3 * time.Second, ReadTimeout: 5 * time.Second, WriteTimeout: 120 * time.Second, IdleTimeout: 10 * time.Second, MaxHeaderBytes: 4096}
	cancel := context.AfterFunc(ctx, func() { srv.Close() })
	defer cancel()
	fmt.Fprintln(os.Stderr, "Interva voice relay ready")
	if err = srv.Serve(ln); errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}
