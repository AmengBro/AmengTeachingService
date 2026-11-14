# -*- coding: utf-8 -*-
"""A/B 对照：WS_EX_NOACTIVATE 在「创建时」设置，能否阻止鼠标点击把窗口变成前台？

A 组：CreateWindowExW 带 WS_EX_NOACTIVATE
B 组：CreateWindowExW 不带（对照）

两组都用同样的方式点击窗口中心，比较 GetForegroundWindow()。
"""
import ctypes
import threading
import time
from ctypes import wintypes

try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    pass

u = ctypes.WinDLL("user32")
k = ctypes.WinDLL("kernel32")

WS_POPUP = 0x80000000
WS_VISIBLE = 0x10000000
WS_EX_NOACTIVATE = 0x08000000
WS_EX_TOPMOST = 0x00000008
WS_EX_TOOLWINDOW = 0x00000080
CW_USEDEFAULT = -2147483648

WNDPROC = ctypes.WINFUNCTYPE(
    ctypes.c_ssize_t, wintypes.HWND, ctypes.c_uint, ctypes.c_size_t, ctypes.c_ssize_t
)


class WNDCLASSEXW(ctypes.Structure):
    _fields_ = [
        ("cbSize", ctypes.c_uint),
        ("style", ctypes.c_uint),
        ("lpfnWndProc", WNDPROC),
        ("cbClsExtra", ctypes.c_int),
        ("cbWndExtra", ctypes.c_int),
        ("hInstance", wintypes.HINSTANCE),
        ("hIcon", wintypes.HICON),
        ("hCursor", wintypes.HANDLE),
        ("hbrBackground", wintypes.HBRUSH),
        ("lpszMenuName", wintypes.LPCWSTR),
        ("lpszClassName", wintypes.LPCWSTR),
        ("hIconSm", wintypes.HICON),
    ]


u.CreateWindowExW.restype = wintypes.HWND
u.CreateWindowExW.argtypes = [
    wintypes.DWORD, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD,
    ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
    wintypes.HWND, wintypes.HMENU, wintypes.HINSTANCE, wintypes.LPVOID,
]
u.DefWindowProcW.restype = ctypes.c_ssize_t
u.DefWindowProcW.argtypes = [wintypes.HWND, ctypes.c_uint, ctypes.c_size_t, ctypes.c_ssize_t]
u.GetMessageW.argtypes = [ctypes.POINTER(wintypes.MSG), wintypes.HWND, ctypes.c_uint, ctypes.c_uint]

hinst = k.GetModuleHandleW(None)


def fg():
    h = u.GetForegroundWindow()
    n = u.GetWindowTextLengthW(h)
    b = ctypes.create_unicode_buffer(n + 1)
    u.GetWindowTextW(h, b, n + 1)
    return h, (b.value or "(无标题)")


def click(x, y):
    u.SetCursorPos(x, y)
    time.sleep(0.25)
    u.mouse_event(0x0002, 0, 0, 0, 0)
    time.sleep(0.08)
    u.mouse_event(0x0004, 0, 0, 0, 0)
    time.sleep(0.8)


keep = []
procs = []


def make_window(cls_name, title, ex_style):
    def proc(h, m, w, l):
        if m == 0x0002:  # WM_DESTROY
            u.PostQuitMessage(0)
            return 0
        if m == 0x0014:  # WM_ERASEBKGND
            return 1
        if m == 0x000F:  # WM_PAINT
            return 0
        return u.DefWindowProcW(h, m, w, l)

    wp = WNDPROC(proc)
    keep.append(wp)
    wc = WNDCLASSEXW()
    wc.cbSize = ctypes.sizeof(wc)
    wc.style = 0
    wc.lpfnWndProc = wp
    wc.hInstance = hinst
    wc.lpszClassName = cls_name
    u.RegisterClassExW(ctypes.byref(wc))

    W, H = 500, 260
    x0 = (2160 - W) // 2
    y0 = (1440 - H) // 2
    hwnd = u.CreateWindowExW(
        ex_style, cls_name, title, WS_POPUP | WS_VISIBLE,
        x0, y0, W, H, None, None, hinst, None,
    )
    threading.Thread(
        target=lambda: u.GetMessageW(ctypes.byref(wintypes.MSG()), None, 0, 0) and None,
        daemon=True,
    )
    return hwnd, (x0 + W // 2, y0 + H // 2)


def run_group(tag, ex_style):
    """返回 (点击后前台标题, 前台是否变成该窗口)"""
    cls = "AmengNoActTest_%s" % tag
    title = "NOACT_TEST_%s" % tag
    hwnd, (cx, cy) = make_window(cls, title, ex_style)
    # 让窗口先显示出来
    u.UpdateWindow(hwnd)
    time.sleep(0.6)

    # 先把前台赶到桌面
    click(300, 1250)
    time.sleep(0.5)
    _, before = fg()
    click(cx, cy)
    after_h, after = fg()
    ok = after == title
    print(
        "%-4s ex=0x%08X  NOACT=%d | 点击前前台=%-22s | 点击后前台=%-22s | 变成测试窗口=%s"
        % (
            tag,
            ex_style,
            bool(ex_style & WS_EX_NOACTIVATE),
            before,
            after,
            "✅ 是" if ok else "❌ 否",
        )
    )
    u.DestroyWindow(hwnd)
    time.sleep(0.6)
    return ok


print("=" * 110)
print("A/B 对照：WS_EX_NOACTIVATE「创建时」设置 vs 不设置 —— 点击是否会把窗口变成前台")
print("=" * 110)
a = run_group("A", WS_EX_NOACTIVATE | WS_EX_TOPMOST | WS_EX_TOOLWINDOW)
b = run_group("B", WS_EX_TOPMOST | WS_EX_TOOLWINDOW)
print()
print("=" * 110)
if b is False and a is True:
    print("结论：❌ 创建时带 NOACTIVATE 也没能挡住点击激活（仍需别的方案）")
elif b is True and a is False:
    print("结论：✅ 创建时带 WS_EX_NOACTIVATE 有效 —— 点击不会让窗口变成前台")
else:
    print("结论：结果不明确 A=%s B=%s，需要复核" % (a, b))
print("=" * 110)
