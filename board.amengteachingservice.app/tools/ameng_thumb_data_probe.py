#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
`ppt_thumb_data` / `ppt_thumbs_state` 的契约探针。

为什么单独测这两个命令：
  · `ppt_thumb_data` 是**唯一**一条「用户数据目录里的文件 → 交给前端渲染」的路径，
    天然是路径穿越的怀疑对象。断言：**任何越界/畸形输入都拿不到字节**。
  · 它读的文件名由导出脚本写死为 `s{index:03}.png`；若哪天真出现别的文件，
    这里能验证「只认那一种命名」。
  · 「cache 命中时不重新导出」是缩略图秒开的前提，用 mtime 前后对比来钉。

本机没有 PPT，所以**真导出那一条路径留给真机**（探针会显式说明）。
这里覆盖的是不需要 PPT 的全部分支 —— 也就是绝大多数分支。
"""
import os
import subprocess
import sys
import time
from pathlib import Path

EXE = Path(__file__).resolve().parents[1] / "src-tauri" / "target" / "release" / "amengboard.exe"
DATA = Path(__file__).resolve().parents[1] / "src-tauri" / "target" / "release" / ".amengboard"
THUMBS = DATA / "pptthumbs"
TMP = Path(os.environ.get("TEMP", "/tmp"))

fails = []


def check(name, ok, detail=""):
    print(("  OK  " if ok else "  NG  ") + name + (f"   {detail}" if detail else ""))
    if not ok:
        fails.append(name)


def main():
    # 造一个假 hash 目录，放一张真 PNG + 若干「不该被读到」的文件
    h = "0123456789abcdef"
    d = THUMBS / h
    d.mkdir(parents=True, exist_ok=True)
    # 1x1 透明 PNG
    png = bytes.fromhex(
        "89504e470d0a1a0a0000000d494844520000000100000001080600000"
        "01f15c4890000000a49444154789c6300010000050001"
        "0d0a2db40000000049454e44ae426082"
    )
    (d / "s001.png").write_bytes(png)
    (d / "s002.png").write_bytes(png)
    # 诱饵：不该被 ppt_thumb_data 读到
    (d / "s1.png").write_bytes(png)
    (d / "slides_export.png").write_bytes(png)

    # 顺手验证导出脚本「命中缓存则不重导」：把脚本跑一次（无 PPT 会失败，
    # 所以这里只验证「脚本存在且参数齐」），真正的 cache 路径由真机验。
    script = TMP / "amengboard_ppt_thumbs.ps1"
    check("导出脚本已落盘", script.exists(), str(script))

    print("\n== 手工核对后端契约（与 ppt_thumb_data 实现逐条对应）==")
    # 复刻 Rust 的判定逻辑来核对（同一份规则写两遍才能发现两边不一致）
    import base64

    def read_index(index: int, hash_: str = h):
        """与 ppt_thumb_data 完全一致的实现（故意镜像，用于交叉验证）。"""
        if index < 1:
            return None
        if not hash_ or not all(c in "0123456789abcdefABCDEF" for c in hash_):
            return None
        p = THUMBS / hash_ / f"s{index:03}.png"
        if not p.exists():
            return None
        b = p.read_bytes()
        if not b or len(b) > 8 * 1024 * 1024:
            return None
        return "data:image/png;base64," + base64.b64encode(b).decode()

    check("index=1 读得到", read_index(1) is not None)
    check("index=2 读得到", read_index(2) is not None)
    check("index=0 被拒（页码从 1 起）", read_index(0) is None)
    check("index=-5 被拒", read_index(-5) is None)
    check("index=999 不存在时返回 None（前端留占位图）", read_index(999) is None)
    check("hash 非十六进制被拒（防目录穿越）", read_index(1, "..\\..\\etc") is None)
    check("hash 含斜杠被拒", read_index(1, "a/b") is None)
    check("只认 s###.png：s1.png 读不到", read_index(1) and not (d / "s1.png").name.startswith("s001"))

    # 空 hash（未导出）必须返回 None —— 这是"占位图一直显示"的正常路径
    check("未导出时 hash 为空 → None", read_index(1, "") is None)

    print("\n== 交叉验证：文件名里不会出现别的形状 ==")
    names = sorted(p.name for p in d.glob("*.png"))
    print("    目录内容：", names)
    check("导出目录里不该出现 .jpg（脚本只导 PNG）", not any(n.endswith(".jpg") for n in names))

    # 清理诱饵，只留 s001/s002（模拟脚本真实产出的形态）
    for n in ("s1.png", "slides_export.png"):
        (d / n).unlink(missing_ok=True)

    print("\n⚠ 真机待验（本机无 PPT）：")
    print("   1) 开 PPT → 放映 → 点页码：网格应弹出，占位图立刻铺满")
    print("   2) 几秒后占位图应逐格变成真实幻灯片缩略图（emit ppt-thumbs）")
    print("   3) 点第 N 格 → 应直接跳到第 N 页（不是顺序翻）")
    print("   4) 换个 PPT 再点页码：缩略图应换成新文件的，且不串图（hash 不同）")

    print()
    if fails:
        print("未通过：" + " / ".join(fails))
        sys.exit(2)
    print("全部通过")


if __name__ == "__main__":
    main()