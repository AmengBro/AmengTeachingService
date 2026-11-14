"""列出 AmengBoard 覆盖层窗口的样式 / 客户区几何 / DWM 非客户区渲染策略。

「样式位干净」不等于「画面干净」——DWM 框架是独立于 GWL_STYLE 的状态，
所以必须同时看：样式位、非客户区尺寸、DWM NCRP。
"""
import ctypes
from ctypes import wintypes

u = ctypes.WinDLL("user32")
dwm = ctypes.WinDLL("dwmapi")

GWL_STYLE = -16
GWL_EXSTYLE = -20

FLAGS = {
    "WS_CAPTION": 0x00C00000,
    "WS_BORDER": 0x00800000,
    "WS_DLGFRAME": 0x00400000,
    "WS_THICKFRAME": 0x00040000,
    "WS_SYSMENU": 0x00080000,
    "WS_MINIMIZEBOX": 0x00020000,
    "WS_MAXIMIZEBOX": 0x00010000,
    "WS_POPUP": 0x80000000,
    "WS_VISIBLE": 0x10000000,
    "WS_CHILD": 0x40000000,
}
EX_FLAGS = {
    "WS_EX_LAYERED": 0x00080000,
    "WS_EX_TRANSPARENT": 0x00000020,
    "WS_EX_TOOLWINDOW": 0x00000080,
    "WS_EX_NOACTIVATE": 0x08000000,
    "WS_EX_TOPMOST": 0x00000008,
    "WS_EX_APPWINDOW": 0x00040000,
}
# DWMNCRP_*
NCRP_NAME = {
    0: "USEWINDOWSTYLE",
    1: "DISABLED",
    2: "ENABLED",
    3: "LAST",
}

TARGETS = (
    "AmengBoard Ink",
    "AmengBoard Dock",
    "AmengBoard 退出置底",
    "AmengBoard 翻页",
    "AmengBoard 翻页左",
    "AmengBoard 翻页右",
)


def fmt(value, table):
    hits = [n for n, b in table.items() if value & b]
    return f"{value:#010X} [{'|'.join(hits) if hits else '-'}]"


def dwm_ncrp(hwnd):
    v = ctypes.c_int(0)
    hr = dwm.DwmGetWindowAttribute(wintypes.HWND(hwnd), 2, ctypes.byref(v), ctypes.sizeof(v))
    return hr, v.value


def cls_of(hwnd):
    b = ctypes.create_unicode_buffer(256)
    u.GetClassNameW(wintypes.HWND(hwnd), b, 256)
    return b.value


def title_of(hwnd):
    n = u.GetWindowTextLengthW(wintypes.HWND(hwnd))
    b = ctypes.create_unicode_buffer(n + 1)
    u.GetWindowTextW(wintypes.HWND(hwnd), b, n + 1)
    return b.value


def probe(hwnd, label):
    style = u.GetWindowLongW(wintypes.HWND(hwnd), GWL_STYLE) & 0xFFFFFFFF
    ex = u.GetWindowLongW(wintypes.HWND(hwnd), GWL_EXSTYLE) & 0xFFFFFFFF
    wr, cr = wintypes.RECT(), wintypes.RECT()
    u.GetWindowRect(wintypes.HWND(hwnd), ctypes.byref(wr))
    u.GetClientRect(wintypes.HWND(hwnd), ctypes.byref(cr))
    org = wintypes.POINT(0, 0)
    u.ClientToScreen(wintypes.HWND(hwnd), ctypes.byref(org))
    nc = (
        org.x - wr.left,
        org.y - wr.top,
        wr.right - (org.x + cr.right),
        wr.bottom - (org.y + cr.bottom),
    )
    hr, v = dwm_ncrp(hwnd)
    print(f"--- {label}  hwnd={hwnd:#x} class={cls_of(hwnd)[:28]}")
    print(f"    style = {fmt(style, FLAGS)}")
    print(f"    ex    = {fmt(ex, EX_FLAGS)}")
    print(
        f"    窗口=({wr.left},{wr.top}) {wr.right - wr.left}x{wr.bottom - wr.top}"
        f"  客户区={cr.right}x{cr.bottom}  非客户区(l,t,r,b)={nc} 合计={sum(nc)}"
    )
    print(f"    DWM NCRP = {v} ({NCRP_NAME.get(v, '?')})  hr=0x{hr & 0xFFFFFFFF:08X}")


EP = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)


def main():
    found = []

    def cb(h, _):
        t = title_of(h).strip()
        if t in TARGETS:
            found.append((h, t))
        return True

    u.EnumWindows(EP(cb), 0)
    if not found:
        print("(没有找到 AmengBoard 覆盖层窗口 —— 应用没在跑？)")
        return
    for h, t in found:
        probe(h, t)
        print()


if __name__ == "__main__":
    main()
