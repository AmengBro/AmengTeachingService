# -*- coding: utf-8 -*-
"""测量「按下笔画后，标题栏闪现多久」——连拍法。
判据：b-r>20 占比（有标题栏 < 0.015，无 > 0.020）
"""
import ctypes
import os
import time
from ctypes import wintypes

try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    pass

u = ctypes.WinDLL("user32")
T = os.environ["TEMP"]
from PIL import Image, ImageGrab


def score(im):
    px = list(im.crop((0, 0, 900, 34)).getdata())
    return sum(1 for r, g, b in px if (b - r) > 20) / len(px)


def find(t):
    res = []
    EP = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

    def cb(h, _):
        n = u.GetWindowTextLengthW(h)
        b = ctypes.create_unicode_buffer(n + 1)
        u.GetWindowTextW(h, b, n + 1)
        if b.value.strip() == t:
            res.append(h)
        return True

    u.EnumWindows(EP(cb), 0)
    return res[0] if res else None


def rect(h):
    r = wintypes.RECT()
    u.GetWindowRect(h, ctypes.byref(r))
    return (r.left, r.top, r.right, r.bottom, r.right - r.left, r.bottom - r.top)


def click(x, y, wait=1.0):
    u.SetCursorPos(x, y)
    time.sleep(0.2)
    u.mouse_event(0x0002, 0, 0, 0, 0)
    time.sleep(0.06)
    u.mouse_event(0x0004, 0, 0, 0, 0)
    time.sleep(wait)


ink = find("AmengBoard Ink")
dock = find("AmengBoard Dock")
if rect(dock)[4] < 200:
    click(2083, 1363, 1.4)
click(1699, 1370, 1.2)  # 笔模式

print("=== 按下后连拍（测闪现时长）===")
click(1764, 1370, 1.0)  # 失焦
u.SetCursorPos(1000, 700)
time.sleep(0.3)
t0 = time.time()
u.mouse_event(0x0002, 0, 0, 0, 0)
rows = []
for i in range(14):
    im = ImageGrab.grab(bbox=(0, 0, 900, 34), all_screens=True)
    dt = (time.time() - t0) * 1000
    rows.append((dt, score(im)))
    time.sleep(0.02)
u.mouse_event(0x0004, 0, 0, 0, 0)
time.sleep(0.3)

for dt, s in rows:
    print("  +%-7.1fms 分数=%.4f  %s" % (dt, s, "有标题栏 ❌" if s < 0.015 else "无标题栏 ✅"))

clean = [dt for dt, s in rows if s >= 0.020]
dirty = [dt for dt, s in rows if s < 0.015]
print()
if dirty:
    print("  最后一次拍到标题栏: +%.0fms" % max(dirty))
if clean:
    print("  第一次干净:        +%.0fms" % min(clean))
print("  ⇒ 闪现时长 ≈ %s ms" % (("%.0f" % max(dirty)) if dirty else "未测到（全程干净）"))
