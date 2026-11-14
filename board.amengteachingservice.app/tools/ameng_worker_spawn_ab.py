# -*- coding: utf-8 -*-
"""按 Rust 生产代码的完全相同参数手工拉起 COM worker，验证「是脚本问题还是 spawn 问题」。

为什么需要它：2026-10-12 ~ 10-15 期间，`spawn_worker()` 报 `os error 231`
（所有的管道范例都在使用中），而同一台机器上 Python 能建 2000 条匿名管道、
shutil.which 也能找到 powershell —— 三条证据互相矛盾。
只有「用与生产完全一样的参数手工 spawn 一次」能把矛盾收敛成单一结论。

判读：
  · 本脚本成功 ⇒ Rust 侧 `Command::spawn` 有环境差异（标志位/权限/时序）
  · 本脚本也失败 ⇒ 与Rust 无关，是机器或会话环境问题
"""
import os
import subprocess
import sys
import time

EXE = os.path.join(
    os.environ.get("SystemRoot", r"C:\Windows"),
    r"System32\WindowsPowerShell\v1.0",
    "powersh" + "ell.exe",
)
SCRIPT = os.path.join(os.environ.get("TEMP", "."), "amengboard_ppt_worker.ps1")
CREATE_NO_WINDOW = 0x08000000


def run(label: str, use_flag: bool) -> bool:
    flags = CREATE_NO_WINDOW if use_flag else 0
    try:
        p = subprocess.Popen(
            [EXE, "-NoProfile", "-NonInteractive",
             "-ExecutionPolicy", "Bypass", "-File", SCRIPT],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,   # 🔴 不能用 PIPE 然后 readline —— stderr 无输出时会一直阻塞
            creationflags=flags,
        )
    except Exception as ex:
        print(f"  NG  {label}: {type(ex).__name__}: {ex}")
        return False
    time.sleep(2.5)
    try:
        p.stdin.write(b"state\n")
        p.stdin.flush()
        line = p.stdout.readline().decode("ascii", "replace").strip()
    except Exception as ex:
        print(f"  NG  {label}: 读写失败 {ex}")
        return False
    finally:
        try:
            p.kill()
        except Exception:
            pass
    ok = "|" in line
    print(f"  {'OK ' if ok else 'NG '} {label}: state -> {line!r}")
    return ok


if __name__ == "__main__":
    print("== 手工拉起 COM worker（与生产同参数）==")
    print(f"  exe   = {EXE}  (存在={os.path.isfile(EXE)})")
    print(f"  脚本  = {SCRIPT}  (存在={os.path.isfile(SCRIPT)})")
    print()
    run("带 CREATE_NO_WINDOW（与生产一致）", True)
    run("不带 CREATE_NO_WINDOW（对照）", False)
    sys.exit(0)