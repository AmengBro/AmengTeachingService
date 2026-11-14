# -*- coding: utf-8 -*-
"""最终验证：撤掉 MOUSEACTIVATE 拦截后，功能是否全部恢复。

按用户真实路径：
  ① 点球展开工具栏
  ② 点「更多」→ 点「AI 面板」瓦片 → 看 AmengBoard AI 助手 是否出现
  ③ 点「更多」→ 点「设置」瓦片   → 看 AmengBoard 设置 是否出现
  ④ 点「笔」→ 在画布上**按住拖动**（模拟真实绘制）→ 看是否出墨迹
  ⑤ 顶部条带是否又长出标题栏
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
TEMP = os.environ["TEMP"]


def snap(tag, bbox):
    from PIL import ImageGrab
    p = os.path.join(TEMP, f"ameng_fin_{tag}.png")
    ImageGrab.grab(bbox=bbox, all_screens=True).save(p)
    return p


def click_at(x, y):
    u.SetCursorPos(x, y)
    time.sleep(0.15)
    u.mouse_event(0x0002, 0, 0, 0, 0)
    time.sleep(0.05)
    u.mouse_event(0x0004, 0, 0, 0, 0)


def wins():
    EP = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    r = []

    def cb(h, _):
        if not u.IsWindowVisible(h):
            return True
        n = u.GetWindowTextLengthW(h)
        b = ctypes.create_unicode_buffer(n + 1)
        u.GetWindowTextW(h, b, n + 1)
        if "AmengBoard" in b.value:
            r.append(b.value.strip())
        return True

    u.EnumWindows(EP(cb), 0)
    return r


def find(t):
    for h, s in ctypes and []:
        pass
    EP = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    res = []

    def cb(h, _):
        n = u.GetWindowTextLengthW(h)
        b = ctypes.create_unicode_buffer(n + 1)
        u.GetWindowTextW(h, b, n + 1)
        if b.value.strip() == t:
            res.append(h)
        return True

    u.EnumWindows(EP(cb), 0)
    return res[0] if res else None


ink = find("AmengBoard Ink")
print("ink =", hex(ink) if ink else None)
r = u.SendMessageW(wintypes.HWND(ink), 0x0021, 0, 1 | (0x0201 << 16))  # WM_MOUSEACTIVATE
print(f"[守卫] SendMessage(WM_MOUSEACTIVATE) = {r}  "
      f"{'（已不再拦它 ✅ 拖动/焦点不受影响）' if r == 1 else '（仍被拦，拖动可能异常 ❌）'}")
rnc = u.SendMessageW(wintypes.HWND(ink), 0x0086, 1, 0)  # WM_NCACTIVATE
print(f"[守卫] SendMessage(WM_NCACTIVATE,TRUE)  = {rnc}  {'（拦下，不画标题栏 ✅）' if rnc == 0 else '❌'}")

TOP = (0, 0, 900, 70)
t0 = snap("0-top", TOP)
print("\n基线窗口:", wins())

# ① 点球展开
print("\n① 展开工具栏")
click_at(2083, 1363)
time.sleep(1.2)

# ② 更多 → AI 面板
print("② 更多 → AI 面板")
click_at(1990, 1370)
time.sleep(1.2)
click_at(2040, 1158)
time.sleep(3.0)
w2 = wins()
print("   →", w2)
print("   ⇒", "✅ AI 面板打开" if any("AI 助手" in x for x in w2) else "❌ AI 面板没打开")

# ③ 更多 → 设置
print("③ 更多 → 设置")
click_at(1990, 1370)
time.sleep(1.2)
click_at(1955, 1245)
time.sleep(3.0)
w3 = wins()
print("   →", w3)
print("   ⇒", "✅ 设置窗口打开" if any("设置" in x and "AmengBoard 设置" == x for x in w3) else "❌ 设置没打开")

# ④ 点笔 + 按住拖动
print("④ 点笔 → 画布按住拖动")
CANVAS = (760, 560, 1300, 780)
c0 = snap("1-canvas-before", CANVAS)
click_at(1699, 1370)
time.sleep(0.8)
u.SetCursorPos(820, 600)
time.sleep(0.2)
u.mouse_event(0x0002, 0, 0, 0, 0)
for i in range(1, 30):
    u.SetCursorPos(820 + i * 14, 600 + i * 5)
    time.sleep(0.015)
u.mouse_event(0x0004, 0, 0, 0, 0)
time.sleep(0.9)
c1 = snap("2-canvas-after", CANVAS)

from PIL import Image, ImageChops
ia, ib = Image.open(c0).convert("RGB"), Image.open(c1).convert("RGB")
bb = ImageChops.difference(ia, ib).getbbox()
print("   ⇒", "✅ 拖动有墨迹（拖动功能正常）" if bb else "❌ 拖不动/没墨迹")

# ⑤ 顶部
t1 = snap("3-top", TOP)
ia2, ib2 = Image.open(t0).convert("RGB"), Image.open(t1).convert("RGB")
bb2 = ImageChops.difference(ia2, ib2).getbbox()
print("⑤ 顶部:", "无变化 ✅" if bb2 is None else f"有变化 bbox={bb2}（需确认是不是标题栏）")
