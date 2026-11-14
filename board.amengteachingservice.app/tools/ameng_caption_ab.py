# -*- coding: utf-8 -*-
"""标题栏 A/B：激活 / 失焦，各存一张图供人工判读。

为什么不用自动判据（2026-10-15 踩过）：ink 是**全屏透明**覆盖层，
它顶边那一带抓到的是**它背后的桌面/壁纸**，颜色多样性天生就高
（实测初始就有 404 种颜色）⇒ 任何"颜色数 > N"的阈值都会误判。
PrintWindow 对 WebView2 又恒返纯色（已实测）。

⇒ 改为**存档 + 人工读图**：标题栏的视觉特征很明确
（白→天蓝渐变、左端有图标、中间是窗口标题文字），人看一眼就知道。

用法：先启动 amengboard，再跑本脚本；产物在 %TEMP%\\cap_ab_*.png
"""
import ctypes
import os
import sys
import time
from ctypes import wintypes as wt

user32 = ctypes.WinDLL("user32", use_last_error=True)
user32.FindWindowW.argtypes = [wt.LPCWSTR, wt.LPCWSTR]
user32.FindWindowW.restype = wt.HWND
user32.IsWindow.argtypes = [wt.HWND]
user32.IsWindow.restype = wt.BOOL
user32.GetWindowRect.argtypes = [wt.HWND, ctypes.POINTER(wt.RECT)]
user32.GetWindowRect.restype = wt.BOOL
user32.SetForegroundWindow.argtypes = [wt.HWND]
user32.SetForegroundWindow.restype = wt.BOOL
user32.SendMessageW.argtypes = [wt.HWND, wt.UINT, wt.WPARAM, wt.LPARAM]
user32.SendMessageW.restype = ctypes.c_ssize_t
user32.SetWindowPos.argtypes = [wt.HWND, wt.HWND, ctypes.c_int, ctypes.c_int,
                                ctypes.c_int, ctypes.c_int, wt.UINT]
user32.SetWindowPos.restype = wt.BOOL
user32.ShowWindow.argtypes = [wt.HWND, ctypes.c_int]
user32.ShowWindow.restype = wt.BOOL

WM_NCACTIVATE = 0x0086
SW_RESTORE = 9
HWND_BOTTOM = 1
SWP = 0x0002 | 0x0001 | 0x0010  # NOSIZE | NOMOVE | NOACTIVATE

TITLES = {
    # ink 是全屏透明窗口 ⇒ 抓**屏幕顶部正中**（避开其他窗口，
    # 抓"窗口左上角"会抓到压在它上面的资源管理器之类）
    "ink": ("AmengBoard Ink", "screen_top"),
    "dock": ("AmengBoard Dock", "win_topleft"),
    "exitOrb": ("AmengBoard 退出置底", "win_topleft"),
    "pptPagerL": ("AmengBoard 翻页", "win_topleft"),
}
TMP = os.environ.get("TEMP", ".")


def find(title):
    h = user32.FindWindowW(None, title)
    return h if h and user32.IsWindow(h) else None


def shot(h, name, mode="win_topleft"):
    """抓标题栏可能出现的位置。

    `screen_top`：屏幕顶部正中 420×80 —— 给**全屏透明**窗口（ink）用。
      这类窗口本身就是整屏，抓"窗口左上角"等于抓屏幕左上角，
      而那里常常压在资源管理器等窗口上面（实测就抓到了"编辑(E) 窗口(W)"），
      抓到的是别人家的标题栏，根本不是我们的。
    `win_topleft`：窗口自身左上角 420×80 —— 给小窗（dock / exitOrb）用。
    """
    from PIL import ImageGrab
    if mode == "screen_top":
        im = ImageGrab.grab(all_screens=True)
        box = (im.width // 2 - 210, 0, im.width // 2 + 210, 80)
    else:
        r = wt.RECT()
        if not user32.GetWindowRect(h, ctypes.byref(r)):
            return None
        box = (max(0, r.left), max(0, r.top),
               max(0, r.left + 420), max(0, r.top + 80))
    p = os.path.join(TMP, f"cap_ab_{name}.png")
    ImageGrab.grab(bbox=box, all_screens=True).convert("RGB").save(p)
    return p


def main():
    print("== 标题栏 A/B（存档供人工判读）==")
    print("   判据：ink 抓屏幕顶部正中；小窗抓自身左上角")
    print()
    made = []
    for name, (title, mode) in TITLES.items():
        h = find(title)
        if not h:
            print(f"  -- {name}: 窗口不存在，跳过")
            continue
        user32.ShowWindow(h, SW_RESTORE)
        time.sleep(0.5)

        p0 = shot(h, f"{name}_0_initial", mode)
        # 激活（技能手法：SetForegroundWindow + WM_NCACTIVATE(TRUE)）
        user32.SetForegroundWindow(h)
        time.sleep(0.2)
        user32.SendMessageW(h, WM_NCACTIVATE, 1, 0)
        time.sleep(1.8)   # 等前端 0ms 防抖 + 后端 8 次重绘（~200ms）
        p1 = shot(h, f"{name}_1_active", mode)

        # 🔴 **不再做「失焦」那一侧**（2026-10-15 移除）：
        #    原先用 `SendMessage(WM_NCACTIVATE, FALSE)` + `SetWindowPos(HWND_BOTTOM)`
        #    模拟失焦，实测会把 amengboard **整个弄没**（进程消失、日志停在那一帧）。
        #    失焦方向改由**看门狗的前后台边沿检测**覆盖（lib.rs 里那段），
        #    那个方向不碰窗口、零风险，且日志可观测
        #    （`[标题栏看门狗] exitOrb 离开前台，已重绘擦除 DWM 标题栏`）。
        print(f"  {name}:")
        for p in (p0, p1):
            if p:
                print(f"     {os.path.basename(p)}")
                made.append(p)
    print()
    print("判读：两张图都应**无**标题栏（无白→天蓝渐变条、无图标、无标题文字）")
    print("     若 _1_active 出现了，说明激活方向没擦掉")
    print("     失焦方向请看门狗日志：[标题栏看门狗] <label> 离开前台，已重绘擦除")
    print()
    for p in made:
        print("  " + p)
    return 0


if __name__ == "__main__":
    sys.exit(main())