"""Interva audio worker. Only the per-instance PulseAudio monitor is captured."""

import asyncio
import contextlib
import http.client
import io
import json
import os
import socket
import time
import wave
from pathlib import Path

import numpy as np
import sherpa_onnx as sherpa
from preferences import SettingError, read_settings, synthesis

ROOT = Path(__file__).resolve().parent
SOCKET = "/tmp/interva/voice.sock"
RELAY = "/run/interva-tts/vox.sock"
RATE = 16000
MAX_BYTES = 12000000


class AudioError(Exception):
    pass


class LocalSpeech(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(RELAY)


def tts(text=None, style="", config=None, timing=None):
    conn = LocalSpeech("localhost", timeout=120 if text else 10)
    try:
        if text is None:
            conn.request("GET", "/health")
        else:
            params = synthesis(config or read_settings(), text, style)
            body = json.dumps(params, ensure_ascii=False).encode()
            conn.request("POST", "/speak", body, {"Content-Type": "application/json"})
        response = conn.getresponse()
        if response.status != 200:
            raise AudioError("tts_busy" if response.status == 429 else "tts_unavailable")
        compute = response.getheader("X-Interva-Compute-Ms", "")
        if timing is not None and compute.isdigit() and len(compute) <= 6:
            timing["compute_ms"] = int(compute)
        data = response.read(MAX_BYTES + 1)
        if len(data) > MAX_BYTES:
            raise AudioError("audio_too_large")
        return data
    except (OSError, http.client.HTTPException) as exc:
        raise AudioError("tts_unavailable") from exc
    finally:
        conn.close()


def pcm(data, voice=False):
    try:
        with wave.open(io.BytesIO(data)) as wav:
            channels, width, rate, frames = wav.getparams()[:4]
            if width != 2 or channels not in (1, 2) or rate not in (16000, 48000):
                raise AudioError("expected_pcm16_wav_16k_or_48k")
            if voice and (channels != 1 or rate != 48000):
                raise AudioError("invalid_tts_format")
            if frames < rate // 10 or frames > rate * 120:
                raise AudioError("invalid_audio_duration")
            raw = wav.readframes(frames)
            if len(raw) != frames * channels * width:
                raise AudioError("truncated_wav")
    except (wave.Error, EOFError, ValueError) as exc:
        raise AudioError("invalid_wav") from exc
    if voice:
        return raw
    audio = np.frombuffer(raw, dtype="<i2").astype(np.float32).reshape(-1, channels).mean(axis=1) / 32768
    if rate == 48000:
        # Low-pass before decimating. The model takes normalized 16 kHz mono PCM.
        kernel = np.sinc(np.arange(-30, 31) * 0.30) * np.hamming(61)
        audio = np.convolve(audio, kernel / kernel.sum(), mode="same")[::3]
    return np.ascontiguousarray(audio, dtype=np.float32)


def trim_padding(raw):
    """Remove only quiet PCM at the outside of a synthesized phrase (48 kHz mono)."""
    samples = np.frombuffer(raw, dtype="<i2")
    # Use a low threshold and keep consonant onsets and natural pauses. Never
    # remove silence inside the phrase. One-shot previews keep the original WAV.
    audible = (samples > 80) | (samples < -80)
    if not audible.any():
        return raw
    first = max(0, int(audible.argmax()) - 48 * 75)
    last = len(samples) - max(0, int(audible[::-1].argmax()) - 48 * 125)
    return raw[first * 2 : last * 2]


class Recognizer:
    def __init__(self):
        models = ROOT / "models"
        self.model = sherpa.OfflineRecognizer.from_transducer(
            encoder=str(models / "encoder-epoch-99-avg-1.int8.onnx"),
            decoder=str(models / "decoder-epoch-99-avg-1.onnx"),
            joiner=str(models / "joiner-epoch-99-avg-1.int8.onnx"),
            tokens=str(models / "tokens.txt"),
            num_threads=2,
            provider="cpu",
            decoding_method="greedy_search",
        )
        self.models = models
        self.vad = None
        self.vad_key = None

    def detector(self, prefs):
        key = (prefs["min_speech"], prefs["min_silence"], prefs["max_speech"])
        if self.vad is not None and self.vad_key == key:
            self.vad.reset()
            return self.vad
        config = sherpa.VadModelConfig()
        config.silero_vad.model = str(self.models / "silero_vad.onnx")
        config.silero_vad.min_speech_duration = prefs["min_speech"]
        config.silero_vad.min_silence_duration = prefs["min_silence"]
        config.silero_vad.max_speech_duration = prefs["max_speech"]
        config.sample_rate = RATE
        self.vad = sherpa.VoiceActivityDetector(config, buffer_size_in_seconds=35)
        self.vad_key = key
        return self.vad

    def decode(self, samples):
        start = time.monotonic()
        pieces = []
        for offset in range(0, len(samples), RATE * 20):
            stream = self.model.create_stream()
            stream.accept_waveform(RATE, samples[offset : offset + RATE * 20])
            self.model.decode_stream(stream)
            pieces.append(stream.result.text.strip())
        return {
            "text": "".join(pieces),
            "duration": round(len(samples) / RATE, 3),
            "decode_ms": round((time.monotonic() - start) * 1000),
        }


async def terminate(proc):
    if proc.returncode is None:
        with contextlib.suppress(ProcessLookupError):
            proc.kill()
    await proc.wait()


class Audio:
    def __init__(self, recognizer):
        self.asr = recognizer
        self.decode_lock = asyncio.Lock()
        self.output = None
        self.capture = None
        self.listener = None
        self.barge = False
        self.pending = None
        self.phase = "idle"
        self.voice_detected = False

    async def decode(self, samples):
        if self.decode_lock.locked():
            raise AudioError("stt_busy")
        async with self.decode_lock:
            return await asyncio.to_thread(self.asr.decode, samples)

    def interrupt(self):
        active = bool(self.output and not self.output.done())
        if active:
            self.output.cancel()
        return {"interrupted": active}

    def ensure_monitor(self):
        if self.capture is None or self.capture.done():
            self.capture = asyncio.create_task(self.monitor())

    async def release_monitor(self):
        if self.capture and not self.listener and not self.output and not self.barge:
            task, self.capture = self.capture, None
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task

    def deliver(self, value):
        if self.listener and not self.listener.done():
            self.listener.set_result(value)
        elif self.barge and not isinstance(value, AudioError):
            self.pending = value
            asyncio.get_running_loop().call_later(15, self.expire, value)
        self.barge = False

    def expire(self, value):
        if self.pending is value:
            self.pending = None

    async def monitor(self):
        proc = None
        try:
            prefs = read_settings()
            vad = self.asr.detector(prefs)
            proc = await asyncio.create_subprocess_exec(
                "parec",
                "--device=interva_speaker.monitor",
                "--raw",
                "--rate=16000",
                "--channels=1",
                "--format=s16le",
                "--latency-msec=40",
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
            )
            consumed = 0
            while self.listener or self.output or self.barge:
                block = await asyncio.wait_for(proc.stdout.readexactly(1024), 5)
                vad.accept_waveform(np.frombuffer(block, dtype="<i2").astype(np.float32) / 32768)
                consumed += len(block) // 2
                self.voice_detected = vad.is_speech_detected()
                if prefs["barge_in"] and self.voice_detected and self.output and not self.barge:
                    self.barge = self.interrupt()["interrupted"]
                if not vad.empty():
                    segment = vad.front
                    samples = np.asarray(segment.samples, dtype=np.float32).copy()
                    tail = max(0, consumed - segment.start - len(samples))
                    vad.pop()
                    if self.listener or self.barge:
                        decoded = await self.decode(samples)
                        decoded["vad_tail_ms"] = round(1000 * tail / RATE)
                        self.deliver(decoded)
                        break
        except (
            asyncio.IncompleteReadError,
            TimeoutError,
            OSError,
            RuntimeError,
            AudioError,
            SettingError,
        ):
            self.deliver(AudioError("monitor_failed"))
        finally:
            self.voice_detected = False
            # A listener can arrive while we are waiting for the previous parec to exit.
            if self.capture is asyncio.current_task():
                self.capture = None
            if proc is not None:
                await terminate(proc)

    async def listen(self, seconds):
        if self.listener:
            raise AudioError("already_listening")
        if self.pending:
            result, self.pending = self.pending, None
            return result
        self.listener = asyncio.get_running_loop().create_future()
        self.ensure_monitor()
        try:
            result = await asyncio.wait_for(self.listener, seconds)
            if isinstance(result, AudioError):
                raise result
            return result
        except TimeoutError as exc:
            raise AudioError("listen_timeout") from exc
        finally:
            self.listener = None
            await self.release_monitor()

    async def open_player(self):
        return await asyncio.create_subprocess_exec(
            "pacat",
            "--playback",
            "--device=interva_voice",
            "--raw",
            "--format=s16le",
            "--channels=1",
            "--rate=48000",
            "--latency-msec=50",
            stdin=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )

    async def play(self, text, style):
        # Manual speak remains one clip. A conversation supplies a queue of phrases.
        queue = text if isinstance(text, asyncio.Queue) else asyncio.Queue()
        if isinstance(text, str):
            queue.put_nowait(text)
            queue.put_nowait(None)
        metrics = {"parts": 0, "tts_ms": 0, "audio_ms": 0}
        started = time.monotonic()
        prefs = read_settings()
        metrics["steps"] = prefs["steps"]
        proc = None

        async def prepare():
            part = await queue.get()
            if part is None:
                return None
            before = time.monotonic()
            stats = {}
            data = await asyncio.to_thread(tts, part, style, prefs, stats)
            raw = pcm(data, voice=True)
            if not isinstance(text, str):
                raw = trim_padding(raw)
            stats["total"] = round((time.monotonic() - before) * 1000)
            return raw, stats

        # A single player preserves order. Prefetch only the next clip, so a
        # cancelled turn never leaves a queue of generation jobs on the relay.
        self.phase = "synthesizing"
        future = asyncio.create_task(prepare())
        try:
            while True:
                clip = await future
                if clip is None:
                    break
                raw, stats = clip
                if proc is None:
                    proc = await self.open_player()
                    metrics["first_tts_ms"] = stats["total"]
                    if "compute_ms" in stats:
                        metrics["first_compute_ms"] = stats["compute_ms"]
                elif proc.returncode is not None:
                    raise AudioError("playback_failed")
                self.phase = "playing"
                future = asyncio.create_task(prepare())
                proc.stdin.write(raw)
                if not metrics["parts"]:
                    metrics["first_pcm_ms"] = round((time.monotonic() - started) * 1000)
                metrics["parts"] += 1
                metrics["audio_ms"] += round(len(raw) / 96)
                metrics["tts_ms"] += stats["total"]
                await asyncio.wait_for(proc.stdin.drain(), len(raw) / 96000 + 6)
            if proc is None:
                raise AudioError("empty_response")
            proc.stdin.close()
            await asyncio.wait_for(proc.wait(), 8)
            if proc.returncode:
                raise AudioError("playback_failed")
        except asyncio.CancelledError:
            return {"played": False, "interrupted": True, "device": "interva_mic", "timing": metrics}
        finally:
            future.cancel()
            await asyncio.gather(future, return_exceptions=True)
            if proc is not None:
                await terminate(proc)
        return {
            "played": True,
            "interrupted": False,
            "device": "interva_mic",
            "duration": metrics["audio_ms"] / 1000,
            "synthesis_ms": metrics["tts_ms"],
            "timing": metrics,
        }

    async def speak(self, text, style):
        if self.output or self.barge or self.voice_detected:
            raise AudioError("speech_busy")
        self.output = asyncio.create_task(self.play(text, style))
        self.ensure_monitor()
        try:
            return await self.output
        except asyncio.CancelledError:
            return {"played": False, "interrupted": True, "device": "interva_mic"}
        finally:
            self.output = None
            self.phase = "idle"
            await self.release_monitor()

    async def dispatch(self, p, reader):
        op = p.get("op")
        if op in ("local_status", "status"):
            info = {
                "stt": "x-asr-int8",
                "vad": "silero",
                "microphone": "interva_mic",
                "speaker": "interva_speaker",
                "output": self.phase,
                "listening": bool(self.listener),
                "speech_detected": self.voice_detected,
                "pending_speech": bool(self.pending or self.barge),
                "tts_relay": Path(RELAY).is_socket(),
            }
            if op == "status":
                try:
                    info["tts_ready"] = await asyncio.to_thread(tts) == b"ready"
                except AudioError:
                    info["tts_ready"] = False
            return info
        if op == "discard":
            # A stopped or muted call must not pass its last interruption to another listener.
            self.pending = None
            self.barge = False
            await self.release_monitor()
            return {"discarded": True}
        if op == "interrupt":
            result = self.interrupt()
            if result["interrupted"]:
                await asyncio.gather(self.output, return_exceptions=True)
            return result
        if op == "listen":
            seconds = p["timeout"] if "timeout" in p else read_settings()["listen_timeout"]
            if type(seconds) is not int or not 1 <= seconds <= 60:
                raise AudioError("invalid_timeout")
            return await self.listen(seconds)
        if op == "transcribe":
            size = p.get("size")
            if type(size) is not int or not 44 < size <= MAX_BYTES:
                raise AudioError("invalid_size")
            data = await asyncio.wait_for(reader.readexactly(size), 20)
            return await self.decode(pcm(data))
        if op == "speak":
            text, style = p.get("text"), p.get("style", "")
            if (
                not isinstance(text, str)
                or not text.strip()
                or len(text) > 240
                or not isinstance(style, str)
                or len(style) > 120
            ):
                raise AudioError("invalid_speech")
            return await self.speak(text, style)
        if op == "test":
            # No output or capture device is opened by the round trip.
            start = time.monotonic()
            sample = "你好，今天我们测试语音识别。"
            data = await asyncio.to_thread(tts, sample)
            elapsed = round((time.monotonic() - start) * 1000)
            result = await self.decode(pcm(data))
            if not result["text"]:
                raise AudioError("no_transcript")
            return {**result, "source": sample, "synthesis_ms": elapsed, "played": False}
        raise AudioError("invalid_audio_command")

    async def feed(self, reader, queue):
        # Newline-delimited JSON, one bounded reply per connection. EOF always
        # cancels the turn, even after the end marker while playback is draining.
        total = 0
        while True:
            line = await asyncio.wait_for(reader.readline(), 125)
            if not line:
                return
            item = json.loads(line)
            if item == {"end": True}:
                await queue.put(None)
                await reader.read(1)
                return
            part = item.get("text") if isinstance(item, dict) else None
            if not isinstance(part, str) or not part.strip() or total + len(part) > 240:
                raise AudioError("invalid_speech")
            total += len(part)
            await queue.put(part)

    async def handle(self, reader, writer):
        try:
            request = json.loads(await asyncio.wait_for(reader.readline(), 5))
            if not isinstance(request, dict):
                raise AudioError("invalid_audio_command")
            if request.get("op") in ("speak", "listen", "stream"):
                if request["op"] == "stream":
                    queue = asyncio.Queue(maxsize=241)
                    work = asyncio.create_task(self.speak(queue, ""))
                    disconnected = asyncio.create_task(self.feed(reader, queue))
                else:
                    work = asyncio.create_task(self.dispatch(request, reader))
                    disconnected = asyncio.create_task(reader.read(1))
                try:
                    done, _ = await asyncio.wait(
                        (work, disconnected), return_when=asyncio.FIRST_COMPLETED
                    )
                    if work not in done:
                        work.cancel()
                        await asyncio.gather(work, return_exceptions=True)
                        disconnected.result()
                        writer.close()
                        return
                    data = work.result()
                finally:
                    disconnected.cancel()
                    await asyncio.gather(disconnected, return_exceptions=True)
            else:
                data = await self.dispatch(request, reader)
            result = {"ok": True, "data": data}
        except (AudioError, SettingError) as exc:
            result = {"ok": False, "error": str(exc)}
        except (OSError, RuntimeError, ValueError, TypeError, AttributeError, EOFError):
            result = {"ok": False, "error": "audio_failed"}
        try:
            writer.write(json.dumps(result, ensure_ascii=False).encode())
            await writer.drain()
        finally:
            writer.close()


async def main():
    os.umask(0o077)
    audio = Audio(Recognizer())
    server = await asyncio.start_unix_server(audio.handle, SOCKET)
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(main())
