# -*- coding: utf-8 -*-
"""探测屏幕若干点最终归属哪个顶层窗口（含标题、类名、rect、client 尺寸）。"""
import ctypes
from ctypes import wintypes

u = ctypes.WinDLL("user32")
pid = wintypes.DWORD()
GA_ROOT = 2
POINTS = [(40, 8), (40, 20), (300, 20), (700, 20), (40, 40), (40, 80), (2100, 20), (1200, 700)]


def info(h):
    n = u.GetWindowTextLengthW(h)
    b = ctypes.create_unicode_buffer(n + 1)
    u.GetWindowTextW(h, b, n + 1)
    c = ctypes.create_unicode_buffer(256)
    u.GetClassNameW(h, c, 256)
    u.GetWindowThreadProcessId(h, ctypes.byref(pid))
    r = wintypes.RECT()
    u.GetWindowRect(h, ctypes.byref(r))
    sr = wintypes.RECT()
    u.GetClientRect(h, ctypes.byref(sr))
    return (
        f"{h:#x} title={b.value!r} class={c.value!r} pid={pid.value} "
        f"rect=({r.left},{r.top},{r.right},{r.bottom}) client={sr.right}x{sr.bottom}"
    )


for pt in POINTS:
    h = u.WindowFromPoint(wintypes.POINT(pt[0], pt[1]))
    if not h:
        print(f"点{pt} 命中=0（无窗口）")
        continue
    root = u.GetAncestor(h, GA_ROOT)
    print(f"点{pt}")
    print(f"    命中 = {info(h)}")
    print(f"    root = {info(root) if root and root != h else '（同上）'}")
