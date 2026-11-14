"""启动后按时间线观察 AmengBoard 的顶层窗口，判断窗口是「没建」还是「建了又没了」。"""
import ctypes
import subprocess
import time
from ctypes import wintypes

try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    pass

u = ctypes.WinDLL("user32")
pid = wintypes.DWORD()
LOG = r"I:\Data-数据区\应用\自制\amengboard\src-tauri\target\release\.amengboard\logs\amengboard.log"
EXE = r"I:\Data-数据区\应用\自制\amengboard\src-tauri\target\release\amengboard.exe"


def procs():
    a = subprocess.run(
        ["tasklist", "/FI", "IMAGENAME eq amengboard.exe", "/FO", "CSV", "/NH"],
        capture_output=True, text=True, errors="replace",
    ).stdout
    out = []
    for line in a.splitlines():
        parts = [p.strip('"') for p in line.split('","')]
        if len(parts) > 1 and parts[1].isdigit():
            out.append(int(parts[1]))
    return out


def windows_of(pids):
    found = []
    EP = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

    def cb(h, _):
        u.GetWindowThreadProcessId(h, ctypes.byref(pid))
        if pid.value in pids:
            n = u.GetWindowTextLengthW(h)
            b = ctypes.create_unicode_buffer(n + 1)
            u.GetWindowTextW(h, b, n + 1)
            c = ctypes.create_unicode_buffer(256)
            u.GetClassNameW(h, c, 256)
            r = wintypes.RECT()
            u.GetWindowRect(h, ctypes.byref(r))
            found.append(
                f"{b.value or '(无题)'}[{c.value[:14]}]vis={u.IsWindowVisible(h)} "
                f"({r.left},{r.top})-({r.right},{r.bottom})"
            )
        return True

    u.EnumWindows(EP(cb), 0)
    return found


def logtail(n=6):
    try:
        with open(LOG, "r", encoding="utf-8", errors="replace") as f:
            return [x.strip() for x in f.readlines()[-n:]]
    except Exception as e:
        return [f"(读日志失败 {e})"]


print("启动前进程:", procs())
ctypes.windll.shell32.ShellExecuteW(None, "open", EXE, None, None, 1)

t0 = time.time()
seen_any = False
for i in range(34):  # ~13.6s
    time.sleep(0.4)
    ps = procs()
    ws = windows_of(ps) if ps else []
    names = [w.split("[")[0] for w in ws]
    hit = [w for w in ws if "AmengBoard" in w]
    if hit:
        seen_any = True
    print(f"+{time.time() - t0:5.1f}s pid={ps} 窗口={names}")
    if hit:
        for h in hit:
            print("        ⭐", h)
print()
print("★ 期间是否出现过 AmengBoard 窗口:", seen_any)
print("=== 日志尾部 ===")
for line in logtail(10):
    print("   ", line)
