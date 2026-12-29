"""Synthetic only. No dependency on X11, Pillow, tmeet, or a live lock."""

import json
import unittest
from unittest.mock import MagicMock, patch

if __package__:
    from . import interview_desktop as ui
else:
    import interview_desktop as ui


CODE = "0123456789"
MAIN = ("10", 100, 70, 962, 642)
DETAILS = ("11", 116, 130, 384, 400)
POP = ("12", 850, 530, 196, 118)
HOME = ("13", 150, 120, 722, 482)


class SyntheticDesktop(unittest.TestCase):
    def setUp(self):
        self.active = MAIN
        self.windows = [MAIN]
        self.popup = POP
        self.popup_active = False
        self.no_active = False
        self.root_value = ui.ct.c_ulong(0)
        self.input_focus = 1
        self.x11 = MagicMock()
        self.x11.XOpenDisplay.return_value = 1000
        self.x11.XDefaultRootWindow.return_value = 100
        self.x11.XInternAtom.return_value = 50
        self.x11.XGetWindowProperty.side_effect = self.read_property
        self.x11.XGetInputFocus.side_effect = self.read_focus
        self.enterContext(patch.object(ui.ct, "CDLL", return_value=self.x11))
        self.pid = {}
        self.clicks = []
        self.labels = {
            ui.DETAIL: "会议详情",
            ui.END: "结束会议",
            ui.LEAVE: "离开会议",
            (866, 595, 944, 625): "结束会议",
            (0, 613, 842, 638): "静音聊天录制更多",
            **dict.fromkeys(ui.NUMBER, "012-3456-789"),
        }
        self.home_state = "ready"
        self.frame = MagicMock(size=(1280, 800))
        self.strip = self.frame.crop.return_value.crop.return_value.convert.return_value
        self.strip.width, self.strip.height = 21, 16
        self.strip.getdata.return_value = [(220, 55, 60)] * 336
        images = MagicMock()
        images.open.return_value = self.frame
        obs = {
            "APP": "/fake/app",
            "Image": images,
            "command": self.command,
            "ocr": self.ocr,
            "active_window": lambda: self.active,
            "observe": lambda: (self.home_state, HOME, None, None),
        }
        self.enterContext(patch.dict(ui.os.environ, {"INTERVA_VERIFIED_HOST_CODE": CODE}))
        self.enterContext(patch.object(ui.os, "readlink", return_value="/fake/app"))
        self.enterContext(patch.object(ui.time, "sleep"))
        self.lock = self.enterContext(patch.object(ui.fcntl, "flock"))
        self.enterContext(patch.object(ui, "open", create=True))
        self.load = self.enterContext(patch.object(ui.runpy, "run_path", return_value=obs))
        self.change_on = None
        self.cover = False
        self.on_final_pointer = None

    def read_property(
        self,
        connection,
        root,
        prop,
        offset,
        length,
        delete,
        requested,
        kind,
        fmt,
        count,
        remaining,
        data,
    ):
        self.assertEqual((root, prop, requested), (100, 50, 33))
        kind.value, fmt.value, count.value = 33, 32, 1
        data._obj.contents = self.root_value
        return 0

    def read_focus(self, connection, focus, revert):
        focus.value = self.input_focus
        return 1

    def ocr(self, image, box, psm):
        self.assertEqual(psm, 7)
        if self.change_on == box:
            self.active = None
        return self.labels[box]

    def command(self, cmd, *args):
        if cmd == "scrot":
            return b"fake"
        self.assertEqual(cmd, "xdotool")
        op = args[0]
        if op == "getwindowpid":
            return self.pid.get(args[1], b"77")
        if op == "getwindowgeometry":
            window = next(w for w in self.windows if w[0] == args[-1])
            return ("X=%d\nY=%d\nWIDTH=%d\nHEIGHT=%d" % window[1:]).encode()
        if op == "search":
            self.assertEqual(args[1:], ("--onlyvisible", "--class", "wemeetapp"))
            return "\n".join(w[0] for w in self.windows).encode()
        if op == "mousemove":
            self.point = tuple(map(int, args[1:]))
        elif op == "getmouselocation":
            x, y = self.point
            wid = next(
                i for i, a, b, w, h in reversed(self.windows) if a <= x < a + w and b <= y < b + h
            )
            if wid == "12" and self.on_final_pointer:
                self.on_final_pointer()
            if self.cover and wid == "12":
                wid = "99"
            return f"X={x}\nY={y}\nWINDOW={wid}".encode()
        elif op == "click":
            self.clicks.append(self.point)
            if self.point == (149, 117):
                self.windows.append(DETAILS)
                self.active = DETAILS
            elif self.point == (620, 100):
                self.windows.remove(DETAILS)
                self.active = MAIN
            elif self.point == (1005, 680):
                self.windows.append(self.popup)
                if self.no_active:
                    self.active = None
                elif self.popup_active:
                    self.active = self.popup
            elif self.point == (948, 572):
                self.windows = [HOME]
                self.active = HOME
        else:
            self.fail(op)
        return b""

    def request(self, action="leave"):
        return ui.execute(json.dumps({"action": action, "code": CODE}).encode())

    def test_verify(self):
        self.assertEqual(self.request("verify"), {"ok": True})
        self.lock.assert_called_once()
        self.assertEqual(self.clicks, [(149, 117), (620, 100)])

    def test_leave(self):
        self.assertEqual(self.request(), {"ok": True})
        self.assertEqual(self.clicks, [(149, 117), (620, 100), (1005, 680), (948, 572)])

    def test_active_popup(self):
        self.popup_active = True
        self.assertEqual(self.request(), {"ok": True})

    def test_explicit_no_active_and_edge_bars(self):
        self.no_active = True
        self.labels[ui.END] = "|结束会议"
        self.labels[(866, 595, 944, 625)] = "结束会议|"
        self.assertEqual(self.request(), {"ok": True})
        self.assertEqual(self.clicks[-1], (948, 572))
        self.assertGreater(self.x11.XGetInputFocus.call_count, 1)
        self.assertEqual(self.x11.XFree.call_count, self.x11.XCloseDisplay.call_count)

    def test_hidden_foreign_active(self):
        self.no_active = True
        self.root_value.value = 88
        self.refuse_confirmation()

    def test_foreign_input_focus(self):
        self.no_active = True
        self.input_focus = 88
        self.refuse_confirmation()

    def test_missing_property(self):
        self.no_active = True
        self.x11.XGetWindowProperty.side_effect = None
        self.x11.XGetWindowProperty.return_value = 0
        self.refuse_confirmation()

    def test_failed_display(self):
        self.no_active = True
        self.x11.XOpenDisplay.return_value = None
        self.refuse_confirmation()

    def test_no_active_wrong_pid(self):
        self.no_active = True
        self.pid[POP[0]] = b"79"
        self.refuse_confirmation()

    def test_focus_changes_at_last_check(self):
        self.no_active = True
        self.on_final_pointer = lambda: setattr(self, "input_focus", 88)
        self.refuse_confirmation()
        self.assertEqual(self.input_focus, 88)

    def test_foreign_active_at_last_check(self):
        self.no_active = True
        self.on_final_pointer = lambda: setattr(self.root_value, "value", 88)
        self.refuse_confirmation()
        self.assertEqual(self.root_value.value, 88)

    def test_pid_changes_at_last_check(self):
        self.no_active = True
        self.on_final_pointer = lambda: self.pid.update({POP[0]: b"89"})
        self.refuse_confirmation()
        self.assertEqual(self.pid[POP[0]], b"89")

    def test_main_pid_changes_at_last_check(self):
        self.no_active = True
        self.on_final_pointer = lambda: self.pid.update({MAIN[0]: b"89"})
        self.refuse_confirmation()
        self.assertEqual(self.pid[MAIN[0]], b"89")

    def test_menu_text_changes_on_hover(self):
        self.no_active = True

        def read(image, box, psm):
            if box == ui.END and self.point == (948, 572):
                return "结束|会议"
            return self.ocr(image, box, psm)

        self.load.return_value["ocr"] = read
        self.refuse_confirmation()

    def test_no_active_not_allowed_before_menu(self):
        self.active = None
        self.assertFalse(self.request()["ok"])
        self.x11.XOpenDisplay.assert_not_called()
        self.assertEqual(self.clicks, [])

    def test_invalid(self):
        for code in (None, 123456789, "０" * 9, "1" * 8, "1" * 12, CODE + "\n"):
            self.assertEqual(
                ui.execute(json.dumps(dict(action="verify", code=code)).encode()),
                {"ok": False, "error": "invalid_request"},
            )
        self.assertFalse(ui.execute(b'{"action":"verify","action":"leave","code":"0123456789"}')["ok"])
        self.load.assert_not_called()

    def test_missing_authorization(self):
        del ui.os.environ["INTERVA_VERIFIED_HOST_CODE"]
        self.assertFalse(self.request()["ok"])
        self.load.assert_not_called()

    def test_ambiguous_number(self):
        self.labels[ui.NUMBER[0]] = "987654321"
        self.assertFalse(self.request()["ok"])
        self.assertEqual(len(self.clicks), 1)

    def test_recording(self):
        for text in ("", "结束录制", "聊天云录制更多", "聊天录制中更多", "录制结束录制", "未知录制"):
            self.labels[(0, 613, 842, 638)] = text
            self.assertEqual(self.request("verify")["error"], "meeting_recording_unverified")

    def test_changed_pixels(self):
        self.frame.crop.return_value.crop.return_value.tobytes.side_effect = [b"before", b"after"]
        self.assertFalse(self.request()["ok"])
        self.assertEqual(self.clicks, [])

    def test_wrong_authorization(self):
        ui.os.environ["INTERVA_VERIFIED_HOST_CODE"] = "999999999"
        self.assertEqual(self.request()["error"], "meeting_host_unverified")
        self.load.assert_not_called()

    def test_focus_change(self):
        self.change_on = ui.DETAIL
        self.assertFalse(self.request()["ok"])
        self.assertEqual(self.clicks, [])

    def test_stale_popup(self):
        self.windows.append(POP)
        self.assertFalse(self.request()["ok"])
        self.assertEqual(len(self.clicks), 3)

    def test_bad_geometry(self):
        self.popup = ("12", 50, 50, 196, 118)
        self.refuse_confirmation()

    def test_foreign_process(self):
        self.pid["12"] = b"78"
        self.refuse_confirmation()

    def test_missing_lower(self):
        self.labels[ui.LEAVE] = ""
        self.refuse_confirmation()

    def test_wrong_upper(self):
        self.labels[ui.END] = "离开会议"
        self.refuse_confirmation()

    def test_not_red(self):
        self.strip.getdata.return_value = [(120, 120, 120)] * 336
        self.refuse_confirmation()

    def test_covered(self):
        self.cover = True
        self.refuse_confirmation()

    def test_focus_after_ocr(self):
        self.change_on = ui.LEAVE
        self.refuse_confirmation()

    def refuse_confirmation(self):
        self.assertFalse(self.request()["ok"])
        self.assertEqual(len(self.clicks), 3)

    def test_home_required(self):
        self.home_state = "attention"
        self.assertEqual(self.request()["error"], "meeting_end_unconfirmed")
        self.assertEqual(len(self.clicks), 4)

    def test_safe_error(self):
        self.load.side_effect = OSError(CODE)
        self.assertEqual(self.request(), {"ok": False, "error": "meeting_desktop_unavailable"})


if __name__ == "__main__":
    unittest.main()
