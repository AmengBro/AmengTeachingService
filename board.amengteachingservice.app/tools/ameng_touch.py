# -*- coding: utf-8 -*-
"""触点注入工具（Win32 TouchInjection）——开发机没有触摸屏，靠它造"手掌"。

为什么需要：C3 硬约束「开发机没有触摸屏 → 必须有脱离真机的验证手段」。
手掌橡皮、多指断触这类问题只能在多触点下暴露，鼠标合成不出来。

用法：
    python tools/ameng_touch.py --palm <cx> <cy> <r> [--contacts 6] [--hold-ms 1200]
        在 (cx,cy) 周围 r 像素处撒 N 个触点，按下 → 微微移动 → 抬起（模拟手掌按住拖动）
    python tools/ameng_touch.py --tap <x> <y>
        单点轻点（用于验证触摸链路本身通不通）

坐标空间：与 ameng_probe.py 相同（本进程的屏幕坐标，非物理像素）。
"""
import argparse
import ctypes
import random
import sys
import time
from ctypes import wintypes

u32 = ctypes.windll.user32

# ── Win32 常量 ────────────────────────────────────────────────
PT_TOUCH = 2
TOUCH_FEEDBACK_DEFAULT = 0x1
TOUCH_FEEDBACK_NONE = 0x3

POINTER_FLAG_INRANGE = 0x00000002
POINTER_FLAG_INCONTACT = 0x00000004
POINTER_FLAG_PRIMARY = 0x00002000
POINTER_FLAG_DOWN = 0x00010000
POINTER_FLAG_UPDATE = 0x00020000
POINTER_FLAG_UP = 0x00040000

TOUCH_FLAG_NONE = 0
TOUCH_MASK_CONTACTAREA = 0x00000001
TOUCH_MASK_ORIENTATION = 0x00000002
TOUCH_MASK_PRESSURE = 0x00000004


class POINTER_INFO(ctypes.Structure):
    _fields_ = [
        ("pointerType", wintypes.DWORD),
        ("pointerId", wintypes.DWORD),
        ("frameId", wintypes.DWORD),
        ("pointerFlags", wintypes.DWORD),
        ("sourceDevice", wintypes.HANDLE),
        ("hwndTarget", wintypes.HWND),
        ("ptPixelLocation", wintypes.POINT),
        ("ptHimetricLocation", wintypes.POINT),
        ("ptPixelLocationRaw", wintypes.POINT),
        ("ptHimetricLocationRaw", wintypes.POINT),
        ("dwTime", wintypes.DWORD),
        ("historyCount", wintypes.DWORD),
        ("InputData", ctypes.c_int32),
        ("dwKeyStates", wintypes.DWORD),
        ("PerformanceCount", ctypes.c_uint64),
        ("ButtonChangeType", ctypes.c_int32),
    ]


class RECT(ctypes.Structure):
    _fields_ = [
        ("left", ctypes.c_long),
        ("top", ctypes.c_long),
        ("right", ctypes.c_long),
        ("bottom", ctypes.c_long),
    ]


class POINTER_TOUCH_INFO(ctypes.Structure):
    _fields_ = [
        ("pointerInfo", POINTER_INFO),
        ("touchFlags", wintypes.DWORD),
        ("touchMask", wintypes.DWORD),
        ("rcContact", RECT),
        ("rcContactRaw", RECT),
        ("orientation", wintypes.DWORD),
        ("pressure", wintypes.DWORD),
    ]


def init_injection(max_contacts=10):
    u32.InitializeTouchInjection.argtypes = [wintypes.UINT, wintypes.DWORD]
    u32.InitializeTouchInjection.restype = wintypes.BOOL
    for mode, name in ((TOUCH_FEEDBACK_NONE, "NONE"),
                       (TOUCH_FEEDBACK_DEFAULT, "DEFAULT")):
        ok = u32.InitializeTouchInjection(max_contacts, mode)
        if ok:
            print(f"InitializeTouchInjection OK（{max_contacts} 点，feedback={name}）")
            return True
        print(f"  feedback={name} 失败，GetLastError={ctypes.get_last_error()}")
    return False


def inject(contacts):
    """contacts: list of dict(x, y, id, flags, contact_r) —— 一次调用注入同一帧的全部触点。"""
    u32.InjectTouchInput.argtypes = [wintypes.UINT, ctypes.POINTER(POINTER_TOUCH_INFO)]
    u32.InjectTouchInput.restype = wintypes.BOOL
    n = len(contacts)
    arr = (POINTER_TOUCH_INFO * n)()
    for i, c in enumerate(contacts):
        t = arr[i]
        t.pointerInfo.pointerType = PT_TOUCH
        t.pointerInfo.pointerId = c["id"]
        t.pointerInfo.pointerFlags = c["flags"]
        t.pointerInfo.ptPixelLocation = wintypes.POINT(c["x"], c["y"])
        t.pointerInfo.ptPixelLocationRaw = wintypes.POINT(c["x"], c["y"])
        t.touchFlags = TOUCH_FLAG_NONE
        t.touchMask = TOUCH_MASK_CONTACTAREA | TOUCH_MASK_PRESSURE
        r = c.get("contact_r", 8)
        t.rcContact = RECT(c["x"] - r, c["y"] - r, c["x"] + r, c["y"] + r)
        t.rcContactRaw = t.rcContact
        t.pressure = 32000
    ok = u32.InjectTouchInput(n, arr)
    if not ok:
        print(f"  InjectTouchInput 失败，GetLastError={ctypes.get_last_error()}")
    return bool(ok)


def palm_points(cx, cy, r, contacts):
    """手掌触点：中心一个 + 环绕一圈（带轻微抖动，更接近真实红外屏）。"""
    pts = [(cx, cy)]
    for i in range(contacts - 1):
        ang = 2 * 3.141592653589793 * i / max(1, contacts - 1)
        jitter = random.uniform(0.85, 1.15)
        pts.append((round(cx + r * jitter * __import__("math").cos(ang)),
                    round(cy + r * jitter * __import__("math").sin(ang))))
    return pts


def run_palm(cx, cy, r, contacts, hold_ms, move_px):
    if not init_injection(max(contacts, 10)):
        print("初始化失败：注入不可用（可能需管理员或系统禁用了触摸）")
        return False
    pts = palm_points(cx, cy, r, contacts)
    ids = list(range(100, 100 + len(pts)))
    print(f"注入手掌：{len(pts)} 点，中心=({cx},{cy}) 半径≈{r}")
    for p in pts:
        print(f"   触点 @ {p}")

    # ① 全部按下（同一帧）
    frame = [{"x": p[0], "y": p[1], "id": i,
              "flags": POINTER_FLAG_DOWN | POINTER_FLAG_INRANGE |
                       POINTER_FLAG_INCONTACT | (POINTER_FLAG_PRIMARY if k == 0 else 0)}
             for k, (p, i) in enumerate(zip(pts, ids))]
    if not inject(frame):
        return False
    time.sleep(0.12)

    # ② 微微移动（让 App 看到"拖着擦"的过程）
    steps = max(1, move_px // 4)
    for s in range(1, steps + 1):
        dx = round(move_px * s / steps)
        frame = [{"x": p[0] + dx, "y": p[1], "id": i,
                  "flags": POINTER_FLAG_UPDATE | POINTER_FLAG_INRANGE | POINTER_FLAG_INCONTACT}
                 for (p, i) in zip(pts, ids)]
        if not inject(frame):
            return False
        time.sleep(0.05)

    # ③ 抬起
    frame = [{"x": p[0] + move_px, "y": p[1], "id": i,
              "flags": POINTER_FLAG_UP | POINTER_FLAG_INRANGE}
             for (p, i) in zip(pts, ids)]
    inject(frame)
    print("手掌手势完成（按下 → 移动 → 抬起）")
    return True


def run_tap(x, y):
    if not init_injection(2):
        return False
    fid = 200
    ok = inject([{"x": x, "y": y, "id": fid,
                  "flags": POINTER_FLAG_DOWN | POINTER_FLAG_INRANGE |
                           POINTER_FLAG_INCONTACT | POINTER_FLAG_PRIMARY}])
    time.sleep(0.08)
    inject([{"x": x, "y": y, "id": fid, "flags": POINTER_FLAG_UP | POINTER_FLAG_INRANGE}])
    print(f"单点注入完成 @ ({x},{y})  ok={ok}")
    return ok


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--palm", nargs=3, type=int, metavar=("CX", "CY", "R"))
    ap.add_argument("--tap", nargs=2, type=int, metavar=("X", "Y"))
    ap.add_argument("--contacts", type=int, default=6)
    ap.add_argument("--hold-ms", type=int, default=1200)
    ap.add_argument("--move", type=int, default=60)
    a = ap.parse_args()
    if a.palm:
        ok = run_palm(a.palm[0], a.palm[1], a.palm[2], a.contacts, a.hold_ms, a.move)
    elif a.tap:
        ok = run_tap(a.tap[0], a.tap[1])
    else:
        ap.print_help()
        sys.exit(1)
    sys.exit(0 if ok else 2)
