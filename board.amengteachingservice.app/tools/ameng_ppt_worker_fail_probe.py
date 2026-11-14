#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
诊断「PowerShell COM worker 启动失败」（2026-10-11 真放映时暴露）。

现象：真机（开发机 + 正版 PowerPoint + 真放映）下，日志每次都打
  `[PPT] PowerShell COM worker 启动失败，稍后自动重试`
于是 COM 读不到放映窗口 → active 恒 false → 翻页小窗永不出现。

要分清三种可能：
  (a) worker 脚本本身起不来（编码 / 语法 / 路径）
  (b) worker 能跑，但 GetActiveObject 拿不到（COM 会话隔离 / 权限）
  (c) 3 秒节流重建太频繁，日志刷屏但没人注意（症状而非原因）

做法：把生产 worker 脚本**原样**跑起来，手工喂命令看它到底吐什么。
"""
import os
import subprocess
import sys
import time
from pathlib import Path

TMP = Path(os.environ.get("TEMP", "/tmp"))
SCRIPT = TMP / "amengboard_ppt_worker.ps1"
fails = []


def check(name, ok, detail=""):
    print(("  OK  " if ok else "  NG  ") + name + (f"   {detail}" if detail else ""))
    if not ok:
        fails.append(name)


def main():
    if not SCRIPT.exists():
        print(f"找不到 {SCRIPT}；先启动一次应用让它写盘")
        sys.exit(2)

    raw = SCRIPT.read_bytes()
    print("== 1. 脚本本体 ==")
    check("带 UTF-8 BOM", raw[:3] == b"\xef\xbb\xbf")
    body = raw[3:] if raw[:3] == b"\xef\xbb\xbf" else raw
    non_ascii = [b for b in body if b > 127]
    check("正文纯 ASCII", len(non_ascii) == 0, f"非 ASCII 字节={len(non_ascii)}")
    check("含 goto 分支", b"GotoSlide" in body)

    print("\n== 2. 手工拉起 worker（与生产同参数）==")
    # 🔴 关键：生产用的是 `powershell`（不是 pwsh），且带 -NonInteractive。
    #    这里完全照抄，确保测的就是生产那条路。
    p = subprocess.Popen(
        ["powershell", "-NoProfile", "-NonInteractive",
         "-ExecutionPolicy", "Bypass", "-File", str(SCRIPT)],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )
    time.sleep(3.0)

    # 先读 stderr（若有 parse error 会在这里）
    print("\n== 3. 喂命令看应答 ==")
    ok = True
    for cmd in ("state", "goto 2", "next"):
        try:
            p.stdin.write((cmd + "\n").encode("ascii"))
            p.stdin.flush()
        except (BrokenPipeError, OSError) as e:
            print(f"  NG  写管道失败（worker 可能已死）：{e}")
            ok = False
            break
        t0 = time.time()
        line = p.stdout.readline()
        dt = (time.time() - t0) * 1000
        txt = line.decode("utf-8", "replace").strip()
        good = len(txt.split("|")) == 3
        check(f"{cmd!r} → 规范应答", good, f"{txt!r}  {dt:.0f}ms")

    alive = p.poll() is None
    check("worker 存活", alive)
    if not alive:
        err = p.stderr.read().decode("utf-8", "replace")
        print("  stderr:", err[:400])
        print("\n  ⇒ 脚本在语法/编码层面就起不来。请把上面的报错贴给开发。")

    try:
        p.stdin.close()
        p.wait(timeout=5)
    except Exception:
        p.kill()

    print("\n== 4. 若 worker 能跑，那问题在 COM 会话隔离 ==")
    if ok and alive:
        print("  worker 正常 ⇒ 「启动失败」不是脚本的问题，而是 `spawn_worker()` 拿不到管道。")
        print("  查两条：")
        print("   · spawn 时用的是 `powershell` 还是 `pwsh`（生产写死 powershell）")
        print("   · stdout 是否被 CREATE_NO_WINDOW 之外的管道吞掉")
        print("  另外：即使是『启动失败』，3 秒节流会无限重试 —— 日志每 3 秒一条，")
        print("  但**没有一条『重试 N 次后放弃』** ⇒ 这属于诊断信息缺失，不是主因。")

    print()
    if fails:
        print("未通过：" + " / ".join(fails))
        sys.exit(2)
    print("全部通过")


if __name__ == "__main__":
    main()