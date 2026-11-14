# -*- coding: utf-8 -*-
"""验证手掌橡皮的判定链（三种监测方式 + 「最小触点尺寸」全滤空兜底）。

做法：点球展开 → 点「笔」把穿透关掉（否则 ink 收不到指针事件）→ 在画布上按**中键**，
中键会注入一组「带尺寸的合成触点」并**真实走一遍 isPalm()**，结论写进应用日志，
脚本再把日志里的判定行捞出来。设置由调用方（shell）按轮次写入 settings.json。

需要一个 argv[1] 作为轮次标签，只用于打印。
"""
import ctypes
import sys
import time

u = ctypes.WinDLL("user32")
LOG = r"I:\Data-数据区\应用\自制\amengboard\src-tauri\target\release\.amengboard\logs\amengboard.log"

BALL = (2061, 1357)   # 悬浮球
PEN = (1700, 1340)    # 工具栏上的「笔」（关穿透）
CANVAS = (1080, 500)  # 画布上一点


def click(x, y, wait=1.2, mid=False):
    u.SetCursorPos(int(x), int(y))
    time.sleep(0.25)
    if mid:
        u.mouse_event(0x0020, 0, 0, 0, 0)  # MIDDLEDOWN
        time.sleep(0.1)
        u.mouse_event(0x0040, 0, 0, 0, 0)  # MIDDLEUP
    else:
        u.mouse_event(0x0002, 0, 0, 0, 0)
        time.sleep(0.08)
        u.mouse_event(0x0004, 0, 0, 0, 0)
    time.sleep(wait)


tag = sys.argv[1] if len(sys.argv) > 1 else "?"

click(*BALL, wait=1.8)
click(*PEN, wait=1.4)
click(*CANVAS, wait=2.2, mid=True)
time.sleep(1.2)

with open(LOG, "r", encoding="utf-8", errors="ignore") as f:
    lines = f.readlines()[-500:]

keys = ("合成手掌", "手掌判定", "最小触点尺寸", "已临时忽略")
hits = [ln.strip() for ln in lines if any(k in ln for k in keys)]
print(f"--- [{tag}] 日志命中 {len(hits)} 条 ---")
for h in hits[-6:]:
    print("   ", h)
if not hits:
    print("    (无命中)")
