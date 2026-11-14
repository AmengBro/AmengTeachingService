# -*- coding: utf-8 -*-
"""焦点/激活 与 标题栏 的关系实测探针。

序列：
  0) 基线（当前状态）
  1) 关穿透（摘 WS_EX_LAYERED | WS_EX_TRANSPARENT）—— 用户报的场景
  2) 模拟激活（WM_NCACTIVATE=TRUE）+ SetForegroundWindow
  3) 再取消激活（WM_NCACTIVATE=FALSE）
每一步都打印 GWL_STYLE/GWL_EXSTYLE/非客户区，并截图 ink 顶部条带。

用法: python ameng_focus_probe.py [标签]
"""
import ctypes
import os
import sys
import time
from ctypes import wintypes

# 让坐标/截图都走物理像素，避免与 Win32 探针差 1.5 倍
try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)  # PROCESS_PER_MONITOR_DPI_AWARE
except Exception:
    pass

u = ctypes.WinDLL("user32", use_last_error=True)
gdi = ctypes.WinDLL("gdi32", use_last_error=True)

GWL_STYLE, GWL_EXSTYLE = -16, -20
WS_CAPTION = 0x00C00000
WS_THICKFRAME = 0x00040000
WS_SYSMENU = 0x00080000
WS_MINIMIZEBOX = 0x00020000
WS_MAXIMIZEBOX = 0x00010000
WS_BORDER = 0x00800000
WS_DLGFRAME = 0x00400000
WS_POPUP = 0x80000000
WS_VISIBLE = 0x10000000
WS_CLIPSIBLINGS = 0x04000000
WS_OVERLAPPEDWINDOW = 0x00CF0000
WS_EX_LAYERED = 0x00080000
WS_EX_TRANSPARENT = 0x00000020
WS_EX_TOOLWINDOW = 0x00000080
WS_EX_NOACTIVATE = 0x08000000
WS_EX_APPWINDOW = 0x00040000
WS_EX_TOPMOST = 0x00000008

WM_NCACTIVATE = 0x0086
WM_NCCALCSIZE = 0x0083

STYLE_BITS = [
    ("CAPTION", WS_CAPTION), ("THICKFRAME", WS_THICKFRAME), ("SYSMENU", WS_SYSMENU),
    ("MINBOX", WS_MINIMIZEBOX), ("MAXBOX", WS_MAXIMIZEBOX), ("BORDER", WS_BORDER),
    ("DLGFRAME", WS_DLGFRAME), ("POPUP", WS_POPUP), ("VISIBLE", WS_VISIBLE),
    ("CLIPSIB", WS_CLIPSIBLINGS),
]
EX_BITS = [
    ("LAYERED", WS_EX_LAYERED), ("TRANSPARENT", WS_EX_TRANSPARENT),
    ("TOOLWINDOW", WS_EX_TOOLWINDOW), ("NOACTIVATE", WS_EX_NOACTIVATE),
    ("APPWINDOW", WS_EX_APPWINDOW), ("TOPMOST", WS_EX_TOPMOST),
]


def enum_tops():
    EP = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    out = []

    def cb(h, _):
        n = u.GetWindowTextLengthW(h)
        b = ctypes.create_unicode_buffer(n + 1)
        u.GetWindowTextW(h, b, n + 1)
        c = ctypes.create_unicode_buffer(256)
        u.GetClassNameW(h, c, 256)
        out.append((h, b.value.strip(), c.value.strip()))
        return True

    u.EnumWindows(EP(cb), 0)
    return out


def find(title):
    for h, t, _ in enum_tops():
        if t == title:
            return h
    return None


def sty(h):
    return u.GetWindowLongW(h, GWL_STYLE) & 0xFFFFFFFF


def exsty(h):
    return u.GetWindowLongW(h, GWL_EXSTYLE) & 0xFFFFFFFF


def nc_insets(h):
    wr, cr = wintypes.RECT(), wintypes.RECT()
    u.GetWindowRect(h, ctypes.byref(wr))
    u.GetClientRect(h, ctypes.byref(cr))
    o = wintypes.POINT(0, 0)
    u.ClientToScreen(h, ctypes.byref(o))
    return (
        o.x - wr.left,
        o.y - wr.top,
        wr.right - (o.x + cr.right),
        wr.bottom - (o.y + cr.bottom),
    )


def fmt(value, bits):
    on = [n for n, b in bits if value & b]
    return f"0x{value:08X}  [{'|'.join(on) if on else '(空)'}]"


def snap(tag):
    path = os.path.join(os.environ.get("TEMP", "."), f"ameng_focus_{tag}.png")
    try:
        from PIL import ImageGrab
        img = ImageGrab.grab(bbox=(0, 0, 1400, 80), all_screens=True)
        img.save(path)
        return path
    except Exception as e:
        return f"(截图失败 {e})"


def show(tag, h):
    s, e = sty(h), exsty(h)
    ins = nc_insets(h)
    print(f"--- {tag} ---")
    print(f"  style  = {fmt(s, STYLE_BITS)}")
    print(f"  ex     = {fmt(e, EX_BITS)}")
    print(f"  非客户区(l,t,r,b) = {ins}  合计={sum(ins)}")
    fg = u.GetForegroundWindow()
    print(f"  前台窗口 = {fg:#x}  {'(就是 ink)' if fg == h else ''}")
    p = snap(tag)
    print(f"  截图 -> {p}")


def set_ex(h, value):
    u.SetWindowLongW(h, GWL_EXSTYLE, ctypes.c_long(value))
    u.SetWindowPos(
        h, None, 0, 0, 0, 0,
        SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER
        | SWP_NOZORDER | SWP_FRAMECHANGED,
    )


SWP_NOSIZE = 0x0001
SWP_NOMOVE = 0x0002
SWP_NOZORDER = 0x0004
SWP_NOACTIVATE = 0x0010
SWP_FRAMECHANGED = 0x0020
SWP_NOOWNERZORDER = 0x0200


def main():
    label = sys.argv[1] if len(sys.argv) > 1 else "run"
    ink = find("AmengBoard Ink")
    if not ink:
        print("找不到 AmengBoard Ink 窗口")
        return 1
    print(f"ink hwnd = {ink:#x}\n")

    show("0-baseline", ink)

    before = exsty(ink)
    print(f"\n[关穿透] ex 写入前 = 0x{before:08X}")
    set_ex(ink, before & ~(WS_EX_LAYERED | WS_EX_TRANSPARENT))
    time.sleep(0.5)
    show("1-pen-mode", ink)

    print("\n[模拟激活] SendMessage(WM_NCACTIVATE, TRUE) + SetForegroundWindow")
    u.SetForegroundWindow(wintypes.HWND(ink))
    u.SendMessageW(wintypes.HWND(ink), WM_NCACTIVATE, wintypes.WPARAM(1), wintypes.LPARAM(0))
    time.sleep(0.5)
    show("2-activated", ink)

    print("\n[取消激活] SendMessage(WM_NCACTIVATE, FALSE)")
    u.SendMessageW(wintypes.HWND(ink), WM_NCACTIVATE, wintypes.WPARAM(0), wintypes.LPARAM(0))
    time.sleep(0.5)
    show("3-deactivated", ink)

    # 还原穿透
    set_ex(ink, before)
    print(f"\n[还原穿透] ex -> 0x{before:08X}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
