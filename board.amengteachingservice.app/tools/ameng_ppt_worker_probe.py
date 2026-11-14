# -*- coding: utf-8 -*-
"""验证 PPT COM worker 脚本（直接跑**生产脚本本体**，不是副本）。

脚本由应用启动时写到 %TEMP%\amengboard_ppt_worker.ps1，这里读它、独立拉起一个
PowerShell 喂命令，断言三件事：
  1. 脚本能正常 parse 并进入循环（踩过：中文注释在无 BOM 下被按 GBK 解码 → 吃掉行尾 →
     花括号失衡 → 进程秒退）；
  2. 无演示程序时稳定回 `0|0|0`（不报错、不吐多余行）；
  3. 连喂多条命令后 worker 仍存活（循环没被打断）。

⚠️ 本探针**验不了"换 PPT 文件"那条路径**（需要真的开 WPS 放映再换文件），
   那条要真机按 developinglogs/2026-10-10 的步骤复测。

用法：先启动一次 AmengBoard（它会写出脚本），再 python tools/ameng_ppt_worker_probe.py
"""
import os
import subprocess
import sys
import tempfile
import time

SCRIPT = os.path.join(tempfile.gettempdir(), "amengboard_ppt_worker.ps1")
if not os.path.exists(SCRIPT):
    print("[NG] 找不到 worker 脚本：", SCRIPT)
    print("     先启动一次 AmengBoard（它会写出该脚本）再跑本探针。")
    sys.exit(1)

with open(SCRIPT, "rb") as f:
    raw = f.read()
has_bom = raw[:3] == b"\xef\xbb\xbf"
print(f"脚本 {len(raw)} 字节；UTF-8 BOM = {has_bom}（必须为 True）")
# 纯 ASCII 校验（除 BOM 外）——血泪教训里那条"必须纯 ASCII"的硬约束
body = raw[3:] if has_bom else raw
non_ascii = [b for b in body if b > 127]
print("  非 ASCII 字节数 =", len(non_ascii), "(必须为 0)")

p = subprocess.Popen(
    ["powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", SCRIPT],
    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
)


def ask(cmd):
    p.stdin.write((cmd + "\n").encode())
    p.stdin.flush()
    return p.stdout.readline().decode(errors="replace").strip()


ok = has_bom and len(non_ascii) == 0
for cmd in ["state", "next", "state", "prev", "state"]:
    line = ask(cmd)
    good = line == "0|0|0"
    ok = ok and good
    print(f"  {'OK ' if good else 'NG '} {cmd:6s} -> {line!r}   (无演示程序时期望 '0|0|0')")

time.sleep(0.5)
alive = p.poll() is None
ok = ok and alive
print("  " + ("OK " if alive else "NG ") + ("喂完 5 条命令后 worker 仍存活" if alive else "worker 已退出（parse 或循环出错）"))
if not alive:
    err = p.stderr.read(600).decode(errors="replace")
    if err.strip():
        print("     stderr:", err.strip()[:400])

p.stdin.close()
try:
    p.wait(timeout=3)
except Exception:
    p.kill()

print("worker 脚本行为正常" if ok else "worker 脚本有问题")
sys.exit(0 if ok else 2)
