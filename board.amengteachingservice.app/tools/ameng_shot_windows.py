#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""抓 AmengBoard 各窗口的实况截图（调试用）。

比临时内联脚本可靠的原因：
  · tasklist 的输出编码在中文系统上是 GBK，内联 `text=True` 会按 locale 解码，
    版本不同直接抛 `AttributeError`（本轮踩过）—— 这里显式指定 errors="replace"。
  · 统一处理 RECT → 元组，避免再写 `.decode` / 下标混用那种错。

用法：python tools/ameng_shot_windows.py [窗口标题子串 ...]
"""
import ctypes
import os
import re
import subprocess
import sys
import time
from ctypes import wintypes as wt
from pathlib import Path

try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    pass
u = ctypes.WinDLL("user32")
from PIL import Image, ImageGrab

TMP = Path(os.environ.get("TEMP", "/tmp"))


def self_pid():
    r = subprocess.run(["tasklist", "/FI", "IMAGENAME eq amengboard.exe",
                        "/FO", "CSV", "/NH"], capture_output=True)
    txt = r.stdout.decode("gbk", "replace")
    m = re.findall(r'"(\d+)"', txt)
    return int(m[0]) if m else 0


def visible_windows(pid, only=None):
    rows = []
    EP = ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)

    def cb(h, _):
        p = wt.DWORD()
        u.GetWindowThreadProcessId(h, ctypes.byref(p))
        if p.value != pid or not u.IsWindowVisible(h):
            return True
        r = wt.RECT()
        u.GetWindowRect(h, ctypes.byref(r))
        n = u.GetWindowTextLengthW(h)
        b = ctypes.create_unicode_buffer(n + 1)
        u.GetWindowTextW(h, b, n + 1)
        title = b.value
        if only and only not in title:
            return True
        rows.append((title, (r.left, r.top, r.right, r.bottom)))
        return True

    u.EnumWindows(EP(cb), 0)
    return rows


def main():
    subs = sys.argv[1:] or ["AmengBoard"]
    pid = self_pid()
    if not pid:
        print("amengboard 没在跑")
        sys.exit(2)
    print(f"pid={pid}")
    rows = visible_windows(pid)
    if not rows:
        print("没有可见窗口")
        return
    im = ImageGrab.grab(all_screens=True).convert("RGB")
    for title, r in rows:
        hit = any(s in title for s in subs)
        w, h = r[2] - r[0], r[3] - r[1]
        mark = " ★" if hit else ""
        print(f"{title!r:34s} {r} {w}x{h}{mark}")
        if not hit:
            continue
        c = im.crop(r)
        # 小窗放大到看得清（4 倍），超过 1200 宽则不再放大，避免图巨大
        k = 4 if w <= 400 else (2 if w <= 900 else 1)
        if k > 1:
            c = c.resize((c.width * k, c.height * k), Image.LANCZOS)
        out = TMP / (f"shot_{r[0]}_{r[1]}.png")
        c.save(out)
        print(f"    → {out}  (放大 {k}x)")


if __name__ == "__main__":
    main()