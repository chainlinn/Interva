package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"time"
)

type agentOptions struct {
	voiceDraft                                       voiceFlags
	voice, audio                                     bool
	style, input                                     string
	listenTimeout                                    time.Duration
	timeoutSet                                       bool
	rpc, agent, positional, keyStdin, noKey          bool
	value, url, model, file, at, requestID, required string
	delay                                            time.Duration
}

func isVoiceCommand(cmd string) bool {
	switch cmd {
	case "speak", "listen", "interrupt", "transcribe", "audio status", "audio test", "audio config", "audio set", "audio preview", "join", "mic mute", "mic unmute", "talk start", "talk status", "talk stop":
		return true
	}
	return false
}

func (o *options) defineAgentFlags(fs *flag.FlagSet) bool {
	o.rpc = true
	if o.command == "ask" || o.command == "task submit" || o.command == "join" {
		fs.BoolVar(&o.audio, "voice", false, "")
	}
	switch o.command {
	case "audio config":
	case "audio set", "audio preview":
		o.voiceDraft.register(fs)
		if o.command == "audio preview" {
			o.positional = true
			fs.StringVar(&o.output, "output", "", "")
		}
	case "speak":
		o.positional = true
		fs.StringVar(&o.style, "style", "", "")
	case "listen":
		fs.DurationVar(&o.listenTimeout, "timeout", 0, "")
	case "interrupt", "audio status", "audio test", "meeting status", "mic mute", "mic unmute", "talk start", "talk status", "talk stop":
	case "transcribe":
		fs.StringVar(&o.input, "input", "", "")
	case "task submit", "task check", "join":
		o.positional = o.command == "join"
		fs.StringVar(&o.requestID, "request-id", "", "")
		fs.StringVar(&o.at, "at", "", "")
		fs.DurationVar(&o.delay, "after", 0, "")
		if o.command == "task submit" {
			o.positional = true
			fs.StringVar(&o.required, "require", "", "")
		}
	case "ask", "task get", "task cancel", "task resume", "task logs", "tmeet get":
		o.positional = true
	case "task file":
		o.positional = true
		fs.StringVar(&o.file, "file", "", "")
		fs.StringVar(&o.output, "output", "", "")
	case "model set":
		fs.StringVar(&o.url, "base-url", "", "")
		fs.StringVar(&o.model, "model", "", "")
		fs.BoolVar(&o.keyStdin, "key-stdin", false, "")
		fs.BoolVar(&o.noKey, "no-key", false, "")
	case "task list", "tools", "logs", "model test", "model clear", "model status", "tmeet status", "tmeet login", "tmeet list":
	default:
		return false
	}
	return true
}

var meetingCode = regexp.MustCompile(`^[0-9]{9,11}$`)
var groupedCode = regexp.MustCompile(`^[0-9]{3}([- ][0-9]{3}){2}$`)

func (o *options) validateAgentFlags() error {
	if o.command == "audio preview" && (o.output == "" || o.output == "-") {
		return errors.New("output_file_required")
	}
	if o.command == "join" {
		if groupedCode.MatchString(o.value) {
			o.value = strings.NewReplacer("-", "", " ", "").Replace(o.value)
		}
		if !meetingCode.MatchString(o.value) {
			return errors.New("invalid_meeting_code")
		}
	}
	if o.command == "listen" && o.timeoutSet && (o.listenTimeout < time.Second || o.listenTimeout > 60*time.Second || o.listenTimeout%time.Second != 0) {
		return errors.New("invalid_timeout")
	}
	if o.command == "transcribe" && o.input == "" {
		return errors.New("input_required")
	}
	if o.positional && strings.TrimSpace(o.value) == "" {
		return errors.New("missing_argument")
	}
	if o.command == "model set" && (o.url == "" || o.model == "" || o.noKey && o.keyStdin) {
		return errors.New("invalid_model_arguments")
	}
	if o.command == "task file" && (o.file == "" || o.output == "" || o.output == "-") {
		return errors.New("file_and_output_required")
	}
	if o.command == "tmeet login" && o.json {
		return errors.New("interactive_tty_required")
	}
	if o.delay < 0 || o.delay%time.Second != 0 || o.delay > 365*24*time.Hour {
		return errors.New("invalid_delay")
	}
	if o.at != "" {
		when, err := time.Parse(time.RFC3339, o.at)
		if err != nil || o.delay != 0 {
			return errors.New("invalid_time")
		}
		o.at = when.UTC().Format(time.RFC3339Nano)
	}
	return nil
}

type voiceStatus struct {
	STT        string `json:"stt"`
	VAD        string `json:"vad"`
	Microphone string `json:"microphone"`
	Speaker    string `json:"speaker"`
	Output     string `json:"output"`
	Listening  bool   `json:"listening"`
	Detected   bool   `json:"speech_detected"`
	Pending    bool   `json:"pending_speech"`
	Relay      bool   `json:"tts_relay"`
}

// Only numeric timing metadata is exported to the dashboard, never the response text.
type turnTiming struct {
	VADTailMS      int  `json:"vad_tail_ms"`
	DecodeMS       int  `json:"decode_ms"`
	FirstTokenMS   int  `json:"first_token_ms,omitempty"`
	FirstPhraseMS  int  `json:"first_phrase_ms,omitempty"`
	ModelMS        int  `json:"model_ms,omitempty"`
	FirstTTSMS     int  `json:"first_tts_ms,omitempty"`
	FirstComputeMS int  `json:"first_compute_ms,omitempty"`
	FirstPCMMS     int  `json:"first_pcm_ms,omitempty"`
	Parts          int  `json:"parts"`
	TTSMS          int  `json:"tts_ms"`
	AudioMS        int  `json:"audio_ms"`
	ElapsedMS      int  `json:"elapsed_ms"`
	Steps          int  `json:"steps,omitempty"`
	Interrupted    bool `json:"interrupted"`
}
type dialogStatus struct {
	Timing  *turnTiming `json:"timing,omitempty"`
	Enabled bool        `json:"enabled"`
	Phase   string      `json:"phase"`
	Reason  string      `json:"reason"`
	Turns   int         `json:"turns"`
}
type agentStatus struct {
	Dialog     *dialogStatus `json:"dialog,omitempty"`
	Voice      *voiceStatus  `json:"voice,omitempty"`
	State      string        `json:"state"`
	Model      string        `json:"model"`
	ModelState string        `json:"model_state"`
	Tmeet      string        `json:"tmeet"`
	Current    string        `json:"current_task"`
	Tasks      []taskSummary `json:"tasks"`
	Events     []activity    `json:"events"`
}
type taskSummary struct {
	ID       string `json:"id"`
	State    string `json:"state"`
	Created  string `json:"created_at"`
	RunAt    string `json:"run_at"`
	Finished string `json:"finished_at"`
	Reason   string `json:"reason"`
}
type activity struct {
	At     string `json:"at"`
	TaskID string `json:"task_id"`
	Type   string `json:"type"`
	Tool   string `json:"tool"`
}

var errorCode = regexp.MustCompile(`^[a-z][a-z0-9_]{1,63}$`)

func (n node) rpc(id string, payload map[string]any) (json.RawMessage, error) {
	data, err := json.Marshal(payload)
	limit := 65536
	if payload["op"] == "interview submit" {
		limit = 16 << 20
	}
	if err != nil || len(data) > limit {
		return nil, errors.New("invalid_request")
	}
	out, err := n.call(n.ctx, bytes.NewReader(data), "docker", "--host", "unix:///var/run/docker.sock", "exec", "-i", id, "interva-ctl")
	return rpcResult(out, err)
}

func rpcResult(out []byte, err error) (json.RawMessage, error) {
	var reply struct {
		OK    bool            `json:"ok"`
		Data  json.RawMessage `json:"data"`
		Error string          `json:"error"`
	}
	if err != nil || json.Unmarshal(out, &reply) != nil {
		return nil, errors.New("agent_unreachable")
	}
	if !reply.OK {
		if errorCode.MatchString(reply.Error) {
			return nil, errors.New(reply.Error)
		}
		return nil, errors.New("agent_error")
	}
	return reply.Data, nil
}

func (n node) agentStatus(id string) (*agentStatus, error) {
	raw, err := n.rpc(id, map[string]any{"op": "status"})
	var status agentStatus
	if err != nil || json.Unmarshal(raw, &status) != nil || status.State == "" {
		return &agentStatus{State: "offline"}, errors.New("agent_unreachable")
	}
	return &status, nil
}

func (n node) agentCommand(o options, id string) (json.RawMessage, error) {
	if strings.HasPrefix(o.command, "interview ") {
		return n.interviewCommand(o, id)
	}
	req := map[string]any{"op": o.command}
	if o.audio {
		req["audio"] = true
	}
	switch o.command {
	case "audio config", "audio set", "audio preview":
		return n.voiceSettingsCommand(o, id)
	case "speak":
		req["text"], req["style"] = o.value, o.style
	case "listen":
		if o.timeoutSet {
			req["timeout"] = int(o.listenTimeout / time.Second)
		}
	case "transcribe":
		f, err := os.Open(o.input)
		if err != nil {
			return nil, errors.New("cannot_read_wav")
		}
		defer f.Close()
		stat, err := f.Stat()
		if err != nil || !stat.Mode().IsRegular() || stat.Size() <= 44 || stat.Size() > 12000000 {
			return nil, errors.New("invalid_wav_size")
		}
		return rpcResult(n.call(n.ctx, io.LimitReader(f, 12000001), "docker", "--host", "unix:///var/run/docker.sock", "exec", "-i", id, "interva-ctl", "transcribe"))
	case "model set":
		req["base_url"], req["model"] = o.url, o.model
		if !o.noKey {
			secret, err := readKey(n.ctx, o.keyStdin)
			if err != nil {
				return nil, err
			}
			req["api_key"] = secret
		}
	case "join":
		req["code"], req["after"], req["at"], req["request_id"] = o.value, int64(o.delay/time.Second), o.at, o.requestID
	case "task submit", "task check", "ask":
		req["text"], req["after"], req["at"], req["request_id"] = o.value, int64(o.delay/time.Second), o.at, o.requestID
		if o.required != "" {
			req["require_tools"] = strings.Split(o.required, ",")
		}
	case "task file":
		req["id"], req["file"] = o.value, o.file
	case "logs":
		req["op"] = "task logs"
	case "tmeet login":
		return tmeetLogin(n.ctx, o.host, id)
	default:
		if o.value != "" {
			req["id"] = o.value
		}
	}
	raw, err := n.rpc(id, req)
	if err != nil {
		return nil, err
	}
	switch o.command {
	case "task file":
		var data struct {
			Content string `json:"content"`
		}
		if json.Unmarshal(raw, &data) != nil {
			return nil, errors.New("invalid_artifact")
		}
		content, err := base64.StdEncoding.DecodeString(data.Content)
		if err != nil {
			return nil, errors.New("invalid_artifact")
		}
		if err = savePrivate(o.output, content); err != nil {
			return nil, err
		}
		return json.Marshal(map[string]any{"saved": true, "bytes": len(content)})
	case "ask":
		var submitted struct {
			ID string `json:"task_id"`
		}
		if json.Unmarshal(raw, &submitted) != nil || submitted.ID == "" {
			return nil, errors.New("invalid_task_id")
		}
		for {
			select {
			case <-n.ctx.Done():
				return raw, n.ctx.Err()
			case <-time.After(time.Second):
			}
			answer, err := n.rpc(id, map[string]any{"op": "task get", "id": submitted.ID})
			if err != nil {
				return raw, err
			}
			var state struct{ State, Reason string }
			if json.Unmarshal(answer, &state) != nil {
				return raw, errors.New("invalid_task")
			}
			switch state.State {
			case "queued", "running":
				continue
			case "succeeded":
				return answer, nil
			}
			if errorCode.MatchString(state.Reason) {
				return answer, errors.New(state.Reason)
			}
			return answer, errors.New("task_incomplete")
		}
	}
	return raw, nil
}

// Read a key only from an explicit pipe or an echo-disabled controlling terminal.
func readKey(ctx context.Context, stdin bool) (string, error) {
	f := os.Stdin
	if !stdin {
		tty, err := os.OpenFile("/dev/tty", os.O_RDWR, 0)
		if err != nil {
			return "", errors.New("interactive_tty_required")
		}
		defer tty.Close()
		f = tty
		state := exec.Command("stty", "-g")
		state.Stdin = f
		previous, err := state.Output()
		if err != nil {
			return "", errors.New("tty_unavailable")
		}
		echo := exec.Command("stty", "-echo")
		echo.Stdin = f
		if echo.Run() != nil {
			return "", errors.New("tty_unavailable")
		}
		defer func() {
			restore := exec.Command("stty", strings.TrimSpace(string(previous)))
			restore.Stdin = f
			restore.Run()
			fmt.Fprintln(f)
		}()
		fmt.Fprint(f, "Gateway key (hidden): ")
	}
	response := make(chan string, 1)
	go func() {
		s, err := bufio.NewReader(io.LimitReader(f, 8194)).ReadString('\n')
		if err != nil && err != io.EOF {
			s = ""
		}
		response <- strings.TrimSpace(s)
	}()
	select {
	case <-ctx.Done():
		return "", ctx.Err()
	case value := <-response:
		if value == "" || len(value) > 8192 {
			return "", errors.New("invalid_key")
		}
		return value, nil
	}
}

func tmeetLogin(ctx context.Context, host, id string) (json.RawMessage, error) {
	tty, err := os.OpenFile("/dev/tty", os.O_RDWR, 0)
	if err != nil {
		return nil, errors.New("interactive_tty_required")
	}
	defer tty.Close()
	command := targetCommand(ctx, host, "docker", "--host", "unix:///var/run/docker.sock", "exec", id, "tmeet", "auth", "login", "--no-browser")
	command.Stdout, command.Stderr = tty, tty
	if err := command.Run(); err != nil {
		return nil, errors.New("tmeet_authorization_failed")
	}
	return json.RawMessage(`{"login":"completed"}`), nil
}
