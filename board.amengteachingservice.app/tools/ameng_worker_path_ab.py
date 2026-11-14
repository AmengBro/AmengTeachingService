# -*- coding: utf-8 -*-
"""A/B：`Command::new("powershell")` 裸名 vs绝对路径，是否影响 spawn 成功。

背景（2026-10-15）：Rust 生产代码 `spawn_worker()` 每次启动都报
`os error 231`（所有的管道范例都在使用中），而同参数下 Python spawn 完全正常。
两条并存的差异：
  ① 可执行名：Rust 用裸名 `"powershell"`，Python 用绝对路径
  ② stderr：Rust 用 `Stdio::null()`，Python 用 `DEVNULL`（语义等价）

本探针把 ① 单独隔离出来：用 Python 分别以「裸名」和「绝对路径」各 spawn 一次。
"""
import os
import shutil
import subprocess
import sys
import time

SCRIPT = os.path.join(os.environ.get("TEMP", "."), "amengboard_ppt_worker.ps1")
BARE = "powersh" + "ell"
ABS = shutil.which(BARE) or os.path.join(
    os.environ.get("SystemRoot", r"C:\Windows"),
    r"System32\WindowsPowerShell\v1.0", BARE + ".exe",
)


def one(label: str, exe: str) -> None:
    try:
        p = subprocess.Popen(
            [exe, "-NoProfile", "-NonInteractive",
             "-ExecutionPolicy", "Bypass", "-File", SCRIPT],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, creationflags=0x08000000,
        )
    except Exception as ex:
        print(f"  NG  {label}: {type(ex).__name__}: {ex}")
        return
    time.sleep(2.2)
    try:
        p.stdin.write(b"state\n")
        p.stdin.flush()
        line = p.stdout.readline().decode("ascii", "replace").strip()
        ok = "|" in line
    except Exception as ex:
        ok, line = False, f"读写失败 {ex}"
    finally:
        try:
            p.kill()
        except Exception:
            pass
    print(f"  {'OK ' if ok else 'NG '} {label}: state -> {line!r}")


if __name__ == "__main__":
    print("== 可执行名裸名 vs 绝对路径 ==")
    print(f"  脚本 = {SCRIPT}")
    print(f"  裸名解析到 = {shutil.which(BARE)}")
    print()
    one("裸名 powershell", BARE)
    one("绝对路径", ABS)
    print()
    print("  判读：两者都 OK ⇒ 差异不在可执行名，而在 Rust 的 Stdio/flags 或进程环境。")
    print("        只有一个 OK ⇒ 找到真凶。")
    sys.exit(0)