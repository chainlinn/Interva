"""Tencent Meeting desktop adapter. Called by the Agent in its own D-Bus session."""

import fcntl
import io
import json
import os
import re
import runpy
import subprocess
import sys
from pathlib import Path

from PIL import Image

LAUNCHER = "/opt/wemeet/wemeetapp.sh"
CODE = re.compile(r"[0-9]{9,11}")
LOGIN = {"login_required", "scan", "confirm", "consent", "expired", "reauth_required"}


def pulse(*args):
    return (
        subprocess.check_output(
            ["pactl", *args], env={**os.environ, "LC_ALL": "C"}, stderr=subprocess.DEVNULL, timeout=3
        )
        .decode()
        .strip()
    )


def microphone():
    try:
        if pulse("get-default-source") == "interva_mic":
            return {"Mute: yes": True, "Mute: no": False}.get(pulse("get-source-mute", "interva_mic"))
    except (OSError, subprocess.SubprocessError):
        pass
    return None


def set_mute(value):
    if microphone() is None:
        return False
    pulse("set-source-mute", "interva_mic", "1" if value else "0")
    return microphone() is value


def classify(text, toolbar):
    # Check dialogs before the controls of a meeting visible behind them.
    for state, labels in [
        (
            "denied",
            ("拒绝您加入", "被移出会议", "禁止入会", "不允许您加入", "会议已锁定", "会议人数已满"),
        ),
        ("invalid_code", ("会议号不存在", "会议不存在", "无效的会议号", "会议号有误", "会议号错误")),
        ("ended", ("会议已结束", "会议已取消", "已离开会议")),
        ("password_required", ("请输入会议密码", "请输入入会密码", "输入会议密码", "会议密码错误")),
        (
            "waiting_room",
            (
                "正在等候",
                "等待主持人允许",
                "等待主持人邀请",
                "请等待主持人",
                "您在等候室",
                "您已进入等候室",
            ),
        ),
        ("not_started", ("会议尚未开始", "会议暂未开始", "会议未开始", "等待主持人开始")),
        ("network_error", ("网络异常", "网络连接失败", "网络不可用", "网络错误")),
        ("connecting", ("正在加入会议", "正在入会", "正在连接", "重新连接中")),
        ("preview", ("入会前预览", "入会预览", "进入会议", "加入会议")),
    ]:
        if any(label in text for label in labels):
            return state
    # A meeting title, a list item or a successful launcher exit is insufficient.
    if (
        any(label in toolbar for label in ("离开", "结束会议", "结束"))
        and any(label in toolbar for label in ("静音", "解除静音", "连接音频"))
        and any(
            label in toolbar for label in ("开启视频", "关闭视频", "停止视频", "共享屏幕", "管理成员")
        )
    ):
        return "in_meeting"
    return "attention"


def target_match(text, code):
    # Never emit recognized numbers. A missing ID is different from a contradicting one.
    if not code:
        return None
    numbers = re.findall(r"会议号(?:码)?[：:]?([0-9][0-9 -]{7,14}[0-9])(?![0-9])", text)
    ids = {re.sub(r"[ -]", "", n) for n in numbers}
    return ids == {code} if ids else None


def audio_choice(obs, image):
    if image.size != (502, 324):
        return False
    title = obs["ocr"](image, (64, 1, 438, 32), 7)
    button = obs["ocr"](image, (183, 181, 320, 213), 7)
    return "会议音频" in title and "接入方式" in title and button == "使用电脑音频"


def inspect(obs, code):
    account, window, _, _ = obs["observe"]()
    if account == "stopped":
        return "stopped", None, None
    if account in LOGIN:
        return "login_required", None, None
    if not window or obs["active_window"]() != window:
        return "attention", None, None
    if account == "ready":
        return "home", window, None
    _, x, y, w, h = window
    if min(w, h) < 100 or x < 0 or y < 0 or x + w > 1280 or y + h > 800:
        return "attention", None, None
    frame = Image.open(io.BytesIO(obs["command"]("scrot", "--format", "png", "-")))
    image = frame.crop((x, y, x + w, y + h))
    if obs["codes"](image):
        return "attention", None, None
    if audio_choice(obs, image):
        return "audio_choice", window, None
    # Do not search shared content for toolbar actions or a target ID.
    large = w >= 640 and h >= 360
    title = obs["ocr"](image, (0, 0, w, min(h, 100) if large else h), 6)
    toolbar = ""
    if large:
        # The red exit button is vertically offset from the row of black labels.
        controls = obs["ocr"](image, (0, h - 29, w - 120, h - 4), 7)
        exit_button = obs["ocr"](image, (w - 96, h - 47, w - 18, h - 17), 7)
        if "结束会议" in exit_button or "离开会议" in exit_button:
            toolbar = controls + exit_button
    if obs["active_window"]() != window:
        return "attention", None, None
    return classify(title, toolbar), window, target_match(title, code)


def dispatch(obs, action, code):
    if action in ("mute", "unmute"):
        if not set_mute(action == "mute"):
            return {"state": "audio_unavailable"}
        return {"state": "updated", "mic_muted": action == "mute"}
    if (
        action not in ("status", "join", "connect")
        or not isinstance(code, str)
        or ((action in ("join", "connect") or code) and not CODE.fullmatch(code))
    ):
        return {"state": "invalid_request"}
    state, window, match = inspect(obs, code)
    if action == "connect" and state == "audio_choice":
        if not set_mute(True) or pulse("get-default-sink") != "interva_speaker":
            return {"state": "audio_unavailable"}
        if obs["active_window"]() != window:
            return {"state": "attention"}
        _, x, y, _, _ = window
        obs["command"](
            "xdotool", "mousemove", str(x + 250), str(y + 197), "click", "1", "mousemove", "430", "680"
        )
        return {"state": "connecting"}
    if action != "join" or state != "home":
        return {"state": state, "mic_muted": microphone(), "target_verified": match}
    if not os.environ.get("DBUS_SESSION_BUS_ADDRESS", "").startswith("unix:"):
        return {"state": "session_unavailable"}
    if any(Path("/dev").glob("video[0-9]*")) or not set_mute(True):
        return {"state": "audio_unavailable"}
    # The GUI may have changed since OCR. Never launch from a stale desktop.
    if obs["active_window"]() != window:
        return {"state": "attention"}
    url = "wemeet://page/inmeeting?meeting_code=" + code
    try:
        proc = subprocess.run(
            [LAUNCHER, url],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=8,
            check=False,
        )
        if proc.returncode == 0:
            return {"state": "submitted", "mic_muted": True}
    except (OSError, subprocess.SubprocessError):
        pass
    return {"state": "launch_failed"}


def main():
    obs = runpy.run_path("/usr/local/bin/interva-observe")
    request = json.loads(sys.stdin.buffer.read(512))
    with open("/tmp/interva/observe.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        result = dispatch(obs, request["action"], request.get("code", ""))
    print(json.dumps(result))


if __name__ == "__main__":
    try:
        main()
    except (KeyError, ValueError, OSError, subprocess.SubprocessError):
        sys.exit(1)
