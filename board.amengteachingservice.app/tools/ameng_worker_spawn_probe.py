#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
诊断 `spawn_worker()` 报「PowerShell COM worker 启动失败」的真实原因。

已排除的可能（2026-10-11 实测）：
  ✗ 脚本语法/编码 —— 手工以**完全相同的参数**跑，3 条命令毫秒级规范应答
  ✗ PowerShell 本身 —— 同上
⇒ 只剩两种：
  (a) Rust 的 `std::process::Command::spawn()` 在本机返回 Err
      （常见于 std::env::temp_dir() 取不到、或沙箱限制）
  (b) spawn 其实成功了，但 `child.stdin.take()` / `stdout.take()` 返回 None
      —— 🔴 **这一条最可能且最容易被忽略**：Command 明明起来了，
      却因为管道没建上而 `?` 提前返回 None，上层只看到「启动失败」。

本探针用**与 Rust 完全同构**的方式 spawn（piped stdin/stdout + CREATE_NO_WINDOW
语义），逐步打印每一步，定位到底是哪一步拿不到。
"""
import os
import subprocess
import sys
import time
from pathlib import Path

TMP = Path(os.environ.get("TEMP", "/tmp"))
SCRIPT = TMP / "amengboard_ppt_worker.ps1"
CREATE_NO_WINDOW = 0x08000000
fails = []


def check(name, ok, detail=""):
    print(("  OK  " if ok else "  NG  ") + name + (f"   {detail}" if detail else ""))
    if not ok:
        fails.append(name)


def main():
    if not SCRIPT.exists():
        print(f"找不到 {SCRIPT}")
        sys.exit(2)
    print(f"脚本：{SCRIPT}")

    print("\n== 1. 与 Rust 同构的 spawn ==")
    # Rust 的写法：Command::new("powershell") + 5 个参数 + piped stdin/stdout
    #            + stderr=null + CREATE_NO_WINDOW
    cmd = [
        "powershell", "-NoProfile", "-NonInteractive",
        "-ExecutionPolicy", "Bypass", "-File", str(SCRIPT),
    ]
    print("  argv:", " ".join(cmd))
    try:
        p = subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            creationflags=CREATE_NO_WINDOW,
        )
        check("spawn 成功", True, f"pid={p.pid}")
    except Exception as e:
        check("spawn 成功", False, f"{type(e).__name__}: {e}")
        print("\n  ⇒ 就是这里失败的。常见原因：")
        print("    · std::env::temp_dir() / TEMP 在当前会话不可用")
        print("    · 沙箱 / 安全软件拦截子进程")
        return

    print("\n== 2. 管道可用性（对应 Rust 的 stdin.take()/stdout.take()）==")
    check("stdin 可写", p.stdin is not None)
    check("stdout 可读", p.stdout is not None)
    if p.stdin is None or p.stdout is None:
        check("take() 拿得到管道", False,
              "🔴 这正是 Rust 里 `child.stdin.take()?` 返回 None 的情况 ——"
              "进程起来了但被判成『启动失败』")
        p.kill()
        return

    print("\n== 3. 真实往返 ==")
    time.sleep(2.0)
    for c in ("state", "goto 2"):
        try:
            p.stdin.write((c + "\n").encode("ascii"))
            p.stdin.flush()
        except (BrokenPipeError, OSError) as e:
            check(f"{c!r} 写入", False, f"{e} ⇒ 进程可能已死")
            break
        t0 = time.time()
        line = p.stdout.readline()
        dt = (time.time() - t0) * 1000
        txt = line.decode("utf-8", "replace").strip()
        check(f"{c!r} → 应答", len(txt.split("|")) == 3, f"{txt!r} {dt:.0f}ms")

    alive = p.poll() is None
    check("worker 存活", alive)

    try:
        p.stdin.close()
        p.wait(timeout=5)
    except Exception:
        p.kill()

    print("\n== 4. 结论 ==")
    if fails:
        print("  上面的 NG 就是根因。")
    else:
        print("  ✅ 手工 spawn 完全正常 ⇒ Rust 侧那次失败**不是命令或脚本的问题**。")
        print("     最可能是 std::env::temp_dir() 在那个时刻拿不到值")
        print("     （worker_script_path() 用 `.ok()?` 静默吞掉了错误，")
        print("      于是上层只看到『启动失败』，看不到真实原因）。")
        print()
        print("  ⇒ 建议给 worker_script_path() 加一条失败日志，把 io::Error 打出来；")
        print("     并在 spawn 失败时也记 Err，而不是只打『启动失败』四个字。")
        print("     这属于**诊断信息缺失**：现在这种日志让人无从下手（本轮就卡了三轮）。")

    print()
    if fails:
        print("未通过：" + " / ".join(fails))
        sys.exit(2)


if __name__ == "__main__":
    main()