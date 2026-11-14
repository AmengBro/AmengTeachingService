#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
🔴 **中文路径能不能被 PowerPoint COM 打开**（2026-10-11）

背景：诊断放映链路时发现 `I:\Data-数据区\...\刻纸欣赏.pptx` 直接报
`0x8007007B`（文件名/目录名语法不正确）。这值得单独查清，因为：

1. A萌菌的课件**大量放在 I 盘**，而 I 盘根路径带中文；
2. 项目里已有同类前科 —— QEMU Station 踩过「磁盘路径含中文时 QEMU 打不开」；
3. 若成立，就可能是 10-09「PPT 第二次放映读不到页数」的**另一个成因**
   （当时定位到的是 COM 引用缓存，那是主因；这条若也成立就是叠加因素）。

🔴 **上一版诊断有 bug**：把中文路径直接写进 `.ps1` 脚本，而脚本按 ASCII 写出
（`encode("ascii","replace")`）⇒ 路径里的中文被替换成 `?` ⇒ 失败的是
**我的脚本**、不是 PowerPoint。所以这一版改用**环境变量**传路径
（PowerShell 用 `$env:AMENG_PPT` 读，不经过脚本编码），并与英文副本对照。

用法：python tools/ameng_ppt_cnpath_probe.py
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

# 路径走环境变量，脚本本体保持纯 ASCII —— 与生产 worker 脚本的编码约束一致
BODY = r"""$ErrorActionPreference='Continue'
$p=$env:AMENG_PPT
'PATH=[' + $p + ']'
try{
  $app=New-Object -ComObject PowerPoint.Application
  'APP-OK ver=' + $app.Version
  $pres=$app.Presentations.Open($p,$true,$false,$true)
  'OPEN-OK total=' + $pres.Slides.Count
  # also try GotoSlide (jump-page feature depends on the slideshow window)
  $i=0; $ss=$null
  while($i -lt 24){ try{ $ss=$pres.SlideShowWindow }catch{}; if($ss){break}; Start-Sleep -Milliseconds 250; $i++ }
  if($ss){ 'SHOW-OK'; try{ $ss.View.GotoSlide(2); 'GOTO-OK' }catch{ 'GOTO-ERR' } }
  else { 'SHOW-FAIL waited=' + $i }
}catch{
  'OPEN-ERR hresult=0x' + ('{0:X8}' -f $_.Exception.HResult)
  'OPEN-MSG=' + $_.Exception.Message
}
try{ $app.Quit() }catch{}
"""


def run(path: Path, label: str):
    s = TMP / f"ameng_cn_{label}.ps1"
    s.write_bytes(b"\xef\xbb\xbf" + BODY.encode("ascii"))
    env = dict(os.environ)
    env["AMENG_PPT"] = str(path)
    print(f"\n== {label}: {path}")
    try:
        r = subprocess.run(
            ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(s)],
            capture_output=True, timeout=150, env=env,
        )
        out = r.stdout.decode("utf-8", "replace").strip()
        print("  " + out.replace("\n", "\n  "))
        return out
    except subprocess.TimeoutExpired:
        print("  超时")
        return ""


def cleanup():
    subprocess.run(["taskkill", "/F", "/IM", "POWERPNT.EXE"], capture_output=True)


def main():
    src = next((p for p in SOURCES if p.exists()), None)
    if src is None:
        print("找不到 pptx 测试文件")
        sys.exit(2)
    ascii_copy = TMP / "ameng_cn_ascii.pptx"
    shutil.copy2(src, ascii_copy)
    print(f"原文件：{src}")
    print(f"英文副本：{ascii_copy}")
    try:
        a = run(src, "cn")
        b = run(ascii_copy, "en")
    finally:
        try:
            ascii_copy.unlink()
        except OSError:
            pass
        cleanup()

    ok_cn = "OPEN-OK" in a
    ok_en = "OPEN-OK" in b
    print("\n== 判定 ==")
    if ok_cn and ok_en:
        print("  ⇒ ✅ 中文路径**不是问题**。上一版失败是我把中文写进 ASCII 脚本、")
        print("     被 replace 掉了 —— 教训：探针脚本里凡带用户路径，一律走环境变量。")
    elif ok_en and not ok_cn:
        print("  ⇒ 🔴 中文路径**确实打不开**（经环境变量传参仍失败）")
        print("     影响：A萌菌课件多在 I 盘（根路径含中文），真机上 PPT 联动可能失效。")
        print("     建议：真机确认一次；若复现，产品侧可在日志里加一条")
        print("     「演示文件路径含非 ASCII，COM 可能读不到」的提示。")
    else:
        print("  ⇒ 两条路径都打不开 —— 与路径无关，需要另查（受保护视图/权限/会话）")
    print("\n  另外注意：SHOW-OK 只在交互式桌面会话可能出现。")
    print("  本脚本在**开发机的自动化会话**里跑，PowerPoint 拿不到放映窗口是预期的")
    print("  （放映需要真实显示器），所以 GOTO/SHOW 这一段仅供参考。")


if __name__ == "__main__":
    main()