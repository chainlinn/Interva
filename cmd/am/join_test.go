package main

import (
	"context"
	"encoding/json"
	"io"
	"strings"
	"testing"
)

func TestJoinFlags(t *testing.T) {
	for _, code := range []string{"123456789", "123-456-789", "123 456 789", "0123456789", "01234567890"} {
		o, err := parse([]string{"join", code, "--request-id", "one", "--after", "30s", "--json"})
		if err != nil || !o.rpc || o.command != "join" || !meetingCode.MatchString(o.value) || o.audio {
			t.Fatalf("%s: %+v %v", code, o, err)
		}
	}
	for _, args := range [][]string{{"join"}, {"join", "123"}, {"join", "123456789000"}, {"join", "wemeet://page/inmeeting?meeting_code=123456789"}, {"join", "123456789&x=1"}, {"join", "１２３４５６７８９"}, {"join", "123456789", "--speak"}, {"join", "123456789", "--after", "-1s"}, {"join", "123456789", "--at", "bad"}, {"meeting", "create"}, {"mic", "on"}} {
		if _, err := parse(args); err == nil {
			t.Fatalf("accepted %q", args)
		}
	}
	for _, args := range [][]string{{"meeting", "status"}, {"mic", "mute"}, {"mic", "unmute"}} {
		if o, err := parse(args); err != nil || !o.rpc {
			t.Fatal(args, err)
		}
	}
}

func TestTalkFlags(t *testing.T) {
	o, err := parse([]string{"join", "123456789", "--voice"})
	if err != nil || !o.audio || !o.rpc {
		t.Fatal(o, err)
	}
	for _, op := range []string{"start", "stop", "status"} {
		o, err = parse([]string{"talk", op})
		if err != nil || !o.rpc || !isVoiceCommand(o.command) {
			t.Fatal(o, err)
		}
	}
}

func TestJoinRPC(t *testing.T) {
	o, err := parse([]string{"join", "123-456-789", "--after", "60s", "--request-id", "once"})
	if err != nil {
		t.Fatal(err)
	}
	n := node{context.Background(), func(_ context.Context, in io.Reader, args ...string) ([]byte, error) {
		if strings.Contains(strings.Join(args, " "), "123456789") {
			t.Fatal("meeting code in Docker command")
		}
		var body map[string]any
		if err := json.NewDecoder(in).Decode(&body); err != nil {
			t.Fatal(err)
		}
		if body["op"] != "join" || body["code"] != "123456789" || body["request_id"] != "once" || body["after"] != float64(60) || body["text"] != nil {
			t.Fatal(body)
		}
		return []byte(`{"ok":true,"data":{"task_id":"one"}}`), nil
	}}
	if _, err = n.agentCommand(o, "test"); err != nil {
		t.Fatal(err)
	}
}
