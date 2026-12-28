// Command am is the operator and coding-agent entry point for Interva.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"time"
)

var version = "dev"

const usage = "Usage: am (version | doctor) [--json]"

type engine struct {
	OS      string `json:"os"`
	Arch    string `json:"arch"`
	Version string `json:"version"`
}

type result struct {
	OK      bool    `json:"ok"`
	Version string  `json:"version"`
	Docker  *engine `json:"docker,omitempty"`
	Error   string  `json:"error,omitempty"`
}

func dockerVersion(ctx context.Context) (engine, error) {
	var server engine
	cmd := exec.CommandContext(ctx, "docker", "version", "--format", "{{json .Server}}")
	cmd.WaitDelay = time.Second
	out, err := cmd.Output()
	if err != nil {
		return server, err
	}
	if err := json.Unmarshal(out, &server); err != nil || server.Version == "" {
		return server, errors.New("invalid Docker version response")
	}
	return server, nil
}

func run(args []string, stdout, stderr io.Writer, probe func(context.Context) (engine, error)) int {
	if len(args) == 0 || (len(args) == 1 && (args[0] == "--help" || args[0] == "help")) {
		fmt.Fprintln(stdout, usage)
		return 0
	}
	asJSON := len(args) == 2 && args[1] == "--json"
	if (len(args) != 1 && !asJSON) || (args[0] != "version" && args[0] != "doctor") {
		fmt.Fprintln(stderr, usage)
		return 2
	}
	info := result{OK: true, Version: version}
	if args[0] == "doctor" {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		server, err := probe(ctx)
		switch {
		case errors.Is(err, exec.ErrNotFound):
			info.Error = "docker_cli_missing"
		case err != nil:
			info.Error = "docker_unreachable"
		default:
			info.Docker = &server
			if server.OS != "linux" || server.Arch != "amd64" {
				info.Error = "unsupported_docker_platform"
			}
		}
		info.OK = info.Error == ""
	}
	if asJSON {
		if err := json.NewEncoder(stdout).Encode(info); err != nil {
			return 1
		}
	} else if !info.OK {
		fmt.Fprintln(stderr, info.Error)
	} else if info.Docker != nil {
		fmt.Fprintf(stdout, "Docker %s (%s/%s)\n", info.Docker.Version, info.Docker.OS, info.Docker.Arch)
	} else {
		fmt.Fprintln(stdout, "am", info.Version)
	}
	if !info.OK {
		return 1
	}
	return 0
}

func main() { os.Exit(run(os.Args[1:], os.Stdout, os.Stderr, dockerVersion)) }
