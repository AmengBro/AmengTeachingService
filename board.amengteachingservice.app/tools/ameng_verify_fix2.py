# -*- coding: utf-8 -*-
"""验证「拦 WM_MOUSEACTIVATE」修复是否真的阻止了标题栏。

判据有四条，全部可量化、不靠肉眼：
  ① SendMessage(WM_MOUSEACTIVATE) 的返回值
        3 = MA_NOACTIVATE（不激活，安全）  ← 修复后应如此
        1 = MA_ACTIVATE  （会激活，点一下就冒标题栏）← 修复前是它
  ② 点击画布后 GetForegroundWindow() 还**是不是** ink
        不是 ink ⇒ 激活被成功掐掉
  ③ 点击后截图 与 点击前基线 的逐像素差异
        bbox=None ⇒ 顶部条带完全没变（没长标题栏）
  ④ 顶部 34px 与"已知有标题栏"的那张图做 md5 兜底比对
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

u = ctypes.WinDLL("user32", use_last_error=True)
u.SendMessageW.argtypes = [
    wintypes.HWND, ctypes.c_uint, ctypes.c_size_t, ctypes.c_ssize_t]
u.SendMessageW.restype = ctypes.c_ssize_t

GWL_STYLE, GWL_EXSTYLE = -16, -20
WS_EX_LAYERED = 0x00080000
WS_EX_TRANSPARENT = 0x00000020
WM_MOUSEACTIVATE = 0x0021
WM_NCACTIVATE = 0x0086

SWP = 0x0002 | 0x0001 | 0x0004 | 0x0010 | 0x0020 | 0x0200
TEMP = os.environ["TEMP"]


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


def title_of(h):
    n = u.GetWindowTextLengthW(h)
    b = ctypes.create_unicode_buffer(n + 1)
    u.GetWindowTextW(h, b, n + 1)
    return b.value


def snap(tag):
    from PIL import ImageGrab
    p = os.path.join(TEMP, f"ameng_v2_{tag}.png")
    ImageGrab.grab(bbox=(0, 0, 900, 70), all_screens=True).save(p)
    return p


ink = find("AmengBoard Ink")
if not ink:
    print("找不到 AmengBoard Ink")
    raise SystemExit(1)
H = wintypes.HWND(ink)
print(f"ink = {ink:#x}\n")

# ── 判据 ① ──
r = u.SendMessageW(H, WM_MOUSEACTIVATE, 0, 1 | (0x0201 << 16))
verdict = {1: "MA_ACTIVATE（会激活 ❌ 修复前）", 3: "MA_NOACTIVATE（不激活 ✅）"}.get(r, f"?({r})")
print(f"① SendMessage(WM_MOUSEACTIVATE) = {r}  {verdict}")
rnc = u.SendMessageW(H, WM_NCACTIVATE, 1, 0)
print(f"   SendMessage(WM_NCACTIVATE,TRUE) = {rnc}  {'（拦下）' if rnc == 0 else '（走到默认处理）'}")

# 关穿透（= 切到笔/橡皮，用户报的场景）
ex = u.GetWindowLongW(H, GWL_EXSTYLE) & 0xFFFFFFFF
u.SetWindowLongW(H, GWL_EXSTYLE, ctypes.c_long(ex & ~(WS_EX_LAYERED | WS_EX_TRANSPARENT)))
u.SetWindowPos(H, None, 0, 0, 0, 0, SWP)
time.sleep(0.7)
base = snap("1-baseline")
print(f"\n② 基线截图 {base}")

# 真实点击画布中心
u.SetCursorPos(1080, 720)
time.sleep(0.15)
u.mouse_event(0x0002, 0, 0, 0, 0)
time.sleep(0.06)
u.mouse_event(0x0004, 0, 0, 0, 0)
time.sleep(0.9)

fg = u.GetForegroundWindow()
print(f"\n③ 点击后前台窗口 = {title_of(fg)!r} ({fg:#x})  "
      f"{'← 仍是 ink（激活未被掐掉 ❌）' if fg == ink else '← 不是 ink（激活已掐掉 ✅）'}")
print(f"   style = 0x{u.GetWindowLongW(H, GWL_STYLE) & 0xFFFFFFFF:08X}")
after = snap("2-after-click")

# ── 判据 ③④ ──
from PIL import Image, ImageChops

ia = Image.open(base).convert("RGB")
ib = Image.open(after).convert("RGB")
bb = ImageChops.difference(ia, ib).getbbox()
print(f"\n④ 顶部条带差异：{'完全相同（没长标题栏 ✅）' if bb is None else f'bbox={bb} ❌'}")

md5_after = hashlib.md5(open(after, "rb").read()).hexdigest()
md5_base = hashlib.md5(open(base, "rb").read()).hexdigest()
ref_known_bad = os.path.join(TEMP, "ameng_hs_A-before.png")  # 已知有标题栏
if os.path.exists(ref_known_bad):
    md5_bad = hashlib.md5(open(ref_known_bad, "rb").read()).hexdigest()
    print(f"   md5(点击后)={md5_after[:12]}  md5(基线)={md5_base[:12]}  "
          f"md5(已知有标题栏)={md5_bad[:12]}")
    print(f"   与『已知有标题栏』相同？ {'是 ❌ 标题栏又出来了' if md5_after == md5_bad else '否 ✅'}")
