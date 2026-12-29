package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"
)

const settingsLimit = 12_000_000

// Browser operations are explicitly mapped. The browser never selects a host,
// Docker command, executable, filesystem path or arbitrary runtime operation.
func webOperation(path string, input map[string]any) (map[string]any, error) {
	req := map[string]any{}
	copyKeys := func(keys ...string) {
		for _, k := range keys {
			if v, ok := input[k]; ok {
				req[k] = v
			}
		}
	}
	switch path {
	case "interview":
		action, _ := input["action"].(string)
		switch action {
		case "list", "config":
		case "status", "cancel":
			copyKeys("id")
		case "report":
			copyKeys("id", "format")
		case "configure":
			copyKeys("config")
		case "control":
			copyKeys("id", "hint")
			req["action"] = input["command"]
		default:
			return nil, errors.New("unsupported_action")
		}
		req["op"] = "interview " + action
	case "model":
		req["op"] = "model configure"
		copyKeys("base_url", "model", "key_mode", "api_key")
	case "model-test":
		req["op"] = "model test"
	case "model-clear":
		req["op"] = "model clear"
	case "agent":
		req["op"] = "agent configure"
		copyKeys("prompt", "timeout", "max_tokens")
	case "audio-test":
		req["op"] = "audio test"
	case "speak":
		req["op"] = "speak"
		copyKeys("text", "style")
	case "listen":
		req["op"] = "listen"
		copyKeys("timeout")
	case "interrupt":
		req["op"] = "interrupt"
	case "talk-start", "talk-stop", "talk-status":
		req["op"] = strings.Replace(path, "-", " ", 1)
	case "mic":
		mute, ok := input["muted"].(bool)
		if !ok {
			return nil, errors.New("invalid_mic_state")
		}
		if mute {
			req["op"] = "mic mute"
		} else {
			req["op"] = "mic unmute"
		}
	case "join":
		code, _ := input["code"].(string)
		o := options{command: "join", agentOptions: agentOptions{value: code}}
		if err := o.validateAgentFlags(); err != nil {
			return nil, err
		}
		req["op"] = "join"
		req["code"] = o.value
		copyKeys("after", "at", "request_id", "audio")
	case "task":
		switch input["kind"] {
		case "ask":
			req["op"] = "ask"
			copyKeys("text", "audio", "request_id")
		case "agent":
			req["op"] = "task submit"
			copyKeys("text", "audio", "require_tools", "after", "at", "request_id")
		case "check":
			req["op"] = "task check"
			copyKeys("after", "at", "request_id")
		default:
			return nil, errors.New("invalid_task")
		}
	default:
		return nil, errors.New("unsupported_action")
	}
	return req, nil
}

func (n node) voiceConfig(id, action string, raw []byte) (json.RawMessage, []byte, error) {
	out, err := n.call(n.ctx, bytes.NewReader(raw), "docker", "--host", "unix:///var/run/docker.sock", "exec", "-i", id, "/opt/interva/audio/venv/bin/python3", "-B", "/opt/interva/audio/preferences.py", action)
	if err == nil && action == "preview" && len(out) >= 44 && len(out) <= settingsLimit && string(out[:4]) == "RIFF" && string(out[8:12]) == "WAVE" {
		return nil, out, nil
	}
	data, err := rpcResult(out, err)
	return data, nil, err
}

func (n node) webAPI(path string, raw []byte) (json.RawMessage, []byte, error) {
	c, err := n.container()
	if err != nil {
		return nil, nil, err
	}
	if !c.HasAgent || c.State != "running" {
		return nil, nil, errors.New("agent_not_running")
	}
	switch path {
	case "settings":
		base, err := n.rpc(c.ID, map[string]any{"op": "settings"})
		if err != nil {
			return nil, nil, err
		}
		// Only public properties go to the browser, including when a remote runtime
		// happens to return fields from a newer version.
		var data struct {
			Model struct {
				Base   string `json:"base_url"`
				Model  string `json:"model"`
				HasKey bool   `json:"has_key"`
				State  string `json:"model_state"`
			} `json:"model"`
			Agent struct {
				Prompt    string `json:"prompt"`
				Timeout   int    `json:"timeout"`
				MaxTokens int    `json:"max_tokens"`
			} `json:"agent"`
			Tools        []string        `json:"tools"`
			Optional     []string        `json:"optional_voice"`
			VoiceEnabled bool            `json:"voice_enabled"`
			Voice        json.RawMessage `json:"voice"`
		}
		if json.Unmarshal(base, &data) != nil {
			return nil, nil, errors.New("invalid_settings")
		}
		data.Voice = nil
		if c.HasVoice {
			data.Voice, _, err = n.voiceConfig(c.ID, "get", []byte("{}"))
			if err != nil {
				return nil, nil, err
			}
		}
		reply, err := json.Marshal(data)
		return reply, nil, err
	case "voice", "preview":
		if !c.HasVoice {
			return nil, nil, errors.New("voice_not_enabled")
		}
		if path == "voice" {
			path = "set"
		}
		return n.voiceConfig(c.ID, path, raw)
	}
	var input map[string]any
	if json.Unmarshal(raw, &input) != nil || input == nil {
		return nil, nil, errors.New("invalid_request")
	}
	req, err := webOperation(path, input)
	if err != nil {
		return nil, nil, err
	}
	data, err := n.rpc(c.ID, req)
	return data, nil, err
}

func handleSettings(w http.ResponseWriter, r *http.Request, token string, call runner) {
	path := strings.TrimPrefix(r.URL.Path, "/api/")
	if r.Header.Get("X-Interva-Token") != token || (r.Method == "GET" && path != "settings") || (r.Method == "POST" && (path == "settings" || strings.TrimSpace(strings.Split(r.Header.Get("Content-Type"), ";")[0]) != "application/json")) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	send := func(data json.RawMessage, err error) {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		if err != nil {
			code := err.Error()
			if !errorCode.MatchString(code) {
				code = "request_failed"
			}
			w.WriteHeader(http.StatusBadRequest)
			json.NewEncoder(w).Encode(map[string]any{"ok": false, "error": code})
			return
		}
		json.NewEncoder(w).Encode(map[string]any{"ok": true, "data": data})
	}
	limit := int64(65536)
	if path == "voice" || path == "preview" {
		limit = settingsLimit
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
	if err != nil {
		send(nil, errors.New("request_too_large"))
		return
	}
	if r.Method == "POST" && !json.Valid(body) {
		send(nil, errors.New("invalid_request"))
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 270*time.Second)
	defer cancel()
	data, clip, err := (node{ctx: ctx, call: call}).webAPI(path, body)
	if err == nil && clip != nil {
		w.Header().Set("Content-Type", "audio/wav")
		w.Write(clip)
		return
	}
	send(data, err)
}
