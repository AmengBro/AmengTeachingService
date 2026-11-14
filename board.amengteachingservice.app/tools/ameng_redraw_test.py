# -*- coding: utf-8 -*-
"""独立验证 RedrawWindow 是否能擦掉标题栏（不改窗口区域，因此不影响挖洞）。
A 点画布→应出现 / B RedrawWindow→应消失 / C 再点画布→应再现 / D 再 RedrawWindow→应消失
分数 < 0.462 判为「有标题栏」。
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
from PIL import ImageGrab, Image

THRESH = 0.462
RDW = 0x0400 | 0x0001 | 0x0100 | 0x0080  # FRAME|INVALIDATE|UPDATENOW|ALLCHILDREN


def score(p):
    im = Image.open(p).convert("RGB").crop((0, 0, 400, 34))
    px = list(im.getdata())
    lb = sum(1 for r, g, b in px if g > 190 and b > 190 and (b - r) > 8)
    return lb / len(px)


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


def click(x, y, wait=1.3):
    u.SetCursorPos(x, y)
    time.sleep(0.22)
    u.mouse_event(0x0002, 0, 0, 0, 0)
    time.sleep(0.08)
    u.mouse_event(0x0004, 0, 0, 0, 0)
    time.sleep(wait)


def shot(tag):
    p = os.path.join(T, "ameng_rw_%s.png" % tag)
    ImageGrab.grab(bbox=(0, 0, 900, 50), all_screens=True).save(p)
    s = score(p)
    print("  %-22s 分数=%.3f  →  %s" % (tag, s, "有标题栏 ❌" if s < THRESH else "无标题栏 ✅"))
    return s


ink = find("AmengBoard Ink")
dock = find("AmengBoard Dock")
if rect(dock)[4] < 200:
    click(2083, 1363, 1.4)
click(1699, 1370, 1.2)  # 笔模式

print("=== 第一轮 ===")
click(1080, 720, 1.4)
a = shot("A 点画布")
u.RedrawWindow(wintypes.HWND(ink), None, None, RDW)
time.sleep(0.9)
b = shot("B RedrawWindow")

print("=== 第二轮（重复验证）===")
click(1080, 720, 1.4)
c = shot("C 再点画布")
u.RedrawWindow(wintypes.HWND(ink), None, None, RDW)
time.sleep(0.9)
d = shot("D 再 RedrawWindow")

print()
print("=" * 72)
ok = (a < THRESH) and (b >= THRESH) and (c < THRESH) and (d >= THRESH)
print("RedrawWindow 有效？ %s" % ("✅ 是（两次都擦干净）" if ok else "❌ 否 / 不稳定"))
print("=" * 72)
print()

print("=== 收尾：确认挖洞完好（工具栏是否还能点到）===")
h = u.WindowFromPoint(wintypes.POINT(1699, 1370))
if h:
    n = u.GetWindowTextLengthW(h)
    bb = ctypes.create_unicode_buffer(n + 1)
    u.GetWindowTextW(h, bb, n + 1)
    root = u.GetAncestor(h, 2)
    nr = u.GetWindowTextLengthW(root)
    rb = ctypes.create_unicode_buffer(nr + 1)
    u.GetWindowTextW(root, rb, nr + 1)
    print("  (1699,1370) 命中 = %r  GA_ROOT = %r  → %s" % (
        bb.value, rb.value, "✅ 归 dock，挖洞完好" if rb.value == "AmengBoard Dock" else "❌ 注意"))
r = u.GetWindowRgn(wintypes.HWND(ink), None)
print("  ink 区域类型 = %s（3=COMPLEXREGION 表示洞还在）" % r)
