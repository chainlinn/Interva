package main

import (
	"encoding/json"
	"errors"
	"flag"
	"io"
	"os"
	"strings"
)

type voiceFlags struct {
	values    map[string]any
	reference string
}

func (v *voiceFlags) register(fs *flag.FlagSet) {
	v.values = make(map[string]any)
	fs.String("mode", "", "")
	fs.String("style", "", "")
	fs.StringVar(&v.reference, "reference", "", "")
	fs.Bool("remove-reference", false, "")
	fs.Bool("barge-in", true, "")
	for _, name := range []string{"steps", "listen-timeout", "max-speech"} {
		fs.Int(name, 0, "")
	}
	for _, name := range []string{"cfg", "min-speech", "min-silence"} {
		fs.Float64(name, 0, "")
	}
}

func (v *voiceFlags) collect(f *flag.Flag) {
	switch f.Name {
	case "output", "host", "json", "reference":
		return
	}
	v.values[strings.ReplaceAll(f.Name, "-", "_")] = f.Value.(flag.Getter).Get()
}

func (n node) voiceSettingsCommand(o options, id string) (json.RawMessage, error) {
	if o.command == "audio config" {
		data, _, err := n.voiceConfig(id, "get", []byte("{}"))
		return data, err
	}
	v := o.voiceDraft
	if v.reference != "" {
		file, err := os.Open(v.reference)
		if err != nil {
			return nil, errors.New("cannot_read_wav")
		}
		defer file.Close()
		info, err := file.Stat()
		if err != nil || !info.Mode().IsRegular() || info.Size() > 8<<20 {
			return nil, errors.New("invalid_reference")
		}
		sample, err := io.ReadAll(io.LimitReader(file, (8<<20)+1))
		if err != nil || len(sample) > 8<<20 {
			return nil, errors.New("invalid_reference")
		}
		v.values["reference"] = sample
	}
	action := "set"
	if o.command == "audio preview" {
		action = "preview"
		v.values["text"] = o.value
	}
	raw, err := json.Marshal(v.values)
	if err != nil || len(raw) > settingsLimit || len(v.values) == 0 {
		return nil, errors.New("invalid_voice_settings")
	}
	data, clip, err := n.voiceConfig(id, action, raw)
	if err != nil || action != "preview" {
		return data, err
	}
	if len(clip) == 0 {
		return nil, errors.New("invalid_audio")
	}
	if err = savePrivate(o.output, clip); err != nil {
		return nil, err
	}
	return json.Marshal(map[string]any{"saved": true, "played": false, "bytes": len(clip)})
}
