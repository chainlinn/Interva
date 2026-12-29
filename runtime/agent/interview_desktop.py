#!/usr/bin/python3
"""Pinned Linux Wemeet UI. The booking caller owns API authorization.

Only for a system booking with a fresh creator + host check, pass its verified
code in INTERVA_VERIFIED_HOST_CODE for this invocation. This binds the request
and UI to the caller's selection. It is not authentication of the OS user.
"""

import ctypes as ct
import fcntl
import io
import json
import os
import re
import runpy
import sys
import time


DETAIL = (26, 33, 85, 61)
NUMBER = ((77, 45, 168, 69), (81, 46, 162, 68), (22, 44, 172, 70))
END = (38, 26, 158, 58)
LEAVE = (38, 62, 158, 98)


class Refused(Exception):
    pass


def require(condition, reason="meeting_window_unverified"):
    if not condition:
        raise Refused(reason)


def onscreen(window):
    _, x, y, w, h = window
    return 0 <= x < x + w <= 1280 and 0 <= y < y + h <= 800


def fields(raw):
    return dict(line.split("=", 1) for line in raw.splitlines() if "=" in line)


def check_number(obs, image, code):
    # A narrow crop can miss digits. Never accept two different plausible IDs.
    numbers = set()
    for box in NUMBER:
        text = obs["ocr"](image, box, 7)
        digits = re.sub(r"[^0-9]", "", text)
        if len(digits) >= 9:
            numbers.add(digits)
    require(numbers == {code}, "meeting_target_unverified")


def check_recording(text):
    # observe.ocr strips whitespace. Require an isolated idle label between
    # known neighbouring controls, not the suffix of an unknown recording state.
    idle = re.search(
        r"(?:^|聊天|共享屏幕|邀请|管理成员|应用|文档|字幕|反应)录制"
        r"(?=$|更多|应用|文档|字幕|反应|聊天|设置|举手)",
        text,
    )
    require(idle and text.count("录制") == 1 and "云录" not in text, "meeting_recording_unverified")


def no_active_window(main_id, menu_id):
    # active_window() also returns None for foreign apps. Read the unfiltered
    # EWMH property through the X11 runtime already required by xdotool.
    x = ct.CDLL("libX11.so.6")
    display, xid, ptr = ct.c_void_p, ct.c_ulong, ct.POINTER
    x.XOpenDisplay.argtypes = [ct.c_char_p]
    x.XOpenDisplay.restype = display
    x.XCloseDisplay.argtypes = [display]
    x.XDefaultRootWindow.argtypes = [display]
    x.XDefaultRootWindow.restype = xid
    x.XInternAtom.argtypes = [display, ct.c_char_p, ct.c_int]
    x.XInternAtom.restype = xid
    x.XGetWindowProperty.argtypes = [
        display,
        xid,
        xid,
        ct.c_long,
        ct.c_long,
        ct.c_int,
        xid,
        ptr(xid),
        ptr(ct.c_int),
        ptr(ct.c_ulong),
        ptr(ct.c_ulong),
        ptr(ptr(ct.c_ulong)),
    ]
    x.XGetInputFocus.argtypes = [display, ptr(xid), ptr(ct.c_int)]
    x.XFree.argtypes = [ct.c_void_p]
    connection = x.XOpenDisplay(None)
    require(connection)
    data = ptr(ct.c_ulong)()
    try:
        root = x.XDefaultRootWindow(connection)
        prop = x.XInternAtom(connection, b"_NET_ACTIVE_WINDOW", 1)
        require(root and prop)
        kind, fmt, count, remaining = xid(), ct.c_int(), ct.c_ulong(), ct.c_ulong()
        window_type = 33  # XA_WINDOW, X11/Xatom.h
        status = x.XGetWindowProperty(
            connection, root, prop, 0, 1, 0, window_type, kind, fmt, count, remaining, ct.byref(data)
        )
        # Only an explicit single WINDOW value of None proves no active client.
        if not (
            status == 0
            and kind.value == window_type
            and fmt.value == 32
            and count.value == 1
            and remaining.value == 0
            and data
            and data[0] == 0
        ):
            return False
        focus, revert = xid(), ct.c_int()
        return bool(
            x.XGetInputFocus(connection, focus, revert)
            and focus.value in (0, 1, root, int(main_id), int(menu_id))
        )
    finally:
        if data:
            x.XFree(data)
        x.XCloseDisplay(connection)


def end_label(text):
    return text.strip("|") == "结束会议"


def red_button(image):
    # Check the fill on both sides of the text, not just red glyphs or a border.
    for x in (36, 139):
        strip = image.crop((x, 34, x + 21, 50)).convert("RGB")
        red = sum(r >= 170 and r - max(g, b) >= 65 for r, g, b in strip.getdata())
        if red < strip.width * strip.height * 0.6:
            return False
    return True


class Desktop:
    def __init__(self, obs):
        self.obs = obs
        self.meeting = obs["active_window"]()
        require(self.meeting and self.meeting[3:] == (962, 642) and onscreen(self.meeting))
        self.pid = self.owner(self.meeting[0])

    def xdo(self, *args):
        return self.obs["command"]("xdotool", *args).decode("ascii").strip()

    def owner(self, wid):
        pid = self.xdo("getwindowpid", wid)
        require(pid.isdigit() and os.readlink("/proc/" + pid + "/exe") == self.obs["APP"])
        return pid

    def foreground(self, window, target=None):
        require(self.obs["active_window"]() == window)
        if window is None:
            # Only the newly discovered end menu may have no active window.
            require(target and target[3:] == (196, 118) and target[0] != self.meeting[0])
            require(no_active_window(self.meeting[0], target[0]))
        else:
            require(self.owner(window[0]) == self.pid)

    def geometry(self, wid):
        require(self.owner(wid) == self.pid)
        data = fields(self.xdo("getwindowgeometry", "--shell", wid))
        return (wid, *(int(data[k]) for k in ("X", "Y", "WIDTH", "HEIGHT")))

    def visible(self):
        ids = set(self.xdo("search", "--onlyvisible", "--class", "wemeetapp").splitlines())
        require(ids and all(w.isdigit() for w in ids))
        return ids

    def capture(self, window, active):
        self.foreground(active, window)
        _, x, y, w, h = window
        frame = self.obs["Image"].open(io.BytesIO(self.obs["command"]("scrot", "--format", "png", "-")))
        require(frame.size == (1280, 800) and onscreen(window))
        image = frame.crop((x, y, x + w, y + h))
        self.foreground(active, window)
        return image

    def unchanged(self, window, active, image, boxes):
        # OCR can take longer than a UI transition even with unchanged focus.
        fresh = self.capture(window, active)
        for box in boxes:
            require(fresh.crop(box).tobytes() == image.crop(box).tobytes())

    def point(self, window, dx, dy, active, click=False):
        self.foreground(active, window)
        if window != active:
            require(self.geometry(window[0]) == window)
        x, y = str(window[1] + dx), str(window[2] + dy)
        self.xdo("mousemove", x, y)
        if not click:
            time.sleep(0.18)
            self.foreground(active, window)
            return
        self.click_at(window, x, y, active)

    def click_at(self, window, x, y, active, *, menu_windows=None):
        # In particular, a non-active popup may have been covered or dismissed.
        pointer = fields(self.xdo("getmouselocation", "--shell"))
        require((pointer["WINDOW"], pointer["X"], pointer["Y"]) == (window[0], x, y))
        if menu_windows is not None:
            require(self.visible() == menu_windows and self.geometry(self.meeting[0]) == self.meeting)
        if window != active or menu_windows is not None:
            require(self.geometry(window[0]) == window)
        self.foreground(active, window)
        self.xdo("click", "1")

    def verify_target(self, code):
        main = self.meeting
        self.point(main, 370, 48, main)
        image = self.capture(main, main)
        require("会议详情" in self.obs["ocr"](image, DETAIL, 7))
        self.unchanged(main, main, image, (DETAIL,))
        self.point(main, 49, 47, main, click=True)
        time.sleep(0.3)
        panel = self.obs["active_window"]()
        require(
            panel
            and panel[0] != main[0]
            and onscreen(panel)
            and panel[3] == 384
            and 300 <= panel[4] <= 520
        )
        panel_image = self.capture(panel, panel)
        check_number(self.obs, panel_image, code)
        self.unchanged(panel, panel, panel_image, NUMBER)
        require(
            not (
                panel[1] <= main[1] + 520 < panel[1] + panel[3]
                and panel[2] <= main[2] + 30 < panel[2] + panel[4]
            )
        )
        self.point(main, 520, 30, panel, click=True)
        time.sleep(0.18)
        self.foreground(main)

    def run(self, action, code):
        self.verify_target(code)
        main = self.meeting
        w, h = main[3:]
        self.point(main, 370, 48, main)
        image = self.capture(main, main)
        exit_box = (w - 96, h - 47, w - 18, h - 17)
        exit_text = self.obs["ocr"](image, exit_box, 7)
        if action == "verify":
            # Only a verified organizer can see the End Meeting control.
            require(end_label(exit_text), "meeting_host_unverified")
            controls = (0, h - 29, w - 120, h - 4)
            check_recording(self.obs["ocr"](image, controls, 7))
            self.unchanged(main, main, image, (exit_box, controls))
            return
        require(action == "leave" and end_label(exit_text), "meeting_host_unverified")
        before = self.visible()
        require(main[0] in before)
        self.unchanged(main, main, image, (exit_box,))
        self.point(main, w - 57, h - 32, main, click=True)
        time.sleep(0.3)
        self.confirm_end(before)
        self.wait_home()

    def confirm_end(self, before):
        main = self.meeting
        visible = self.visible()
        new = visible - before
        require(main[0] in visible and len(new) == 1)
        popup = self.geometry(next(iter(new)))
        _, x, y, w, h = popup
        right, bottom = main[1] + main[3], main[2] + main[4]
        require(
            onscreen(popup)
            and (w, h) == (196, 118)
            and x <= right - 57 < x + w
            and bottom - 118 <= y + h <= bottom - 17
        )
        active = self.obs["active_window"]()
        require(active in (main, popup, None) and self.geometry(main[0]) == main)
        # Hover can change the fill. Re-read both labels in the hovered state
        # and pin that frame until the final pointer and foreground checks.
        self.check_end_menu(popup, active)
        self.point(popup, 98, 42, active)
        image = self.check_end_menu(popup, active)
        self.unchanged(popup, active, image, (END, LEAVE))
        self.click_at(popup, str(x + 98), str(y + 42), active, menu_windows=visible)

    def check_end_menu(self, popup, active):
        image = self.capture(popup, active)
        require(
            red_button(image)
            and end_label(self.obs["ocr"](image, END, 7))
            and self.obs["ocr"](image, LEAVE, 7) == "离开会议",
            "meeting_end_unverified",
        )
        return image

    def wait_home(self):
        for _ in range(10):
            time.sleep(0.3)
            home = self.obs["active_window"]()
            if home and home[3:] == (722, 482) and onscreen(home):
                self.foreground(home)
                state, window, _, _ = self.obs["observe"]()
                require(
                    state == "ready" and window == home and self.meeting[0] not in self.visible(),
                    "meeting_end_unconfirmed",
                )
                self.foreground(home)
                return
        raise Refused("meeting_end_unconfirmed")


def unique_object(pairs):
    value = dict(pairs)
    require(len(value) == len(pairs), "invalid_request")
    return value


def execute(raw):
    try:
        require(len(raw) <= 512, "invalid_request")
        try:
            request = json.loads(raw, object_pairs_hook=unique_object)
        except ValueError:
            raise Refused("invalid_request") from None
        require(isinstance(request, dict) and set(request) == {"action", "code"}, "invalid_request")
        action, code = request["action"], request["code"]
        require(
            action in ("verify", "leave")
            and isinstance(code, str)
            and re.fullmatch(r"[0-9]{9,11}", code),
            "invalid_request",
        )
        if action == "leave":
            require(
                os.environ.pop("INTERVA_VERIFIED_HOST_CODE", None) == code, "meeting_host_unverified"
            )
        with open("/tmp/interva/observe.lock", "a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            obs = runpy.run_path("/usr/local/bin/interva-observe")
            Desktop(obs).run(action, code)
        return {"ok": True}
    except Refused as error:
        return {"ok": False, "error": str(error)}
    except Exception:
        return {"ok": False, "error": "meeting_desktop_unavailable"}


if __name__ == "__main__":
    print(json.dumps(execute(sys.stdin.buffer.read(513))))
