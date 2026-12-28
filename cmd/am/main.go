// Command am manages a single Interva instance on a Linux Docker host.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"regexp"
	"syscall"
	"time"
)

var version = "dev"

const usage = `Usage: am COMMAND [--host SSH_ALIAS] [--json]
  version                 Print CLI version
  doctor                  Check host, disk, shared memory, registry and Docker
  host init               Install/start Docker on Debian (root only)
  up [--image REF | --meeting]  Start a display or a private Tencent Meeting instance
  login [--view]          Start WeCom sign-in (terminal or short-lived loopback QR view)
  screenshot --output FILE  Save a new private PNG on the machine running am
  status                  Inspect the default instance
  stop                    Stop the instance, keeping data
  rm                      Remove a stopped instance, keeping data
  purge --confirm default Delete the two managed volumes after rm`

const instance = "default"

var validHost = regexp.MustCompile(`^([a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?[a-zA-Z0-9][a-zA-Z0-9_.-]*$`)
var validImage = regexp.MustCompile(`^([a-z0-9][a-z0-9._-]*(:[0-9]+)?/)*[a-z0-9][a-z0-9._-]*(:[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}|@sha256:[a-f0-9]{64})$`)

type options struct {
	command, host, image, confirm, output string
	meeting, view                         bool
	json                                  bool
}

func parse(args []string) (options, error) {
	o := options{command: args[0]}
	args = args[1:]
	if o.command == "host" && len(args) > 0 && args[0] == "init" {
		o.command, args = "host init", args[1:]
	}
	fs := flag.NewFlagSet("am", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	fs.BoolVar(&o.json, "json", false, "")
	if o.command != "version" {
		fs.StringVar(&o.host, "host", "", "")
	}
	switch o.command {
	case "version", "doctor", "host init", "status", "stop", "rm":
	case "login":
		fs.BoolVar(&o.view, "view", false, "")
	case "screenshot":
		fs.StringVar(&o.output, "output", "", "")
	case "up":
		fs.BoolVar(&o.meeting, "meeting", false, "")
		fs.StringVar(&o.image, "image", "", "")
	case "purge":
		fs.StringVar(&o.confirm, "confirm", "", "")
	default:
		return o, fmt.Errorf("unknown_command")
	}
	if err := fs.Parse(args); err != nil || fs.NArg() != 0 {
		return o, fmt.Errorf("invalid_arguments")
	}
	explicitHost := false
	fs.Visit(func(f *flag.Flag) {
		if f.Name == "host" {
			explicitHost = true
		}
	})
	if explicitHost && !validHost.MatchString(o.host) {
		return o, fmt.Errorf("invalid_host")
	}
	if o.view && o.json {
		return o, fmt.Errorf("view_requires_interactive_login")
	}
	if o.command == "screenshot" && (o.output == "" || o.output == "-") {
		return o, fmt.Errorf("output_file_required")
	}
	if o.image != "" && (o.meeting || !validImage.MatchString(o.image)) {
		return o, fmt.Errorf("invalid_image")
	}
	if o.command == "purge" && o.confirm != instance {
		return o, fmt.Errorf("confirmation_required")
	}
	return o, nil
}

type result struct {
	OK        bool            `json:"ok"`
	Version   string          `json:"version"`
	Target    string          `json:"target,omitempty"`
	Host      *hostInfo       `json:"host,omitempty"`
	Docker    *engine         `json:"docker,omitempty"`
	Instance  string          `json:"instance,omitempty"`
	Container *containerState `json:"container,omitempty"`
	Action    string          `json:"action,omitempty"`
	Error     string          `json:"error,omitempty"`
}

func execute(ctx context.Context, o options, call runner) (r result, err error) {
	r.Version = version
	if o.command == "version" {
		return r, nil
	}
	r.Target = o.host
	if r.Target == "" {
		r.Target = "local"
	}
	n := node{ctx: ctx, call: call}
	r.Host, err = n.hostInfo(o.command == "doctor")
	if err != nil {
		return r, err
	}
	if r.Host.OS != "Linux" || r.Host.Arch != "x86_64" {
		return r, fmt.Errorf("unsupported_host")
	}
	if o.command == "host init" {
		r.Action, err = n.init()
		if err != nil {
			return r, err
		}
	}
	r.Docker, err = n.engine()
	if err != nil {
		return r, err
	}
	if o.command == "doctor" || o.command == "host init" {
		return r, nil
	}
	r.Instance = instance
	if o.command == "login" || o.command == "screenshot" {
		r.Container, r.Action, err = n.session(o)
		return r, err
	}
	r.Container, r.Action, err = n.lifecycle(o)
	if err == nil && (o.command == "status" || o.command == "up") && r.Container.Client == "starting" && r.Container.Health == "healthy" {
		err = n.observe(r.Container, "status")
	}
	return r, err
}

func run(ctx context.Context, args []string, out, stderr io.Writer) int {
	if len(args) == 0 || args[0] == "help" || args[0] == "--help" {
		fmt.Fprintln(out, usage)
		return 0
	}
	o, err := parse(args)
	code := 0
	r := result{Version: version}
	if err != nil {
		code = 2
		for _, a := range args {
			if a == "--json" {
				o.json = true
			}
		}
	} else {
		timeout := 30 * time.Second
		if o.command == "login" && !o.json {
			timeout = 5 * time.Minute
		}
		if o.command == "up" || o.command == "host init" {
			timeout = 12 * time.Minute
		}
		ctx, cancel := context.WithTimeout(ctx, timeout)
		defer cancel()
		r, err = execute(ctx, o, transport(o.host))
		if err != nil {
			code = 1
		}
		if ctx.Err() != nil {
			code = 1
			err = fmt.Errorf("interrupted_or_timed_out")
		}
	}
	r.OK = err == nil
	if err != nil {
		r.Error = err.Error()
	}
	if o.json {
		if json.NewEncoder(out).Encode(r) != nil {
			return 1
		}
	} else {
		if r.Target != "" {
			fmt.Fprintf(out, "target=%s", r.Target)
			if r.Host != nil {
				fmt.Fprintf(out, " host=%s", r.Host.Name)
			}
			fmt.Fprintln(out)
		}
		if r.Host != nil && o.command == "doctor" {
			fmt.Fprintf(out, "%s/%s disk=%d MiB shm=%d MiB ghcr_tcp=%t\n", r.Host.OS, r.Host.Arch, r.Host.DiskMiB, r.Host.ShmMiB, r.Host.RegistryTCP)
		}
		if r.Docker != nil {
			fmt.Fprintf(out, "Docker %s (%s/%s)\n", r.Docker.Version, r.Docker.OS, r.Docker.Arch)
		}
		if r.Container != nil {
			fmt.Fprintf(out, "%s %s health=%s client=%s account=%s image=%s\n", r.Instance, r.Container.State, r.Container.Health, r.Container.Client, r.Container.Account, r.Container.Image)
		}
		if r.Action != "" {
			fmt.Fprintln(out, r.Action)
		}
		if code == 2 {
			fmt.Fprintln(stderr, usage)
		}
		if err != nil {
			fmt.Fprintln(stderr, r.Error)
			if r.Error == "docker_cli_missing" {
				fmt.Fprint(stderr, "Run am host init")
				if o.host != "" {
					fmt.Fprint(stderr, " --host ", o.host)
				}
				fmt.Fprintln(stderr)
			}
		} else if o.command == "version" {
			fmt.Fprintln(out, "am", version)
		}
	}
	return code
}

func main() {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	os.Exit(run(ctx, os.Args[1:], os.Stdout, os.Stderr))
}
