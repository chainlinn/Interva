"""Model-free regression tests. No network, microphone or private data."""

import asyncio
import base64
import io
import sys
import tempfile
import unittest
import wave
from pathlib import Path
from unittest.mock import AsyncMock, Mock, patch

import preferences

# Keep NumPy's imports intact while substituting only the optional model backend.
sys.modules["sherpa_onnx"] = Mock()
import audio


def fixture(rate=48000, channels=1, width=2):
    data = io.BytesIO()
    with wave.open(data, "wb") as wav:
        wav.setparams((channels, width, rate, 0, "NONE", ""))
        wav.writeframes(bytes(rate * width * channels))
    return data.getvalue()


class PreferencesTest(unittest.TestCase):
    def test_private_clone_and_removal(self):
        with (
            tempfile.TemporaryDirectory() as home,
            patch.object(preferences, "PROFILE", Path(home) / ".interva" / "voice.json"),
        ):
            ref = base64.b64encode(fixture()).decode()
            voice = preferences.save_settings(
                {"mode": "clone", "reference": ref, "steps": 6, "cfg": 2.7}
            )
            self.assertNotIn("reference", voice)
            self.assertEqual(voice["reference_seconds"], 1.0)
            self.assertEqual(preferences.PROFILE.stat().st_mode & 0o777, 0o600)
            params = preferences.synthesis(preferences.read_settings(), "hi")
            self.assertEqual(params["reference"], ref)
            self.assertEqual(params["steps"], 6)
            self.assertEqual(params["cfg"], 2.7)
            with self.assertRaises(preferences.SettingError):
                preferences.save_settings({"mode": "clone", "reference": "not a wav"})
            self.assertEqual(preferences.read_settings()["reference"], ref)
            preferences.save_settings({"mode": "design", "style": "soft"})
            params = preferences.synthesis(preferences.read_settings(), "hi")
            self.assertNotIn("reference", params)
            self.assertEqual(params["style"], "soft")
            cleared = preferences.save_settings({"remove_reference": True, "mode": "default"})
            self.assertFalse(cleared["has_reference"])
            self.assertNotIn("reference", preferences.read_settings())

    def test_invalid_values(self):
        for bad in [
            {"mode": "clone"},
            {"mode": "other"},
            {"steps": True},
            {"steps": 4.5},
            {"cfg": 5},
            {"cfg": float("nan")},
            {"style": "a" * 121},
            {"min_silence": 0},
            {"barge_in": 1},
            {"max_speech": 31},
            {"listen_timeout": 62},
            {"reference": "abc"},
            {"extra": "bad"},
        ]:
            with self.subTest(bad=bad), self.assertRaises(preferences.SettingError):
                preferences.update({}, bad)


class AudioTest(unittest.IsolatedAsyncioTestCase):
    def test_wav(self):
        self.assertEqual(len(audio.pcm(fixture(), voice=True)), 96000)
        for rate in (16000, 48000):
            self.assertEqual(len(audio.pcm(fixture(rate, 2))), 16000)
        for data in (b"not wav", fixture(44100), fixture(width=1), fixture()[:-2]):
            with self.assertRaises(audio.AudioError):
                audio.pcm(data)
        with self.assertRaises(audio.AudioError):
            audio.pcm(fixture(16000), voice=True)

    async def test_status_and_diagnostic_never_open_devices(self):
        worker = audio.Audio(Mock())
        worker.asr.decode.return_value = {"text": "test"}
        with (
            patch.object(audio, "tts", return_value=fixture()) as synth,
            patch.object(asyncio, "create_subprocess_exec") as device,
        ):
            status = await worker.dispatch({"op": "local_status"}, None)
            self.assertNotIn("tts_ready", status)
            synth.assert_not_called()
            result = await worker.dispatch({"op": "test"}, None)
            self.assertFalse(result["played"])
            synth.assert_called_once()
            device.assert_not_called()
            synth.side_effect = audio.AudioError("tts_unavailable")
            self.assertFalse((await worker.dispatch({"op": "status"}, None))["tts_ready"])

    async def test_interruption_and_timeout_release_capture(self):
        worker = audio.Audio(Mock())
        started = asyncio.Event()

        async def play(*args):
            started.set()
            await asyncio.Event().wait()

        worker.play = play
        worker.monitor = asyncio.Event().wait
        job = asyncio.create_task(worker.speak("test", ""))
        await asyncio.wait_for(started.wait(), 1)
        with self.assertRaisesRegex(audio.AudioError, "speech_busy"):
            await worker.speak("second", "")
        self.assertTrue((await worker.dispatch({"op": "interrupt"}, None))["interrupted"])
        self.assertTrue((await job)["interrupted"])
        self.assertFalse(worker.interrupt()["interrupted"])
        with self.assertRaisesRegex(audio.AudioError, "listen_timeout"):
            await worker.listen(0.01)
        self.assertIsNone(worker.capture)
        self.assertIsNone(worker.listener)

    async def test_barge_in_is_consumed_once_and_expires(self):
        worker = audio.Audio(Mock())
        worker.barge = True
        old = {"text": "one"}
        worker.deliver(old)
        self.assertIs(await worker.listen(1), old)
        self.assertIsNone(worker.pending)
        worker.barge = True
        new = {"text": "two"}
        worker.deliver(new)
        worker.expire(old)
        self.assertIs(worker.pending, new)
        worker.expire(new)
        self.assertIsNone(worker.pending)

    async def test_invalid_requests(self):
        worker = audio.Audio(Mock())
        worker.play = AsyncMock()
        for request in (
            {"op": "speak", "text": " "},
            {"op": "speak", "text": "x" * 241},
            {"op": "transcribe", "size": 12000001},
            {"op": "listen", "timeout": True},
            {"op": "listen", "timeout": 61},
            {"op": "shell"},
        ):
            with self.assertRaises(audio.AudioError):
                await worker.dispatch(request, None)
        worker.play.assert_not_awaited()


if __name__ == "__main__":
    unittest.main()
