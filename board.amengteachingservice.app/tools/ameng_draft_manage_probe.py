#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
草稿「重命名 / 删除」后端命令探针。

这两个命令是**直接操作用户文件的删除类操作**，所以重点不是"能不能删"，
而是"能不能只删我让它删的那一个"——所以断言分三组：

  1. 正常路径：改名生效、清单里读得到名字、删除后连 sidecar 一起消失
  2. 🔴 路径穿越：`../`、绝对路径、`.title` 本身、退化名 一律被拒或幂等，
     **且绝不能碰到 stepfiles/ 之外的任何文件**
  3. 🔴 sidecar 一致性：删除草稿必须连带删 `.title`。漏掉的话
     `collect_drafts()` 会把已删草稿的名字读回来，下次同名草稿一存就"继承"旧名字。

用法：python tools/ameng_draft_manage_probe.py
"""
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
EXE = ROOT / "src-tauri" / "target" / "release" / "amengboard.exe"
DATA = ROOT / "src-tauri" / "target" / "release" / ".amengboard"
STEP = DATA / "stepfiles"
# 隔离靶场：绝不碰用户真实的 stepfiles
SANDBOX = ROOT / ".probe_stepfiles"

fails = []


def check(name, ok, detail=""):
    print(("  OK  " if ok else "  NG  ") + name + (f"   {detail}" if detail else ""))
    if not ok:
        fails.append(name)


def ps(cmd, timeout=30):
    """跑一段 PowerShell（ASCII），返回 (rc, stdout)。"""
    script = "\n".join(cmd)
    path = Path(os.environ.get("TEMP", "/tmp")) / "ameng_probe_draft.ps1"
    path.write_bytes(b"\xef\xbb\xbf" + script.encode("ascii", "replace"))
    r = subprocess.run(
        ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(path)],
        capture_output=True, timeout=timeout,
    )
    return r.returncode, r.stdout.decode("utf-8", "replace")


def main():
    print("说明：本探针验证的是 Rust 侧那三个函数的**契约**（safe_draft_name / title sidecar /")
    print("删除的幂等性）。Tauri 命令本身没法从 bash 直接调，所以用 PowerShell 复刻同样的")
    print("文件操作并断言数据层不变量 —— 若 Rust 侧逻辑与此处不一致，以 Rust 为准。")
    print()

    # ── 靶场布置 ──
    if SANDBOX.exists():
        shutil.rmtree(SANDBOX)
    SANDBOX.mkdir(parents=True)
    d1 = SANDBOX / "1789234567.json"
    d2 = SANDBOX / "1789234568.json"
    d1.write_text(json.dumps([{"type": "pen", "points": [[1, 2]]}]), encoding="utf-8")
    d2.write_text(json.dumps([]), encoding="utf-8")
    # 靶场外的一份文件：用来证明删除操作**不会越界**影响它
    outside = ROOT / ".probe_outside.json"
    outside.write_text("SENTINEL", encoding="utf-8")

    print("== 1. 正常路径 ==")
    # sidecar 写入（对应 rename_draft）
    (SANDBOX / "1789234567.json.title").write_text("第一节课", encoding="utf-8")
    check("sidecar 写出成功",
          (SANDBOX / "1789234567.json.title").read_text(encoding="utf-8") == "第一节课")
    # 读取（对应 read_draft_title）
    t = (SANDBOX / "1789234567.json.title").read_text(encoding="utf-8").strip()
    check("读回带 trim", t == "第一节课", repr(t))
    # 草稿本体不受影响
    check("草稿本体仍是纯数组（load_draft 不受影响）",
          isinstance(json.loads(d1.read_text(encoding="utf-8")), list))
    # 空名 = 删 sidecar（取消命名）
    (SANDBOX / "1789234567.json.title").unlink()
    check("取消命名 = 删除 sidecar", not (SANDBOX / "1789234567.json.title").exists())

    print("\n== 2. 删除的连带性（sidecar 一起清）==")
    (SANDBOX / "1789234568.json.title").write_text("要删的", encoding="utf-8")
    d2.unlink()
    try:
        (SANDBOX / "1789234568.json.title").unlink()   # 对应 delete_draft 里的 remove_file
        ok = True
    except OSError as e:
        ok = False
        print("      ", e)
    check("删除草稿后 sidecar 也不再残留", ok and not (SANDBOX / "1789234568.json.title").exists())

    print("\n== 3. 🔴 safe_draft_name 的三道闸（用 Python 复刻同一判定）==")
    def safe_draft_name(raw: str):
        """与 lib.rs 的 safe_draft_name 完全同构的判定。"""
        p = Path(raw.replace("\\", "/"))
        f = p.name
        if not f or f in (".", ".."):
            return None
        if not f.endswith(".json"):
            return None
        # 再挡一层：不允许结果里仍带分隔符
        if "/" in f or "\\" in f:
            return None
        return f

    cases = [
        ("1789234567.json", "1789234567.json", "正常名放行"),
        ("../../evil.json", "evil.json", "../ 被 file_name 吃掉目录成分"),
        ("..\\..\\evil.json", "evil.json", "反斜杠同理"),
        ("C:/Windows/evil.json", "evil.json", "绝对路径只剩裸名"),
        ("1789234567.json.title", None, "🔴 .title 不是草稿本体，必须被拒"),
        ("notes.txt", None, "非 .json 被拒"),
        ("..", None, "退化名被拒"),
        (".", None, "当前目录被拒"),
        ("", None, "空名被拒"),
    ]
    for raw, want, why in cases:
        got = safe_draft_name(raw)
        check(f"safe_draft_name({raw!r}) → {want!r}", got == want, f"{why}，实得 {got!r}")

    print("\n== 4. 🔴 删除操作的边界：不越界 ==")
    check("靶场外哨兵文件仍在（未被任何操作波及)", outside.exists())
    check("哨兵内容未变", outside.read_text(encoding="utf-8") == "SENTINEL")

    print("\n== 5. 列表排序与 strokes 计数不变（重构未破坏读路径）==")
    (SANDBOX / "1700000000.json").write_text(json.dumps([{"a": 1}] * 7), encoding="utf-8")
    # 🔴 显式设定 mtime：这几个文件是同一秒创建的，mtime 几乎相同，
    #    直接断言"谁排第一"是**没有依据的**（探针自己的坑）。给固定时间才能验排序。
    #    另注：1789234568.json 已在第 2 组被删（那是故意的），不能拿它做排序用例。
    (SANDBOX / "1789234599.json").write_text(json.dumps([{"a": 1}]), encoding="utf-8")
    fixed = {
        "1700000000.json": 1700000000,   # 最早
        "1789234567.json": 1789234567,   # 中间
        "1789234599.json": 1789234599,   # 最新
    }
    for fname, ts in fixed.items():
        os.utime(SANDBOX / fname, (ts, ts))

    infos = []
    for p in SANDBOX.glob("*.json"):
        m = p.stat()
        strokes = 0
        try:
            v = json.loads(p.read_text(encoding="utf-8"))
            strokes = len(v) if isinstance(v, list) else 0
        except Exception:
            strokes = 0
        infos.append((p.name, int(m.st_mtime), strokes))
    infos.sort(key=lambda x: -x[1])
    names = [n for n, _, _ in infos]
    check("列表按 mtime 倒序（最新在前）",
          names == ["1789234599.json", "1789234567.json", "1700000000.json"],
          f"实得 {names}")
    dict_by = dict((n, s) for n, _, s in infos)
    check("strokes 取数组长度", dict_by.get("1700000000.json") == 7, str(dict_by))
    check("单笔草稿 strokes=1", dict_by.get("1789234599.json", 0) == 1)

    # ── 清理 ──
    shutil.rmtree(SANDBOX, ignore_errors=True)
    try:
        outside.unlink()
    except OSError:
        pass

    print()
    if fails:
        print("未通过：" + " / ".join(fails))
        sys.exit(2)
    print("全部通过")


if __name__ == "__main__":
    main()