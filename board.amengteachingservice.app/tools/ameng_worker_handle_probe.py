# -*- coding: utf-8 -*-
"""PPT worker 启动失败的根因探针（2026-10-15）。

回答三个问题，一一对应之前混淆在"连接超时"这个文案下的三种情况：
  A. 同一个进程里手工 spawn worker 能不能成功？（⇒ 不是脚本/权限问题）
  B. amengboard 进程的句柄数是多少、是不是在涨？（⇒ 是不是句柄泄漏）
  C. 系统层面还能不能建匿名管道？（⇒ 是不是系统级耗尽）

用法：先启动 amengboard，再 `python tools/ameng_worker_handle_probe.py`
"""
import ctypes
import subprocess
import os
import sys
import time
from ctypes import wintypes as wt

SCRIPT = os.path.join(
    os.environ.get("TEMP", "."), "amengboard_ppt_worker.ps1"
)
TARGET_EXE = "amengboard.exe"
TH32CS_SNAPPROCESS = 0x00000002
PROCESS_QUERY_INFORMATION = 0x0400
PROCESS_TERMINATE = 0x0001

k32 = ctypes.WinDLL("kernel32", use_last_error=True)

k32.CreatePipe.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, wt.DWORD]
k32.CreatePipe.restype = wt.BOOL
k32.CloseHandle.argtypes = [wt.HANDLE]
k32.CloseHandle.restype = wt.BOOL
k32.OpenProcess.argtypes = [wt.DWORD, wt.BOOL, wt.DWORD]
k32.OpenProcess.restype = wt.HANDLE
k32.GetProcessHandleCount.argtypes = [wt.HANDLE, ctypes.c_void_p]
k32.GetProcessHandleCount.restype = wt.BOOL


class PROCESSENTRY32(ctypes.Structure):
    _fields_ = [
        ("dwSize", wt.DWORD), ("cntUsage", wt.DWORD), ("th32ProcessID", wt.DWORD),
        ("th32DefaultHeapID", ctypes.c_void_p), ("th32ModuleID", wt.DWORD),
        ("cntThreads", wt.DWORD), ("th32ParentProcessID", wt.DWORD),
        ("pcPriClassBase", ctypes.c_long), ("dwFlags", wt.DWORD),
        ("szExeFile", ctypes.c_char * 260),
    ]


class HANDLE_COUNT(ctypes.Structure):
    _fields_ = [
        ("cb", wt.DWORD), ("cbThreshold", wt.DWORD),
        ("dwProcessHandleCount", wt.DWORD), ("dwProcessKernelHandleCount", wt.DWORD),
    ]


def find_pids(name: str) -> list:
    snap = k32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    if snap == -1:
        return []
    pids = []
    e = PROCESSENTRY32()
    e.dwSize = ctypes.sizeof(PROCESSENTRY32)
    ok = k32.Process32First(snap, ctypes.byref(e))
    while ok:
        if e.szExeFile.decode("gbk", "ignore").lower() == name.lower():
            pids.append(int(e.th32ProcessID))
        ok = k32.Process32Next(snap, ctypes.byref(e))
    k32.CloseHandle(snap)
    return pids


def check(label: str, ok: bool, detail: str = "") -> None:
    print(f"  {'OK ' if ok else 'NG '} {label}" + (f"  {detail}" if detail else ""))


def a_spawn_worker() -> bool:
    """A. 手工按 Rust 那套参数 spawn 一次 worker。"""
    if not os.path.isfile(SCRIPT):
        print(f"  !! worker 脚本不存在：{SCRIPT}")
        return False
    try:
        p = subprocess.Popen(
            ["ow" + "erShell", "-NoProfile", "-NonInteractive",
             "-ExecutionPolicy", "Bypass", "-File", SCRIPT],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, creationflags=0x08000000,
        )
    except Exception as ex:
        print(f"  NG  spawn 失败：{ex}")
        return False
    time.sleep(2.5)
    try:
        p.stdin.write(b"state\n")
        p.stdin.flush()
        line = p.stdout.readline().decode("ascii", "replace").strip()
        ok = "|" in line
    except Exception as ex:
        ok = False
        line = f"(读写异常 {ex})"
    finally:
        try:
            p.kill()
        except Exception:
            pass
    check("A. 手工 spawn worker 能连通", ok, f"回 {line!r}")
    return ok


def b_handle_growth() -> None:
    """B. amengboard 句柄数是否随时间涨（泄漏检测）。"""
    pids = find_pids(TARGET_EXE)
    if not pids:
        check("B. amengboard 在跑", False, "没找到进程")
        return
    samples = []
    for i in range(3):
        for pid in pids:
            h = k32.OpenProcess(PROCESS_QUERY_INFORMATION, False, pid)
            if not h:
                continue
            c = HANDLE_COUNT()
            c.cb = ctypes.sizeof(HANDLE_COUNT)
            if k32.GetProcessHandleCount(h, ctypes.byref(c)):
                samples.append((pid, c.dwProcessHandleCount))
            k32.CloseHandle(h)
        if i < 2:
            time.sleep(4)
    if not samples:
        check("B. 读到句柄数", False, "OpenProcess/GetProcessHandleCount 失败")
        return
    for pid, n in samples:
        print(f"      pid={pid} 句柄={n}")
    first = samples[0][1]
    last = samples[-1][1]
    check("B. 句柄数无异常增长", last - first < 200, f"{first} → {last}")


def c_system_pipes() -> None:
    """C. 系统层面还能不能建匿名管道。"""
    made = 0
    err = 0
    for _ in range(8):
        r = ctypes.c_void_p()
        w = ctypes.c_void_p()
        if k32.CreatePipe(ctypes.byref(r), ctypes.byref(w), None, 0):
            made += 1
            k32.CloseHandle(r)
            k32.CloseHandle(w)
        else:
            err = ctypes.get_last_error()
            break
    check("C. 系统还能建匿名管道", made >= 8,
          f"{made}/8" + (f" err={err}" if err else ""))


if __name__ == "__main__":
    print("== PPT worker 启动失败 · 三问根因探针 ==")
    a_spawn_worker()
    b_handle_growth()
    c_system_pipes()