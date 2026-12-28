package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/chainlinn/Interva/runtime"
)

const (
	name     = "interva-" + instance
	owner    = "io.interva.managed-by"
	key      = "io.interva.instance"
	role     = "io.interva.role"
	imageRef = "io.interva.image"
	registry = "ghcr.io/chainlinn/interva-runtime"
)

var volumes = []string{"profile", "workspace"}

type labels map[string]string

func (l labels) managed(kind string) bool {
	return l[owner] == "am" && l[key] == instance && l[role] == kind
}

func tagged(args []string, kind string) []string {
	return append(args, "--label", owner+"=am", "--label", key+"="+instance, "--label", role+"="+kind)
}

type containerState struct {
	ID       string `json:"id,omitempty"`
	State    string `json:"state"`
	Health   string `json:"health"`
	Image    string `json:"image,omitempty"`
	ImageID  string `json:"image_id,omitempty"`
	Client   string `json:"client"`
	Account  string `json:"account"`
	HasAgent bool   `json:"has_agent"`
	HasVoice bool   `json:"has_voice"`
}

func absent() *containerState {
	return &containerState{State: "absent", Health: "none", Client: "absent", Account: "unknown"}
}

func (n node) inspect(kind, target string, dest any) (bool, error) {
	out, err := n.docker(kind, "inspect", "--format", "{{json .}}", target)
	if errors.Is(err, errMissing) {
		return false, nil
	}
	if err != nil || json.Unmarshal(out, dest) != nil {
		return false, errors.New(kind + "_inspect_failed")
	}
	return true, nil
}

func (n node) container() (*containerState, error) {
	var c struct {
		ID, Image, Name string
		Config          struct{ Labels labels }
		State           struct {
			Status string
			Health *struct{ Status string }
		}
	}
	found, err := n.inspect("container", name, &c)
	if err != nil {
		return nil, err
	}
	if !found {
		return absent(), nil
	}
	if !c.Config.Labels.managed("runtime") || c.Name != "/"+name || c.ID == "" {
		return nil, errors.New("container_name_conflict")
	}
	s := &containerState{ID: c.ID, ImageID: c.Image, Image: c.Config.Labels[imageRef], State: c.State.Status, Health: "none", Client: "not_installed", Account: "unknown"}
	s.HasAgent = c.Config.Labels["io.interva.agent"] == "pi-v1"
	s.HasVoice = c.Config.Labels["io.interva.voice"] == "xasr-v1"
	if c.Config.Labels["io.interva.client"] == "wemeet" {
		s.Client = "stopped"
		if s.State == "running" {
			s.Client = "starting"
		}
	}
	if c.State.Health != nil && s.State == "running" {
		s.Health = c.State.Health.Status
	}
	return s, nil
}

// Preflight both names before changing either volume. Unlabelled volumes are never adopted.
func (n node) checkVolumes() (map[string]bool, error) {
	found := make(map[string]bool)
	for _, kind := range volumes {
		var v struct {
			Labels labels
			Name   string
		}
		vol := name + "-" + kind
		ok, err := n.inspect("volume", vol, &v)
		if err != nil {
			return nil, err
		}
		if ok && (v.Name != vol || !v.Labels.managed(kind)) {
			return nil, errors.New("volume_name_conflict")
		}
		found[kind] = ok
	}
	return found, nil
}

func (n node) prepareVolumes(found map[string]bool) error {
	for _, kind := range volumes {
		if found[kind] {
			continue
		}
		args := append(tagged([]string{"volume", "create"}, kind), name+"-"+kind)
		if _, err := n.docker(args...); err != nil {
			return errors.New("volume_create_failed")
		}
	}
	// Docker may return an existing volume on a concurrent create.
	current, err := n.checkVolumes()
	if err != nil {
		return err
	}
	if !current["profile"] || !current["workspace"] {
		return errors.New("volume_create_failed")
	}
	return nil
}

func (n node) purge() error {
	found, err := n.checkVolumes()
	if err != nil {
		return err
	}
	for _, kind := range volumes {
		if !found[kind] {
			continue
		}
		if _, err := n.docker("volume", "rm", name+"-"+kind); err != nil {
			return errors.New("volume_remove_failed")
		}
	}
	return nil
}

func (n node) resolveImage(ref string) (string, string, bool, error) {
	build := ref == "" && version == "dev"
	if ref == "" {
		ref = registry + ":" + version
	}
	var img struct {
		ID, Os, Architecture string
		Config               struct{ Labels labels }
	}
	found, err := n.inspect("image", ref, &img)
	if err != nil {
		return "", "", false, err
	}
	if !found {
		if build {
			archive, err := runtime.Context()
			if err != nil {
				return "", "", false, errors.New("runtime_context_failed")
			}
			if _, err = n.call(n.ctx, bytes.NewReader(archive), "docker", "--host", "unix:///var/run/docker.sock", "build", "--platform", "linux/amd64", "--tag", ref, "-"); err != nil {
				return "", "", false, errors.New("image_build_failed")
			}
		} else if _, err = n.docker("pull", "--platform", "linux/amd64", ref); err != nil {
			return "", "", false, errors.New("image_pull_failed")
		}
		found, err = n.inspect("image", ref, &img)
		if err != nil || !found {
			return "", "", false, errors.New("image_inspect_failed")
		}
	}
	if img.ID == "" || img.Os != "linux" || img.Architecture != "amd64" || img.Config.Labels["io.interva.runtime"] != "display-v1" {
		return "", "", false, errors.New("incompatible_image")
	}
	return ref, img.ID, img.Config.Labels["io.interva.voice"] == "xasr-v1", nil
}

func (n node) create(o options) (string, error) {
	vols, err := n.checkVolumes()
	if err != nil {
		return "", err
	}
	ref, id, voiceImage, err := n.resolveImage(o.image)
	if err != nil {
		return "", err
	}
	if o.meeting {
		ref, id, err = n.meetingImage(ref, id)
		if err != nil {
			return "", err
		}
	}
	if o.agent {
		ref, id, err = n.agentImage(ref, id)
		if err != nil {
			return "", err
		}
	}
	if o.voice {
		ref, id, err = n.derive(ref, id, "voice")
		if err != nil {
			return "", err
		}
	}
	if err := n.prepareVolumes(vols); err != nil {
		return "", err
	}
	args := append(tagged([]string{"container", "create"}, "runtime"),
		"--name", name, "--hostname", name, "--label", imageRef+"="+ref, "--restart", "unless-stopped",
		"--shm-size", "512m", "--security-opt", "no-new-privileges", "--cap-drop", "ALL", "--user", "10001:10001",
		"--mount", "type=volume,src="+name+"-profile,dst=/home/meeting",
		"--mount", "type=volume,src="+name+"-workspace,dst=/workspace")
	// Explicit rollback to a trusted voice image also needs the relay mount.
	if o.voice || (o.image != "" && voiceImage) {
		args = append(args, "--volume", voiceDir+":/run/interva-tts:ro")
	}
	args = append(args, id)
	out, err := n.docker(args...)
	if err != nil {
		return "", errors.New("container_create_failed")
	}
	return strings.TrimSpace(string(out)), nil
}

func (n node) waitHealthy(id string) (*containerState, error) {
	deadline := time.NewTimer(60 * time.Second)
	defer deadline.Stop()
	for {
		c, err := n.container()
		if err != nil {
			return nil, err
		}
		if c.ID != id {
			return c, errors.New("instance_changed")
		}
		if c.State != "running" || c.Health == "unhealthy" || c.Health == "none" {
			return c, errors.New("runtime_unhealthy")
		}
		if c.Health == "healthy" {
			return c, nil
		}
		select {
		case <-deadline.C:
			return c, errors.New("health_timeout")
		case <-n.ctx.Done():
			return c, n.ctx.Err()
		case <-time.After(time.Second):
		}
	}
}

func (n node) lifecycle(o options) (*containerState, string, error) {
	c, err := n.container()
	if err != nil {
		return nil, "", err
	}
	// Mutations always address the inspected immutable ID rather than the reusable name.
	switch o.command {
	case "status":
		return c, "", nil
	case "up":
		if c.ID != "" && ((o.meeting && c.Client == "not_installed") || (o.agent && !c.HasAgent) || (o.voice && !c.HasVoice)) {
			return c, "", errors.New("image_mismatch")
		}
		if c.ID != "" && o.image != "" && c.Image != o.image {
			return c, "", errors.New("image_mismatch")
		}
		action := "unchanged"
		id := c.ID
		if id == "" {
			id, err = n.create(o)
			if err != nil {
				return c, "", err
			}
			action = "created"
		} else if c.State != "running" {
			action = "started"
		}
		if c.State != "running" {
			if _, err = n.docker("container", "start", id); err != nil {
				return nil, "", errors.New("container_start_failed")
			}
		}
		c, err = n.waitHealthy(id)
		return c, action, err
	case "stop", "rm":
		stopped := c.State == "exited" || c.State == "created" || c.State == "dead"
		if c.ID == "" || (stopped && o.command == "stop") {
			return c, "unchanged", nil
		}
		if o.command == "rm" && !stopped {
			return c, "", errors.New("stop_required")
		}
		if _, err := n.docker("container", o.command, c.ID); err != nil {
			return c, "", fmt.Errorf("container_%s_failed", o.command)
		}
		next, err := n.container()
		if err != nil {
			return nil, "", err
		}
		if o.command == "rm" {
			return next, "removed", nil
		}
		return next, "stopped", nil
	case "purge":
		if c.ID != "" {
			return c, "", errors.New("remove_required")
		}
		if o.confirm != instance {
			return c, "", errors.New("confirmation_required")
		}
		if err := n.purge(); err != nil {
			return c, "", err
		}
		return c, "purged", nil
	}
	return c, "", errors.New("unknown_command")
}
