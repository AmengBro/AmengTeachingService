#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""诊断本机 PowerPoint COM 能否在**沙箱自动化**下进入放映。

上一版 `ameng_test_ppt_exit.py --probe` 返回 SHOW-FAIL，需要分清是：
  (a) 中文路径问题（I:\\Data-数据区\\...）
  (b) COM 自动化在非交互会话里拿不到放映窗口
  (c) 权限/受保护视图之类

做法：同一份文件分别用「原路径」和「复制到 %TEMP% 的英文路径」各试一次，
差别只��路径 —— 若是 (a)，英文路径那次会成功。
"""
import os
import shutil
import subprocess
import sys
from pathlib import Path

TMP = Path(os.environ.get("TEMP", "/tmp"))
SOURCES = [
    Path(r"I:\Data-数据区\文档和压缩包\小学刻纸PPT\刻纸欣赏.pptx"),
    Path(r"C:\Users\dingd\Documents\百年求索，走向复兴.pptx"),
]

BODY = r'''$ErrorActionPreference='SilentlyContinue'
$p='__PATH__'
try{
  $app=New-Object -ComObject PowerPoint.Application
  'APP-OK ver=' + $app.Version
  $pres=$app.Presentations.Open($p,$true,$false,$true)
  'OPEN-OK total=' + $pres.Slides.Count
  $i=0; $ss=$null
  while($i -lt 40){ try{ $ss=$pres.SlideShowWindow }catch{}; if($ss){break}; Start-Sleep -Milliseconds 250; $i++ }
  if($ss){ 'SHOW-OK'; $ss.View.GotoSlide(1); Start-Sleep -Milliseconds 400;
           'SLIDE-1 ok, total via ss=' + $pres.SlideShowWindow.Presentation.Slides.Count }
  else { 'SHOW-FAIL waited=' + $i }
}catch{ 'ERR: ' + $_.Exception.Message }
'''


def run(ppt: Path, label: str):
    s = TMP / f"ameng_com_{label}.ps1"
    s.write_bytes(b"\xef\xbb\xbf" + BODY.replace("__PATH__", str(ppt)).encode("ascii", "replace"))
    print(f"\n== {label}: {ppt}")
    try:
        r = subprocess.run(
            ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(s)],
            capture_output=True, timeout=150,
        )
        out = r.stdout.decode("utf-8", "replace").strip()
        print("  " + out.replace("\n", "\n  "))
        return out
    except subprocess.TimeoutExpired:
        print("  超时")
        return ""


def close_ppt():
    e = TMP / "ameng_com_close.ps1"
    e.write_bytes(b"\xef\xbb\xbf" + (
        "$ErrorActionPreference='SilentlyContinue'\n"
        "$a=[Runtime.InteropServices.Marshal]::GetActiveObject('PowerPoint.Application')\n"
        "try{ $a.ActivePresentation.SlideShowWindow.View.Exit() }catch{}\n"
        "try{ $a.Quit() }catch{}\n"
    ).encode("ascii", "replace"))
    subprocess.run(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass",
                    "-File", str(e)], capture_output=True, timeout=40)


def main():
    src = next((p for p in SOURCES if p.exists()), None)
    if src is None:
        print("找不到 pptx")
        sys.exit(2)
    ascii_copy = TMP / "ameng_ascii_probe.pptx"
    shutil.copy2(src, ascii_copy)
    print(f"原文件：{src}")
    print(f"英文副本：{ascii_copy}")

    try:
        a = run(src, "中文路径")
        b = run(ascii_copy, "英文路径")
    finally:
        close_ppt()
        try:
            ascii_copy.unlink()
        except OSError:
            pass

    print("\n== 结论 ==")
    ok_a = "SHOW-OK" in a
    ok_b = "SHOW-OK" in b
    if ok_b and not ok_a:
        print("  ⇒ **中文路径是原因**（PowerPoint COM 拿不到中文路径的放映窗口）")
    elif ok_a and ok_b:
        print("  ⇒ 两条路径都行，之前 SHOW-FAIL 是别的原因")
    elif not ok_a and not ok_b:
        print("  ⇒ 两条路径都不行 ⇒ COM 自动化在此会话拿不到放映窗口（非交互/沙箱限制）")
    print("  对本项目的含义：")
    print("   · 若是中文路径问题 → 真机（教室机）上多在 I 盘，**必须真机复测**")
    print("   · 若是会话限制 → 开发机无法测放映，只能靠真机；等待小窗/退出按钮仍可用"
          "AMENG_DEBUG_PPT 单独验证")


if __name__ == "__main__":
    main()