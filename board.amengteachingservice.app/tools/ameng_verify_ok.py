# -*- coding: utf-8 -*-
"""最终验收：点画布后标题栏是否被自动擦掉（重复 3 次）+ 全功能回归。
判据：浅蓝像素占比，< 0.462 判为「有标题栏」。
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
T = os.environ["TEMP"]
from PIL import ImageGrab, Image, ImageChops

THRESH = 0.462
LOG = r"I:\Data-数据区\应用\自制\amengboard\src-tauri\target\release\.amengboard\logs\amengboard.log"


def score(p):
    im = Image.open(p).convert("RGB").crop((0, 0, 400, 34))
    px = list(im.getdata())
    lb = sum(1 for r, g, b in px if g > 190 and b > 190 and (b - r) > 8)
    return lb / len(px)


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


def rect(h):
    r = wintypes.RECT()
    u.GetWindowRect(h, ctypes.byref(r))
    return (r.left, r.top, r.right, r.bottom, r.right - r.left, r.bottom - r.top)


def fg():
    h = u.GetForegroundWindow()
    n = u.GetWindowTextLengthW(h)
    b = ctypes.create_unicode_buffer(n + 1)
    u.GetWindowTextW(h, b, n + 1)
    return b.value or "(无标题)"


def click(x, y, wait=1.0):
    u.SetCursorPos(x, y)
    time.sleep(0.22)
    u.mouse_event(0x0002, 0, 0, 0, 0)
    time.sleep(0.08)
    u.mouse_event(0x0004, 0, 0, 0, 0)
    time.sleep(wait)


def snap(tag):
    p = os.path.join(T, "ameng_ok_%s.png" % tag)
    ImageGrab.grab(bbox=(0, 0, 900, 50), all_screens=True).save(p)
    return p


def snapbox(tag, box):
    p = os.path.join(T, "ameng_ok_%s.png" % tag)
    ImageGrab.grab(bbox=box, all_screens=True).save(p)
    return p


def diff(a, b):
    ia, ib = Image.open(a).convert("RGB"), Image.open(b).convert("RGB")
    if ia.size != ib.size:
        return "尺寸不同"
    bb = ImageChops.difference(ia, ib).getbbox()
    return "无差异" if bb is None else "差异 bbox=%s" % (bb,)


def wins():
    res = []
    EP = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

    def cb(h, _):
        if not u.IsWindowVisible(h):
            return True
        n = u.GetWindowTextLengthW(h)
        b = ctypes.create_unicode_buffer(n + 1)
        u.GetWindowTextW(h, b, n + 1)
        if "AmengBoard" in b.value:
            res.append(b.value.strip())
        return True

    u.EnumWindows(EP(cb), 0)
    return res


ink = find("AmengBoard Ink")
dock = find("AmengBoard Dock")
if rect(dock)[4] < 200:
    click(2083, 1363, 1.4)
click(1699, 1370, 1.2)  # 笔模式
print("准备完毕：笔模式，ink ex=0x%08X" % (u.GetWindowLongW(ink, -20) & 0xFFFFFFFF))
print()

print("=== 核心：连续 3 次「先失焦 → 点画布 → 检查顶部」 ===")
oks = 0
for i in range(1, 4):
    click(1764, 1370, 1.0)   # 点橡皮 → 前台变 dock（让 ink 失焦）
    click(1080, 700 + i * 30, 0.8)  # 点画布 → ink 变前台 → 标题栏可能被画出 → 前端擦掉
    time.sleep(0.35)
    p = snap("cap%d" % i)
    s = score(p)
    ok = s >= THRESH
    oks += 1 if ok else 0
    print("  第 %d 次: 前台=%-18s 分数=%.3f  → %s" % (i, fg(), s, "无标题栏 ✅" if ok else "有标题栏 ❌"))
print()
print("  3 次中 %d 次干净" % oks)
print()

print("=== 回归 ===")
c0 = snapbox("c1", (600, 500, 1400, 1000))
u.SetCursorPos(820, 620)
time.sleep(0.25)
u.mouse_event(0x0002, 0, 0, 0, 0)
for i in range(1, 22):
    u.SetCursorPos(820 + i * 12, 620 + i * 5)
    time.sleep(0.014)
u.mouse_event(0x0004, 0, 0, 0, 0)
time.sleep(0.9)
c1 = snapbox("c2", (600, 500, 1400, 1000))
print("  落笔: %s → %s" % (diff(c0, c1), "✅" if diff(c0, c1) != "无差异" else "❌"))

t0 = snapbox("t1", (1580, 1295, 2155, 1440))
click(1764, 1370, 1.1)
t1 = snapbox("t2", (1580, 1295, 2155, 1440))
print("  落笔后点橡皮: %s → %s" % (diff(t0, t1), "✅" if diff(t0, t1) != "无差异" else "❌"))

click(1990, 1370, 1.3)
click(2040, 1158, 3.0)
w = wins()
print("  AI 面板: %s" % ("✅" if any("AI" in x for x in w) else "❌ %s" % w))
click(1990, 1370, 1.3)
click(1955, 1245, 3.0)
w = wins()
print("  设置: %s" % ("✅" if any("设置" in x for x in w) else "❌ %s" % w))

h = u.WindowFromPoint(wintypes.POINT(1699, 1370))
root = u.GetAncestor(h, 2) if h else 0
nr = u.GetWindowTextLengthW(root)
rb = ctypes.create_unicode_buffer(nr + 1)
u.GetWindowTextW(root, rb, nr + 1)
print("  挖洞完好: (1699,1370) GA_ROOT=%r → %s" % (rb.value, "✅" if rb.value == "AmengBoard Dock" else "❌"))
print()

print("=== 日志里的擦除记录 ===")
try:
    with open(LOG, "r", encoding="utf-8", errors="replace") as f:
        lines = [x for x in f if "标题栏看门狗" in x or "refresh_ink_caption" in x]
    for x in lines[-5:]:
        print("  " + x.strip()[:120])
    if not lines:
        print("  （无 —— 前端主路径已擦掉，兜底未触发属正常）")
except Exception as e:
    print("  读日志失败:", e)
