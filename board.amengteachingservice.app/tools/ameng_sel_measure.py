"""精确量化选区的平移/拉伸：检测屏幕上的绿色选框边框，返回物理像素矩形。"""
import ctypes
import os
import sys
import time
from ctypes import wintypes

try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    pass

u = ctypes.WinDLL("user32")
from PIL import ImageGrab  # noqa: E402

GREEN = (29, 158, 117)  # #1D9E75


def detect():
    """可靠检测：找「绿色像素很多」的行/列——选框边框是长直线，dock 按钮只有几十像素。"""
    im = ImageGrab.grab(all_screens=True).convert("RGB")
    W, H = im.size
    px = im.load()

    def isg(x, y):
        r, g, b = px[x, y]
        return g > 100 and g - r > 30 and g - b > 10

    rows, cols = [], []
    for y in range(0, H):
        c = 0
        for x in range(0, W, 2):
            if isg(x, y):
                c += 1
        if c >= 120:
            rows.append(y)
    for x in range(0, W):
        c = 0
        for y in range(0, H, 2):
            if isg(x, y):
                c += 1
        if c >= 120:
            cols.append(x)
    if not rows or not cols:
        return None
    return (min(cols), min(rows), max(cols), max(rows))


def click(x, y, wait=1.0):
    u.SetCursorPos(int(x), int(y))
    time.sleep(0.2)
    u.mouse_event(0x0002, 0, 0, 0, 0)
    time.sleep(0.07)
    u.mouse_event(0x0004, 0, 0, 0, 0)
    time.sleep(wait)


def drag(x1, y1, x2, y2, steps=30, dt=0.03, wait=1.2):
    u.SetCursorPos(int(x1), int(y1))
    time.sleep(0.3)
    u.mouse_event(0x0002, 0, 0, 0, 0)
    time.sleep(0.1)
    for i in range(1, steps + 1):
        u.SetCursorPos(int(x1 + (x2 - x1) * i / steps), int(y1 + (y2 - y1) * i / steps))
        time.sleep(dt)
    time.sleep(0.15)
    u.mouse_event(0x0004, 0, 0, 0, 0)
    time.sleep(wait)


def box(tag):
    b = detect()
    print(f"{tag}: {b}  尺寸={None if not b else (b[2] - b[0], b[3] - b[1])}")
    return b


mode = sys.argv[1] if len(sys.argv) > 1 else "move"
b0 = box("当前")
if not b0:
    print("❌ 没检测到绿色选框")
    raise SystemExit(1)

cx = (b0[0] + b0[2]) // 2
cy = (b0[1] + b0[3]) // 2

if mode == "move":
    dx, dy = -200, -160
    print(f"\n▶ 从中心 ({cx},{cy}) 平移 ({dx},{dy})")
    drag(cx, cy, cx + dx, cy + dy)
    b1 = box("平移后")
    if b1:
        print(f"   实际位移 = ({b1[0] - b0[0]}, {b1[1] - b0[1]})  期望 = ({dx}, {dy})")
        print(f"   尺寸变化 = ({b1[2] - b1[0] - (b0[2] - b0[0])}, {b1[3] - b1[1] - (b0[3] - b0[1])})  期望 = (0, 0)")
elif mode == "resize":
    dx, dy = 240, 180
    print(f"\n▶ 从右下角 ({b0[2]},{b0[3]}) 拉伸 ({dx},{dy})")
    drag(b0[2], b0[3], b0[2] + dx, b0[3] + dy)
    b1 = box("拉伸后")
    if b1:
        print(f"   右上/左上不变? 左上 = {b1[0]},{b1[1]}（原 {b0[0]},{b0[1]}）")
        print(f"   尺寸变化 = ({b1[2] - b1[0] - (b0[2] - b0[0])}, {b1[3] - b1[1] - (b0[3] - b0[1])})  期望 = ({dx}, {dy})")
elif mode == "edge":
    dx = -180
    print(f"\n▶ 从左边 ({b0[0]},{cy}) 拉伸，dx={dx}")
    drag(b0[0], cy, b0[0] + dx, cy)
    b1 = box("左边缘拉伸后")
    if b1:
        print(f"   右边界不变? {b1[2]}（原 {b0[2]}）")
        print(f"   左上 x 变化 = {b1[0] - b0[0]}  期望 = {dx}")
