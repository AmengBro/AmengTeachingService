# -*- coding: utf-8 -*-
"""验证黑板模式全链路：更多→截图→框选→插入→黑板→拖图→保存批注→退出。

判据全部落在**可量化的屏幕事实**上，不依赖"看起来对了"：
  · 黑板底色占比（#35544A = 53,84,74）—— 全屏覆盖时接近 1，退出后回落
  · 「保存批注」的产物落进 snapshots/，且图内四角就是黑板底色（证明走的是合成而非抓屏）
  · 拖动前后两次保存的 PNG 有差异，且屏幕上的贴图包围盒整体位移 ≈ 拖拽位移 ⇒ 拖拽真的生效

坐标是**本机实测**（2160×1440 @150%：CSS 视口 1440×960），用带刻度的截图逐个量出来的；
换分辨率需要重新标定这三个点 + 两个按钮位置。
"""
import ctypes
import glob
import os
import sys
import time
from ctypes import wintypes as W

try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    pass

u = ctypes.WinDLL("user32")
from PIL import Image, ImageChops, ImageGrab  # noqa: E402

EXE_DIR = r"I:\Data-数据区\应用\自制\amengboard\src-tauri\target\release"
SNAP = os.path.join(EXE_DIR, ".amengboard", "snapshots")

BB = (53, 84, 74)  # #35544A 黑板底色

# ── 本机实测坐标（物理像素）──
BALL = (2061, 1357)   # 收起态悬浮球中心
MORE = (1990, 1340)   # 展开工具栏上的「更多」
SHOT = (1880, 1110)   # 「更多」面板里的「截图」
# 黑板模式下两个按钮由 CSS right/left:18px + bottom:18px 推出（CSS px × 1.5 = 物理）
BB_SAVE = (2061, 1386)
BB_EXIT = (78, 1386)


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


def sel_box(im):
    """框选覆盖层的绿色边框（长直线）→ 选区矩形。"""
    W, H = im.size
    px = im.load()

    def isg(x, y):
        r, g, b = px[x, y]
        return g > 100 and g - r > 30 and g - b > 10

    rows = [y for y in range(0, H) if sum(1 for x in range(0, W, 2) if isg(x, y)) >= 120]
    cols = [x for x in range(0, W) if sum(1 for y in range(0, H, 2) if isg(x, y)) >= 120]
    return (min(cols), min(rows), max(cols), max(rows)) if rows and cols else None


def content_bbox(im):
    """黑板上「非底色」内容的包围盒（定位贴图；跳过底部工具栏带与两个按钮）。"""
    W, H = im.size
    px = im.load()
    x0, y0, x1, y1 = W, H, 0, 0
    found = False
    for y in range(int(H * 0.04), int(H * 0.82), 4):
        for x in range(int(W * 0.03), int(W * 0.97), 4):
            if not is_bb(px[x, y]):
                found = True
                x0, y0 = min(x0, x), min(y0, y)
                x1, y1 = max(x1, x), max(y1, y)
    return (x0, y0, x1, y1) if found else None


def snapshots():
    return set(glob.glob(os.path.join(SNAP, "*.png")))


def center(box):
    return ((box[0] + box[2]) / 2, (box[1] + box[3]) / 2)


fails = []


def check(name, ok, detail=""):
    print(("  OK  " if ok else "  NG  ") + name + (("  " + detail) if detail else ""))
    if not ok:
        fails.append(name)


im0 = grab()
W, H = im0.size
print(f"[0] 屏幕 {W}x{H}  初始黑板占比 = {bb_ratio(im0):.3f}")

print("[1] 点悬浮球展开工具栏…")
click(*BALL, wait=1.8)
print("[2] 打开「更多」…")
click(*MORE, wait=1.8)
print("[3] 点「截图」…")
click(*SHOT, wait=2.2)

print("[4] 拖出选区…")
drag(int(W * 0.25), int(H * 0.40), int(W * 0.52), int(H * 0.62))
box = sel_box(grab())
print("    选区 =", box)
if not box:
    check("框选覆盖层生效（拖出选区）", False)
    sys.exit(1)

print("[5] 点浮条上的「插入」…")
cx = (box[0] + box[2]) // 2
by = box[3]
click(cx + 96, by + 37, 3.0)

time.sleep(1.2)
im = grab()
ratio = bb_ratio(im)
print(f"[6] 插入后 黑板占比 = {ratio:.3f}")
check("黑板铺满全屏（灰绿底 #35544A）", ratio > 0.70, f"占比 {ratio:.3f}")
check("框选覆盖层已收起", sel_box(im) is None)

before = snapshots()

print("[7] 第 1 次「保存批注」…")
click(*BB_SAVE, wait=2.2)
after1 = snapshots()
new1 = sorted(after1 - before)
check("保存批注落盘（snapshots/ 新增 1 张）", len(new1) == 1, str([os.path.basename(p) for p in new1]))

saved = None
if new1:
    saved = Image.open(new1[0]).convert("RGB")
    sw, sh = saved.size
    spx = saved.load()
    corners = [spx[4, 4], spx[sw - 5, 4], spx[4, sh - 5], spx[sw - 5, sh - 5]]
    check("保存图四角 = 黑板底色（走合成而非抓屏）", all(is_bb(c) for c in corners), str(corners))
    print(f"    保存图尺寸 {sw}x{sh}")

print("[8] 拖动贴图…")
im = grab()
c0 = content_bbox(im)
if not c0:
    check("黑板上存在贴图内容", False)
    sys.exit(1)
cc = center(c0)
print(f"    拖动前 内容包围盒 = {c0} 中心 = ({cc[0]:.0f},{cc[1]:.0f})")
dx, dy = 250, 180
if cc[0] + dx > W * 0.88:
    dx = -dx
if cc[1] + dy > H * 0.70:
    dy = -dy
drag(cc[0], cc[1], cc[0] + dx, cc[1] + dy)
im2 = grab()
c1 = content_bbox(im2)
cc2 = center(c1) if c1 else (0, 0)
mv = (cc2[0] - cc[0], cc2[1] - cc[1])
print(f"    拖动后 内容包围盒 = {c1} 中心 = ({cc2[0]:.0f},{cc2[1]:.0f})  位移 = ({mv[0]:.0f},{mv[1]:.0f})")
check("贴图拖拽生效（位移方向与拖拽一致）", abs(mv[0] - dx) < 90 and abs(mv[1] - dy) < 90, f"期望 ≈ ({dx},{dy})")

print("[9] 第 2 次「保存批注」（内容应与第 1 次不同）…")
click(*BB_SAVE, wait=2.2)
after2 = snapshots()
new2 = sorted(after2 - after1)
check("第 2 次保存落盘", len(new2) == 1, str([os.path.basename(p) for p in new2]))
if new2 and saved is not None:
    s2 = Image.open(new2[0]).convert("RGB")
    diff = ImageChops.difference(saved, s2).getbbox()
    check("两次保存内容不同（拖动确实改变了黑板）", diff is not None, str(diff))

print("[10] 点左下角「退出」…")
click(*BB_EXIT, wait=2.5)
im3 = grab()
ratio3 = bb_ratio(im3)
print(f"[11] 退出后 黑板占比 = {ratio3:.3f}")
check("退出后黑板消失", ratio3 < 0.15, f"占比 {ratio3:.3f}")

print()
if fails:
    print("未通过：" + " / ".join(fails))
    sys.exit(2)
print("黑板全链路全部通过")
