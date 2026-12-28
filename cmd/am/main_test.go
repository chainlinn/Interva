package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"strings"
	"testing"
)

func TestDoctor(t *testing.T) {
	for _, tt := range []struct {
		name    string
		server  engine
		failure error
		want    string
	}{
		{"ready", engine{"linux", "amd64", "29"}, nil, ""},
		{"missing", engine{}, errDocker, "docker_cli_missing"},
		{"permission", engine{}, errors.New("private details"), "docker_unreachable"},
		{"wrong platform", engine{"linux", "arm64", "29"}, nil, "unsupported_docker_platform"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			run := func(ctx context.Context, in io.Reader, args ...string) ([]byte, error) {
				if args[0] == "sh" {
					return []byte("host\nLinux\nx86_64\n12345\n512\nfalse\n"), nil
				}
				if args[3] != "version" {
					t.Fatalf("doctor tried %v", args)
				}
				data, _ := json.Marshal(tt.server)
				return data, tt.failure
			}
			r, err := execute(context.Background(), options{command: "doctor"}, run)
			if tt.want == "" && err != nil || tt.want != "" && (err == nil || err.Error() != tt.want) {
				t.Fatal(err)
			}
			data, _ := json.Marshal(r.Host)
			if r.Host.DiskMiB != 12345 || r.Host.ShmMiB != 512 || !bytes.Contains(data, []byte(`"ghcr_tcp_reachable":false`)) {
				t.Fatal(string(data))
			}
		})
	}
}

func TestParse(t *testing.T) {
	for _, args := range [][]string{{"up", "--image", "registry.example:5000/a/agent:v1.0.0"}, {"up", "--image", "org/runtime@sha256:" + strings.Repeat("1", 64)}, {"doctor", "--host", "root@debian"}, {"host", "init", "--host", "vm"}, {"purge", "--confirm", "default"}} {
		if _, err := parse(args); err != nil {
			t.Fatalf("%v: %v", args, err)
		}
	}
	for _, args := range [][]string{{"purge"}, {"purge", "--confirm", "other"}, {"rm", "--host="}, {"up", "--host", "-oProxyCommand=false"}, {"up", "--image", "image;test"}, {"status", "unexpected"}, {"version", "--host", "vm"}, {"up", "--image", "name"}} {
		if _, err := parse(args); err == nil {
			t.Fatalf("accepted %v", args)
		}
	}
}

func TestVersionAndUsageNeverConnect(t *testing.T) {
	for _, tt := range []struct {
		arg  string
		code int
	}{{"version", 0}, {"unknown", 2}, {"purge", 2}} {
		var out, stderr bytes.Buffer
		code := run(context.Background(), []string{tt.arg, "--json"}, &out, &stderr)
		if code != tt.code || !json.Valid(out.Bytes()) || stderr.Len() != 0 {
			t.Fatal(code, out.String(), stderr.String())
		}
	}
}

func TestSSHArgumentBoundaries(t *testing.T) {
	arg := "test ' a\n$(false) *; x"
	out, err := exec.Command("sh", "-c", quoteArgs([]string{"printf", "%s", arg})).Output()
	if err != nil || string(out) != arg {
		t.Fatalf("%q %v", out, err)
	}
}

func TestDockerMissingResource(t *testing.T) {
	for _, s := range []string{"Error response from daemon: get interva-default-profile: no such volume", "No such object: test", "No such image: ref", "No such container: name"} {
		if !missingResource(s) {
			t.Fatal(s)
		}
	}
	if missingResource("connect: No such file or directory") {
		t.Fatal("socket failure treated as absence")
	}
}

func TestForeignResources(t *testing.T) {
	for _, command := range []string{"status", "up", "rm", "stop", "purge"} {
		n := node{context.Background(), func(ctx context.Context, in io.Reader, args ...string) ([]byte, error) {
			if args[4] != "inspect" {
				t.Fatalf("unexpected mutation %s", args)
			}
			return []byte(`{"Name":"/interva-default","Id":"other","Config":{"Labels":{}}}`), nil
		}}
		_, _, err := n.lifecycle(options{command: command, confirm: instance})
		if err == nil || err.Error() != "container_name_conflict" {
			t.Fatalf("%s: %v", command, err)
		}
	}
	for _, command := range []string{"up", "purge"} {
		n := node{context.Background(), func(ctx context.Context, in io.Reader, args ...string) ([]byte, error) {
			if args[4] != "inspect" {
				t.Fatalf("unexpected mutation %s", args)
			}
			switch args[len(args)-1] {
			case name:
				return nil, errMissing
			case name + "-profile":
				return []byte(`{"Name":"interva-default-profile","Labels":{"io.interva.managed-by":"am","io.interva.instance":"default","io.interva.role":"profile"}}`), nil
			default:
				return []byte(`{"Name":"interva-default-workspace","Labels":{}}`), nil
			}
		}}
		_, _, err := n.lifecycle(options{command: command, confirm: instance})
		if err == nil || err.Error() != "volume_name_conflict" {
			t.Fatalf("%s: %v", command, err)
		}
	}
}

func TestSSHReadOnly(t *testing.T) {
	host := os.Getenv("INTERVA_TEST_SSH_HOST")
	if host == "" {
		t.Skip("set INTERVA_TEST_SSH_HOST to an authorized test target")
	}
	for _, cmd := range []string{"doctor", "status"} {
		var out bytes.Buffer
		if run(context.Background(), []string{cmd, "--host", host, "--json"}, &out, io.Discard) != 0 {
			t.Fatal(out.String())
		}
		var r result
		if err := json.Unmarshal(out.Bytes(), &r); err != nil || !r.OK || r.Target != host || r.Docker == nil {
			t.Fatal(out.String())
		}
	}
}
