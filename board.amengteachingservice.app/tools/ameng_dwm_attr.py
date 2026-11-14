# -*- coding: utf-8 -*-
"""试「从源头关掉」：Windows 11 的 DWM 属性（Mica 背景 / 边框色 / 标题栏色 / 圆角）。
先设属性（常驻），再按下笔画，看按下后 60ms 内还会不会出现那条标题栏。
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
dwm = ctypes.WinDLL("dwmapi")
dwm.DwmSetWindowAttribute.argtypes = [wintypes.HWND, ctypes.c_uint, ctypes.c_void_p, ctypes.c_uint]
dwm.DwmSetWindowAttribute.restype = ctypes.c_long
dwm.DwmGetWindowAttribute.argtypes = [wintypes.HWND, ctypes.c_uint, ctypes.c_void_p, ctypes.c_uint]
dwm.DwmGetWindowAttribute.restype = ctypes.c_long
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


def press_test(tag, n=6):
    """按下后连拍 n 张，返回是否拍到了标题栏。"""
    click(1764, 1370, 1.0)  # 失焦
    u.SetCursorPos(1000, 700)
    time.sleep(0.3)
    u.mouse_event(0x0002, 0, 0, 0, 0)
    seen = []
    for _ in range(n):
        im = ImageGrab.grab(bbox=(0, 0, 900, 34), all_screens=True)
        seen.append(score(im))
        time.sleep(0.015)
    u.mouse_event(0x0004, 0, 0, 0, 0)
    time.sleep(0.3)
    dirty = min(seen) < 0.015
    print("  %-34s 最低分=%.4f  %s" % (tag, min(seen), "拍到标题栏 ❌" if dirty else "全程干净 ✅"))
    return dirty


ink = find("AmengBoard Ink")
dock = find("AmengBoard Dock")
if rect(dock)[4] < 200:
    click(2083, 1363, 1.4)
click(1699, 1370, 1.2)

print("=== 属性设置前的基线 ===")
press_test("基线（未设任何 DWM 属性）")
print()

print("=== 依次设置 DWM 属性 ===")
ATTRS = [
    (38, ctypes.c_int(1), "SYSTEMBACKDROP_TYPE = NONE(1)  [关 Mica]"),
    (34, ctypes.c_uint(0xFFFFFFFE), "BORDER_COLOR = NONE"),
    (35, ctypes.c_uint(0xFFFFFFFE), "CAPTION_COLOR = NONE"),
    (33, ctypes.c_int(1), "CORNER_PREFERENCE = DONOTROUND(1)"),
    (37, ctypes.c_uint(0), "VISIBLE_FRAME_BORDER_THICKNESS = 0"),
]
ok = []
for attr, val, name in ATTRS:
    hr = dwm.DwmSetWindowAttribute(wintypes.HWND(ink), attr, ctypes.byref(val), ctypes.sizeof(val))
    tag = "✅" if hr == 0 else "hr=0x%08X" % (hr & 0xFFFFFFFF)
    print("  设 %-44s %s" % (name, tag))
    cur = ctypes.c_uint(0xFFFFFFFF)
    dwm.DwmGetWindowAttribute(wintypes.HWND(ink), attr, ctypes.byref(cur), 4)
    print("     读回 = 0x%08X" % cur.value)
print()

print("=== 设完后再测 ===")
press_test("全部属性已设")
print()
print("=== 只留 backdrop=NONE，其它还原成默认(0xFFFFFFFF) 再测 ===")
for attr in (34, 35, 33, 37):
    v = ctypes.c_uint(0xFFFFFFFF)
    dwm.DwmSetWindowAttribute(wintypes.HWND(ink), attr, ctypes.byref(v), 4)
v = ctypes.c_int(1)
dwm.DwmSetWindowAttribute(wintypes.HWND(ink), 38, ctypes.byref(v), 4)
press_test("仅 backdrop=NONE")
print()
print("=== 还原 backdrop 为默认 ===")
v = ctypes.c_int(0)
dwm.DwmSetWindowAttribute(wintypes.HWND(ink), 38, ctypes.byref(v), 4)
print("  done")
