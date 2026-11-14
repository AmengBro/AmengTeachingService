#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
缩略图导出脚本探针（2026-10-10）

直接跑**生产脚本本体**（`<数据目录>/pptthumbs` 导出器），验证三件事：

1. **纯 ASCII + UTF-8 BOM** —— 这是本项目的血泪约束（见 ppt.rs 里 PPT_THUMBS_PS 头注）：
   无 BOM 的 UTF-8 会被 Windows PowerShell 5.1 按 GBK 解码，脚本里的非 ASCII 字节
   会把行尾吃掉 → 下一行并进注释 → 花括号失衡 → 进程秒退。
   「秒退」的表象是 COM 从未执行、永远拿不到页码/缩略图，**极难定位**。

2. **无 PPT 时优雅失败** —— 没开演示程序时必须回 `ERR|no-app` 并 exit 1，
   而不是挂死或把半成品目录留下（半成品会让下次「有缓存」判断误判）。

3. **命名归一化** —— `Presentation.Export` 在英文版产出 `Slide1.PNG`、
   中文版 WPS 产出 `幻灯片1.PNG`，而 Rust 的 `ppt_thumb_data()` 按 `s001.png` 取图。
   脚本尾部负责重命名；本探针在有 PPT 时会额外核对文件命名是否真的归一化了。

用法：
    # 无 PPT 场景（本机默认）：只验 1、2
    python tools/ameng_ppt_thumbs_probe.py

    # 有 PPT/WPS 时：加 --expect-real 额外核对导出张数与命名
    python tools/ameng_ppt_thumbs_probe.py --expect-real
"""
import os
import subprocess
import sys
import time
from pathlib import Path

EXE_DIR = Path(__file__).resolve().parents[1] / "src-tauri" / "target" / "release"
DATA = EXE_DIR / ".amengboard"
SCRIPT = Path(os.environ.get("TEMP", "/tmp")) / "amengboard_ppt_thumbs.ps1"
THUMBS = DATA / "pptthumbs"

fails = []


def check(name, ok, detail=""):
    print(("  OK  " if ok else "  NG  ") + name + (f"   {detail}" if detail else ""))
    if not ok:
        fails.append(name)


def boot():
    """启动应用，让它把两个脚本写到 %TEMP%（与生产完全同一条路径）。"""
    exe = EXE_DIR / "amengboard.exe"
    if not exe.exists():
        print(f"找不到 {exe}，先构建")
        sys.exit(2)
    for p in ("amengboard.exe",):
        subprocess.run(["taskkill", "/F", "/IM", p], capture_output=True)
    time.sleep(2)
    env = dict(os.environ)
    # 本机 WebView2 GPU 合成路径不可用，必须带这两个旗标才能渲染（仅本地验证用）
    env["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = "--disable-gpu --no-sandbox"
    subprocess.Popen([str(exe)], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(14)
    subprocess.run(["taskkill", "/F", "/IM", "amengboard.exe"], capture_output=True)
    time.sleep(1)


def main():
    expect_real = "--expect-real" in sys.argv
    print(f"数据目录：{DATA}")
    boot()

    print("\n== 1. 脚本落盘与编码 ==")
    if not SCRIPT.exists():
        check("导出脚本已生成", False, str(SCRIPT))
        return
    raw = SCRIPT.read_bytes()
    check("导出脚本已生成", True, f"{len(raw)} 字节")
    check("带 UTF-8 BOM", raw[:3] == b"\xef\xbb\xbf")
    body = raw[3:] if raw[:3] == b"\xef\xbb\xbf" else raw
    non_ascii = [b for b in body if b > 127]
    check("正文纯 ASCII（WinPS5.1 按 GBK 解码的硬约束）", len(non_ascii) == 0, f"非 ASCII 字节={len(non_ascii)}")
    check("含命名归一化逻辑", b"s{0:d3}.png" in body, "少了它 WPS 中文版会导出中文文件名、读不到图")

    print("\n== 2. 实跑一次（无 PPT 时应优雅失败）==")
    THUMBS.mkdir(parents=True, exist_ok=True)
    try:
        r = subprocess.run(
            ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(SCRIPT),
             str(THUMBS), "320", "180"],
            capture_output=True, timeout=60,
        )
    except subprocess.TimeoutExpired:
        check("未挂死", False, "60s 未返回")
        return
    out = r.stdout.decode("utf-8", "replace").strip()
    print(f"    stdout: {out!r}")
    print(f"    returncode: {r.returncode}")
    parts = out.split("|")
    tag = parts[0].strip() if parts else ""
    if tag in ("OK", "CACHE"):
        check("导出成功或命中缓存", True, f"hash={parts[1]} 张数={parts[2]}")
        if expect_real:
            d = THUMBS / parts[1].strip()
            pngs = sorted(d.glob("*.png"))
            check("产出文件数 > 0", len(pngs) > 0, f"{len(pngs)} 张")
            check("命名已归一化为 s###.png",
                  all(p.name.startswith("s") and len(p.stem) == 4 for p in pngs),
                  ", ".join(p.name for p in pngs[:3]))
    elif tag == "ERR":
        check("无 PPT 时优雅失败（回 ERR 而非挂死）", True, out)
        check("失败不留半成品目录", not any(THUMBS.glob("*/*.png")), "有残留会让下次误判有缓存")
    else:
        check("输出可识别", False, repr(out))

    print("\n== 3. goto 命令在 worker 脚本里 ==")
    worker = Path(os.environ.get("TEMP", "/tmp")) / "amengboard_ppt_worker.ps1"
    if worker.exists():
        wb = worker.read_bytes()
        wbody = wb[3:] if wb[:3] == b"\xef\xbb\xbf" else wb
        check("worker 含 goto 分支", b"GotoSlide" in wbody)
        check("worker 仍纯 ASCII", len([b for b in wbody if b > 127]) == 0)
    else:
        check("worker 脚本存在", False, str(worker))

    print()
    if fails:
        print("未通过：" + " / ".join(fails))
        sys.exit(2)
    print("全部通过")


if __name__ == "__main__":
    main()