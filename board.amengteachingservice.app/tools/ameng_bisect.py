"""二分定位：release 目录里到底哪个同伴项让 WebView2 起不来。

做法：把候选目录/文件**改名挪到同盘的 _relbak**（秒级、可还原），
看启动有没有 `failed to create webview`；跑完自动全部还原。

判定：启动成功 ⇔ 元凶不在"被移走"的那一堆里（即元凶还留在 release 中）。
"""
import os
import subprocess
import time

REL = r"I:\Data-数据区\应用\自制\amengboard\src-tauri\target\release"
BAK = r"I:\Data-数据区\应用\自制\amengboard\src-tauri\target\_relbak"
EXE = os.path.join(REL, "amengboard.exe")
OUT = os.path.join(os.environ["TEMP"], "ameng_bisect_out.log")

CANDIDATES = [
    "vosk-win64-0.3.45",
    "sherpa-onnx-win-x64",
    "models",
    "build",
    "bundle",
    "wix",
    "resources",
    "gtcrn_simple.onnx",
    "amengboard_lib.dll",
    "amengboard_lib.lib",
    "amengboard.pdb",
    "amengboard_lib.pdb",
    "examples",
    "incremental",
]


def ps(cmd):
    return subprocess.run(
        ["powershell", "-NoProfile", "-NonInteractive", "-Command", cmd],
        capture_output=True, text=True, errors="replace",
    ).stdout


def kill():
    ps("Get-Process amengboard -ErrorAction SilentlyContinue | Stop-Process -Force")
    time.sleep(2.5)


def launch_and_check():
    kill()
    if os.path.exists(OUT):
        os.remove(OUT)
    with open(OUT, "w", encoding="utf-8", errors="replace") as f:
        subprocess.Popen([EXE], stdout=f, stderr=subprocess.DEVNULL,
                         creationflags=0x00000008)
    time.sleep(8)
    txt = ""
    if os.path.exists(OUT):
        with open(OUT, "r", encoding="utf-8", errors="replace") as f:
            txt = f.read()
    bad = "failed to create webview" in txt
    title = ps("(Get-Process amengboard -ErrorAction SilentlyContinue | "
               "Select-Object -First 1).MainWindowTitle")
    return (not bad) and ("AmengBoard Ink" in title)


def move_out(names):
    os.makedirs(BAK, exist_ok=True)
    for n in names:
        s, d = os.path.join(REL, n), os.path.join(BAK, n)
        if os.path.exists(s) and not os.path.exists(d):
            os.rename(s, d)


def move_in(names):
    for n in names:
        s, d = os.path.join(REL, n), os.path.join(BAK, n)
        if os.path.exists(d) and not os.path.exists(s):
            os.rename(d, s)


def main():
    print("基线（全部就位）：", "成功" if launch_and_check() else "失败")
    print()
    move_out(CANDIDATES)
    ok = launch_and_check()
    print("移走全部候选 →", "✅ 成功（元凶在这批里）" if ok else "❌ 仍失败（与这些同伴无关）")
    if not ok:
        move_in(CANDIDATES)
        print("已全部还原")
        return

    out = list(CANDIDATES)
    while len(out) > 1:
        mid = len(out) // 2
        A, B = out[:mid], out[mid:]
        move_in(B)                      # 目标状态：只有 A 在外
        ok = launch_and_check()
        if ok:
            out = A                     # 元凶在 A
        else:
            move_in(A)
            move_out(B)
            out = B                     # 元凶在 B
        print(f"  放回 {B} → {'成功' if ok else '失败'}；剩余可疑 {out}")
    print()
    print("★ 元凶 =", out)
    move_in(CANDIDATES)
    print("已全部还原")


main()
