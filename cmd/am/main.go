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
	"strings"
	"syscall"
	"time"
)

var version = "dev"

const usage = `Usage: am COMMAND [--host SSH_ALIAS] [--json]
  version                 Print CLI version
  doctor                  Check host, disk, shared memory, registry and Docker
  host init               Install/start Docker on Debian (root only)
  up [--image REF | --meeting | --agent | --voice]  Start or reuse a runtime
  interview submit DIR [--request-id KEY]  Import background, PDF and 16 questions
  interview list | status ID | cancel ID
  interview report ID [--format md|json] [--output PATH]
  interview config | configure --input PATH
  interview control ID --action pause|resume|hint|skip|finish|takeover [--hint TEXT]
  join CODE [--voice] [--after 60s | --at RFC3339] [--request-id ID]  Join muted or start voice dialogue
  talk start | stop | status     Control continuous in-meeting conversation
  meeting status           Inspect the live meeting window and virtual microphone
  mic mute | unmute        Control only the container's virtual microphone
  audio status | test       Inspect voice or test TTS and STT without playback
  audio config              Inspect saved voice and speech recognition settings
  audio set [--mode default|design|clone] [--reference PATH | --remove-reference]
            [--style TEXT] [--steps 10] [--cfg 2] [--listen-timeout 15] [--barge-in=true]
            [--min-speech 0.22] [--min-silence 0.55] [--max-speech 20]
  audio preview TEXT --output WAV  Synthesize privately with optional audio set flags
  audio relay               Serve the host-only HC bridge to omni
  speak TEXT [--style STYLE] Send speech to the virtual microphone
  listen [--timeout 15s]    Recognize one utterance from the meeting speaker
  interrupt                 Stop voice playback
  transcribe --input PATH   Recognize a local WAV file in the container
  model set --base-url URL --model NAME [--key-stdin | --no-key]
  model status | test | clear     Manage the OpenAI-compatible gateway
  ask [--voice] TEXT             Run a prompt and wait for the result
  task submit TEXT [--voice] [--after 60s | --at RFC3339] [--request-id ID] [--require tool1,tool2]
  task check [--after 60s]       Offline screen diagnostic, without an LLM
  task list | get ID | logs ID | cancel ID | resume ID
  task file ID --file NAME --output PATH
  tools | logs                   List tools or recent activity
  tmeet login | status | list | get MEETING_ID
  ui [--listen IP:PORT] [--allow CIDR] [--hostname NAME] [--tls-cert FILE --tls-key FILE]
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
	agentOptions
	interviewFlags
	ui                                    uiOptions
	command, host, image, confirm, output string
	meeting, view                         bool
	json                                  bool
}

func parse(args []string) (options, error) {
	o := options{command: args[0]}
	args = args[1:]
	switch o.command {
	case "host", "model", "task", "tmeet", "audio", "meeting", "mic", "talk", "interview":
		if len(args) == 0 {
			return o, fmt.Errorf("missing_subcommand")
		}
		o.command, args = o.command+" "+args[0], args[1:]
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
		fs.BoolVar(&o.voice, "voice", false, "")
		fs.BoolVar(&o.agent, "agent", false, "")
		fs.BoolVar(&o.meeting, "meeting", false, "")
		fs.StringVar(&o.image, "image", "", "")
	case "purge":
		fs.StringVar(&o.confirm, "confirm", "", "")
	case "ui":
		fs.StringVar(&o.ui.listen, "listen", dashboardAddress, "")
		fs.StringVar(&o.ui.allow, "allow", "", "")
		fs.StringVar(&o.ui.hostname, "hostname", "", "")
		fs.StringVar(&o.ui.cert, "tls-cert", "", "")
		fs.StringVar(&o.ui.key, "tls-key", "", "")
	case "audio relay":
	default:
		if strings.HasPrefix(o.command, "interview ") {
			if !o.defineInterviewFlags(fs) {
				return o, fmt.Errorf("unknown_command")
			}
		} else if !o.defineAgentFlags(fs) {
			return o, fmt.Errorf("unknown_command")
		}
	}
	if o.positional && len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		o.value, args = args[0], args[1:]
	}
	if err := fs.Parse(args); err != nil {
		return o, fmt.Errorf("invalid_arguments")
	}
	if o.positional && o.value == "" && fs.NArg() == 1 {
		o.value = fs.Arg(0)
	} else if fs.NArg() != 0 {
		return o, fmt.Errorf("invalid_arguments")
	}
	fs.Visit(func(f *flag.Flag) {
		if o.command == "audio set" || o.command == "audio preview" {
			o.voiceDraft.collect(f)
		}
		if f.Name == "timeout" {
			o.timeoutSet = true
		}
	})
	if strings.HasPrefix(o.command, "interview ") {
		if err := o.validateInterviewFlags(); err != nil {
			return o, err
		}
	}
	if err := o.validateAgentFlags(); err != nil {
		return o, err
	}
	if o.command == "ui" {
		if err := o.ui.validate(); err != nil {
			return o, err
		}
	}
	if o.command == "audio relay" && (o.host != "" || o.json) {
		return o, fmt.Errorf("relay_local_only")
	}
	if o.voice {
		o.agent = true
	}
	if o.agent {
		o.meeting = true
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
	Agent     *agentStatus    `json:"agent,omitempty"`
	Data      json.RawMessage `json:"data,omitempty"`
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
	if o.rpc {
		r.Container, err = n.container()
		if err != nil {
			return r, err
		}
		if !r.Container.HasAgent || r.Container.State != "running" {
			return r, fmt.Errorf("agent_not_running")
		}
		if !r.Container.HasVoice && (o.audio || isVoiceCommand(o.command)) {
			return r, fmt.Errorf("voice_not_enabled")
		}
		// A task RPC does not sample the desktop, so don't report a stale login state.
		if r.Container.Client == "starting" {
			r.Container.Client = "unknown"
		}
		r.Data, err = n.agentCommand(o, r.Container.ID)
		return r, err
	}
	if o.command == "login" || o.command == "screenshot" {
		r.Container, r.Action, err = n.session(o)
		return r, err
	}
	r.Container, r.Action, err = n.lifecycle(o)
	if err == nil && (o.command == "status" || o.command == "up") && r.Container.Client == "starting" && r.Container.Health == "healthy" {
		err = n.observe(r.Container, "status")
	}
	if err == nil && (o.command == "status" || o.command == "up") && r.Container.HasAgent && r.Container.State == "running" {
		r.Agent, err = n.agentStatus(r.Container.ID)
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
		timeout := 45 * time.Second
		if o.command == "audio relay" {
			if err := serveVoiceRelay(ctx); err != nil {
				fmt.Fprintln(stderr, err)
				return 1
			}
			return 0
		}
		if o.command == "ui" {
			return serveDashboard(ctx, o, stderr)
		}
		if o.command == "interview submit" || o.command == "audio preview" || o.command == "transcribe" || o.command == "speak" || o.command == "listen" || o.command == "audio test" || o.command == "ask" || o.command == "tmeet login" || o.command == "model set" {
			timeout = 6 * time.Minute
			if o.command == "ask" {
				timeout = 11 * time.Minute
			}
		}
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
		if r.Agent != nil {
			fmt.Fprintf(out, "agent=%s model=%s gateway=%s tmeet=%s\n", r.Agent.State, r.Agent.Model, r.Agent.ModelState, r.Agent.Tmeet)
			if d := r.Agent.Dialog; d != nil {
				fmt.Fprintf(out, "dialog=%s enabled=%t turns=%d reason=%s\n", d.Phase, d.Enabled, d.Turns, d.Reason)
			}
			if v := r.Agent.Voice; v != nil {
				fmt.Fprintf(out, "voice=%s stt=%s vad=%s listening=%t tts_relay=%t\n", v.Output, v.STT, v.VAD, v.Listening, v.Relay)
			}
		}
		if len(r.Data) > 0 {
			if o.command == "interview report" && o.output == "" && err == nil {
				var report struct{ Content string }
				if json.Unmarshal(r.Data, &report) != nil {
					return 1
				}
				fmt.Fprintln(out, report.Content)
			} else if o.command == "ask" && err == nil {
				var answer struct{ Result string }
				if json.Unmarshal(r.Data, &answer) != nil {
					return 1
				}
				fmt.Fprintln(out, answer.Result)
			} else {
				fmt.Fprintln(out, string(r.Data))
			}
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
