# -*- coding: utf-8 -*-
"""启动探针：判断 AmengBoard 的 dock / ink 窗口内容到底有没有渲染出来。

输出三样东西（都落到 %TEMP%）：
  · bb_screen.png  —— 全屏抓图（屏幕上真正显示的像素）
  · bb_dock.png    —— PrintWindow(dock)（窗口自己认为自己的内容，绕开遮挡）
  · bb_ink.png     —— PrintWindow(ink)
再打印：窗口矩形、WindowFromPoint 命中、以及两张 PrintWindow 图的颜色多样性。
"""
import ctypes
import time
from ctypes import wintypes as W

try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    pass

u = ctypes.WinDLL("user32")
g = ctypes.WinDLL("gdi32")
from PIL import Image, ImageGrab  # noqa: E402

TMP = r"C:\Users\dingd\AppData\Local\Temp"


class BMI(ctypes.Structure):
    _fields_ = [
        ("biSize", W.DWORD), ("biWidth", W.LONG), ("biHeight", W.LONG),
        ("biPlanes", W.WORD), ("biBitCount", W.WORD), ("biCompression", W.DWORD),
        ("biSizeImage", W.DWORD), ("biXPelsPerMeter", W.LONG), ("biYPelsPerMeter", W.LONG),
        ("biClrUsed", W.DWORD), ("biClrImportant", W.DWORD),
    ]


def enum(sub):
    out = []
    EP = ctypes.WINFUNCTYPE(W.BOOL, W.HWND, W.LPARAM)

    def cb(h, _):
        n = u.GetWindowTextLengthW(h)
        b = ctypes.create_unicode_buffer(n + 1)
        u.GetWindowTextW(h, b, n + 1)
        if sub in b.value:
            out.append((h, b.value))
        return True

    u.EnumWindows(EP(cb), 0)
    return out


def rects(h):
    r = W.RECT()
    u.GetWindowRect(h, ctypes.byref(r))
    return (r.left, r.top, r.right, r.bottom)


def print_window(h, path):
    r = rects(h)
    w0, h0 = r[2] - r[0], r[3] - r[1]
    hdc = u.GetWindowDC(h)
    mdc = g.CreateCompatibleDC(hdc)
    bmp = g.CreateCompatibleBitmap(hdc, w0, h0)
    g.SelectObject(mdc, bmp)
    ok = u.PrintWindow(h, mdc, 2)  # PW_RENDERFULLCONTENT
    bi = BMI()
    bi.biSize = ctypes.sizeof(BMI)
    bi.biWidth = w0
    bi.biHeight = -h0
    bi.biPlanes = 1
    bi.biBitCount = 32
    bi.biCompression = 0
    buf = ctypes.create_string_buffer(w0 * h0 * 4)
    g.GetDIBits(mdc, bmp, 0, h0, buf, ctypes.byref(bi), 0)
    im = Image.frombuffer("RGBA", (w0, h0), buf, "raw", "BGRA", 0, 1).convert("RGB")
    im.save(path)
    g.DeleteObject(bmp)
    g.DeleteDC(mdc)
    u.ReleaseDC(h, hdc)
    return ok, (w0, h0), im


def diversity(im):
    cols = set(im.getdata())
    return len(cols)


print("=== 窗口 ===")
wins = {}
for h, t in enum("Ameng"):
    r = rects(h)
    pk = u.WindowFromPoint(W.POINT((r[0] + r[2]) // 2, (r[1] + r[3]) // 2))
    root = u.GetAncestor(pk, 2)  # GA_ROOT
    wins[t] = h
    print(f"{t!r} {r} vis={bool(u.IsWindowVisible(h))} 命中点={hex(pk)} 根={hex(root)}")

for t, fn in (("AmengBoard Dock", "bb_dock.png"), ("AmengBoard Ink", "bb_ink.png")):
    if t not in wins:
        continue
    ok, size, im = print_window(wins[t], f"{TMP}\\{fn}")
    print(f"PrintWindow({t}) ok={ok} size={size} 颜色数={diversity(im)}")

# 把 dock 强行置顶并搬到屏幕中间再抓一帧：用来区分「没渲染」与「被别的窗口盖住」
if "AmengBoard Dock" in wins:
    h = wins["AmengBoard Dock"]
    u.ShowWindow(h, 5)  # SW_SHOW
    u.SetWindowPos(h, -1, 700, 500, 0, 0, 0x0001 | 0x0040)  # HWND_TOPMOST | NOSIZE | SHOWWINDOW
    time.sleep(1.5)
    r = rects(h)
    print(f"置顶搬移后 dock = {r}")
    im = ImageGrab.grab(all_screens=True).convert("RGB")
    im.crop((680, 480, 1120, 640)).resize((880, 320)).save(f"{TMP}\\bb_dock2.png")
    print("已保存 bb_dock2.png")

screen = ImageGrab.grab(all_screens=True).convert("RGB")
screen.save(f"{TMP}\\bb_screen.png")
print("全屏", screen.size)
