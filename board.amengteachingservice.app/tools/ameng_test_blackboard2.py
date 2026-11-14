# -*- coding: utf-8 -*-
"""黑板模式补充验证（第二批）：
  · 进入黑板后 dock 是否**贴底居中**（参考 PPT 放映的底部工具栏）
  · 右下角的「退出置底球」(exitOrb) 是否**隐藏**（那个位置要让给「保存批注」）
  · 在黑板上的笔迹是否真的进了「保存批注」的产物
  · 退出黑板后 dock 是否回到原来的右下角悬浮态
"""
import ctypes
import glob
import os
import sys
import time
from ctypes import wintypes as wt

try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    pass

u = ctypes.WinDLL("user32")
from PIL import Image, ImageGrab  # noqa: E402

EXE_DIR = r"I:\Data-数据区\应用\自制\amengboard\src-tauri\target\release"
SNAP = os.path.join(EXE_DIR, ".amengboard", "snapshots")

BB = (53, 84, 74)
PEN = (226, 75, 74)  # #E24B4A 默认笔色

BALL = (2061, 1357)
MORE = (1990, 1340)
SHOT = (1880, 1110)
BB_SAVE = (2061, 1386)
BB_EXIT = (78, 1386)

fails = []


def check(name, ok, detail=""):
    print(("  OK  " if ok else "  NG  ") + name + (("  " + detail) if detail else ""))
    if not ok:
        fails.append(name)


def click(x, y, wait=1.2):
    u.SetCursorPos(int(x), int(y))
    time.sleep(0.25)
    u.mouse_event(0x0002, 0, 0, 0, 0)
    time.sleep(0.08)
    u.mouse_event(0x0004, 0, 0, 0, 0)
    time.sleep(wait)


def drag(x1, y1, x2, y2, steps=30, dt=0.03, wait=1.2):
    u.SetCursorPos(int(x1), int(y1))
    time.sleep(0.3)
    u.mouse_event(0x0002, 0, 0, 0, 0)
    time.sleep(0.12)
    for i in range(1, steps + 1):
        u.SetCursorPos(int(x1 + (x2 - x1) * i / steps), int(y1 + (y2 - y1) * i / steps))
        time.sleep(dt)
    time.sleep(0.18)
    u.mouse_event(0x0004, 0, 0, 0, 0)
    time.sleep(wait)


def wins(sub):
    out = []
    EP = ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)

    def cb(h, _):
        n = u.GetWindowTextLengthW(h)
        b = ctypes.create_unicode_buffer(n + 1)
        u.GetWindowTextW(h, b, n + 1)
        if sub in b.value:
            r = wt.RECT()
            u.GetWindowRect(h, ctypes.byref(r))
            out.append((b.value, (r.left, r.top, r.right, r.bottom), bool(u.IsWindowVisible(h))))
        return True

    u.EnumWindows(EP(cb), 0)
    return out


def grab():
    return ImageGrab.grab(all_screens=True).convert("RGB")


def is_bb(p):
    return abs(p[0] - BB[0]) <= 20 and abs(p[1] - BB[1]) <= 20 and abs(p[2] - BB[2]) <= 20


def bb_ratio(im):
    W, H = im.size
    px = im.load()
    hit = tot = 0
    for y in range(0, H, 48):
        for x in range(0, W, 48):
            tot += 1
            if is_bb(px[x, y]):
                hit += 1
    return hit / max(1, tot)


def count_pen(im, tol=34):
    """统计接近默认笔色的像素数（笔迹证据）。"""
    W, H = im.size
    px = im.load()
    n = 0
    for y in range(0, H, 2):
        for x in range(0, W, 2):
            r, g, b = px[x, y]
            if abs(r - PEN[0]) < tol and abs(g - PEN[1]) < tol and abs(b - PEN[2]) < tol:
                n += 1
    return n


def snapshots():
    return set(glob.glob(os.path.join(SNAP, "*.png")))


W, H = grab().size
print(f"[0] 屏幕 {W}x{H}")

print("[1] 进入黑板（球→切笔→更多→截图→框选→插入）…")
click(*BALL, wait=1.8)
# 🔴 必须先切到「笔」：10-10 起黑板下「选择」= 操作贴图（不落笔），
# 默认停在「选择」的话这一笔是画不出来的（脚本第一版就栽在这）。
click(1700, 1340, 1.4)
click(*MORE, wait=1.8)
click(*SHOT, wait=2.2)
drag(int(W * 0.25), int(H * 0.40), int(W * 0.52), int(H * 0.62))
im = grab()
# 选区由绿框定位
px = im.load()


def isg(x, y):
    r, g, b = px[x, y]
    return g > 100 and g - r > 30 and g - b > 10


rows = [y for y in range(0, H) if sum(1 for x in range(0, W, 2) if isg(x, y)) >= 120]
cols = [x for x in range(0, W) if sum(1 for y in range(0, H, 2) if isg(x, y)) >= 120]
box = (min(cols), min(rows), max(cols), max(rows))
click((box[0] + box[2]) // 2 + 96, box[3] + 37, 3.0)
time.sleep(1.2)
check("已进入黑板", bb_ratio(grab()) > 0.70)

print("[2] 检查 dock 与退出球…")
dw = wins("AmengBoard Dock")
eo = wins("AmengBoard 退出置底")
print("    dock =", dw)
print("    exitOrb =", eo)
if dw:
    l, t, r, b = dw[0][1]
    cxdock = (l + r) / 2
    check("工具栏贴底居中（参考 PPT 底部模式）", abs(cxdock - W / 2) < 60 and b > H - 130, f"中心x={cxdock:.0f} 底={b}")
check("黑板模式下不显示退出置底球", not [x for x in eo if x[2]], str(eo))

print("[3] 在黑板左侧空白处画一笔…")
before = snapshots()
drag(int(W * 0.08), int(H * 0.18), int(W * 0.34), int(H * 0.36))
im2 = grab()
n_pen_screen = count_pen(im2)
print(f"    屏幕上笔色像素采样数 = {n_pen_screen}")
check("屏幕上出现笔迹", n_pen_screen > 40, f"采样 {n_pen_screen}")

print("[4] 保存批注并检查笔迹是否入图…")
click(*BB_SAVE, wait=2.4)
new = sorted(snapshots() - before)
check("落盘 1 张", len(new) == 1, str([os.path.basename(p) for p in new]))
if new:
    sv = Image.open(new[0]).convert("RGB")
    n_pen_img = count_pen(sv)
    print(f"    保存图内笔色采样数 = {n_pen_img}")
    check("笔迹进入保存图", n_pen_img > 40, f"采样 {n_pen_img}")

print("[5] 退出黑板，检查 dock 归位…")
click(*BB_EXIT, wait=2.8)
check("黑板已消失", bb_ratio(grab()) < 0.15, f"占比 {bb_ratio(grab()):.3f}")
dw2 = wins("AmengBoard Dock")
print("    退出后 dock =", dw2)
if dw2:
    l, t, r, b = dw2[0][1]
    check("dock 回到右下角（不再贴底居中）", (l + r) / 2 > W * 0.75, f"中心x={(l + r)/2:.0f}")

print()
if fails:
    print("未通过：" + " / ".join(fails))
    sys.exit(2)
print("补充验证全部通过")
