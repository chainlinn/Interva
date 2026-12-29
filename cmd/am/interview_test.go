package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
)

const testInterviewID = "fedcba98-7654-4321-8123-456789abcdef"

// Exercise the real parser and RPC encoder. A nil expectation forbids any RPC.
func callInterview(t *testing.T, args []string, want map[string]any, reply string) (json.RawMessage, error) {
	t.Helper()
	args = append(append([]string{"interview"}, args...), "--host", "demo", "--json")
	o, err := parse(args)
	if err != nil || !o.json || !o.rpc || o.host != "demo" {
		t.Fatalf("parse %s: %v", args[1], err)
	}
	calls := 0
	n := node{t.Context(), func(_ context.Context, in io.Reader, argv ...string) ([]byte, error) {
		calls++
		if want == nil || calls != 1 {
			t.Fatal("unexpected interview RPC")
		}
		if !slices.Equal(argv, []string{"docker", "--host", "unix:///var/run/docker.sock", "exec", "-i", "owned", "interva-ctl"}) {
			t.Fatal("unexpected argv for interview RPC")
		}
		expected, err := json.Marshal(want)
		if err != nil {
			t.Fatal(err)
		}
		if got, err := io.ReadAll(in); err != nil || !bytes.Equal(got, expected) {
			t.Fatalf("unexpected stdin payload for %s", o.command)
		}
		return []byte(reply), nil
	}}
	raw, err := n.agentCommand(o, "owned")
	if want != nil && calls != 1 {
		t.Fatalf("missing RPC for %s: %v", o.command, err)
	}
	if want == nil && (err == nil || len(raw) != 0 || !errorCode.MatchString(err.Error()) || strings.Contains(err.Error(), "private")) {
		t.Fatal("expected a safe local input error")
	}
	return raw, err
}

func TestInterviewFlags(t *testing.T) {
	id := testInterviewID
	for _, args := range [][]string{
		{}, {"unknown"}, {"submit"}, {"submit", "one", "two"}, {"submit", "one", "--request-id="},
		{"list", id}, {"status"}, {"status", id, id}, {"cancel", "not-an-id"},
		{"report", id, "--format", "pdf"}, {"report", id, "--format", "md", "--output", "-"},
		{"control", id}, {"control", id, "--action", "quit"}, {"control", id, "--action", "hint"},
		{"control", id, "--action", "hint", "--hint", "  "}, {"control", id, "--action", "pause", "--hint", "x"},
		{"control", id, "--action", "pause", "--action", "resume"}, {"config", "--input", "-"},
		{"configure"}, {"configure", `{"mail":{}}`}, {"configure", "--config", `{"mail":{}}`},
	} {
		if _, err := parse(append([]string{"interview"}, args...)); err == nil || !errorCode.MatchString(err.Error()) {
			t.Fatalf("expected safe argument error for %q", args)
		}
	}
	if o, err := parse([]string{"interview", "status", "--json", "--host", "demo", id}); err != nil || o.value != id {
		t.Fatal("failed to parse trailing ID", err)
	}
}

func TestInterviewRPC(t *testing.T) {
	id := testInterviewID
	check := func(args []string, want map[string]any) {
		t.Helper()
		want["op"] = "interview " + args[0]
		raw, err := callInterview(t, args, want, `{"ok":true,"data":{"content":"文本"}}`)
		if err != nil || string(raw) != `{"content":"文本"}` {
			t.Fatalf("unexpected %s result: %v", args[0], err)
		}
	}
	for _, cmd := range []string{"list", "config"} {
		check([]string{cmd}, map[string]any{})
	}
	for _, cmd := range []string{"status", "cancel"} {
		check([]string{cmd, id}, map[string]any{"id": id})
	}
	check([]string{"report", id}, map[string]any{"op": "interview report", "id": id, "format": "md"})
	check([]string{"report", id, "--format", "md"}, map[string]any{"id": id, "format": "md"})
	for _, action := range []string{"pause", "resume", "skip", "finish", "takeover"} {
		check([]string{"control", id, "--action", action}, map[string]any{"id": id, "action": action})
	}
	hint := "请追问 '$(text)'\n第二行"
	check([]string{"control", id, "--action", "hint", "--hint", hint}, map[string]any{"id": id, "action": "hint", "hint": hint})
}

func writeInterviewInput(t *testing.T, dir, name, data string) string {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, []byte(data), 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestInterviewSubmit(t *testing.T) {
	background := "# 背景\n'$(text)'\n"
	pdf := "%PDF-1.7\n\x00\xff" + strings.Repeat("a", 80<<10)
	for _, tc := range []struct{ bg, pdf, questions, data, key string }{
		{"背景.md", "简历.pdf", "题单.json", `{"items":[{"request_id":"inner","questionnaire":{"schema_version":1}}]}`, "outer"},
		{"background.md", "resume.pdf", "questions.json", `{"candidate_name":"示例","questionnaire":{"questions":[]}}`, ""},
		{"背景.md", "resume.pdf", "题单.json", `{"schema_version":1,"title":"测试","questions":[]}`, ""},
	} {
		dir := t.TempDir()
		writeInterviewInput(t, dir, tc.bg, background)
		writeInterviewInput(t, dir, tc.pdf, pdf)
		writeInterviewInput(t, dir, tc.questions, tc.data)
		args := []string{"submit", dir}
		want := map[string]any{"op": "interview submit", "background": background, "questions": json.RawMessage(tc.data), "resume": base64.StdEncoding.EncodeToString([]byte(pdf))}
		if tc.key != "" {
			args = append(args, "--request-id", tc.key)
			want["request_id"] = tc.key
		}
		raw, err := callInterview(t, args, want, `{"ok":true,"data":{"accepted":true}}`)
		if err != nil || string(raw) != `{"accepted":true}` {
			t.Fatal("submit failed", err)
		}
	}
}

func interviewTestDir(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	writeInterviewInput(t, dir, "background.md", "private")
	writeInterviewInput(t, dir, "resume.pdf", "%PDF-1.7\n")
	writeInterviewInput(t, dir, "questions.json", `{"items":[]}`)
	return dir
}

func TestInterviewSizeLimits(t *testing.T) {
	for _, tc := range []struct {
		name, prefix string
		limit        int
	}{
		{"background.md", "文", 64 << 10},
		{"resume.pdf", "%PDF-1.7\n", 10 << 20},
		{"questions.json", `{"items":[]}`, 512 << 10},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := interviewTestDir(t)
			data := tc.prefix + strings.Repeat(" ", tc.limit+1-len(tc.prefix))
			writeInterviewInput(t, dir, tc.name, data[:tc.limit])
			if _, err := interviewBundle(dir); err != nil {
				t.Fatal("rejected file at size limit", err)
			}
			writeInterviewInput(t, dir, tc.name, data)
			callInterview(t, []string{"submit", dir}, nil, "")
		})
	}
}

func TestInterviewRejectsUnsafeInputs(t *testing.T) {
	for _, tc := range []struct{ name, data string }{
		{"背景.md", "duplicate"}, {"简历.pdf", "%PDF-1.7"}, {"题单.json", `{}`},
		{"background.md", "\xff"}, {"background.md", "\x00x"}, {"background.md", "\uFEFFprivate"},
		{"questions.json", "{\"a\":\"\xff\"}"}, {"questions.json", `{"private":`},
		{"questions.json", `{} {}`}, {"questions.json", `null`}, {"questions.json", `"private"`}, {"resume.pdf", ""},
		{"questions.json", `{"items":[{"candidate_email":"a","candidate_\u0065mail":"b"}]}`},
	} {
		dir := interviewTestDir(t)
		writeInterviewInput(t, dir, tc.name, tc.data)
		callInterview(t, []string{"submit", dir}, nil, "")
	}
	dir := interviewTestDir(t)
	link := filepath.Join(t.TempDir(), "private")
	if err := os.Symlink(dir, link); err != nil {
		t.Fatal(err)
	}
	callInterview(t, []string{"submit", link + "/"}, nil, "")
	path := filepath.Join(dir, "questions.json")
	if err := os.Rename(path, path+".private"); err != nil {
		t.Fatal(err)
	}
	callInterview(t, []string{"submit", dir}, nil, "")
	if err := os.Symlink("questions.json.private", path); err != nil {
		t.Fatal(err)
	}
	callInterview(t, []string{"submit", dir}, nil, "")
	callInterview(t, []string{"configure", "--input", path}, nil, "")
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Mkfifo(path, 0600); err != nil {
		t.Fatal(err)
	}
	callInterview(t, []string{"submit", dir}, nil, "")
	callInterview(t, []string{"configure", "--input", os.DevNull}, nil, "")
}

func TestInterviewConfigure(t *testing.T) {
	config := `{"mail":{"password":"private '$()'"},"weekdays":[1,2]}`
	path := writeInterviewInput(t, t.TempDir(), "private.json", config)
	stdin, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	old := os.Stdin
	os.Stdin = stdin
	defer func() { os.Stdin = old; stdin.Close() }()
	for _, input := range []string{path, "-"} {
		want := map[string]any{"op": "interview configure", "config": json.RawMessage(config)}
		raw, err := callInterview(t, []string{"configure", "--input", input}, want, `{"ok":false,"error":"private '$()'"}`)
		if len(raw) != 0 || err == nil || err.Error() != "agent_error" {
			t.Fatal("configuration error was not sanitized")
		}
	}
	callInterview(t, []string{"configure", "--input", path + "/"}, nil, "")
	for _, invalid := range []string{"", "[]", `null`, `{} {}`, `{"mail":{},"mail":{}}`, "\xff", "{}" + strings.Repeat(" ", 64<<10)} {
		path := writeInterviewInput(t, t.TempDir(), "private.json", invalid)
		callInterview(t, []string{"configure", "--input", path}, nil, "")
	}
}

func TestInterviewPrivateReport(t *testing.T) {
	path := filepath.Join(t.TempDir(), "private.json")
	args := []string{"report", testInterviewID, "--format", "json", "--output", path}
	want := map[string]any{"op": "interview report", "id": testInterviewID, "format": "json"}
	if _, err := callInterview(t, args, want, `{"ok":true,"data":{}}`); err == nil {
		t.Fatal("accepted missing report content")
	}
	content := "{\"报告\":\"private\"}\n"
	raw, err := callInterview(t, args, want, `{"ok":true,"data":{"content":"{\"报告\":\"private\"}\n"}}`)
	var saved struct {
		Saved bool
		Bytes int
	}
	if err != nil || json.Unmarshal(raw, &saved) != nil || !saved.Saved || saved.Bytes != len(content) || bytes.Contains(raw, []byte("private")) {
		t.Fatal("invalid report receipt", err)
	}
	if _, err := callInterview(t, args, want, `{"ok":true,"data":{"content":"overwrite"}}`); err == nil {
		t.Fatal("overwrote an existing report")
	}
	if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0600 {
		t.Fatal("report permissions", err)
	}
	if got, err := os.ReadFile(path); err != nil || string(got) != content {
		t.Fatal("report content mismatch", err)
	}
}
