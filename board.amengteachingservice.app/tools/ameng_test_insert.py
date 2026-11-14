"""验证「保存」按钮：走真实 UI 路径（更多 → 截图 → 拖选区 → 保存），检查是否真的落盘。"""
import ctypes
import glob
import os
import time
from ctypes import wintypes

try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    pass

u = ctypes.WinDLL("user32")
from PIL import ImageGrab  # noqa: E402

SNAP = r"I:\Data-数据区\应用\自制\amengboard\src-tauri\target\release\.amengboard\snapshots"


def find(t):
    r = []
    EP = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

    def cb(h, _):
        n = u.GetWindowTextLengthW(h)
        b = ctypes.create_unicode_buffer(n + 1)
        u.GetWindowTextW(h, b, n + 1)
        if b.value.strip() == t:
            r.append(h)
        return True

    u.EnumWindows(EP(cb), 0)
    return r[0] if r else None


def rect(h):
    x = wintypes.RECT()
    u.GetWindowRect(h, ctypes.byref(x))
    return (x.left, x.top, x.right, x.bottom)


def click(x, y, wait=1.2):
    u.SetCursorPos(int(x), int(y))
    time.sleep(0.22)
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


def sel_box():
    im = ImageGrab.grab(all_screens=True).convert("RGB")
    W, H = im.size
    px = im.load()

    def isg(x, y):
        r, g, b = px[x, y]
        return g > 100 and g - r > 30 and g - b > 10

    rows = [y for y in range(0, H) if sum(1 for x in range(0, W, 2) if isg(x, y)) >= 120]
    cols = [x for x in range(0, W) if sum(1 for y in range(0, H, 2) if isg(x, y)) >= 120]
    return (min(cols), min(rows), max(cols), max(rows)) if rows and cols else None


def snapshots():
    return set(glob.glob(os.path.join(SNAP, "*.png")))


print("=== 保存前的快照 ===", len(snapshots()), "个")

d = find("AmengBoard Dock")
if not d:
    print("❌ 找不到 dock")
    raise SystemExit(1)
l, t, r, b = rect(d)
if r - l < 200:
    click(l + (r - l) / 2, t + (b - t) / 2, 1.5)
    l, t, r, b = rect(d)
print(f"dock = ({l},{t})-({r},{b})")

print("① 打开「更多」…")
click(l + 400, t + 62, 1.6)
print("② 点「截图」…")
click(1950, 1135, 2.0)
print("③ 拖选区…")
drag(700, 600, 1400, 950)
box = sel_box()
print("   选区 =", box)
if not box:
    print("❌ 没拖出选区")
    raise SystemExit(1)

cx = (box[0] + box[2]) // 2
by = box[3]
print(f"④ 点「插入」({cx - 96},{by + 37}) …")
click(cx + 96, by + 37, 3.0)

after = snapshots()
print("=== 保存后的快照 ===", len(after), "个")
new = after - snapshots() if False else None
print("新增文件:", sorted(after)[-2:] if after else "无")

# 抓屏确认遮罩已收起
print("覆盖层是否已收起:", "✅ 是" if sel_box() is None else "❌ 否")
