# -*- coding: utf-8 -*-
"""标题栏诊断探针（分段可控）。

用法：
    python ameng_caption_probe.py dump     # 只读：打印 ink/dock 的样式位
    python ameng_caption_probe.py off      # 模拟「切到笔/橡皮」= set_click_through(false)
    python ameng_caption_probe.py on       # 模拟「切到选择」  = set_click_through(true)

复刻 AmengBoard 的真实序列（lib.rs set_click_through / win32.rs set_ex_style）：
    SetWindowLongW(GWL_EXSTYLE, ...) + SetWindowPos(SWP_FRAMECHANGED | SWP_NOZORDER ...)
"""
import ctypes
import sys
from ctypes import wintypes

user32 = ctypes.WinDLL("user32", use_last_error=True)

GWL_STYLE = -16
GWL_EXSTYLE = -20
SWP_NOSIZE = 0x0001
SWP_NOMOVE = 0x0002
SWP_NOZORDER = 0x0004
SWP_NOACTIVATE = 0x0010
SWP_NOOWNERZORDER = 0x0200
SWP_FRAMECHANGED = 0x0020

FLAGS = [
    ("WS_CAPTION", 0x00C00000),
    ("WS_BORDER", 0x00800000),
    ("WS_DLGFRAME", 0x00400000),
    ("WS_THICKFRAME", 0x00040000),
    ("WS_SYSMENU", 0x00080000),
    ("WS_VISIBLE", 0x10000000),
]

EX_FLAGS = [
    ("WS_EX_TRANSPARENT", 0x00000020),
    ("WS_EX_LAYERED", 0x00080000),
    ("WS_EX_NOACTIVATE", 0x08000000),
    ("WS_EX_TOOLWINDOW", 0x00000080),
    ("WS_EX_APPWINDOW", 0x00040000),
    ("WS_EX_TOPMOST", 0x00000008),
]

user32.GetWindowLongW.restype = ctypes.c_long
user32.GetWindowLongW.argtypes = [wintypes.HWND, ctypes.c_int]
user32.SetWindowLongW.restype = ctypes.c_long
user32.SetWindowLongW.argtypes = [wintypes.HWND, ctypes.c_int, ctypes.c_long]
user32.SetWindowPos.restype = wintypes.BOOL
user32.SetWindowPos.argtypes = [
    wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int,
    ctypes.c_int, ctypes.c_int, wintypes.UINT,
]

EnumProc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)


def enum_tops():
    out = []

    def cb(hwnd, _):
        n = user32.GetWindowTextLengthW(hwnd)
        buf = ctypes.create_unicode_buffer(n + 1)
        user32.GetWindowTextW(hwnd, buf, n + 1)
        cls = ctypes.create_unicode_buffer(256)
        user32.GetClassNameW(hwnd, cls, 256)
        out.append((hwnd, buf.value, cls.value))
        return True

    user32.EnumWindows(EnumProc(cb), 0)
    return out


def find_ink():
    for h, t, _ in enum_tops():
        if t.strip() == "AmengBoard Ink":
            return h
    return None


def sty(hwnd):
    return user32.GetWindowLongW(hwnd, GWL_STYLE) & 0xFFFFFFFF


def exsty(hwnd):
    return user32.GetWindowLongW(hwnd, GWL_EXSTYLE) & 0xFFFFFFFF


def fmt(val, table):
    on = [n for n, b in table if val & b]
    return f"0x{val:08X}  [{' | '.join(on) if on else '-'}]"


def set_ex(hwnd, value):
    user32.SetWindowLongW(hwnd, GWL_EXSTYLE, ctypes.c_long(value))
    user32.SetWindowPos(
        hwnd, None, 0, 0, 0, 0,
        SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER
        | SWP_NOZORDER | SWP_FRAMECHANGED,
    )


# ── 挖洞复刻（win32.rs::punch_hole） ──
gdi32 = ctypes.WinDLL("gdi32", use_last_error=True)
gdi32.CreateRectRgn.restype = wintypes.HANDLE
gdi32.CreateRectRgn.argtypes = [ctypes.c_int] * 4
gdi32.CombineRgn.restype = ctypes.c_int
gdi32.CombineRgn.argtypes = [wintypes.HANDLE, wintypes.HANDLE, wintypes.HANDLE, ctypes.c_int]
gdi32.DeleteObject.restype = wintypes.BOOL
gdi32.DeleteObject.argtypes = [wintypes.HANDLE]
user32.SetWindowRgn.restype = ctypes.c_int
user32.SetWindowRgn.argtypes = [wintypes.HWND, wintypes.HANDLE, wintypes.BOOL]
RGN_DIFF = 4


def punch_hole(ink, x, y, w, h):
    BIG = 32767
    full = gdi32.CreateRectRgn(-BIG, -BIG, BIG, BIG)
    hole = gdi32.CreateRectRgn(x, y, x + w, y + h)
    gdi32.CombineRgn(full, full, hole, RGN_DIFF)
    gdi32.DeleteObject(hole)
    ok = user32.SetWindowRgn(ink, full, True)
    print(f"    SetWindowRgn(洞={x},{y} {w}x{h}) → {ok}")


def clear_hole(ink):
    ok = user32.SetWindowRgn(ink, None, True)
    print(f"    SetWindowRgn(None) → {ok}")


def dock_rect(ink):
    """取 dock 相对 ink 的矩形（复刻 sync_ink_hole 的算法）。"""
    dock = None
    for h, t, _ in enum_tops():
        if t.strip() == "AmengBoard Dock":
            dock = h
            break
    if dock is None:
        return None
    r1, r2 = wintypes.RECT(), wintypes.RECT()
    user32.GetWindowRect(ink, ctypes.byref(r1))
    user32.GetWindowRect(dock, ctypes.byref(r2))
    return (
        r2.left - r1.left,
        r2.top - r1.top,
        r2.right - r2.left,
        r2.bottom - r2.top,
    )


# ── DWM 非客户区渲染策略 ──
dwmapi = ctypes.WinDLL("dwmapi", use_last_error=True)
DWMWA_NCRENDERING_POLICY = 2
DWMNCRP_USEWINDOWSTYLE = 0
DWMNCRP_DISABLED = 1
DWMNCRP_ENABLED = 2
DWMNCRP_NAME = {
    0: "USEWINDOWSTYLE",
    1: "DISABLED",
    2: "ENABLED",
}
dwmapi.DwmSetWindowAttribute.restype = ctypes.c_long
dwmapi.DwmSetWindowAttribute.argtypes = [
    wintypes.HWND, ctypes.c_uint, ctypes.c_void_p, ctypes.c_uint,
]
dwmapi.DwmGetWindowAttribute.restype = ctypes.c_long
dwmapi.DwmGetWindowAttribute.argtypes = [
    wintypes.HWND, ctypes.c_uint, ctypes.c_void_p, ctypes.c_uint,
]


def dwm_ncrp_get(hwnd):
    v = ctypes.c_int(-1)
    hr = dwmapi.DwmGetWindowAttribute(
        hwnd, DWMWA_NCRENDERING_POLICY, ctypes.byref(v), ctypes.sizeof(v)
    )
    return hr, v.value


def dwm_ncrp_set(hwnd, value):
    v = ctypes.c_int(value)
    return dwmapi.DwmSetWindowAttribute(
        hwnd, DWMWA_NCRENDERING_POLICY, ctypes.byref(v), ctypes.sizeof(v)
    )


def set_style(hwnd, value):
    """直接写 GWL_STYLE（模拟 tao 写回 / 看门狗剥离）。"""
    user32.SetWindowLongW(hwnd, GWL_STYLE, ctypes.c_long(value))
    user32.SetWindowPos(
        hwnd, None, 0, 0, 0, 0,
        SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER
        | SWP_NOZORDER | SWP_FRAMECHANGED,
    )


class MARGINS(ctypes.Structure):
    _fields_ = [
        ("cxLeftWidth", ctypes.c_int),
        ("cxRightWidth", ctypes.c_int),
        ("cyTopHeight", ctypes.c_int),
        ("cyBottomHeight", ctypes.c_int),
    ]


dwmapi.DwmExtendFrameIntoClientArea.restype = ctypes.c_long
dwmapi.DwmExtendFrameIntoClientArea.argtypes = [wintypes.HWND, ctypes.POINTER(MARGINS)]


def extend_frame(hwnd, l, r, t, b):
    m = MARGINS(l, r, t, b)
    return dwmapi.DwmExtendFrameIntoClientArea(hwnd, ctypes.byref(m))


def nudge(hwnd):
    """真正的尺寸变化（1px）——框架会因此被系统完整重算。"""
    wr = wintypes.RECT()
    user32.GetWindowRect(hwnd, ctypes.byref(wr))
    w = wr.right - wr.left
    h = wr.bottom - wr.top
    user32.SetWindowPos(
        hwnd, None, 0, 0, w + 1, h, SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE
    )
    user32.SetWindowPos(
        hwnd, None, 0, 0, w, h, SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE
    )


def geom(hwnd):
    """返回「窗口矩形 / 客户区矩形 / 客户区在屏幕上的原点 / 非客户区厚度」。

    有标题栏时客户区会被内缩（顶部 inset ≈ 标题栏高度）；
    无边框时客户区 == 窗口矩形。这是判断"框架是否真的被去掉"的确定性指标。
    """
    wr = wintypes.RECT()
    cr = wintypes.RECT()
    user32.GetWindowRect(hwnd, ctypes.byref(wr))
    user32.GetClientRect(hwnd, ctypes.byref(cr))
    origin = wintypes.POINT(0, 0)
    user32.ClientToScreen(hwnd, ctypes.byref(origin))
    left = origin.x - wr.left
    top = origin.y - wr.top
    right = wr.right - (origin.x + cr.right)
    bottom = wr.bottom - (origin.y + cr.bottom)
    return {
        "win": (wr.left, wr.top, wr.right - wr.left, wr.bottom - wr.top),
        "client": (cr.right, cr.bottom),
        "nc": (left, top, right, bottom),
        "nc_total": left + top + right + bottom,
    }


def show(tag, hwnd):
    g = geom(hwnd)
    print(f"{tag}")
    print(f"    style = {fmt(sty(hwnd), FLAGS)}")
    print(f"    ex    = {fmt(exsty(hwnd), EX_FLAGS)}")
    print(f"    窗口 = {g['win']}  客户区 = {g['client']}  "
          f"非客户区(左/上/右/下) = {g['nc']}  合计 = {g['nc_total']}")
    hr, v = dwm_ncrp_get(hwnd)
    print(f"    DWM NCRP = {v} ({DWMNCRP_NAME.get(v, '?')})  [hr=0x{hr & 0xFFFFFFFF:08X}]")


def main():
    mode = (sys.argv[1] if len(sys.argv) > 1 else "dump").lower()
    ink = find_ink()
    if ink is None:
        print("!! 未找到 AmengBoard Ink 窗口")
        return 1
    print(f"ink hwnd = {ink:#x}")
    r = dock_rect(ink)
    print(f"dock 相对 ink 的矩形 = {r}")
    if mode == "dump":
        show("[当前状态]", ink)
    elif mode == "off":
        before = exsty(ink)
        print(f"写入前 ex = 0x{before:08X}")
        set_ex(ink, before & ~(0x20 | 0x80000))
        show("[关穿透后]", ink)
    elif mode == "on":
        before = exsty(ink)
        print(f"写入前 ex = 0x{before:08X}")
        set_ex(ink, before | 0x20 | 0x80000)
        show("[开穿透后]", ink)
    elif mode == "hole":
        if r:
            punch_hole(ink, *r)
        show("[挖洞后]", ink)
    elif mode == "nohole":
        clear_hole(ink)
        show("[清洞后]", ink)
    elif mode == "seq":
        # 复刻真实序列：set_click_through(false) → set_no_activate → strip_caption → 挖洞
        before = exsty(ink)
        print(f"① 写入前 ex = 0x{before:08X}  style = 0x{sty(ink):08X}")
        set_ex(ink, before & ~(0x20 | 0x80000))
        print(f"② 关穿透后   ex = 0x{exsty(ink):08X}  style = 0x{sty(ink):08X}")
        set_ex(ink, exsty(ink) | 0x08000000 | 0x80)
        print(f"③ set_no_activate ex = 0x{exsty(ink):08X}  style = 0x{sty(ink):08X}")
        if r:
            punch_hole(ink, *r)
        print(f"④ 挖洞后     ex = 0x{exsty(ink):08X}  style = 0x{sty(ink):08X}")
    elif mode == "capadd":
        s = sty(ink)
        set_style(ink, s | 0x00C00000)
        show("[加回 WS_CAPTION 后]", ink)
    elif mode == "capstrip":
        s = sty(ink)
        set_style(ink, s & ~(0x00C00000 | 0x00800000 | 0x00400000 | 0x00040000))
        show("[剥离标题栏后]", ink)
    elif mode == "extend0":
        hr = extend_frame(ink, 0, 0, 0, 0)
        print(f"[修法A] DwmExtendFrameIntoClientArea(0,0,0,0) hr=0x{hr & 0xFFFFFFFF:08X}")
        show("[A 之后]", ink)
    elif mode == "extend-1":
        hr = extend_frame(ink, -1, -1, -1, -1)
        print(f"[对照] DwmExtendFrameIntoClientArea(-1,-1,-1,-1) hr=0x{hr & 0xFFFFFFFF:08X}")
        show("[之后]", ink)
    elif mode == "nudge":
        nudge(ink)
        print("[修法C] 已做 1px 尺寸抖动，强制系统重算框架")
        show("[C 之后]", ink)
    elif mode == "ncrp-get":
        hr, v = dwm_ncrp_get(ink)
        print(f"[DWM] DwmGetWindowAttribute(NCRP) hr=0x{hr & 0xFFFFFFFF:08X} value={v}"
              f" ({DWMNCRP_NAME.get(v, '?')})")
    elif mode == "ncrp-disabled":
        hr = dwm_ncrp_set(ink, DWMNCRP_DISABLED)
        hr2, v = dwm_ncrp_get(ink)
        print(f"[DWM] 设 DISABLED hr=0x{hr & 0xFFFFFFFF:08X} → 回读 {v}"
              f" ({DWMNCRP_NAME.get(v, '?')})")
        show("[设 DWMNCRP_DISABLED 后]", ink)
    elif mode == "ncrp-usestyle":
        hr = dwm_ncrp_set(ink, DWMNCRP_USEWINDOWSTYLE)
        hr2, v = dwm_ncrp_get(ink)
        print(f"[DWM] 设 USEWINDOWSTYLE hr=0x{hr & 0xFFFFFFFF:08X} → 回读 {v}"
              f" ({DWMNCRP_NAME.get(v, '?')})")
    else:
        print(f"未知模式 {mode!r}")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
