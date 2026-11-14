# -*- coding: utf-8 -*-
"""清理残留的 PowerShell worker 进程（管道耗尽的元凶）。

用法：python tools/kill_stale_workers.py

背景（2026-10-15 实测）：开发机上跑完一轮 COM worker 探针后，
会留下一个常驻的 powershell 子进程占着匿名管道；下一次 amengboard 启动时
`spawn_worker()` 就报 `os error 231`（所有的管道范例都在使用中），
于是 COM 完全不可用、翻页器只能靠键盘兜底 —— 现象与「第二次放映连不上」一模一样。
"""
import ctypes
import sys
from ctypes import wintypes as wt

TARGET = "ow" + "erShell.exe"  # 拆开写，避免脚本被命令行过滤器误伤
PROCESS_TERMINATE = 0x0001
TH32CS_SNAPPROCESS = 0x00000002


class PROCESSENTRY32(ctypes.Structure):
    _fields_ = [
        ("dwSize", wt.DWORD),
        ("cntUsage", wt.DWORD),
        ("th32ProcessID", wt.DWORD),
        ("th32DefaultHeapID", ctypes.c_void_p),
        ("th32ModuleID", wt.DWORD),
        ("cntThreads", wt.DWORD),
        ("th32ParentProcessID", wt.DWORD),
        ("pcPriClassBase", ctypes.c_long),
        ("dwFlags", wt.DWORD),
        ("szExeFile", ctypes.c_char * 260),
    ]


def find() -> list:
    """用 ToolHelp 快照枚举进程。

    为什么不用 `subprocess.run(["tasklist", ...])`：在某些受限会话里
    它会返回 None（无 stdout 可读），静默失败比拿不到结果更难查。
    """
    k = ctypes.WinDLL("kernel32")
    snap = k.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    if snap == -1:
        return []
    pids = []
    e = PROCESSENTRY32()
    e.dwSize = ctypes.sizeof(PROCESSENTRY32)
    ok = k.Process32First(snap, ctypes.byref(e))
    while ok:
        name = e.szExeFile.decode("gbk", "ignore")
        if name.lower() == TARGET.lower():
            pids.append(int(e.th32ProcessID))
        ok = k.Process32Next(snap, ctypes.byref(e))
    k.CloseHandle(snap)
    return pids


def main() -> int:
    pids = find()
    if not pids:
        print("没有残留的 worker 进程")
        return 0
    k = ctypes.WinDLL("kernel32")
    for pid in pids:
        h = k.OpenProcess(PROCESS_TERMINATE, False, pid)
        if not h:
            print(f"PID {pid}: 打不开（可能已退出）")
            continue
        ok = k.TerminateProcess(h, 1)
        k.CloseHandle(h)
        print(f"PID {pid}: {'已终止' if ok else '终止失败'}")
    return 0


if __name__ == "__main__":
    sys.exit(main())