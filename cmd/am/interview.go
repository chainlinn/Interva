package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"unicode/utf8"
)

type interviewFlags struct {
	format, action, hint string
}

func (o *options) defineInterviewFlags(fs *flag.FlagSet) bool {
	// Distinguish omitted flags from explicitly empty or repeated values.
	register := func(name string, dst *string) {
		fs.Func(name, "", func(value string) error {
			if *dst != "" || strings.TrimSpace(value) == "" || !utf8.ValidString(value) {
				return errors.New("invalid_arguments")
			}
			*dst = value
			return nil
		})
	}
	switch o.command {
	case "interview submit":
		o.positional = true
		register("request-id", &o.requestID)
	case "interview status", "interview cancel":
		o.positional = true
	case "interview report":
		o.positional = true
		register("format", &o.format)
		register("output", &o.output)
	case "interview control":
		o.positional = true
		register("action", &o.action)
		register("hint", &o.hint)
	case "interview configure":
		register("input", &o.input)
	case "interview list", "interview config":
	default:
		return false
	}
	o.rpc = true
	return true
}

var interviewID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

func (o *options) validateInterviewFlags() error {
	if o.positional && o.command != "interview submit" && !interviewID.MatchString(o.value) {
		return errors.New("invalid_interview_id")
	}
	switch o.command {
	case "interview report":
		if o.format == "" {
			o.format = "md"
		}
		if o.format != "md" && o.format != "json" {
			return errors.New("invalid_report_format")
		}
		if o.output == "-" {
			return errors.New("output_file_required")
		}
	case "interview control":
		switch o.action {
		case "pause", "resume", "skip", "hint", "finish", "takeover":
		default:
			return errors.New("invalid_interview_action")
		}
		if (o.action == "hint") != (o.hint != "") {
			return errors.New("invalid_interview_hint")
		}
	case "interview configure":
		if o.input == "" {
			return errors.New("input_required")
		}
	}
	return nil
}

var errInterviewInput = errors.New("invalid_interview_input")

// Pin the directory for the entire import, including the alias checks.
func openInterviewDir(dir string) (*os.Root, error) {
	info, err := os.Lstat(filepath.Clean(dir))
	if err != nil || !info.IsDir() {
		return nil, errInterviewInput
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, errInterviewInput
	}
	if opened, err := root.Stat("."); err != nil || !os.SameFile(info, opened) {
		root.Close()
		return nil, errInterviewInput
	}
	return root, nil
}

func readInterviewInput(r io.Reader, limit int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil || len(data) == 0 || int64(len(data)) > limit {
		return nil, errInterviewInput
	}
	return data, nil
}

func readInterviewFile(root *os.Root, limit int64, aliases ...string) ([]byte, error) {
	var name string
	var info os.FileInfo
	for _, alias := range aliases {
		fi, err := root.Lstat(alias)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil || !fi.Mode().IsRegular() || fi.Size() <= 0 || fi.Size() > limit {
			return nil, errInterviewInput
		}
		if info != nil {
			return nil, errors.New("ambiguous_interview_input")
		}
		name, info = alias, fi
	}
	if info == nil {
		return nil, errors.New("missing_interview_input")
	}
	// A replacement FIFO must not block open between Lstat and Stat.
	f, err := root.OpenFile(name, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, errInterviewInput
	}
	defer f.Close()
	if opened, err := f.Stat(); err != nil || !os.SameFile(info, opened) || !opened.Mode().IsRegular() {
		return nil, errInterviewInput
	}
	return readInterviewInput(f, limit)
}

// JSON.parse silently keeps the last duplicate (including a candidate address).
// Check keys in each object without rewriting numbers or question wrappers.
func uniqueInterviewKeys(dec *json.Decoder) bool {
	token, err := dec.Token()
	if err != nil {
		return false
	}
	if token != json.Delim('{') && token != json.Delim('[') {
		return true
	}
	seen := make(map[string]bool)
	for dec.More() {
		if token == json.Delim('{') {
			key, err := dec.Token()
			name, ok := key.(string)
			if err != nil || !ok || seen[name] {
				return false
			}
			seen[name] = true
		}
		if !uniqueInterviewKeys(dec) {
			return false
		}
	}
	_, err = dec.Token()
	return err == nil
}

func interviewObject(data []byte) (json.RawMessage, error) {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	if !utf8.Valid(data) || !json.Valid(data) || bytes.TrimSpace(data)[0] != '{' || !uniqueInterviewKeys(dec) {
		return nil, errors.New("invalid_interview_json")
	}
	return json.RawMessage(data), nil
}

func interviewBundle(dir string) (map[string]any, error) {
	root, err := openInterviewDir(dir)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	background, err := readInterviewFile(root, 64<<10, "背景.md", "background.md")
	if err != nil {
		return nil, err
	}
	if !utf8.Valid(background) || bytes.ContainsRune(background, 0) || bytes.HasPrefix(background, []byte("\uFEFF")) || len(bytes.TrimSpace(background)) == 0 {
		return nil, errors.New("invalid_interview_background")
	}
	data, err := readInterviewFile(root, 512<<10, "题单.json", "questions.json")
	if err != nil {
		return nil, err
	}
	questions, err := interviewObject(data)
	if err != nil {
		return nil, err
	}
	resume, err := readInterviewFile(root, 10<<20, "简历.pdf", "resume.pdf")
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"background": string(background),
		"resume":     base64.StdEncoding.EncodeToString(resume),
		"questions":  questions,
	}, nil
}

func interviewConfig(input string) (json.RawMessage, error) {
	var data []byte
	var err error
	if input == "-" {
		data, err = readInterviewInput(os.Stdin, 64<<10)
	} else {
		dir, name := filepath.Split(input)
		if dir == "" {
			dir = "."
		}
		root, openErr := openInterviewDir(dir)
		if openErr != nil {
			return nil, openErr
		}
		defer root.Close()
		data, err = readInterviewFile(root, 64<<10, name)
	}
	if err != nil {
		return nil, err
	}
	return interviewObject(data)
}

func (n node) interviewCommand(o options, id string) (json.RawMessage, error) {
	req := make(map[string]any)
	switch o.command {
	case "interview submit":
		bundle, err := interviewBundle(o.value)
		if err != nil {
			return nil, err
		}
		req = bundle
		if o.requestID != "" {
			req["request_id"] = o.requestID
		}
	case "interview configure":
		config, err := interviewConfig(o.input)
		if err != nil {
			return nil, err
		}
		req["config"] = config
	case "interview status", "interview cancel":
		req["id"] = o.value
	case "interview report":
		req["id"], req["format"] = o.value, o.format
	case "interview control":
		req["id"], req["action"] = o.value, o.action
		if o.hint != "" {
			req["hint"] = o.hint
		}
	case "interview list", "interview config":
	default:
		return nil, errors.New("unknown_command")
	}
	req["op"] = o.command
	raw, err := n.rpc(id, req)
	if err != nil || o.command != "interview report" || o.output == "" {
		return raw, err
	}
	var report struct {
		Content string `json:"content"`
	}
	if json.Unmarshal(raw, &report) != nil || report.Content == "" {
		return nil, errors.New("invalid_interview_report")
	}
	if err := savePrivate(o.output, []byte(report.Content)); err != nil {
		return nil, err
	}
	return json.Marshal(map[string]any{"saved": true, "bytes": len(report.Content)})
}
