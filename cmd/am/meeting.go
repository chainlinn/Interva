package main

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"image/png"
	"io"
	"os"
	"strings"
	"time"

	"github.com/chainlinn/Interva/runtime"
)

// Build a private derivative on the Docker host. Only the recipe crosses SSH.
func (n node) meetingImage(base, baseID string) (string, string, error) {
	return n.derive(base, baseID, "meeting")
}
func (n node) agentImage(base, baseID string) (string, string, error) {
	return n.derive(base, baseID, "agent")
}
func (n node) derive(base, baseID, kind string) (string, string, error) {
	recipe := runtime.MeetingContext
	switch kind {
	case "agent":
		recipe = runtime.AgentContext
	case "voice":
		recipe = runtime.VoiceContext
	}
	context, err := recipe()
	if err != nil {
		return "", "", err
	}
	digest := sha256.Sum256(append(context, baseID...))
	ref := fmt.Sprintf("interva-%s:local-%x", kind, digest[:10])
	var image struct {
		ID     string
		Config struct{ Labels labels }
	}
	found, err := n.inspect("image", ref, &image)
	if err != nil {
		return "", "", err
	}
	if !found {
		_, err = n.call(n.ctx, bytes.NewReader(context), "docker", "--host", "unix:///var/run/docker.sock", "build", "--platform", "linux/amd64", "--build-arg", "BASE="+base, "--tag", ref, "-")
		if err != nil {
			return "", "", errors.New(kind + "_image_build_failed")
		}
		found, err = n.inspect("image", ref, &image)
	}
	if kind == "voice" && image.Config.Labels["io.interva.voice"] != "xasr-v1" {
		return "", "", errors.New("incompatible_voice_image")
	}
	if kind != "meeting" && image.Config.Labels["io.interva.agent"] != "pi-v1" {
		return "", "", errors.New("incompatible_agent_image")
	}
	if err != nil || !found || image.ID == "" || image.Config.Labels["io.interva.client"] != "wemeet" || image.Config.Labels["io.interva.runtime"] != "display-v1" {
		return "", "", errors.New("incompatible_meeting_image")
	}
	return ref, image.ID, nil
}

func (n node) observe(c *containerState, action string) error {
	out, err := n.docker("exec", c.ID, "interva-observe", action)
	var result struct{ Client, Account string }
	if err != nil || json.Unmarshal(out, &result) != nil {
		return errors.New("observation_failed")
	}
	switch result.Account {
	case "login_required", "consent", "scan", "confirm", "ready", "expired", "reauth_required", "attention", "unknown":
	default:
		return errors.New("invalid_observation")
	}
	if result.Client != "running" && result.Client != "stopped" {
		return errors.New("invalid_observation")
	}
	c.Client, c.Account = result.Client, result.Account
	return nil
}

func saveScreen(path string, data []byte) error {
	cfg, err := png.DecodeConfig(bytes.NewReader(data))
	if err != nil || cfg.Width != 1280 || cfg.Height != 800 {
		return errors.New("invalid_screenshot")
	}
	if _, err = png.Decode(bytes.NewReader(data)); err != nil {
		return errors.New("invalid_screenshot")
	}
	return savePrivate(path, data)
}

func savePrivate(path string, data []byte) error {
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return errors.New("cannot_create_output")
	}
	_, err = file.Write(data)
	if closeErr := file.Close(); err != nil || closeErr != nil {
		os.Remove(path)
		return errors.New("cannot_write_output")
	}
	return nil
}

func (n node) session(o options) (*containerState, string, error) {
	c, err := n.container()
	if err != nil {
		return nil, "", err
	}
	if c.State != "running" || c.Health != "healthy" {
		return c, "", errors.New("runtime_not_ready")
	}
	if o.command == "screenshot" {
		if c.Client == "starting" {
			c.Client = "unknown"
		}
		image, err := n.docker("exec", c.ID, "sh", "-c", "scrot --format png - | cat")
		if err != nil {
			return c, "", errors.New("screenshot_failed")
		}
		if err = saveScreen(o.output, image); err != nil {
			return c, "", err
		}
		return c, "saved", nil
	}
	if c.Client == "not_installed" {
		return c, "", errors.New("meeting_not_installed")
	}
	if err = n.observe(c, "login"); err != nil {
		return c, "", err
	}
	if !o.json && c.Account != "ready" {
		fmt.Fprintln(os.Stderr, "请使用独立的企业微信测试账号。同一账号登录可能导致其他腾讯会议终端下线。")
		// Terms require explicit approval on a controlling terminal. Never read approval from a pipe.
		tty, openErr := os.OpenFile("/dev/tty", os.O_RDWR, 0)
		if openErr == nil {
			defer tty.Close()
		}
		if c.Account == "consent" && tty != nil {
			fmt.Fprint(tty, "腾讯会议服务协议 https://meeting.tencent.com/service-agreement.html\n隐私政策 https://meeting.tencent.com/privacy-policy.html\n阅读后如同意，请输入 yes 继续企业微信登录。其他输入将退出。\n> ")
			approved := make(chan bool, 1)
			go func() {
				line, e := bufio.NewReader(tty).ReadString('\n')
				approved <- e == nil && strings.TrimSpace(line) == "yes"
			}()
			select {
			case <-n.ctx.Done():
				return c, "", n.ctx.Err()
			case ok := <-approved:
				if !ok {
					return c, "waiting_for_user", nil
				}
			}
			if err = n.observe(c, "agree"); err != nil {
				return c, "", err
			}
		}
		// The login surface may still be loading its QR just after consent.
		for attempt := 0; attempt < 3 && c.Account == "attention"; attempt++ {
			select {
			case <-n.ctx.Done():
				return c, "", n.ctx.Err()
			case <-time.After(time.Second):
			}
			if err = n.observe(c, "status"); err != nil {
				return c, "", err
			}
		}
		if o.view && c.Account != "consent" && c.Account != "ready" {
			err = n.preview(c)
		} else if tty != nil {
			err = n.interact(c, tty)
		}
		if err != nil {
			return c, "", err
		}
	}
	if c.Account == "ready" {
		return c, "signed_in", nil
	}
	return c, "waiting_for_user", nil
}

func (n node) interact(c *containerState, tty io.ReadWriter) error {
	last := ""
	displaying := false
	clear := func() {
		if displaying {
			fmt.Fprint(tty, "\033[0m\033[?1049l")
			displaying = false
		}
	}
	defer clear()
	for {
		if last != c.Account {
			clear()
			last = c.Account
			switch c.Account {
			case "scan":
				img, err := n.docker("exec", c.ID, "interva-observe", "qr")
				if err != nil {
					return errors.New("qr_unavailable")
				}
				grid, err := terminalQR(img)
				if err != nil {
					return err
				}
				fmt.Fprint(tty, "\033[?1049h\033[2J\033[H请使用企业微信扫一扫，在手机上确认登录。\n", grid)
				displaying = true
			case "confirm":
				fmt.Fprintln(tty, "已扫码，等待手机确认。")
			case "ready":
				return nil
			case "expired":
				fmt.Fprintln(tty, "二维码已过期。请重新执行 am login。")
				return nil
			default:
				return nil
			}
		}
		select {
		case <-n.ctx.Done():
			return n.ctx.Err()
		case <-time.After(2 * time.Second):
		}
		if err := n.observe(c, "status"); err != nil {
			return err
		}
	}
}

func terminalQR(data []byte) (string, error) {
	config, err := png.DecodeConfig(bytes.NewReader(data))
	if err != nil || config.Width != config.Height || config.Width < 29 || config.Width > 185 {
		return "", errors.New("invalid_qr_image")
	}
	im, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		return "", errors.New("invalid_qr_image")
	}
	var out strings.Builder
	for y := 0; y < config.Height; y += 2 {
		out.WriteString("\033[30;107m")
		for x := 0; x < config.Width; x++ {
			bits := 0
			for i := 0; i < 2 && y+i < config.Height; i++ {
				r, _, _, _ := im.At(x, y+i).RGBA()
				if r < 32768 {
					bits |= 1 << i
				}
			}
			out.WriteString([4]string{" ", "▀", "▄", "█"}[bits])
		}
		out.WriteString("\033[0m\n")
	}
	return out.String(), nil
}
