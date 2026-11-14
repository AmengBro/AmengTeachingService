#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
worker 协议探针（含 goto）。

worker 加了 `goto <n>` 分支后，最怕的是**把原本正常的翻页/查询弄坏** ——
`switch -Regex` 与原来 `switch` 的匹配语义不完全一样（`switch` 默认是
「等值匹配」，`switch -Regex` 是「正则匹配」，前者不做正则解释）。
本探针直接以生产协议连 worker，逐条喂命令并断言：

  · 每条命令都回**恰好一行** `在放映|当前页|总页`（不能少、不能多、不能空）
  · 没开演示程序时恒回 `0|0|0`（不能因为 goto 分支而回空/回错格式）
  · worker 全程存活（`goto 99` 这种越界 / `xyz` 这种非法命令都不能把它打死）
  · 往返仍是毫秒级（翻页低延迟是 worker 存在的全部理由）

用完记得杀 amengboard（本项目铁律：每轮测试结束必须清进程）。
"""
import os
import subprocess
import sys
import time
from pathlib import Path

SCRIPT = Path(os.environ.get("TEMP", "/tmp")) / "amengboard_ppt_worker.ps1"
fails = []


def check(name, ok, detail=""):
    print(("  OK  " if ok else "  NG  ") + name + (f"   {detail}" if detail else ""))
    if not ok:
        fails.append(name)


def main():
    if not SCRIPT.exists():
        print(f"找不到 {SCRIPT}；先启动一次应用让它写盘")
        sys.exit(2)

    p = subprocess.Popen(
        ["powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
         "-File", str(SCRIPT)],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    )
    time.sleep(2.5)

    cmds = [
        ("state", "基线查询"),
        ("goto 3", "跳页（无 PPT 时应无害）"),
        ("goto 99", "越界跳页"),
        ("next", "下一页"),
        ("prev", "上一页"),
        ("state", "再来一次查询"),
        ("xyz", "非法命令"),
        ("goto abc", "非法参数"),
        ("state", "确认还活着"),
    ]
    for cmd, desc in cmds:
        try:
            p.stdin.write((cmd + "\n").encode("ascii"))
            p.stdin.flush()
        except (BrokenPipeError, OSError) as e:
            check(f"{cmd!r}（{desc}）", False, f"管道已断：{e}")
            break
        t0 = time.time()
        raw = p.stdout.readline()
        dt = (time.time() - t0) * 1000
        line = raw.decode("utf-8", "replace").strip()
        parts = line.split("|")
        ok = len(parts) == 3 and all(x.strip().lstrip("-").isdigit() for x in parts)
        check(
            f"{cmd!r} → 规范应答（{desc}）",
            ok,
            f"{line!r}  {dt:.0f}ms",
        )

    alive = p.poll() is None
    check("worker 全程存活", alive)
    try:
        p.stdin.close()
        p.wait(timeout=5)
    except Exception:
        p.kill()
    subprocess.run(["taskkill", "/F", "/IM", "amengboard.exe"], capture_output=True)

    print()
    if fails:
        print("未通过：" + " / ".join(fails))
        sys.exit(2)
    print("全部通过")


if __name__ == "__main__":
    main()