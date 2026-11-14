# -*- coding: utf-8 -*-
"""把 AmengBoard 弄到前台并交互一次，判断 dock 到底是「没渲染」还是「被盖住」。

步骤：SetForegroundWindow(dock) → ShowWindow(SW_SHOW) → 抓屏 → 点 dock 中心 → 抓屏。
输出 bb_fg1.png（激活后）/ bb_fg2.png（点击后）与每次的窗口矩形、采样颜色数。
"""
import ctypes
import time
from ctypes import wintypes as W

try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    pass

u = ctypes.WinDLL("user32")
from PIL import ImageGrab  # noqa: E402

TMP = r"C:\Users\dingd\AppData\Local\Temp"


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


def stats(im, box):
    px = im.load()
    cols = set()
    for y in range(max(0, box[1]), min(im.size[1], box[3]), 3):
        for x in range(max(0, box[0]), min(im.size[0], box[2]), 3):
            cols.add(px[x, y])
    return len(cols)


d = enum("AmengBoard Dock")
print("dock 窗口:", d)
if not d:
    raise SystemExit("没有 dock 窗口")
h = d[0][0]
box = rects(h)
print("初始 rect", box, "可见", bool(u.IsWindowVisible(h)))

# 强制激活：WebView2 在窗口从未被激活时可能一直不出首帧
u.ShowWindow(h, 5)
u.SetForegroundWindow(h)
u.SetWindowPos(h, -2, 0, 0, 0, 0, 0x0001 | 0x0002)  # HWND_NOTOPMOST, NOSIZE, NOMOVE
u.SetWindowPos(h, -1, 0, 0, 0, 0, 0x0001 | 0x0002)  # HWND_TOPMOST
time.sleep(2.0)
im = ImageGrab.grab(all_screens=True).convert("RGB")
im.save(f"{TMP}\\bb_fg1.png")
print("激活后 rect", rects(h), "dock 区域颜色数", stats(im, box))

# 点一下 dock 区域中心：如果球在那儿，窗口尺寸会变（展开/收起）
cx, cy = (box[0] + box[2]) // 2, (box[1] + box[3]) // 2
u.SetCursorPos(cx, cy)
time.sleep(0.3)
u.mouse_event(0x0002, 0, 0, 0, 0)
time.sleep(0.1)
u.mouse_event(0x0004, 0, 0, 0, 0)
time.sleep(1.8)
box2 = rects(h)
im2 = ImageGrab.grab(all_screens=True).convert("RGB")
im2.save(f"{TMP}\\bb_fg2.png")
print(f"点击 ({cx},{cy}) 后 rect", box2, "尺寸变化:", box != box2)
print("点击后 dock 区域颜色数", stats(im2, box2))
