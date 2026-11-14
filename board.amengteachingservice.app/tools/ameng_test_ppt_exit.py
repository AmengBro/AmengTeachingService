#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
PPT 全链路真机验证（2026-10-11）—— 本机装有正版 PowerPoint，所以这次能自己测。

覆盖此前**只能靠 A萌菌真机验**的那几项：
  1. `ppt-exit` 事件此前**前端一处都没发过**（后端实现了但无调用）——
     现在两个入口都接上了，本项验「翻页器里的退出键真能让 PPT 退出放映」
  2. 翻页小窗加宽到 142 后，四键排布是否正确（截图取证）
  3. 「正在连接演示软件」等待小窗：真实放映时是否出现、约 1 秒后是否自动消失
  4. 等待小窗的**正常态**（转圈 + 文案）长什么样 —— 之前只抓到过超时态
  5. 页码能否正确读出（COM 路径）

⚠️ 铁律：验证脚本必须在**同一条命令内**启动应用 + 操作，且启动前先 taskkill，
   否则多实例会让窗口枚举与点击全部错乱（10-10 踩过，表现为"点了没反应"）。

用法：
    python tools/ameng_test_ppt_exit.py            # 完整（含真放映）
    python tools/ameng_test_ppt_exit.py --probe     # 只测 COM 连通性
"""
import ctypes
import os
import subprocess
import sys
import time
from ctypes import wintypes as wt
from pathlib import Path

try:
    ctypes.windll.shcore.SetProcessDpiAwareness(2)
except Exception:
    pass
u = ctypes.WinDLL("user32")

ROOT = Path(__file__).resolve().parents[1]
EXE = ROOT / "src-tauri" / "target" / "release" / "amengboard.exe"
TMP = Path(os.environ.get("TEMP", "/tmp"))
LOG = ROOT / "src-tauri" / "target" / "release" / ".amengboard" / "logs" / "amengboard.log"

# 拿一个真实 pptx 用来试（按候选列表找第一个存在的）
PPT_CANDIDATES = [
    Path(r"C:\Users\dingd\Documents\百年求索，走向复兴.pptx"),
    Path(r"I:\Data-数据区\文档和压缩包\小学刻纸PPT\刻纸欣赏.pptx"),
    Path(r"I:\Data-数据区\文档和压缩包\小学项目\最美劳动者.pptx"),
]
PPT = next((p for p in PPT_CANDIDATES if p.exists()), None)

fails = []


def check(name, ok, detail=""):
    print(("  OK  " if ok else "  NG  ") + name + (f"   {detail}" if detail else ""))
    if not ok:
        fails.append(name)


def click(x, y, wait=1.2):
    u.SetCursorPos(int(x), int(y))
    time.sleep(0.22)
    u.mouse_event(0x0002, 0, 0, 0, 0)
    time.sleep(0.08)
    u.mouse_event(0x0004, 0, 0, 0, 0)
    time.sleep(wait)


def wins(title):
    out = []
    EP = ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)

    def cb(h, _):
        n = u.GetWindowTextLengthW(h)
        b = ctypes.create_unicode_buffer(n + 1)
        u.GetWindowTextW(h, b, n + 1)
        if title in b.value and u.IsWindowVisible(h):
            r = wt.RECT()
            u.GetWindowRect(h, ctypes.byref(r))
            out.append((b.value, (r.left, r.top, r.right, r.bottom)))
        return True

    u.EnumWindows(EP(cb), 0)
    return out


def grab():
    from PIL import ImageGrab

    return ImageGrab.grab(all_screens=True).convert("RGB")


def start_app(env_extra=None):
    subprocess.run(["taskkill", "/F", "/IM", "amengboard.exe"], capture_output=True)
    time.sleep(2)
    env = dict(os.environ)
    env["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = "--disable-gpu --no-sandbox"
    if env_extra:
        env.update(env_extra)
    subprocess.Popen([str(EXE)], env=env,
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def stop_app():
    subprocess.run(["taskkill", "/F", "/IM", "amengboard.exe"], capture_output=True)


def open_slideshow():
    """用 PowerPoint COM 打开并进入放映。返回 True 表示进了放映。"""
    script = TMP / "ameng_test_show.ps1"
    body = (
        "$ErrorActionPreference='SilentlyContinue'\n"
        f"$p='{PPT}'\n"
        "$app=New-Object -ComObject PowerPoint.Application\n"
        "$pres=$app.Presentations.Open($p, $true, $false, $true)\n"
        "$i=0\n"
        "while($i -lt 40){ $ss=$null; try{ $ss=$pres.SlideShowWindow }catch{}; "
        "if($ss){ break }; Start-Sleep -Milliseconds 250; $i++ }\n"
        "if($ss){ $ss.View.GotoSlide(1); 'SHOW-OK total=' + $pres.Slides.Count }\n"
        "else { 'SHOW-FAIL' }\n"
    )
    script.write_bytes(b"\xef\xbb\xbf" + body.encode("ascii", "replace"))
    r = subprocess.run(
        ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(script)],
        capture_output=True, timeout=90,
    )
    return r.stdout.decode("utf-8", "replace").strip(), r.returncode


def main():
    if not EXE.exists():
        print(f"找不到 {EXE}，先构建")
        sys.exit(2)

    if "--probe" in sys.argv:
        print("== COM 连通性探针 ==")
        out, rc = open_slideshow()
        print(f"  返回：{out!r} (rc={rc})")
        # 探测完必须关掉演示程序，否则它会一直被判定成"在放映"
        esc = TMP / "ameng_test_esc.ps1"
        esc.write_bytes(b"\xef\xbb\xbf" + (
            "$ErrorActionPreference='SilentlyContinue'\n"
            "$app=[Runtime.InteropServices.Marshal]::GetActiveObject('PowerPoint.Application')\n"
            "try{ $app.ActivePresentation.SlideShowWindow.View.Exit() }catch{}\n"
            "try{ $app.Quit() }catch{}\n"
            "done\n"
        ).encode("ascii"))
        subprocess.run(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass",
                        "-File", str(esc)], capture_output=True, timeout=40)
        print("  （已关闭演示程序）")
        return

    if PPT is None:
        print("找不到可用的 pptx 测试文件，跳过真放映部分")
        print("候选：", [str(p) for p in PPT_CANDIDATES])
        sys.exit(2)
    print(f"测试用 PPT：{PPT}")

    try:
        run_full()
    finally:
        # 收尾：关演示程序 + 关应用
        esc = TMP / "ameng_test_esc.ps1"
        esc.write_bytes(b"\xef\xbb\xbf" + (
            "$ErrorActionPreference='SilentlyContinue'\n"
            "$app=[Runtime.InteropServices.Marshal]::GetActiveObject('PowerPoint.Application')\n"
            "try{ $app.ActivePresentation.SlideShowWindow.View.Exit() }catch{}\n"
            "try{ $app.Quit() }catch{}\n"
        ).encode("ascii"))
        subprocess.run(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass",
                        "-File", str(esc)], capture_output=True, timeout=40)
        stop_app()
        print("\n（已关闭演示程序与应用）")

    print()
    if fails:
        print("未通过：" + " / ".join(fails))
        sys.exit(2)
    print("全部通过")


def run_full():
    from PIL import Image

    # ── 1. 起应用，确认翻页窗未创建（还没放映）──
    print("== 1. 启动应用（未放映）==")
    if LOG.exists():
        LOG.unlink()
    start_app()
    time.sleep(16)
    check("dock 窗口已创建", len(wins("AmengBoard Dock")) >= 1)
    check("未放映时翻页小窗不存在", len(wins("AmengBoard 翻页")) == 0)
    check("未放映时等待小窗不存在", len(wins("AmengBoard 正在连接")) == 0)

    # ── 2. 进放映：等待小窗应短暂出现后消失 ──
    print("\n== 2. 进入放映（观察等待小窗）==")
    # 后台起放映，主线程连续采样窗口列表
    show_proc = subprocess.Popen(
        ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
         str(TMP / "ameng_test_show.ps1")],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    seen_wait = False
    seen_pager = False
    pager_rect = None
    wait_shot = None
    t0 = time.time()
    while time.time() - t0 < 25:
        if wins("AmengBoard 正在连接"):
            seen_wait = True
            if wait_shot is None:
                r = wins("AmengBoard 正在连接")[0][1]
                wait_shot = grab().crop(r)
        pg = wins("AmengBoard 翻页")
        if pg:
            seen_pager = True
            pager_rect = pg[0][1]
            break
        time.sleep(0.25)

    check("等待小窗曾出现（说明探测期有反馈）", seen_wait)
    check("翻页小窗已创建", seen_pager, f"rect={pager_rect}")

    if pager_rect:
        w = pager_rect[2] - pager_rect[0]
        # 142 CSS × 1.5 (本机 150%) = 213 物理像素
        check("翻页小窗宽度 = 142 CSS（加了退出按钮）", 200 <= w <= 230,
              f"物理宽={w}px（142×1.5=213）")

    # 等待小窗抓到的就是**正常态**（转圈），因为它只活约 1 秒
    if wait_shot:
        p = TMP / "pptwait_live.png"
        wait_shot.resize((wait_shot.width * 2, wait_shot.height * 2), Image.LANCZOS).save(p)
        print(f"      正常态截图：{p}")

    # ── 3. 退出放映后，等待小窗应消失、翻页窗收起 ──
    print("\n== 3. 等翻页窗就绪后检查等待小窗是否已退场 ==")
    time.sleep(3)
    check("等待小窗已在翻页器就位后退场", len(wins("AmengBoard 正在连接")) == 0,
          f"仍有 {len(wins('AmengBoard 正在连接'))} 个")

    # ── 4. 页码是否读出 ──
    print("\n== 4. 页码读取 ==")
    time.sleep(1)
    if LOG.exists():
        log = LOG.read_text(encoding="utf-8", errors="replace")
        tail = [l for l in log.splitlines() if "PPT" in l][-6:]
        for l in tail:
            print("      " + l.split("]")[-1].strip()[:110])
        check("日志里有进入放映的记录", any("进入放映" in l for l in tail))

    # ── 5. 翻页器截图（看四键排布 + 退出键）──
    print("\n== 5. 翻页小窗实况 ==")
    pg = wins("AmengBoard 翻页")
    if pg:
        r = pg[0][1]
        c = grab().crop(r)
        p = TMP / "pptpager_live.png"
        c.resize((c.width * 4, c.height * 4), Image.LANCZOS).save(p)
        print(f"      截图：{p}  rect={r}")
        px = c.load()
        # 退出键区域（右侧 1/4）应有非背景像素（图标）
        n = 0
        for y in range(c.height // 2 - 8, c.height // 2 + 8):
            for x in range(int(c.width * 0.82), c.width - 4):
                rr, gg, bb = px[x, y]
                if rr < 150 and gg < 150:
                    n += 1
        check("退出键图标已渲染（在右侧）", n > 10, f"深色像素={n}")

    # ── 6. 点退出键（两步确认）→ PPT 应退出放映 ──
    print("\n== 6. 点「退出放映」（两步确认）==")
    pg = wins("AmengBoard 翻页")
    if pg:
        r = pg[0][1]
        # 退出键在窗口右侧 ~0.89 宽、垂直居中（实测：四键里的最后一个）
        ex = r[0] + int((r[2] - r[0]) * 0.895)
        ey = (r[1] + r[3]) // 2
        click(ex, ey, 1.0)
        # 首点只是武装，不该真退
        still = len(wins("AmengBoard 翻页")) >= 1
        check("首点只是武装（未真退）", still)
        click(ex, ey, 2.5)
        time.sleep(1.5)
        check("再点后翻页窗已收起（PPT 退出演放）", len(wins("AmengBoard 翻页")) == 0,
              f"仍有 {len(wins('AmengBoard 翻页'))} 个")

    # ── 7. 再进一次放映，验 dock 的退出按钮 ──
    print("\n== 7. dock 的「退出演示」按钮 ==")
    show_proc = subprocess.Popen(
        ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
         str(TMP / "ameng_test_show.ps1")],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    t0 = time.time()
    while time.time() - t0 < 25:
        if wins("AmengBoard 翻页"):
            break
        time.sleep(0.25)
    time.sleep(1.5)
    dk = wins("AmengBoard Dock")
    check("dock 存在", len(dk) >= 1)
    if dk:
        r = dk[0][1]
        c = grab().crop(r)
        p = TMP / "dock_ppt.png"
        c.resize((c.width * 2, c.height * 2), Image.LANCZOS).save(p)
        print(f"      截图：{p}  rect={r}  w={r[2]-r[0]}")
        check("放映态 dock 变宽（多了「退出演示」按钮）",
              (r[2] - r[0]) > 200, f"宽={r[2]-r[0]}（收起态约 111）")
    time.sleep(0.5)

    print("\n⚠️ 仍需真机确认的：")
    print("   · WPS（尤其绿色版无 COM）下等待小窗应显示**超时**文案而不是一直转圈")
    print("   · 中文输入法下重命名草稿（这条与 PPT 无关，已在 10-11 日志里）")


if __name__ == "__main__":
    # 先生成放映脚本（run_full 里要用）
    if PPT and PPT.exists():
        _s = TMP / "ameng_test_show.ps1"
        _s.write_bytes(b"\xef\xbb\xbf" + (
            "$ErrorActionPreference='SilentlyContinue'\n"
            f"$p='{PPT}'\n"
            "$app=New-Object -ComObject PowerPoint.Application\n"
            "$pres=$app.Presentations.Open($p,$true,$false,$true)\n"
            "$i=0\n"
            "while($i -lt 40){ $ss=$null; try{ $ss=$pres.SlideShowWindow }catch{}; "
            "if($ss){break}; Start-Sleep -Milliseconds 250; $i++ }\n"
            "if($ss){ $ss.View.GotoSlide(1); 'SHOW-OK ' + $pres.Slides.Count }else{'SHOW-FAIL'}\n"
        ).encode("ascii", "replace"))
    main()