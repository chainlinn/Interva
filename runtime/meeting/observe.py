#!/usr/bin/python3
"""Observe the pinned WeCom login UI locally. Only return allowlisted states."""
import fcntl
import io
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

import zxingcpp
from PIL import Image, ImageOps

APP = '/opt/wemeet/bin/wemeetapp'


def command(*args):
    return subprocess.check_output(args, stderr=subprocess.DEVNULL, timeout=5)


def active_window():
    try:
        wid = command('xdotool', 'getactivewindow').decode().strip()
        pid = command('xdotool', 'getwindowpid', wid).decode().strip()
        if not pid.isdigit() or os.readlink('/proc/' + pid + '/exe') != APP:
            return None
        raw = command('xdotool', 'getwindowgeometry', '--shell', wid).decode()
        data = dict(line.split('=', 1) for line in raw.splitlines() if '=' in line)
        return (wid, *(int(data[k]) for k in ('X', 'Y', 'WIDTH', 'HEIGHT')))
    except (OSError, ValueError, KeyError, subprocess.SubprocessError):
        return None


def running():
    for path in Path('/proc').glob('[0-9]*/exe'):
        try:
            if os.readlink(path) == APP:
                return True
        except OSError:
            continue
    return False


def ocr(image, box, psm=11):
    region = image.crop(box).convert('L')
    region = region.resize((region.width * 3, region.height * 3), Image.Resampling.LANCZOS)
    if region.getpixel((0, 0)) < 110:
        region = ImageOps.invert(region)
    data = io.BytesIO()
    region.save(data, format='PNG')
    result = subprocess.run(['tesseract', 'stdin', 'stdout', '-l', 'chi_sim', '--psm', str(psm)],
                            input=data.getvalue(), stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, timeout=8, check=True)
    return re.sub(r'\s+', '', result.stdout.decode())


def classify(text, qr=False):
    if any(w in text for w in ('其他设备登录', '重新登录', '登录已失效', '登录过期', '被迫下线')):
        return 'reauth_required'
    if '服务协议' in text and '不同意' in text and '隐私' in text:
        return 'consent'
    if '企业微信登录' in text or '企业微信扫' in text:
        if any(w in text for w in ('过期', '失效', '刷新', '已取消')):
            return 'expired'
        if any(w in text for w in ('扫码成功', '已扫码', '已扫描', '确认登录', '手机端确认')):
            return 'confirm'
        if qr:
            return 'scan'
    if '其他登录方式' in text and '企业微信' in text:
        return 'login_required'
    if '登录' not in text.replace('已登录', '') and not qr:
        groups = [('加入会议',), ('快速会议',), ('预定会议', '预约会议'), ('历史会议',)]
        if sum(any(word in text for word in group) for group in groups) >= 2:
            return 'ready'
    return 'attention'


def codes(image):
    return zxingcpp.read_barcodes(image.convert('L'), formats=zxingcpp.BarcodeFormat.QRCode)


def qr_grid(image, code):
    # Sample the original symbol at module centres. No URL or decoded payload is exported.
    pos = code.position
    points = (pos.top_left, pos.top_right, pos.bottom_left, pos.bottom_right)
    box = (min(p.x for p in points), min(p.y for p in points),
           max(p.x for p in points), max(p.y for p in points))
    symbol = image.crop(box).convert('L')
    for size in range(21, min(symbol.size) + 1, 4):
        grid = symbol.resize((size, size), Image.Resampling.NEAREST).point(lambda v: 255 if v >= 145 else 0)
        full = ImageOps.expand(grid, border=4, fill=255)
        check = full.resize((full.width * 4, full.height * 4), Image.Resampling.NEAREST)
        found = codes(check)
        if len(found) == 1 and found[0].bytes == code.bytes:
            return full
    return None


def observe():
    window = active_window()
    if not window:
        return ('attention' if running() else 'stopped'), None, None, None
    _, x, y, w, h = window
    if x < 0 or y < 0 or min(w, h) < 100 or x + w > 1280 or y + h > 800:
        return 'attention', window, None, None
    frame = Image.open(io.BytesIO(command('scrot', '--format', 'png', '-')))
    image = frame.crop((x, y, x + w, y + h))
    if (w, h) == (377, 669):
        text = ocr(image, (104, 424, 272, 455), 7) + ocr(image, (270, 515, 354, 547), 7)
        if classify(text) == 'login_required':
            return 'login_required', window, (310, 500), None
    if (w, h) == (406, 184):
        text = ocr(image, (0, 0, w, h))
        if classify(text) == 'consent' and ocr(image, (318, 129, 359, 157), 7) == '同意':
            return 'consent', window, (336, 143), None
        return 'attention', window, None, None
    if (w, h) == (338, 434):
        title = ocr(image, (95, 61, 258, 103), 7)
        guidance = ocr(image, (44, 103, 298, 133), 7)
        if '企业微信' not in title + guidance:
            return 'attention', window, None, None
        found = codes(image)
        message = ocr(image, (32, 138, 306, 368))
        state = classify(title + guidance + message, len(found) == 1)
        if state == 'expired':
            # Close this known, expired WeCom dialog; login will reopen it.
            return state, window, (317, 21), None
        return state, window, None, (image, found[0]) if state == 'scan' else None
    # On the home screen the controls form a compact block. Sparse OCR of the
    # whole window can miss labels and also see an unrelated “已登录” badge.
    text = ocr(image, (0, 0, w, h), 6)
    state = classify(text)
    if state == 'reauth_required':
        return state, window, None, None
    if (w, h) == (722, 482) and '登录' not in text.replace('已登录', ''):
        if classify(ocr(image, (50, 150, 352, 416), 6)) == 'ready':
            return 'ready', window, None, None
    return 'attention', window, None, None


def inspect(action):
    state, window, point, qr = observe()
    for _ in range(2):
        expected = {'login_required': 'login', 'expired': 'login', 'consent': 'agree'}.get(state)
        if action != expected or not point or not window:
            break
        if active_window() != window:
            return 'attention', None
        _, x, y, _, _ = window
        command('xdotool', 'mousemove', str(x + point[0]), str(y + point[1]),
                'click', '1', 'mousemove', '20', '20')
        time.sleep(0.6)
        prior = state
        state, window, point, qr = observe()
        if prior != 'expired' or state != 'login_required':
            break
    if window and active_window() != window:
        return 'attention', None
    if action == 'qr' and qr:
        return state, qr_grid(*qr)
    return state, None


def main():
    action = sys.argv[1] if len(sys.argv) == 2 else 'status'
    if action not in ('status', 'login', 'agree', 'qr'):
        return 2
    with open('/tmp/interva/observe.lock', 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        state, grid = inspect(action)
    if action == 'qr':
        if grid is None:
            return 1
        grid.save(sys.stdout.buffer, format='PNG')
    else:
        print(json.dumps({'account': state if state != 'stopped' else 'unknown',
                          'client': 'stopped' if state == 'stopped' else 'running'}))
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError, subprocess.SubprocessError):
        sys.exit(1)
