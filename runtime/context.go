// Package runtime bundles build recipes. No local profiles or vendor binaries.
package runtime

import (
	"archive/tar"
	"bytes"
	"embed"
)

//go:embed Dockerfile entrypoint.sh meeting/Dockerfile meeting/start.sh meeting/observe.py
//go:embed agent/Dockerfile agent/package.json agent/package-lock.json agent/AGENTS.md agent/ctl.sh agent/capture.py agent/agent.mjs agent/ctl.mjs agent/server.mjs agent/queue.mjs agent/tools.mjs
var files embed.FS

func Context() ([]byte, error) {
	return archive("", "Dockerfile", "entrypoint.sh")
}

func MeetingContext() ([]byte, error) {
	return archive("meeting/", "Dockerfile", "start.sh", "observe.py")
}

func AgentContext() ([]byte, error) {
	return archive("agent/", "Dockerfile", "package.json", "package-lock.json", "AGENTS.md", "server.mjs", "ctl.mjs", "ctl.sh", "agent.mjs", "tools.mjs", "queue.mjs", "capture.py")
}

func archive(prefix string, names ...string) ([]byte, error) {
	var data bytes.Buffer
	w := tar.NewWriter(&data)
	for _, name := range names {
		body, err := files.ReadFile(prefix + name)
		if err != nil {
			return nil, err
		}
		if err := w.WriteHeader(&tar.Header{Name: name, Mode: 0644, Size: int64(len(body))}); err != nil {
			return nil, err
		}
		if _, err := w.Write(body); err != nil {
			return nil, err
		}
	}
	if err := w.Close(); err != nil {
		return nil, err
	}
	return data.Bytes(), nil
}
