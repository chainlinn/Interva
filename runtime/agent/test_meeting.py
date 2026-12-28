"""No network, real GUI, vendor binary or account required."""

import os
import unittest
from unittest.mock import Mock, patch

import meeting


class MeetingTest(unittest.TestCase):
    def test_states(self):
        toolbar = "解除静音开启视频共享屏幕管理成员离开"
        for title, expected in [
            ("请等待主持人允许您加入会议", "waiting_room"),
            ("会议尚未开始", "not_started"),
            ("会议已锁定", "denied"),
            ("请输入会议密码", "password_required"),
            ("正在加入会议", "connecting"),
            ("入会前预览", "preview"),
            ("网络异常", "network_error"),
            ("会议号不存在", "invalid_code"),
            ("会议已结束", "ended"),
            ("腾讯会议", "in_meeting"),
        ]:
            with self.subTest(expected=expected):
                self.assertEqual(meeting.classify(title, toolbar), expected)
        self.assertEqual(meeting.classify(toolbar, ""), "attention")
        self.assertEqual(meeting.classify("腾讯会议", "聊天离开"), "attention")
        self.assertIsNone(meeting.target_match("腾讯会议", "123456789"))
        self.assertTrue(meeting.target_match("会议号：123-456-789", "123456789"))
        self.assertFalse(meeting.target_match("会议号：999-456-789", "123456789"))

    @patch.object(meeting, "pulse", return_value="interva_speaker")
    @patch.object(meeting, "set_mute", return_value=True)
    @patch.object(meeting, "inspect", return_value=("audio_choice", ("1", 389, 238, 502, 324), None))
    def test_connect_only_on_verified_dialog(self, inspect, mute, pulse):
        obs = {"active_window": Mock(return_value=None), "command": Mock()}
        code = "123456789"
        self.assertEqual(meeting.dispatch(obs, "connect", code)["state"], "attention")
        obs["command"].assert_not_called()
        obs["active_window"].return_value = ("1", 389, 238, 502, 324)
        self.assertEqual(meeting.dispatch(obs, "connect", code)["state"], "connecting")
        mute.assert_called_with(True)
        obs["command"].assert_called_once()
        image = Mock(size=(502, 324))
        obs["ocr"] = Mock(
            side_effect=["请选择会议音频的接入方式", "使用电脑音频", "请登录", "使用电脑音频"]
        )
        self.assertTrue(meeting.audio_choice(obs, image))
        self.assertFalse(meeting.audio_choice(obs, image))

    def test_only_numeric_target(self):
        for code in ("", "123456789&url=x", "123456789\n", "12345678", "123456789012", None):
            self.assertEqual(meeting.dispatch({}, "join", code)["state"], "invalid_request")

    @patch.object(meeting, "microphone", return_value=False)
    @patch.object(meeting, "set_mute")
    @patch.object(meeting.subprocess, "run")
    def test_login_no_action(self, launch, mute, microphone):
        for account in meeting.LOGIN:
            obs = {"observe": Mock(return_value=(account, None, None, None))}
            self.assertEqual(meeting.dispatch(obs, "join", "123456789")["state"], "login_required")
        launch.assert_not_called()
        mute.assert_not_called()

    @patch.dict(os.environ, {"DBUS_SESSION_BUS_ADDRESS": "unix:path=/test"})
    @patch.object(meeting.Path, "glob", return_value=[])
    @patch.object(meeting, "set_mute")
    @patch.object(meeting.subprocess, "run")
    def test_launch_preconditions(self, launch, mute, devices):
        w = ("1", 100, 100, 722, 482)
        obs = {"observe": lambda: ("ready", w, None, None), "active_window": Mock(return_value=w)}
        launch.return_value.returncode = 0
        mute.return_value = False
        self.assertEqual(meeting.dispatch(obs, "join", "123456789")["state"], "audio_unavailable")
        mute.return_value = True
        obs["active_window"].side_effect = [w, None, w, w]
        self.assertEqual(meeting.dispatch(obs, "join", "123456789")["state"], "attention")
        launch.assert_not_called()
        self.assertEqual(meeting.dispatch(obs, "join", "123456789")["state"], "submitted")
        mute.assert_called_with(True)
        launch.assert_called_once()
        self.assertEqual(
            launch.call_args.args[0],
            [meeting.LAUNCHER, "wemeet://page/inmeeting?meeting_code=123456789"],
        )


if __name__ == "__main__":
    unittest.main()
