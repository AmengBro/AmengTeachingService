"""UI 操作小工具（物理坐标，per-monitor v2 感知）。

用法：
  python ameng_shot_open.py dock            # 打印 dock 矩形，收起则展开
  python ameng_shot_open.py click X Y       # 点一下
  python ameng_shot_open.py drag X1 Y1 X2 Y2  # 按住拖一段（带中间插值）
  python ameng_shot_open.py dragslow X1 Y1 X2 Y2  # 慢速拖（让 pointermove 多来几次）
"""
import ctypes
import sys
import time
from ctypes import wintypes

try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    pass

u = ctypes.WinDLL("user32")


def find(title):
    res = []
    EP = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

    def cb(h, _):
        n = u.GetWindowTextLengthW(h)
        b = ctypes.create_unicode_buffer(n + 1)
        u.GetWindowTextW(h, b, n + 1)
        if b.value.strip() == title:
            res.append(h)
        return True

    u.EnumWindows(EP(cb), 0)
    return res[0] if res else None


def rect(h):
    r = wintypes.RECT()
    u.GetWindowRect(h, ctypes.byref(r))
    return (r.left, r.top, r.right, r.bottom)


def click(x, y, wait=1.2):
    u.SetCursorPos(int(x), int(y))
    time.sleep(0.22)
    u.mouse_event(0x0002, 0, 0, 0, 0)
    time.sleep(0.07)
    u.mouse_event(0x0004, 0, 0, 0, 0)
    time.sleep(wait)


def drag(x1, y1, x2, y2, steps=20, dt=0.016, wait=1.0):
    u.SetCursorPos(int(x1), int(y1))
    time.sleep(0.25)
    u.mouse_event(0x0002, 0, 0, 0, 0)
    time.sleep(0.1)
    for i in range(1, steps + 1):
        u.SetCursorPos(int(x1 + (x2 - x1) * i / steps), int(y1 + (y2 - y1) * i / steps))
        time.sleep(dt)
    time.sleep(0.15)
    u.mouse_event(0x0004, 0, 0, 0, 0)
    time.sleep(wait)


def main():
    a = sys.argv[1:]
    if not a:
        print(__doc__)
        return
    cmd = a[0]
    if cmd == "dock":
        d = find("AmengBoard Dock")
        if not d:
            print("❌ 找不到 AmengBoard Dock")
            return
        l, t, r, b = rect(d)
        print(f"dock = ({l},{t})-({r},{b})  {r - l}x{b - t}")
        if r - l < 200:
            click(l + (r - l) / 2, t + (b - t) / 2, 1.5)
            l, t, r, b = rect(d)
            print(f"展开后 = ({l},{t})-({r},{b})  {r - l}x{b - t}")
    elif cmd == "click":
        click(int(a[1]), int(a[2]), float(a[3]) if len(a) > 3 else 1.2)
        print("clicked", a[1], a[2])
    elif cmd == "drag":
        drag(int(a[1]), int(a[2]), int(a[3]), int(a[4]), steps=20, dt=0.016)
        print("dragged")
    elif cmd == "dragslow":
        drag(int(a[1]), int(a[2]), int(a[3]), int(a[4]), steps=40, dt=0.05)
        print("dragged slow")
    else:
        print("未知命令", cmd)


main()
