# -*- coding: utf-8 -*-
"""回归验证：装上守卫之后，批注还能不能正常画。

流程：点工具栏的「笔」→ 在画布拖一笔 → 同时检查
  ① 画布上有没有出现墨迹（落笔功能是否完好）
  ② 窗口顶部那条标题栏有没有冒出来
"""
import ctypes
import hashlib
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
TEMP = os.environ["TEMP"]
WM_MOUSEACTIVATE = 0x0021


def enum_tops():
    EP = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    out = []

    def cb(h, _):
        n = u.GetWindowTextLengthW(h)
        b = ctypes.create_unicode_buffer(n + 1)
        u.GetWindowTextW(h, b, n + 1)
        out.append((h, b.value.strip()))
        return True

    u.EnumWindows(EP(cb), 0)
    return out


def find(t):
    for h, s in enum_tops():
        if s == t:
            return h
    return None


def snap(tag, bbox):
    from PIL import ImageGrab
    p = os.path.join(TEMP, f"ameng_draw_{tag}.png")
    ImageGrab.grab(bbox=bbox, all_screens=True).save(p)
    return p


def click_at(x, y):
    u.SetCursorPos(x, y)
    time.sleep(0.12)
    u.mouse_event(0x0002, 0, 0, 0, 0)
    time.sleep(0.05)
    u.mouse_event(0x0004, 0, 0, 0, 0)


ink = find("AmengBoard Ink")
print("ink =", hex(ink) if ink else None)
r = u.SendMessageW(wintypes.HWND(ink), WM_MOUSEACTIVATE, 0, 1 | (0x0201 << 16))
print(f"守卫状态 SendMessage(WM_MOUSEACTIVATE) = {r}  {'✅ 不激活' if r == 3 else '❌ 会激活'}")

CANVAS = (760, 560, 1300, 780)
TOP = (0, 0, 900, 70)
before_canvas = snap("0-before", CANVAS)
before_top = snap("0-top-before", TOP)

# ① 点工具栏的「笔」（坐标取自上一轮实测：点后按钮与球都变红）
print("\n[点笔工具] (1699,1370)")
click_at(1699, 1370)
time.sleep(0.8)

# ② 在画布拖一笔
print("[拖动画笔] (820,600) -> (1180,740)")
u.SetCursorPos(820, 600)
time.sleep(0.15)
u.mouse_event(0x0002, 0, 0, 0, 0)
for i in range(1, 25):
    u.SetCursorPos(820 + i * 15, 600 + i * 6)
    time.sleep(0.012)
u.mouse_event(0x0004, 0, 0, 0, 0)
time.sleep(0.9)

after_canvas = snap("1-after", CANVAS)
after_top = snap("1-top-after", TOP)

from PIL import Image, ImageChops


def changed(a, b, label):
    ia, ib = Image.open(a).convert("RGB"), Image.open(b).convert("RGB")
    bb = ImageChops.difference(ia, ib).getbbox()
    if bb is None:
        print(f"{label}: 无变化")
    else:
        n = sum(1 for p in ImageChops.difference(ia, ib).convert("L").getdata() if p > 12)
        print(f"{label}: 有变化 bbox={bb} 差异像素≈{n}")
    return bb


print()
bb_canvas = changed(before_canvas, after_canvas, "① 画布区域")
print("   ⇒ " + ("✅ 墨迹画上了（落笔功能完好）" if bb_canvas else "❌ 没画出东西（落笔被破坏！）"))

bb_top = changed(before_top, after_top, "② 顶部条带")
print("   ⇒ " + ("❌ 标题栏冒出来了" if bb_top else "✅ 顶部无变化（没长标题栏）"))

md5_top = hashlib.md5(open(after_top, "rb").read()).hexdigest()
ref_bad = os.path.join(TEMP, "ameng_hs_A-before.png")
if os.path.exists(ref_bad):
    print(f"   md5(顶部)={md5_top[:12]}  已知有标题栏={hashlib.md5(open(ref_bad,'rb').read()).hexdigest()[:12]}")
    print("   ⇒ " + ("❌ 与『有标题栏』一致" if md5_top == hashlib.md5(open(ref_bad, 'rb').read()).hexdigest() else "✅ 与『有标题栏』不同"))
