"""dock 标题栏完整对照实验。

Phase 1: 持续保持 CAPTION|SYSMENU（模拟 tao 写回后的状态），观察 DWM 是否画出标题栏
Phase 2: 旧逻辑剥离（只脱 CAPTION，保留 SYSMENU）→ 框架是否残留
Phase 3: 新逻辑剥离（连 SYSMENU 一起脱）→ 框架是否消失
"""
import ctypes
import time
from ctypes import wintypes

try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    ctypes.windll.user32.SetProcessDPIAware()

from PIL import ImageGrab

u = ctypes.WinDLL("user32")

GWL_STYLE = -16
CAP = 0x00C00000
BORDER = 0x00800000
DLG = 0x00400000
THICK = 0x00040000
SYS = 0x00080000
MINB = 0x00020000
MAXB = 0x00010000
FLAGS = 0x0002 | 0x0001 | 0x0010 | 0x0004 | 0x0200 | 0x0020

u.FindWindowW.argtypes = [wintypes.LPCWSTR, wintypes.LPCWSTR]
u.FindWindowW.restype = wintypes.HWND
u.GetWindowLongW.argtypes = [wintypes.HWND, ctypes.c_int]
u.SetWindowLongW.argtypes = [wintypes.HWND, ctypes.c_int, ctypes.c_long]
u.SetWindowPos.argtypes = [wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int,
                           ctypes.c_int, ctypes.c_int, ctypes.c_uint]

OUT = r"C:\Users\dingd\AppData\Local\Temp"

h = u.FindWindowW(None, "AmengBoard Dock")
if not h:
    raise SystemExit("dock window not found")

rect = wintypes.RECT()
u.GetWindowRect(h, ctypes.byref(rect))
box = (rect.left - 12, rect.top - 12, rect.right + 12, rect.bottom + 12)
print(f"hwnd={h:#x} rect=({rect.left},{rect.top},{rect.right},{rect.bottom})")


def style():
    return u.GetWindowLongW(h, GWL_STYLE) & 0xFFFFFFFF


def setstyle(v):
    u.SetWindowLongW(h, GWL_STYLE, ctypes.c_long(v))
    u.SetWindowPos(h, None, 0, 0, 0, 0, FLAGS)


print(f"initial = 0x{style():08X}")
base = style() & ~(CAP | SYS | BORDER | DLG | THICK | MINB | MAXB) & 0xFFFFFFFF
setstyle(base)
time.sleep(0.4)
print(f"normalized = 0x{style():08X}")

print("--- Phase 1: hold CAPTION|SYSMENU ---")
for i in range(8):
    setstyle(base | CAP | SYS)
    time.sleep(0.4)
    print(f"  tick{i}  style=0x{style():08X}")
    ImageGrab.grab(box).save(f"{OUT}\\ameng_dock_hold_{i}.png")

print("--- Phase 2: old-style strip (KEEP SYSMENU) ---")
setstyle(style() & ~(CAP | BORDER | DLG | THICK) & 0xFFFFFFFF)
time.sleep(0.7)
print(f"  style=0x{style():08X}")
ImageGrab.grab(box).save(f"{OUT}\\ameng_dock_oldstrip.png")

print("--- Phase 3: new-style strip (DROP SYSMENU too) ---")
setstyle(style() & ~(CAP | BORDER | DLG | THICK | SYS | MINB | MAXB) & 0xFFFFFFFF)
time.sleep(0.7)
print(f"  style=0x{style():08X}")
ImageGrab.grab(box).save(f"{OUT}\\ameng_dock_newstrip.png")
print("done")
