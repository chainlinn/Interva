"""Private per-instance speech settings, shared by synthesis, VAD and browser previews."""

import base64
import binascii
import fcntl
import io
import json
import os
import sys
import tempfile
import wave
from pathlib import Path

PROFILE = Path.home() / ".interva" / "voice.json"
DEFAULTS = {
    "mode": "default",
    "style": "",
    "steps": 10,
    "cfg": 2.0,
    "listen_timeout": 15,
    "barge_in": True,
    "min_speech": 0.22,
    "min_silence": 0.55,
    "max_speech": 20,
}
RANGES = {
    "steps": (4, 20),
    "cfg": (1, 4),
    "listen_timeout": (1, 60),
    "min_speech": (0.1, 1),
    "min_silence": (0.2, 2),
    "max_speech": (5, 30),
}
MAX_BYTES = 8 * 1024 * 1024


class SettingError(Exception):
    pass


def reference_seconds(encoded):
    try:
        if not isinstance(encoded, str) or len(encoded) > 4 * ((MAX_BYTES + 2) // 3):
            raise SettingError("invalid_reference")
        data = base64.b64decode(encoded, validate=True)
        if len(data) > MAX_BYTES:
            raise SettingError("invalid_reference")
        with wave.open(io.BytesIO(data)) as wav:
            channels, width, rate, frames = wav.getparams()[:4]
            if (
                channels not in (1, 2)
                or width not in (1, 2, 3, 4)
                or not 8000 <= rate <= 96000
                or not rate <= frames <= 20 * rate
                or len(wav.readframes(frames)) != frames * channels * width
            ):
                raise SettingError("invalid_reference")
            return round(frames / rate, 2)
    except (wave.Error, EOFError, ValueError, binascii.Error, OSError) as exc:
        raise SettingError("invalid_reference") from exc


def update(old, values):
    if not isinstance(values, dict) or values.keys() - DEFAULTS.keys() - {
        "reference",
        "remove_reference",
    }:
        raise SettingError("invalid_voice_settings")
    cfg = {**DEFAULTS, **old, **values}
    remove = cfg.pop("remove_reference", False)
    if type(remove) is not bool or (remove and "reference" in values):
        raise SettingError("invalid_reference")
    if remove:
        cfg.pop("reference", None)
    if "reference" in values:
        reference_seconds(values["reference"])
    if cfg["mode"] not in ("default", "design", "clone") or type(cfg["barge_in"]) is not bool:
        raise SettingError("invalid_voice_settings")
    if not isinstance(cfg["style"], str) or len(cfg["style"]) > 120:
        raise SettingError("invalid_style")
    cfg["style"] = cfg["style"].strip()
    if cfg["mode"] == "clone" and not cfg.get("reference"):
        raise SettingError("reference_required")
    for key, (low, high) in RANGES.items():
        value = cfg[key]
        types = (int,) if type(DEFAULTS[key]) is int else (int, float)
        if type(value) not in types or not low <= value <= high:
            raise SettingError("invalid_voice_settings")
    return cfg


def read_settings():
    try:
        if PROFILE.is_symlink() or PROFILE.stat().st_size > 12_000_000:
            raise SettingError("invalid_voice_settings")
        return update({}, json.loads(PROFILE.read_text(encoding="utf8")))
    except FileNotFoundError:
        return DEFAULTS.copy()
    except (OSError, ValueError) as exc:
        raise SettingError("invalid_voice_settings") from exc


def public(cfg):
    result = {k: cfg[k] for k in DEFAULTS}
    result["has_reference"] = bool(cfg.get("reference"))
    result["reference_seconds"] = reference_seconds(cfg["reference"]) if result["has_reference"] else 0
    return result


def save_settings(values):
    PROFILE.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (PROFILE.parent / "voice.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        cfg = update(read_settings(), values)
        with tempfile.TemporaryDirectory(dir=PROFILE.parent) as scratch:
            tmp = Path(scratch) / "voice.json"
            with tmp.open("x", encoding="utf8") as out:
                os.fchmod(out.fileno(), 0o600)
                json.dump(cfg, out, ensure_ascii=False)
                out.flush()
                os.fsync(out.fileno())
            os.replace(tmp, PROFILE)
    return public(cfg)


def synthesis(cfg, text, style=""):
    params = {
        "text": text,
        "steps": cfg["steps"],
        "cfg": cfg["cfg"],
        "style": style or (cfg["style"] if cfg["mode"] != "default" else ""),
    }
    if cfg["mode"] == "clone":
        params["reference"] = cfg["reference"]
    return params


def main():
    os.umask(0o077)
    action = sys.argv[1]
    try:
        values = json.loads(sys.stdin.buffer.read(12_000_001))
        if not isinstance(values, dict):
            raise SettingError("invalid_voice_settings")
        if action == "get":
            data = public(read_settings())
        elif action == "set":
            data = save_settings(values)
        elif action == "preview":
            from audio import AudioError, pcm, tts

            text = values.pop("text", "")
            if not isinstance(text, str) or not 1 <= len(text.strip()) <= 240:
                raise SettingError("invalid_speech")
            try:
                clip = tts(text.strip(), config=update(read_settings(), values))
                pcm(clip, voice=True)
            except AudioError as exc:
                raise SettingError(str(exc)) from exc
            sys.stdout.buffer.write(clip)
            return
        else:
            raise SettingError("invalid_voice_settings")
        print(json.dumps({"ok": True, "data": data}, ensure_ascii=False))
    except SettingError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
    except (OSError, TypeError, ValueError):
        print(json.dumps({"ok": False, "error": "voice_settings_failed"}))


if __name__ == "__main__":
    main()
