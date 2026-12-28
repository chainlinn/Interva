package main

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

//go:embed init.sh
var initScript string

type runner func(context.Context, io.Reader, ...string) ([]byte, error)

type node struct {
	ctx  context.Context
	call runner
}

// OpenSSH joins its trailing arguments into one remote shell command.
func quoteArgs(args []string) string {
	quoted := make([]string, len(args))
	for i, s := range args {
		quoted[i] = "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
	}
	return strings.Join(quoted, " ")
}

var (
	errMissing = errors.New("resource_missing")
	errDocker  = errors.New("docker_cli_missing")
	errSSH     = errors.New("ssh_unreachable")
)

func missingResource(msg string) bool {
	msg = strings.ToLower(msg)
	for _, kind := range []string{"container", "image", "volume", "object"} {
		if strings.Contains(msg, "no such "+kind) {
			return true
		}
	}
	return false
}

func targetCommand(ctx context.Context, host string, args ...string) *exec.Cmd {
	var cmd *exec.Cmd
	if host == "" {
		cmd = exec.CommandContext(ctx, args[0], args[1:]...)
	} else {
		cmd = exec.CommandContext(ctx, "ssh", "-T", "-oBatchMode=yes", "-oConnectTimeout=6", "-oForwardAgent=no", "-oClearAllForwardings=yes", "-oForwardX11=no", "-oStrictHostKeyChecking=yes", "--", host, quoteArgs(args))
	}
	return cmd
}

func transport(host string) runner {
	return func(ctx context.Context, input io.Reader, args ...string) ([]byte, error) {
		cmd := targetCommand(ctx, host, args...)
		cmd.Stdin = input
		cmd.WaitDelay = time.Second
		var diag bytes.Buffer
		cmd.Stderr = &diag
		// A single engine per target. Ignore context overrides inherited from the caller.
		cmd.Env = append(os.Environ(), "LC_ALL=C", "DOCKER_CONTEXT=", "DOCKER_HOST=")
		out, err := cmd.Output()
		if err == nil {
			return out, nil
		}
		var status *exec.ExitError
		if host != "" && (errors.Is(err, exec.ErrNotFound) || errors.As(err, &status) && status.ExitCode() == 255) {
			return nil, errSSH
		}
		if args[0] == "docker" && (errors.Is(err, exec.ErrNotFound) || errors.As(err, &status) && status.ExitCode() == 127) {
			return nil, errDocker
		}
		// Only explicit not-found replies count as absence. Never interpret a daemon failure as permission to create.
		if args[0] == "docker" && missingResource(diag.String()) {
			return nil, errMissing
		}
		return out, err
	}
}

func (n node) docker(args ...string) ([]byte, error) {
	return n.call(n.ctx, nil, append([]string{"docker", "--host", "unix:///var/run/docker.sock"}, args...)...)
}

type hostInfo struct {
	Name string `json:"name"`
	OS   string `json:"os"`
	Arch string `json:"arch"`
	*ResourceInfo
}

type ResourceInfo struct {
	DiskMiB     int64 `json:"disk_free_mib"`
	ShmMiB      int64 `json:"shm_free_mib"`
	RegistryTCP bool  `json:"ghcr_tcp_reachable"`
}

const identify = `set -eu
uname -n
uname -s
uname -m`

const resources = `
for path in / /dev/shm; do
    df -Pk "$path" | awk 'END {print int($4/1024)}'
done
if timeout 4 bash -c 'exec 3<>/dev/tcp/ghcr.io/443' 2>/dev/null; then echo true; else echo false; fi`

func (n node) hostInfo(detail bool) (*hostInfo, error) {
	script := identify
	if detail {
		script += resources
	}
	out, err := n.call(n.ctx, nil, "sh", "-c", script)
	if errors.Is(err, errSSH) {
		return nil, errSSH
	}
	fields := strings.Split(strings.TrimSpace(string(out)), "\n")
	if err != nil || len(fields) < 3 || (detail && len(fields) != 6) {
		return nil, errors.New("host_probe_failed")
	}
	h := &hostInfo{Name: fields[0], OS: fields[1], Arch: fields[2]}
	if detail {
		h.ResourceInfo = &ResourceInfo{}
		var e1, e2 error
		h.DiskMiB, e1 = strconv.ParseInt(fields[3], 10, 64)
		h.ShmMiB, e2 = strconv.ParseInt(fields[4], 10, 64)
		h.RegistryTCP = fields[5] == "true"
		if e1 != nil || e2 != nil {
			return nil, errors.New("host_probe_failed")
		}
	}
	return h, nil
}

func (n node) init() (string, error) {
	out, err := n.call(n.ctx, strings.NewReader(initScript), "sh", "-s")
	value := strings.TrimSpace(string(out))
	if err != nil {
		if value == "root_required" || value == "unsupported_host" {
			return "", errors.New(value)
		}
		return "", errors.New("host_init_failed")
	}
	return value, nil
}

type engine struct {
	OS      string `json:"os"`
	Arch    string `json:"arch"`
	Version string `json:"version"`
}

func (n node) engine() (*engine, error) {
	out, err := n.docker("version", "--format", "{{json .Server}}")
	if errors.Is(err, errDocker) || errors.Is(err, errSSH) {
		return nil, err
	}
	var server engine
	if err != nil || json.Unmarshal(out, &server) != nil || server.Version == "" {
		return nil, fmt.Errorf("docker_unreachable")
	}
	if server.OS != "linux" || server.Arch != "amd64" {
		return &server, fmt.Errorf("unsupported_docker_platform")
	}
	return &server, nil
}
