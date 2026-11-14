# -*- coding: utf-8 -*-
"""
把项目根目录的 amengboard.png（或 icon.ico）转成 Tauri 全套图标。

产出：
  - src-tauri/icons/icon.ico  多尺寸 Windows 图标（16~256，含 256 用 PNG 压缩）
  - src-tauri/icons/*.png     32x32 / 128x128 / 128x128@2x / icon.png / Square*Logo / StoreLogo

用法：python tools/gen_icons.py
src-tauri/icons.bak 只在首次运行时备份一次（保存最初的脚手架默认图标）。
"""
import shutil
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
DST = ROOT / "src-tauri" / "icons"
BAK = ROOT / "src-tauri" / "icons.bak"

# 按顺序找源图：
# 1) amengboard.ico —— 已经是多尺寸 ico，直接原样用（不重新编码，否则会丢尺寸）
# 2) amengboard.png —— 新画的图，会重新编码成下面那套标准尺寸
# 3) icon.ico       —— 兜底
SOURCES = [ROOT / "amengboard.ico", ROOT / "amengboard.png", ROOT / "icon.ico"]

# Windows ico 建议包含的尺寸
ICO_SIZES = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]

# 目标 PNG 文件名 -> 边长
PNG_SIZES = {
    "32x32.png": 32,
    "128x128.png": 128,
    "128x128@2x.png": 256,
    "icon.png": 512,
    "Square30x30Logo.png": 30,
    "Square44x44Logo.png": 44,
    "Square71x71Logo.png": 71,
    "Square89x89Logo.png": 89,
    "Square107x107Logo.png": 107,
    "Square142x142Logo.png": 142,
    "Square150x150Logo.png": 150,
    "Square284x284Logo.png": 284,
    "Square310x310Logo.png": 310,
    "StoreLogo.png": 50,
}


def biggest_frame(im: Image.Image) -> Image.Image:
    """ico 内含多帧时取最大的一帧，保证缩放源足够清晰。"""
    best = None
    i = 0
    while True:
        try:
            im.seek(i)
        except EOFError:
            break
        if best is None or im.size[0] > best.size[0]:
            best = im.copy()
        i += 1
    return best if best is not None else im.copy()


def squareize(im: Image.Image) -> Image.Image:
    """非正方形时居中贴到透明正方形画布上（ico 必须正方形）。"""
    im = im.convert("RGBA")
    w, h = im.size
    if w == h:
        return im
    side = max(w, h)
    canvas = Image.new("RGBA", (side, side), (0, 0, 0, 0))
    canvas.paste(im, ((side - w) // 2, (side - h) // 2))
    print(f"[修正] 源图 {w}x{h} 非正方形，已居中补透明边为 {side}x{side}")
    return canvas


def load_base(src: Path) -> Image.Image:
    im = Image.open(src)
    if src.suffix.lower() == ".ico":
        im = biggest_frame(im)
    return squareize(im)


def main() -> None:
    src = next((p for p in SOURCES if p.exists()), None)
    if src is None:
        raise SystemExit(f"找不到源图标，期望其中之一：{[str(p) for p in SOURCES]}")

    DST.mkdir(parents=True, exist_ok=True)
    if not BAK.exists():
        shutil.copytree(DST, BAK)
        print(f"[备份] {DST} -> {BAK}")

    base = load_base(src)
    print(f"[源图] {src.name} {base.size[0]}x{base.size[1]}")

    # ico：源本身是多尺寸 ico 时**原样复制**。
    # 用 Pillow 重新编码只会把它压回 ICO_SIZES 那几个尺寸，
    # 源里多出来的（比如 72 / 96）就白白丢了。
    ico_path = DST / "icon.ico"
    if src.suffix.lower() == ".ico":
        shutil.copy2(src, ico_path)
        print(f"[ico] 原样复制 {src.name}（保留其中的全部尺寸，不重新编码）")
    else:
        base.save(ico_path, format="ICO", sizes=ICO_SIZES)
        print(f"[ico] {ico_path} 含尺寸 {[s[0] for s in ICO_SIZES]}")

    # PNG 始终从最大帧缩放生成（ico 里的帧也要转成 png 给安装包 / 商店用）
    for name, side in PNG_SIZES.items():
        base.resize((side, side), Image.LANCZOS).save(DST / name)
    print(f"[png] 已生成 {len(PNG_SIZES)} 个尺寸")

    print("完成（icon.icns 保持原样，Windows 打包用不到）")


if __name__ == "__main__":
    main()
