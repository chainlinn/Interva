// Package runtime bundles the public display runtime for source builds of am.
package runtime

import (
	"archive/tar"
	"bytes"
	"embed"
	"io"
)

//go:embed Dockerfile entrypoint.sh
var files embed.FS

// Context supplies only the image recipe and its entrypoint to docker build -.
func Context() (io.Reader, error) {
	var data bytes.Buffer
	w := tar.NewWriter(&data)
	for _, name := range []string{"Dockerfile", "entrypoint.sh"} {
		body, err := files.ReadFile(name)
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
	return &data, w.Close()
}
