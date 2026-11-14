# -*- coding: utf-8 -*-
"""AmengBoard 实机探针（Win32 侧，独立于程序本身，用于取证）。

用法：
    python ameng_probe.py <pid>                  列出该进程的全部顶层窗口（Z 序/矩形/样式/owner）
    python ameng_probe.py --pw <hwnd> <out.png>  把某窗口的内容抓成 PNG，并报「非空行数」
    python ameng_probe.py --hit <x> <y>          报某点最终归属哪个窗口（含 root 归属）
    python ameng_probe.py --affinity <pid>       报抓屏排除状态（WDA）
    python ameng_probe.py --cloak <pid>          DWM cloaked + 命中测试归属

为什么不用截图工具：本项目的窗口是「透明置顶覆盖层 + 小工具栏」，
截屏软件看到的和实际合成结果可能不一致，必须用 Win32 直接问系统。
"""
import ctypes
import sys
from ctypes import wintypes

u32 = ctypes.windll.user32
g32 = ctypes.windll.gdi32
dwm = ctypes.windll.dwmapi

WS_EX_TRANSPARENT = 0x00000020
WS_EX_TOOLWINDOW = 0x00000080
WS_EX_LAYERED = 0x00080000
WS_EX_NOACTIVATE = 0x08000000
WS_EX_TOPMOST = 0x00000008

WDA_NONE = 0x00000000
WDA_EXCLUDEFROMCAPTURE = 0x00000011


class RECT(ctypes.Structure):
    _fields_ = [("left", ctypes.c_long), ("top", ctypes.c_long),
                ("right", ctypes.c_long), ("bottom", ctypes.c_long)]


def ex_style(hwnd):
    return u32.GetWindowLongW(hwnd, -20) & 0xFFFFFFFF


def style_of(hwnd):
    return u32.GetWindowLongW(hwnd, -16) & 0xFFFFFFFF


def explain_ex(style):
    names = []
    for bit, name in ((WS_EX_TRANSPARENT, "容鼠标穿透"), (WS_EX_LAYERED, "分层"),
                      (WS_EX_NOACTIVATE, "不抢焦点"), (WS_EX_TOOLWINDOW, "不进任务栏"),
                      (WS_EX_TOPMOST, "置顶")):
        if style & bit:
            names.append(name)
    return "|".join(names) if names else "-"


def text_of(hwnd):
    n = u32.GetWindowTextLengthW(hwnd)
    buf = ctypes.create_unicode_buffer(n + 1)
    u32.GetWindowTextW(hwnd, buf, n + 1)
    return buf.value


def class_of(hwnd):
    buf = ctypes.create_unicode_buffer(256)
    u32.GetClassNameW(hwnd, buf, 256)
    return buf.value


def rect_of(hwnd):
    r = RECT()
    u32.GetWindowRect(hwnd, ctypes.byref(r))
    return r


def root_of(hwnd):
    u32.GetAncestor.restype = wintypes.HWND
    return u32.GetAncestor(hwnd, 2)  # GA_ROOT


def owner_of(hwnd):
    u32.GetWindow.restype = wintypes.HWND
    return u32.GetWindow(hwnd, 4)  # GW_OWNER


def pids_windows(pid):
    """按 Z 序（前到后）收集该 pid 的全部顶层窗口（含 owned 窗口）。

    注意：不能用「无 owner」当顶层判据 —— 本项目的 dock 被刻意设为 ink 的
    附属窗口（owned window），会被那种过滤条件整个漏掉。
    正确的判据是「没有 WS_CHILD 位」。
    """
    WS_CHILD = 0x40000000
    found = []
    hwnd = u32.GetTopWindow(None)
    while hwnd:
        wpid = wintypes.DWORD()
        u32.GetWindowThreadProcessId(hwnd, ctypes.byref(wpid))
        if wpid.value == pid and not (style_of(hwnd) & WS_CHILD):
            found.append(hwnd)
        hwnd = u32.GetWindow(hwnd, 2)  # GW_HWNDNEXT
    return found


def cmd_list(pid):
    print(f"屏幕(本进程坐标)= {u32.GetSystemMetrics(0)}x{u32.GetSystemMetrics(1)}"
          f"  ← 与 DPI-aware 工具（逻辑坐标）差一个缩放因子，交互前先换算！")
    wins = pids_windows(pid)
    if not wins:
        print("没有找到该进程的顶层窗口")
    for i, hwnd in enumerate(wins):
        r = rect_of(hwnd)
        ex = ex_style(hwnd)
        print(f"[{i:02d}] hwnd=0x{hwnd:08X} {text_of(hwnd)!r}")
        print(f"     class={class_of(hwnd)}")
        print(f"     rect=({r.left},{r.top})-({r.right},{r.bottom}) "
              f"size={r.right - r.left}x{r.bottom - r.top}")
        print(f"     visible={bool(u32.IsWindowVisible(hwnd))} "
              f"iconic={bool(u32.IsIconic(hwnd))} "
              f"owner=0x{(owner_of(hwnd) or 0):X}")
        print(f"     ex=0x{ex:08X} [{explain_ex(ex)}]")
    return wins


def cmd_pw(hwnd, out):
    r = rect_of(hwnd)
    w, h = r.right - r.left, r.bottom - r.top
    if w <= 0 or h <= 0:
        print("窗口尺寸为 0")
        return
    hdc = u32.GetWindowDC(hwnd)
    memdc = g32.CreateCompatibleDC(hdc)
    bmp = g32.CreateCompatibleBitmap(hdc, w, h)
    g32.SelectObject(memdc, bmp)
    # PW_RENDERFULLCONTENT = 2：抓 WebView2 / 合成内容必须带这个
    ok = u32.PrintWindow(hwnd, memdc, 2)
    buf = ctypes.create_string_buffer(w * h * 4)
    class BMIH(ctypes.Structure):
        _fields_ = [("biSize", ctypes.c_uint32), ("biWidth", ctypes.c_long),
                    ("biHeight", ctypes.c_long), ("biPlanes", ctypes.c_uint16),
                    ("biBitCount", ctypes.c_uint16), ("biCompression", ctypes.c_uint32),
                    ("biSizeImage", ctypes.c_uint32), ("biXPelsPerMeter", ctypes.c_long),
                    ("biYPelsPerMeter", ctypes.c_long), ("biClrUsed", ctypes.c_uint32),
                    ("biClrImportant", ctypes.c_uint32)]
    class BMI(ctypes.Structure):
        _fields_ = [("bmiHeader", BMIH), ("bmiColors", ctypes.c_uint32 * 3)]
    bi = BMI()
    bi.bmiHeader.biSize = ctypes.sizeof(BMIH)
    bi.bmiHeader.biWidth = w
    bi.bmiHeader.biHeight = -h
    bi.bmiHeader.biPlanes = 1
    bi.bmiHeader.biBitCount = 32
    g32.GetDIBits(memdc, bmp, 0, h, buf, ctypes.byref(bi), 0)

    raw = bytearray(buf.raw)
    # 统计非白/非透明行数：判断"窗口到底画了没有"
    nonempty = 0
    for y in range(h):
        row = raw[y * w * 4:(y + 1) * w * 4]
        if any(row[x * 4:x * 4 + 4] not in (b"\x00\x00\x00\x00",) for x in range(w)):
            nonempty += 1
    # 平均色（粗略，用于判断明暗主题）
    tot = [0, 0, 0]
    cnt = 0
    for y in range(0, h, max(1, h // 40)):
        for x in range(0, w, max(1, w // 40)):
            o = (y * w + x) * 4
            b, g, rr, a = raw[o], raw[o + 1], raw[o + 2], raw[o + 3]
            if a > 16:
                tot[0] += rr; tot[1] += g; tot[2] += b; cnt += 1
    avg = tuple(v // cnt for v in tot) if cnt else (0, 0, 0)

    # 存 PNG（手写，不依赖 Pillow）
    import zlib, struct
    rows = b""
    for y in range(h):
        rows += b"\x00"
        for x in range(w):
            o = (y * w + x) * 4
            b, g, rr, a = raw[o], raw[o + 1], raw[o + 2], raw[o + 3]
            if a == 0:
                rr = g = b = 255  # 透明处按白底合成，便于肉眼看
            elif a < 255:
                rr = (rr * a + 255 * (255 - a)) // 255
                g = (g * a + 255 * (255 - a)) // 255
                b = (b * a + 255 * (255 - a)) // 255
            rows += bytes((rr, g, b))

    def chunk(tag, data):
        return (struct.pack(">I", len(data)) + tag + data
                + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF))

    png = (b"\x89PNG\r\n\x1a\n"
           + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
           + chunk(b"IDAT", zlib.compress(rows))
           + chunk(b"IEND", b""))
    open(out, "wb").write(png)

    g32.DeleteObject(bmp)
    g32.DeleteDC(memdc)
    u32.ReleaseDC(hwnd, hdc)
    print(f"PrintWindow ok={bool(ok)} 尺寸={w}x{h} 非空行={nonempty}/{h} "
          f"平均色(RGB)={avg} → {out}")


def cmd_hit(x, y):
    hwnd = u32.WindowFromPoint(wintypes.POINT(x, y))
    if not hwnd:
        print(f"({x},{y}) → 无窗口")
        return
    root = root_of(hwnd)
    print(f"({x},{y}) → hwnd=0x{hwnd:08X} {text_of(hwnd)!r}")
    print(f"     root=0x{root:08X} {text_of(root)!r} (pid={pid_of(root)})")
    print(f"     root.ex=0x{ex_style(root):08X} [{explain_ex(ex_style(root))}]")


def pid_of(hwnd):
    pid = wintypes.DWORD()
    u32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    return pid.value


def cmd_affinity(pid):
    for hwnd in pids_windows(pid):
        v = ctypes.c_uint32()
        hr = dwm.DwmGetWindowAttribute(hwnd, 4, ctypes.byref(v), 4) \
            if False else u32.GetWindowDisplayAffinity(hwnd, ctypes.byref(v))
        name = {WDA_NONE: "WDA_NONE(正常可抓)", WDA_EXCLUDEFROMCAPTURE:
                "WDA_EXCLUDEFROMCAPTURE(抓屏里隐身!)"}.get(v.value, f"0x{v.value:X}")
        print(f"hwnd=0x{hwnd:08X} {text_of(hwnd)!r} → hr={hr} affinity={name}")


def cmd_cloak(pid):
    DWMWA_CLOAKED = 14
    for hwnd in pids_windows(pid):
        v = ctypes.c_uint32()
        hr = dwm.DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, ctypes.byref(v), 4)
        r = rect_of(hwnd)
        cx, cy = (r.left + r.right) // 2, (r.top + r.bottom) // 2
        hit = u32.WindowFromPoint(wintypes.POINT(cx, cy))
        print(f"hwnd=0x{hwnd:08X} {text_of(hwnd)!r} cloaked={v.value} hr={hr}")
        print(f"     中心({cx},{cy}) 命中=0x{(hit or 0):08X} "
              f"root=0x{(root_of(hit) or 0) if hit else 0:08X}")


def grab_rgba(hwnd):
    """PrintWindow 抓窗口内容 → (宽, 高, bytearray RGBA)。抓屏与像素测量共用。"""
    r = rect_of(hwnd)
    w, h = r.right - r.left, r.bottom - r.top
    if w <= 0 or h <= 0:
        return w, h, b""

    class BMIH(ctypes.Structure):
        _fields_ = [("biSize", ctypes.c_uint32), ("biWidth", ctypes.c_long),
                    ("biHeight", ctypes.c_long), ("biPlanes", ctypes.c_uint16),
                    ("biBitCount", ctypes.c_uint16), ("biCompression", ctypes.c_uint32),
                    ("biSizeImage", ctypes.c_uint32), ("biXPelsPerMeter", ctypes.c_long),
                    ("biYPelsPerMeter", ctypes.c_long), ("biClrUsed", ctypes.c_uint32),
                    ("biClrImportant", ctypes.c_uint32)]

    class BMI(ctypes.Structure):
        _fields_ = [("bmiHeader", BMIH), ("bmiColors", ctypes.c_uint32 * 3)]

    hdc = u32.GetWindowDC(hwnd)
    memdc = g32.CreateCompatibleDC(hdc)
    bmp = g32.CreateCompatibleBitmap(hdc, w, h)
    g32.SelectObject(memdc, bmp)
    u32.PrintWindow(hwnd, memdc, 2)  # PW_RENDERFULLCONTENT：抓 WebView2 必须带
    buf = ctypes.create_string_buffer(w * h * 4)
    bi = BMI()
    bi.bmiHeader.biSize = ctypes.sizeof(BMIH)
    bi.bmiHeader.biWidth = w
    bi.bmiHeader.biHeight = -h
    bi.bmiHeader.biPlanes = 1
    bi.bmiHeader.biBitCount = 32
    g32.GetDIBits(memdc, bmp, 0, h, buf, ctypes.byref(bi), 0)
    g32.DeleteObject(bmp)
    g32.DeleteDC(memdc)
    u32.ReleaseDC(hwnd, hdc)
    return w, h, bytearray(buf.raw)


def cmd_profile(hwnd, x, y, w, h):
    """在窗口内容的指定矩形里**数像素**，用于独立测量渲染结果（不靠肉眼）。

    当前要取证的两件事：
      · 红色笔迹被擦掉后的**缺口长度** → 应等于橡皮直径（实际擦除宽度）
      · 白色指示器圆的**宽 / 高** → 相等即正圆（结构上不可能被拉伸）
    """
    W, H, raw = grab_rgba(hwnd)
    if not raw:
        print("抓取失败")
        return

    def px(cx, cy):
        o = (cy * W + cx) * 4
        return raw[o + 2], raw[o + 1], raw[o]  # R, G, B

    def is_red(p):
        r, g, b = p
        return r > 150 and g < 110 and b < 110

    def is_white(p):
        r, g, b = p
        return r > 235 and g > 235 and b > 235

    rows = []
    for cy in range(y, min(y + h, H)):
        rc = wc = 0
        for cx in range(x, min(x + w, W)):
            p = px(cx, cy)
            if is_red(p):
                rc += 1
            elif is_white(p):
                wc += 1
        rows.append((cy, rc, wc))

    red_rows = [cy for cy, rc, _ in rows if rc > 20]
    if red_rows:
        print(f"红色行范围: {red_rows[0]} … {red_rows[-1]}")
        prev = red_rows[0]
        for cy in red_rows[1:]:
            if cy - prev > 3:
                print(f"  ⛔ 红色缺口 y={prev}→{cy}：长度 {cy - prev}px")
            prev = cy

    white_cells = [(cy, wc) for cy, _, wc in rows if wc > 5]
    if white_cells:
        ys = [cy for cy, _ in white_cells]
        widest = max(white_cells, key=lambda t: t[1])
        hgt = ys[-1] - ys[0] + 1
        print(f"白色(指示器)纵向跨度: {ys[0]}…{ys[-1]} → 高 {hgt}px")
        print(f"最宽一行 y={widest[0]}：宽 {widest[1]}px")
        print(f"宽高差 = {abs(hgt - widest[1])}px → "
              f"{'✅ 正圆（宽=高）' if abs(hgt - widest[1]) <= 3 else '⚠️ 不是正圆'}")


if __name__ == "__main__":
    args = sys.argv[1:]
    if not args:
        print(__doc__)
    elif args[0] == "--profile":
        cmd_profile(int(args[1], 0), int(args[2]), int(args[3]), int(args[4]), int(args[5]))
    elif args[0] == "--pw":
        cmd_pw(int(args[1], 0), args[2])
    elif args[0] == "--hit":
        cmd_hit(int(args[1]), int(args[2]))
    elif args[0] == "--affinity":
        cmd_affinity(int(args[1]))
    elif args[0] == "--cloak":
        cmd_cloak(int(args[1]))
    else:
        cmd_list(int(args[0]))
