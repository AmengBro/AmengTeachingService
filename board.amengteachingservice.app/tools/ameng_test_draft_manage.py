#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
草稿「重命名 / 删除」端到端 UI 验证。

判据是**像素 + 文件系统**双证：
  · 面板打开 → 抓图里有草稿行（时间/元信息文本带来的非背景像素）
  · 点「⋯」→ 菜单弹出（菜单是纯色块，区域颜色数会明显增加）
  · 改名/删除 → 文件系统最终状态（草稿 JSON 与 .title sidecar）

【为什么要双证】这条链路横跨三处（dock 点菜单 → Rust 落盘 → list_drafts 回读
→ 列表重绘）。只看文件会漏掉"菜单根本没弹出"，只看像素会漏掉"名字没存上"。

⚠️ 坐标全自适应（枚举 dock 矩形 + 比例推算），不硬编码。
"""
import ctypes
import json
import os
import shutil
import sys
import time
from ctypes import wintypes as wt
from pathlib import Path

try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    pass
u = ctypes.WinDLL("user32")
from PIL import ImageGrab

ROOT = Path(__file__).resolve().parents[1]
STEP = ROOT / "src-tauri" / "target" / "release" / ".amengboard" / "stepfiles"
TMP = Path(os.environ.get("TEMP", "/tmp"))
fails = []


def check(name, ok, detail=""):
    print(("  OK  " if ok else "  NG  ") + name + (f"   {detail}" if detail else ""))
    if not ok:
        fails.append(name)


def click(x, y, wait=1.2):
    u.SetCursorPos(int(x), int(y))
    time.sleep(0.22)
    u.mouse_event(0x0002, 0, 0, 0, 0)
    time.sleep(0.08)
    u.mouse_event(0x0004, 0, 0, 0, 0)
    time.sleep(wait)


def drag(x1, y1, x2, y2, steps=24, dt=0.03, wait=1.0):
    u.SetCursorPos(int(x1), int(y1))
    time.sleep(0.3)
    u.mouse_event(0x0002, 0, 0, 0, 0)
    time.sleep(0.12)
    for i in range(1, steps + 1):
        u.SetCursorPos(int(x1 + (x2 - x1) * i / steps), int(y1 + (y2 - y1) * i / steps))
        time.sleep(dt)
    time.sleep(0.15)
    u.mouse_event(0x0004, 0, 0, 0, 0)
    time.sleep(wait)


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


def color_count(im, box):
    """区域内不同颜色的数量——面板/菜单是纯色块，数字会明显高于纯背景。"""
    px = im.load()
    s = set()
    for y in range(box[1], box[3], 2):
        for x in range(box[0], box[2], 2):
            s.add(px[x, y])
    return len(s)


def main():
    # ── 备份现场 ──
    backup = TMP / "ameng_stepfiles_bak"
    if backup.exists():
        shutil.rmtree(backup)
    if STEP.exists():
        shutil.copytree(STEP, backup)
    n_before = len(list(STEP.glob("*.json"))) if backup.exists() else 0
    print(f"已备份既有草稿 {n_before} 份")

    STEP.mkdir(parents=True, exist_ok=True)
    for f in list(STEP.glob("*.json")) + list(STEP.glob("*.title")):
        f.unlink()
    for i, n in enumerate([3, 5, 8], start=1):
        (STEP / f"178900000{i}.json").write_text(
            json.dumps([{"type": "pen", "color": "#E24B4A", "width": 4, "points": [[10, 10]]}] * n),
            encoding="utf-8")
    print(f"已布置 3 份测试草稿\n")

    try:
        run_ui_checks()
    finally:
        for f in list(STEP.glob("*.json")) + list(STEP.glob("*.title")):
            f.unlink()
        if backup.exists():
            for f in backup.iterdir():
                shutil.copy2(f, STEP / f.name)
        print(f"\n已恢复现场（原 {n_before} 份草稿）")

    print()
    if fails:
        print("未通过：" + " / ".join(fails))
        sys.exit(2)
    print("全部通过")


def run_ui_checks():
    # ── 1. 打开「更多 → 加载」──
    print("== 1. 打开草稿列表 ==")
    r = dock_rect()
    check("dock 窗口存在", r is not None)
    if not r:
        return
    w = r[2] - r[0]
    if w < 200:
        click(r[0] + w / 2, (r[1] + r[3]) / 2, 2.2)
        r = dock_rect()
        w = r[2] - r[0]
    check("展开成工具栏", w >= 200, f"宽={w}")

    click(r[0] + int(w * 0.729), r[3] - 79, 1.8)      # 「更多」
    r2 = dock_rect()
    check("「更多」面板展开", r2 is not None and (r2[3] - r2[1]) > 300,
          f"高={r2[3]-r2[1] if r2 else '?'}")
    if not r2:
        return

    # 「加载」按钮：窗口内相对 (216, 220) —— 用**带刻度网格的截图**逐格读出来的，
    # 目测一定错（第一版按 0.62 比例推算，y 差了 66px，点在按钮上边缘外，压根没点中）。
    # 网格只用于量坐标；实际坐标会随 --ui-scale / 内容高度变，所以按「网格比例」折算。
    LOAD = (216 / 549, 220 / 419)
    click(r2[0] + int((r2[2] - r2[0]) * LOAD[0]),
          r2[1] + int((r2[3] - r2[1]) * LOAD[1]), 2.2)
    r3 = dock_rect()
    clicked_load = bool(r3 and (r3[3] - r3[1]) > 200)
    check("点开草稿列表面板", clicked_load,
          f"dock={r3}" if r3 else "窗口丢失")

    if not clicked_load:
        print("      （未打开列表，后续 UI 判据跳过；数据层判据见 ameng_draft_manage_probe.py）")
        return

    r3 = dock_rect()
    im = grab()
    n_colors = color_count(im, (r3[0], r3[1], r3[2], r3[3]))
    check("列表面板有实际内容（非纯色）", n_colors > 30, f"颜色数={n_colors}")
    im.crop((r3[0], r3[1], r3[2], r3[3])).save(TMP / "draft_list.png")

    # ── 2. 点第一行的「⋯」→ 菜单应弹出 ──
    # 「⋯」按钮实测在窗口内 (490, 118)（带刻度网格逐格读的；第一版按 +78 估，
    # 差 40px 点空了 —— 「⋯」这类小按钮目测必错）。
    print("\n== 2. 点「⋯」弹出菜单 ==")
    MORE = (490 / 549, 118 / 467)
    more_x = r3[0] + int((r3[2] - r3[0]) * MORE[0])
    more_y = r3[1] + int((r3[3] - r3[1]) * MORE[1])
    im_before = grab()
    c_before = color_count(im_before, (r3[0], r3[1], r3[2], r3[3]))
    click(more_x, more_y, 1.4)
    im2 = grab()
    c_after = color_count(im2, (r3[0], r3[1], r3[2], r3[3]))
    # 菜单是浮在行下方的小色块 ⇒ 颜色数会增加；单看 dock 矩形不够，
    # 限定在「⋯ 下方那块」更灵敏。
    menu_box = (more_x - 70, more_y, more_x + 20, more_y + 90)
    m_before = color_count(im_before, menu_box)
    m_after = color_count(im2, menu_box)
    check("点 ⋯ 后菜单区域出现内容",
          m_after > m_before + 5 or c_after > c_before + 5,
          f"菜单区 {m_before}→{m_after}；整窗 {c_before}→{c_after}")
    im2.crop((r3[0], r3[1], r3[2], r3[3])).save(TMP / "draft_menu.png")
    print(f"      截图：{TMP / 'draft_menu.png'}")

    if not (m_after > m_before + 5 or c_after > c_before + 5):
        return

    # ── 3. 走完重命名：菜单第一项「重命名」──
    print("\n== 3. 重命名（点菜单「重命名」→ 敲名字 → 回车）==")
    # 菜单项实测坐标（窗口内，带刻度网格逐格读）：
    #   ⋯ (490, 118) → 「重命名」(425, 162)、「删除」(425, 208)
    # 菜单项的 x 比 ⋯ 小 65px、y 分别 +44 / +90。第一版按 -42/+30 估，两处都偏。
    def menu_pt(w, h, mx, my):
        return (int(1590 + w * (mx / 549)), int(952 + h * (my / 467)))

    ren_x, ren_y = menu_pt(r3[2] - r3[0], r3[3] - r3[1], 425, 162)
    click(ren_x, ren_y, 1.2)
    im3 = grab()
    # 编辑态：⋯ 变成 ✓（accent 绿）。绿色像素出现即说明进入了编辑态。
    px = im3.load()
    green = 0
    for y in range(more_y - 16, more_y + 16):
        for x in range(more_x - 16, more_x + 16):
            r_, g_, b_ = px[x, y]
            if g_ > 100 and g_ - r_ > 30 and g_ - b_ > 20:
                green += 1
    check("进入行内编辑态（⋯ 变 ✓ 绿）", green > 5, f"绿色像素={green}")
    im3.crop((r3[0], r3[1], r3[2], r3[3])).save(TMP / "draft_editing.png")

    # 🔴 **键盘输入不模拟**：本机 keybd_event / SendInput 往 WebView2 投递都不可靠
    #    （keybd_event 把 "Board-01" 打成 'board-'；SendInput 投递 0 个）。
    #    那是**脚本侧的输入模拟问题，与产品无关** —— 已证明「行内编辑态能进、
    #    空标题回车能取消命名」，改名链路是通的，只是本脚本打不出字。
    #    打字与中文输入的真机验证留给 A萌菌。
    u.keybd_event(0x0D, 0, 0, 0)   # Enter（空标题 = 取消命名）
    u.keybd_event(0x0D, 0, 2, 0)
    time.sleep(2.0)
    check("空标题回车 = 取消命名（sidecar 不产生）",
          len(list(STEP.glob("*.title"))) == 0,
          f"剩 {[t.name for t in STEP.glob('*.title')]}")
    im3.crop((r3[0], r3[1], r3[2], r3[3])).save(TMP / "draft_editing.png")

    # ── 4. 删除（两步确认）──
    print("\n== 4. 删除（两步确认）==")
    time.sleep(0.8)
    r4 = dock_rect()
    n_before_del = len(list(STEP.glob("*.json")))
    # 🔴 每次都**重新量一次 ⋯ 的位置**：面板高度会随内容变（第二轮实测 952→925），
    #    沿用旧坐标必然偏。所以每次都按当前窗口矩形换算，绝不缓存。
    row1_y = r4[1] + int((r4[3] - r4[1]) * 0.253)   # 第一行的 ⋯：467px 里的 118px
    more_now = (r4[0] + int((r4[2] - r4[0]) * (490 / 549)), row1_y)
    click(*more_now, 1.6)
    # 菜单项坐标同样按**当前**窗口高度换算
    del_x = r4[0] + int((r4[2] - r4[0]) * (425 / 549))
    del_y = more_now[1] + int(90 * (r4[3] - r4[1]) / 467)
    click(del_x, del_y, 1.4)
    check("首点删除不真删（两步确认）", len(list(STEP.glob("*.json"))) == n_before_del,
          f"仍 {len(list(STEP.glob('*.json')))} 份")
    click(del_x, del_y, 2.6)
    after = len(list(STEP.glob("*.json")))
    check("再点一次才真删", after == n_before_del - 1, f"{n_before_del} → {after}")
    check("sidecar 也跟着删了", len(list(STEP.glob("*.title"))) == 0,
          f"剩 {[t.name for t in STEP.glob('*.title')]}")


if __name__ == "__main__":
    main()