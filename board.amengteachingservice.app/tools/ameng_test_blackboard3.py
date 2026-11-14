# -*- coding: utf-8 -*-
"""黑板第三批验证：工具职责分离 + 选中手柄 + 缩放 + 笔模式不拖图。

对应 2026-10-09 问题 5：
  · 笔 / 橡皮时点图片**不该**被拖走（那时图片只是背景），只有「选择」才是操作贴图的形态；
  · 「选择」下点中图片要出现 8 向手柄，拖手柄能拉伸（角手柄保比例）；
  · 顺带确认「选择」在黑板上**没有**开系统级穿透 —— 真开了，批注层收不到指针事件，
    本脚本第二步就会失败。

坐标策略：**全部自适应**（先枚举 dock 窗口矩形，再按比例推算按钮位置 + 绿色质心定位悬浮球）。
硬编码坐标在本机被证明不稳（同一套坐标时灵时不灵），所以这里不再用。
"""
import ctypes
import os
import sys
import time
from ctypes import wintypes as wt

try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    pass

u = ctypes.WinDLL("user32")
from PIL import ImageGrab  # noqa: E402

EXE_DIR = r"I:\Data-数据区\应用\自制\amengboard\src-tauri\target\release"
BB = (53, 84, 74)
GREEN = (29, 158, 117)

# 悬浮态工具栏内各按钮的**相对位置**（由实测坐标反推：工具栏 x∈[1590,2139]）
REL = {
    "select": 0.0455,   # (1615-1590)/549
    "pen": 0.2004,      # (1700-1590)/549
    "more": 0.7290,     # (1990-1590)/549
}
# 「更多」面板里「截图」按钮：相对面板左上 (0.528W, +110)
REL_SHOT = (0.528, 110)

fails = []


def check(name, ok, detail=""):
    print(("  OK  " if ok else "  NG  ") + name + (("  " + detail) if detail else ""))
    if not ok:
        fails.append(name)


def dock_rect():
    out = []
    EP = ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)

    def cb(h, _):
        n = u.GetWindowTextLengthW(h)
        b = ctypes.create_unicode_buffer(n + 1)
        u.GetWindowTextW(h, b, n + 1)
        if "AmengBoard Dock" in b.value:
            r = wt.RECT()
            u.GetWindowRect(h, ctypes.byref(r))
            out.append((r.left, r.top, r.right, r.bottom))
        return True

    u.EnumWindows(EP(cb), 0)
    return out[0] if out else None


def grab():
    return ImageGrab.grab(all_screens=True).convert("RGB")


def click(x, y, wait=1.2):
    u.SetCursorPos(int(x), int(y))
    time.sleep(0.25)
    u.mouse_event(0x0002, 0, 0, 0, 0)
    time.sleep(0.08)
    u.mouse_event(0x0004, 0, 0, 0, 0)
    time.sleep(wait)


def drag(x1, y1, x2, y2, steps=30, dt=0.03, wait=1.2):
    u.SetCursorPos(int(x1), int(y1))
    time.sleep(0.3)
    u.mouse_event(0x0002, 0, 0, 0, 0)
    time.sleep(0.12)
    for i in range(1, steps + 1):
        u.SetCursorPos(int(x1 + (x2 - x1) * i / steps), int(y1 + (y2 - y1) * i / steps))
        time.sleep(dt)
    time.sleep(0.18)
    u.mouse_event(0x0004, 0, 0, 0, 0)
    time.sleep(wait)


def find_ball():
    """右下角区域里绿色像素的质心 = 悬浮球中心。"""
    im = grab()
    px = im.load()
    xs, ys = [], []
    for y in range(1150, 1440, 2):
        for x in range(1500, 2160, 2):
            r, g, b = px[x, y]
            if abs(r - GREEN[0]) < 50 and abs(g - GREEN[1]) < 50 and abs(b - GREEN[2]) < 50:
                xs.append(x)
                ys.append(y)
    return (sum(xs) // len(xs), sum(ys) // len(ys)) if len(xs) > 20 else None


def is_bb(p):
    return abs(p[0] - BB[0]) <= 20 and abs(p[1] - BB[1]) <= 20 and abs(p[2] - BB[2]) <= 20


def bb_ratio(im):
    W, H = im.size
    px = im.load()
    hit = tot = 0
    for y in range(0, H, 48):
        for x in range(0, W, 48):
            tot += 1
            if is_bb(px[x, y]):
                hit += 1
    return hit / max(1, tot)


def sel_box(im):
    W, H = im.size
    px = im.load()

    def isg(x, y):
        r, g, b = px[x, y]
        return g > 100 and g - r > 30 and g - b > 10

    rows = [y for y in range(0, H) if sum(1 for x in range(0, W, 2) if isg(x, y)) >= 120]
    cols = [x for x in range(0, W) if sum(1 for y in range(0, H, 2) if isg(x, y)) >= 120]
    return (min(cols), min(rows), max(cols), max(rows)) if rows and cols else None


def content_bbox(im):
    W, H = im.size
    px = im.load()
    bx0, by0, bx1, by1 = W, H, 0, 0
    found = False
    for y in range(int(H * 0.04), int(H * 0.82), 4):
        for x in range(int(W * 0.03), int(W * 0.97), 4):
            if not is_bb(px[x, y]):
                found = True
                bx0, by0 = min(bx0, x), min(by0, y)
                bx1, by1 = max(bx1, x), max(by1, y)
    return (bx0, by0, bx1, by1) if found else None


def green_count(im, box, pad=24):
    W, H = im.size
    px = im.load()
    x0, y0 = max(0, box[0] - pad), max(0, box[1] - pad)
    x1, y1 = min(W, box[2] + pad), min(H, box[3] + pad)
    n = 0
    for y in range(y0, y1, 2):
        for x in range(x0, x1, 2):
            r, g, b = px[x, y]
            if abs(r - GREEN[0]) < 40 and abs(g - GREEN[1]) < 40 and abs(b - GREEN[2]) < 40:
                n += 1
    return n


def center(box):
    return ((box[0] + box[2]) / 2, (box[1] + box[3]) / 2)


def expand_and_pick(tool_rel):
    """展开工具栏 → 预先选中某个工具 → 打开「更多」→ 点「截图」。返回是否成功进入框选。"""
    for _ in range(3):
        r = dock_rect()
        if not r:
            time.sleep(1)
            continue
        if r[2] - r[0] < 300:  # 收起态（只剩球）
            b = find_ball()
            if not b:
                time.sleep(1)
                continue
            click(b[0], b[1], 2.0)
            r = dock_rect()
        if not (r and r[2] - r[0] > 300):
            continue
        if tool_rel is not None:  # 悬浮态下预选工具（进黑板后工具会保持不动）
            click(r[0] + int((r[2] - r[0]) * tool_rel), r[3] - 79, 1.4)
            r = dock_rect()
        # 「更多」
        click(r[0] + int((r[2] - r[0]) * REL["more"]), r[3] - 79, 2.0)
        r2 = dock_rect()
        if not (r2 and r2[3] - r2[1] > 300):
            click(r[0] + int((r[2] - r[0]) * REL["more"]), r[3] - 79, 1.0)
            continue
        # 「截图」
        click(r2[0] + int((r2[2] - r2[0]) * REL_SHOT[0]), r2[1] + REL_SHOT[1], 2.5)
        # 点完就算这一轮成功 —— 覆盖层是否真的起来了，交给随后的「拖选区能否拖出绿框」去验证
        # （这里不能查 sel_box：此刻还没拖，本来就应该是 None）
        return True
    return False


def into_blackboard(tool_rel):
    """完整走一遍「展开→选工具→截图→框选→插入」，返回 (是否成功, 选区)。"""
    if not expand_and_pick(tool_rel):
        return False, None
    im = grab()
    box = sel_box(im)
    W, H = im.size
    drag(int(W * 0.25), int(H * 0.40), int(W * 0.52), int(H * 0.62))
    box = sel_box(grab())
    if not box:
        return False, None
    click((box[0] + box[2]) // 2 + 96, box[3] + 37, 3.2)
    time.sleep(1.5)
    return True, box


def hole_probe(im, rect):
    """黑板模式下，dock 窗口**四周一圈**是否还透出桌面（应当是黑板底色）。

    这条判的是 2026-10-10 的「黑板模式工具栏周围有一圈透明」——
    成因是 ink 被 `sync_ink_hole` 挖掉一块，而黑板时 ink 承载的是**不透明**底色，
    挖掉的那块就直接露出桌面了。
    """
    W, H = im.size
    px = im.load()
    d = 14
    mid_y = (rect[1] + rect[3]) // 2
    mid_x = (rect[0] + rect[2]) // 2
    pts = [
        (rect[0] - d, mid_y), (rect[2] + d, mid_y),
        (mid_x, rect[1] - d), (mid_x, rect[3] + d),
        (rect[0] - d, rect[1] - d), (rect[2] + d, rect[3] + d),
    ]
    bad = []
    for x, y in pts:
        if 0 <= x < W and 0 <= y < H and not is_bb(px[x, y]):
            bad.append(((x, y), px[x, y]))
    return bad


# ── 场景 B 先跑：此刻应用刚启动，dock 一定在**悬浮态**，按钮相对位置才成立 ──
print("===== 场景 B：工具=「笔」（图片此时只是背景，点/拖都该是落笔，不是搬图）=====")
ok, _ = into_blackboard(REL["pen"])
if not ok:
    check("进入黑板（笔模式）", False)
    print("未通过：" + " / ".join(fails))
    sys.exit(2)

im = grab()
check("已进入黑板（笔模式）", bb_ratio(im) > 0.70, f"占比 {bb_ratio(im):.3f}")
b0 = content_bbox(im)
if not b0:
    check("黑板上存在贴图", False)
    sys.exit(2)
c0 = center(b0)
print("    贴图包围盒 =", b0)

def red_count(im, tol=32):
    """统计默认笔色 #E24B4A 的像素（笔迹证据）。

    ⚠️ 别用「内容包围盒变大」当笔迹判据：笔迹若整条都落在贴图范围内，
    包围盒根本不会动（本脚本第一版就栽在这，误判成"没画出笔迹"）。
    """
    W, H = im.size
    px = im.load()
    n = 0
    for y in range(0, H, 2):
        for x in range(0, W, 2):
            r, g, b = px[x, y]
            if abs(r - 226) < tol and abs(g - 75) < tol and abs(b - 74) < tol:
                n += 1
    return n


# 从图片中心开始画一笔，终点拖到图片外
red_before = red_count(grab())
drag(c0[0], c0[1], c0[0] + 200, c0[1] + 150, wait=1.3)
im_after = grab()
im_after.save(os.path.join(os.environ.get("TEMP", "."), "bb_pen_after.png"))
b1 = content_bbox(im_after)
red_after = red_count(im_after)
print(f"    笔色像素 {red_before} → {red_after}")
check("笔模式下确实画出了笔迹", red_after > red_before + 60, f"{red_before} → {red_after}")
print("    画一笔之后包围盒 =", b1)
if b1:
    dleft = abs(b1[0] - b0[0])
    dtop = abs(b1[1] - b0[1])
    check("笔模式下拖图不会搬走图片（左上角不动）", dleft <= 8 and dtop <= 8, f"Δ左上=({dleft},{dtop})")
else:
    check("画一笔后仍能定位内容", False)

click(78, 1386, 2.5)
check("退出后黑板消失", bb_ratio(grab()) < 0.15, f"占比 {bb_ratio(grab()):.3f}")

# 退出黑板后 dock 应回到**悬浮态**（宽 ≈549）。这条同时是「放映后悬浮球乱跑」
# （10-09 问题 4）的同族判据：归位逻辑若有问题，这里就会露馅。
r = dock_rect()
if r:
    w = r[2] - r[0]
    print(f"    退出后 dock rect={r} 宽={w}")
    check("退出黑板后 dock 回到悬浮态（宽 ≈549，而非底部模式的 ≈413）", w > 500, f"宽={w}")

# ── 场景 A：先选「选择」，再看能否拖图 / 缩放 ─────────────────
print()
print("===== 场景 A：工具=「选择」（黑板下 = 操作贴图）=====")
ok, _ = into_blackboard(REL["select"])
if not ok:
    check("进入黑板（选择模式）", False)
    print("未通过：" + " / ".join(fails))
    sys.exit(2)

im = grab()
check("已进入黑板", bb_ratio(im) > 0.70, f"占比 {bb_ratio(im):.3f}")
r = dock_rect()
if r:
    bad = hole_probe(im, r)
    check("工具栏周围没有透明圈（ink 未被挖洞）", not bad, str(bad[:2]))
    print(f"    dock rect = {r}")
    im.save(os.path.join(os.environ.get("TEMP", "."), "bb_blackboard.png"))
b0 = content_bbox(im)
if not b0:
    check("黑板上存在贴图", False)
    sys.exit(2)
c0 = center(b0)
print("    贴图包围盒 =", b0)

g_before = green_count(im, b0)
click(c0[0], c0[1], wait=1.4)
im = grab()
g_after = green_count(im, b0)
print(f"    选中前后 手柄区绿色采样 = {g_before} → {g_after}")
check("点中贴图后出现 8 向手柄", g_after > g_before + 60, f"{g_before} → {g_after}")

print("  拖右下角手柄 → 等比放大…")
hx, hy = b0[2], b0[3]
drag(hx, hy, hx + 220, hy + 160, wait=1.3)
b1 = content_bbox(grab())
if b1:
    w0, h0 = b0[2] - b0[0], b0[3] - b0[1]
    w1, h1 = b1[2] - b1[0], b1[3] - b1[1]
    r0 = w0 / max(1, h0)
    r1 = w1 / max(1, h1)
    print(f"    尺寸 {w0}x{h0} → {w1}x{h1}（宽高比 {r0:.3f} → {r1:.3f}）")
    check("贴图被放大", w1 > w0 + 80 and h1 > h0 + 50, f"{w0}x{h0} → {w1}x{h1}")
    check("角手柄保持了宽高比", abs(r1 - r0) / r0 < 0.05, f"{r0:.3f} → {r1:.3f}")
else:
    check("缩放后仍能定位贴图", False)

click(78, 1386, 2.5)
check("退出后黑板消失", bb_ratio(grab()) < 0.15, f"占比 {bb_ratio(grab()):.3f}")

print()
if fails:
    print("未通过：" + " / ".join(fails))
    sys.exit(2)
print("两个场景全部通过")
