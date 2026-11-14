# -*- coding: utf-8 -*-
"""决定性诊断：
① 直接问 ink 与其每个子窗口「点你一下会激活吗」（WM_MOUSEACTIVATE 返回值）
② 检查 tao 对 WM_NCCALCSIZE 的走向（返回值 + 是否内缩客户区 = 是否让位给系统画框架）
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
u.SendMessageW.argtypes = [wintypes.HWND, ctypes.c_uint, ctypes.c_size_t, ctypes.c_ssize_t]
u.SendMessageW.restype = ctypes.c_ssize_t

WM_MOUSEACTIVATE = 0x0021
WM_NCCALCSIZE = 0x0083
HTCLIENT = 1
WM_LBUTTONDOWN = 0x0201
MA = {1: "MA_ACTIVATE", 2: "MA_ACTIVATEANDEAT", 3: "MA_NOACTIVATE", 4: "MA_NOACTIVATEANDEAT", 5: "MA_NOACTIVATE"}


class RECT(ctypes.Structure):
    _fields_ = [("left", ctypes.c_long), ("top", ctypes.c_long), ("right", ctypes.c_long), ("bottom", ctypes.c_long)]


class WINDOWPOS(ctypes.Structure):
    pass


class NCCALCSIZE_PARAMS(ctypes.Structure):
    _fields_ = [("rgrc", RECT * 3), ("lppos", ctypes.POINTER(WINDOWPOS))]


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


def descendants(root):
    out = []
    CB = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

    def cb(h, _):
        out.append(h)
        return True

    u.EnumChildWindows(wintypes.HWND(root), CB(cb), 0)
    return out


def cls(h):
    c = ctypes.create_unicode_buffer(256)
    u.GetClassNameW(h, c, 256)
    return c.value


def exsty(h):
    return u.GetWindowLongW(h, -20) & 0xFFFFFFFF


ink = find("AmengBoard Ink")
kids = descendants(ink)
print("ink =", hex(ink))
print()

print("=" * 96)
print("① 逐窗口问：「点你一下会激活吗」    (1=会激活  3=不激活)")
print("=" * 96)
lp = HTCLIENT | (WM_LBUTTONDOWN << 16)
targets = [("ink(顶层)", ink)] + [("%s" % cls(h), h) for h in kids]
for name, h in targets:
    r = u.SendMessageW(wintypes.HWND(h), WM_MOUSEACTIVATE, 0, lp)
    print("  %-34s hwnd=%-10s NOACT=%d  →  %d  %s" % (
        name, hex(h), bool(exsty(h) & 0x08000000), r, MA.get(r, "?")))
print()
print("  说明：系统是把 WM_MOUSEACTIVATE 发给**被点击的那个窗口**，")
print("       再按它的返回值决定要不要激活其顶层窗口。")
print()

print("=" * 96)
print("② tao 对 WM_NCCALCSIZE 的走向（是否把客户区让给系统画框架）")
print("=" * 96)
W, H = 2160, 1440
p = NCCALCSIZE_PARAMS()
p.rgrc[0].left, p.rgrc[0].top, p.rgrc[0].right, p.rgrc[0].bottom = 0, 0, W, H
before = (p.rgrc[0].left, p.rgrc[0].top, p.rgrc[0].right, p.rgrc[0].bottom)
r = u.SendMessageW(wintypes.HWND(ink), WM_NCCALCSIZE, 1, ctypes.cast(ctypes.byref(p), ctypes.c_void_p).value)
after = (p.rgrc[0].left, p.rgrc[0].top, p.rgrc[0].right, p.rgrc[0].bottom)
print("  传入 rgrc[0] =", before)
print("  返回 rgrc[0] =", after)
print("  SendMessage 返回值 =", r)
if after == before:
    print("  ⇒ 客户区**没有内缩** = tao 拒绝了框架（走无边框分支）")
else:
    print("  ⇒ 客户区**被内缩了 %s** = tao 让位给系统（会画标题栏！）" % (tuple(a - b for a, b in zip(after, before)),))
print()
print("  附带：当前窗口/客户区尺寸")
cr = RECT()
u.GetClientRect(wintypes.HWND(ink), ctypes.byref(cr))
wr = RECT()
u.GetWindowRect(wintypes.HWND(ink), ctypes.byref(wr))
print("    窗口 = %dx%d   客户区 = %dx%d   非客户区 = %dx%d" % (
    wr.right - wr.left, wr.bottom - wr.top, cr.right, cr.bottom,
    wr.right - wr.left - cr.right, wr.bottom - wr.top - cr.bottom))
