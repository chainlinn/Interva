"""Opt-in on-host smoke test with synthetic speech. Never run in a call."""

import array
import json
import math
import os
import subprocess
import sys
import tempfile
import time
import wave
from pathlib import Path


def call(*args):
    p = subprocess.run(["am", *args, "--json"], capture_output=True, timeout=130, check=False)
    result = json.loads(p.stdout)
    if not result["ok"]:
        raise RuntimeError(result.get("error"))
    return result.get("data", result)


def launch(*args):
    return subprocess.Popen(["am", *args, "--json"], stdout=subprocess.PIPE)


def finish(p, timeout=35):
    result = json.loads(p.communicate(timeout=timeout)[0])
    if not result["ok"]:
        raise RuntimeError(result["error"])
    print(result["data"], flush=True)
    return result["data"]


def rms(raw):
    pcm = array.array("h", raw)
    return math.sqrt(sum(x * x for x in pcm) / len(pcm)) if pcm else 0


def main():
    status = call("status")
    if (
        sys.argv[1:] != ["--synthetic"]
        or status["container"]["account"] not in ("login_required", "consent")
        or status["agent"]["state"] != "idle"
    ):
        raise SystemExit("Requires --synthetic on an idle, signed-out local test terminal")
    cid = status["container"]["id"]
    docker = ["docker", "--host", "unix:///var/run/docker.sock", "exec", "-i", cid]

    def pulse(*args):
        return subprocess.check_output([*docker, "pactl", *args], timeout=5).decode()

    def idle():
        if pulse("list", "short", "sink-inputs").strip():
            raise RuntimeError("Playback already in use")
        if any(
            "module-remap-source" not in line
            for line in pulse("list", "short", "source-outputs").splitlines()
        ):
            raise RuntimeError("Capture already in use")

    client = "am-synthetic-" + str(os.getpid())

    def receiver(source, file):
        return subprocess.Popen(
            [
                *docker,
                "timeout",
                "45",
                "parec",
                "--client-name=" + client,
                "--raw",
                "-d",
                source,
                "--channels=1",
                "--rate=16000",
                "--format=s16le",
                "--latency-msec=40",
            ],
            stdin=subprocess.DEVNULL,
            stdout=file,
        )

    def inject(raw):
        subprocess.run(
            [
                *docker,
                "pacat",
                "--playback",
                "--raw",
                "-d",
                "interva_speaker",
                "--channels=1",
                "--rate=16000",
                "--format=s16le",
                "--latency-msec=40",
            ],
            input=raw,
            timeout=14,
            check=True,
        )

    idle()
    print("1. TTS to microphone and channel separation", flush=True)
    with tempfile.TemporaryFile() as mic, tempfile.TemporaryFile() as speaker:
        readers = [receiver("interva_mic", mic), receiver("interva_speaker.monitor", speaker)]
        try:
            time.sleep(0.45)
            result = call("speak", "你好，今天我们测试语音识别。")
            print(result, flush=True)
            assert result["played"] and not result["interrupted"]
            time.sleep(0.3)
        finally:
            for item in json.loads(pulse("-f", "json", "list", "clients")):
                props = item["properties"]
                if props.get("application.name") == client and props.get(
                    "application.process.binary"
                ) in ("parec", "pacat"):
                    pid = str(int(props["application.process.id"]))
                    subprocess.run([*docker, "/bin/kill", "-TERM", pid], check=True)
            for p in readers:
                p.wait(timeout=5)
        mic.seek(0)
        speaker.seek(0)
        raw = mic.read()
        outside = speaker.read()
        print("microphone / speaker RMS:", round(rms(raw), 2), round(rms(outside), 2), flush=True)
        assert len(outside) > 32000 and rms(raw) > 50 and rms(outside) < 3
    # Drop leading digital silence while retaining consonant onsets.
    samples = array.array("h", raw)
    idx = next(i for i, x in enumerate(samples) if abs(x) > 100)
    raw = raw[max(0, idx - 3200) * 2 :]
    with tempfile.TemporaryDirectory() as root:
        path = Path(root) / "fixture.wav"
        with wave.open(str(path), "wb") as f:
            f.setparams((1, 2, 16000, 0, "NONE", ""))
            f.writeframes(raw)
        offline = call("transcribe", "--input", str(path))
        print("2. File STT:", offline, flush=True)
        assert "语音" in offline["text"]
    time.sleep(0.25)
    idle()
    print("3. Synthetic candidate to meeting speaker, VAD and STT", flush=True)
    listener = launch("listen", "--timeout", "14s")
    time.sleep(0.75)
    inject(raw)
    speech = finish(listener, 15)
    assert "语音" in speech["text"]
    print("4. Manual interruption", flush=True)
    talk = launch("speak", "测试打断功能。")
    time.sleep(0.5)
    assert call("interrupt")["interrupted"]
    assert finish(talk)["interrupted"]
    print("5. Candidate interruption while actually playing", flush=True)
    talk = launch("speak", "这是一段虚拟音频测试，听到对方讲话时会自动停止播放。")
    limit = time.monotonic() + 30
    while not pulse("list", "short", "sink-inputs").strip():
        if talk.poll() is not None or time.monotonic() > limit:
            raise RuntimeError("No playback detected")
        time.sleep(0.12)
    before = time.monotonic()
    with tempfile.TemporaryFile() as playback:
        playback.write(raw)
        playback.seek(0)
        source = subprocess.Popen(
            [
                *docker,
                "pacat",
                "--playback",
                "--raw",
                "-d",
                "interva_speaker",
                "--rate=16000",
                "--channels=1",
                "--format=s16le",
                "--latency-msec=40",
            ],
            stdin=playback,
        )
    try:
        outcome = finish(talk)
        print(
            "barge-in observed after",
            round(time.monotonic() - before, 2),
            "s (includes input delivery)",
            flush=True,
        )
        assert outcome["interrupted"]
        assert source.wait(timeout=10) == 0
        assert "语音" in call("listen", "--timeout", "6s")["text"]
    finally:
        if source.poll() is None:
            source.kill()
            source.wait()
    time.sleep(0.3)
    idle()
    print("PASS: virtual audio only; no real meeting or hardware capture", flush=True)


if __name__ == "__main__":
    main()
