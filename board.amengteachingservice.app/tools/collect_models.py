# -*- coding: utf-8 -*-
"""把 `stt/` 里的语音模型与运行库收集到**发布目录**（打包发布的第一步）。

## 为什么需要这个脚本
`stt/` 是模型的「唯一真相来源」，但它被 `.gitignore` 排除 —— 所以**克隆仓库后手上是空的**，
自己打包时完全不知道模型该放哪、叫什么、放几份。程序查找的其实只有三个位置：

| 用途 | 期望位置（相对 exe） | 本脚本的源 |
|---|---|---|
| Vosk 模型 | `models/vosk-model-small-cn-0.22/` | `stt/**/vosk-model-*`（含 `am`+`conf` 的那个） |
| SenseVoice 模型 | `models/sense-voice/`（`model.int8.onnx` + `tokens.txt`） | `stt/**/含 model.int8.onnx 的目录` |
| 运行库 | exe 同级（`vosk*.dll` / `sherpa-onnx*.dll` / `onnxruntime*.dll` …） | `stt/` 下全部 `*.dll` |

**自动识别而非写死路径**：脚本靠"特征文件"（`am`+`conf` 认 Vosk、`model.int8.onnx` 认 SenseVoice）
去找模型，所以 `stt/` 下换模型版本、挪个位置都照样能用。

用法：
    python tools/collect_models.py                 # 收集到 src-tauri/target/release
    python tools/collect_models.py --out D:\AmengBoard发布包
    python tools/collect_models.py --check         # 只检查不复制（看现状）
"""
import argparse
import json
import os
import shutil
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
STT = os.path.join(ROOT, "stt")
DEFAULT_OUT = os.path.join(ROOT, "src-tauri", "target", "release")

MODELS_SUBDIR = "models"
SENSEVOICE_SUBDIR = "sense-voice"
VOSK_DEFAULT_NAME = "vosk-model-small-cn-0.22"


def human(n):
    for unit in ("B", "KB", "MB", "GB"):
        if n < 1024:
            return f"{n:.1f}{unit}"
        n /= 1024.0
    return f"{n:.1f}TB"


def dir_size(p):
    total = 0
    for root, _dirs, files in os.walk(p):
        for f in files:
            fp = os.path.join(root, f)
            try:
                total += os.path.getsize(fp)
            except OSError:
                pass
    return total


def looks_like_vosk_model(p):
    """Vosk 模型：含 am/ 与 conf/ 这两个 Kaldi 特征目录。"""
    return os.path.isdir(os.path.join(p, "am")) and os.path.isdir(os.path.join(p, "conf"))


def looks_like_sensevoice(p):
    """SenseVoice 模型：int8 量化权重 + 词表。"""
    return os.path.isfile(os.path.join(p, "model.int8.onnx")) and os.path.isfile(
        os.path.join(p, "tokens.txt")
    )


def find_models():
    """在 stt/ 里递归找两套模型，返回 {类别: 路径}。"""
    found = {}
    if not os.path.isdir(STT):
        return found
    for root, dirs, _files in os.walk(STT):
        # 别钻进上一个产物目录里重复认领
        dirs[:] = [d for d in dirs if d not in (".git", "__pycache__")]
        if looks_like_sensevoice(root) and "sensevoice" not in found:
            found["sensevoice"] = root
            dirs[:] = []  # 命中就不再往下找
            continue
        if looks_like_vosk_model(root) and "vosk" not in found:
            found["vosk"] = root
            dirs[:] = []
    return found


def dll_priority(src):
    """同名 dll 的取舍优先级（越大越优先）。

    🔴 `stt/` 里同时躺着**两个版本**的 onnxruntime：
    `sherpa-onnx-v1.12.19-.../bin/`（10.9MB）与
    `sherpa/v1.13.8/sherpa-onnx-v1.13.8-.../`（17.8MB）。
    真正与运行时匹配的是 **v1.13.8**（对应 speech.rs 的 `SHERPA_LIB_SUBDIR`，
    也与 ffi_layout_check 校验的头文件同版本）。若用"先到先得"，
    打包结果就取决于 os.walk 的遍历顺序 —— 同样两条命令打出两个不同的包。
    所以这里按版本优先级取，而不是按遍历顺序取。
    """
    s = src.replace("\\", "/").lower()
    if "/sherpa/v1.13.8/" in s:
        return 3
    if "/sherpa/win-x64-lib/" in s:
        return 2
    if "/vosk-win64" in s:
        return 1
    return 0


def collect_dlls(out_dir):
    """把 stt/ 下所有 Windows 运行库拷到发布目录（exe 同级）。

    同名冲突时取**优先级最高**的那份（见 dll_priority），并把冲突如实打出来 ——
    静默覆盖会让"同一份源码打出不同包"，那是最难查的一类问题。
    """
    best = {}   # 文件名 -> (优先级, 大小, 源路径)
    for root, _dirs, files in os.walk(STT):
        for f in files:
            if not f.lower().endswith(".dll"):
                continue
            src = os.path.join(root, f)
            try:
                size = os.path.getsize(src)
            except OSError:
                continue
            pri = dll_priority(src)
            key = f.lower()
            if key not in best or pri > best[key][0]:
                if key in best and best[key][1] != size:
                    print(f"  ! 同名不同版本：{f}")
                    print(f"      已有 {best[key][1] / 1048576:.1f}MB ← {best[key][2]}")
                    print(f"      改用 {size / 1048576:.1f}MB ← {src}")
                best[key] = (pri, size, src)
            elif best[key][1] != size:
                print(f"  · 跳过同名的另一版本：{src}（{size / 1048576:.1f}MB，优先级更低）")

    copied = []
    for key, (_pri, size, src) in best.items():
        dst = os.path.join(out_dir, os.path.basename(src))
        try:
            if not (os.path.isfile(dst) and os.path.getsize(dst) == size):
                shutil.copy2(src, dst)
                copied.append((os.path.basename(src), human(size)))
        except OSError as e:
            print(f"  ! 拷贝失败 {src} -> {e}")
    return copied


def copy_tree(src, dst):
    os.makedirs(dst, exist_ok=True)
    for root, _dirs, files in os.walk(src):
        rel = os.path.relpath(root, src)
        target_dir = dst if rel == "." else os.path.join(dst, rel)
        os.makedirs(target_dir, exist_ok=True)
        for f in files:
            shutil.copy2(os.path.join(root, f), os.path.join(target_dir, f))


def main():
    ap = argparse.ArgumentParser(description="收集语音模型与运行库到发布目录")
    ap.add_argument("--out", default=DEFAULT_OUT, help=f"发布目录（默认 {DEFAULT_OUT}）")
    ap.add_argument("--check", action="store_true", help="只检查，不复制")
    ap.add_argument(
        "--split", action="store_true",
        help="额外产出「主包(无模型) + models-vosk.zip + models-sensevoice.zip + 说明」",
    )
    args = ap.parse_args()

    print("=" * 64)
    print("AmengBoard 语音资产收集")
    print("=" * 64)
    print(f"源目录  stt/        : {STT}")
    print(f"目标    发布目录   : {args.out}")

    if not os.path.isdir(STT):
        print("\n[NG] 找不到 stt/ —— 模型不在这里就没得收集。")
        print("     模型不随 git 分发（体积 400MB+），需按 docs 里的说明另行下载到 stt/。")
        return 2

    models = find_models()
    if not models:
        print("\n[NG] 在 stt/ 里没认出任何模型。")
        print("     识别规则：Vosk = 含 am/ + conf/ 的目录；SenseVoice = 含 model.int8.onnx + tokens.txt 的目录。")
        print(f"     当前 stt/ 内容：{os.listdir(STT)}")
        return 2

    print(f"\n识别到的模型：{len(models)} 套")
    for kind, p in models.items():
        print(f"  · {kind:11s} {p}  ({human(dir_size(p))})")

    vosk_target = os.path.join(args.out, MODELS_SUBDIR, os.path.basename(models.get("vosk", "")) or VOSK_DEFAULT_NAME)
    sv_target = os.path.join(args.out, MODELS_SUBDIR, SENSEVOICE_SUBDIR)

    print("\n目标布局（程序就是这么找的）：")
    print(f"  Vosk        → {vosk_target}")
    print(f"  SenseVoice  → {sv_target}")
    print(f"  运行库      → {args.out}\\*.dll（exe 同级）")

    if args.check:
        print("\n--check 模式：只报告，不复制。")
    else:
        os.makedirs(args.out, exist_ok=True)
        if "vosk" in models:
            print(f"\n[1/2] 复制 Vosk 模型 …")
            copy_tree(models["vosk"], vosk_target)
            print(f"      完成：{human(dir_size(vosk_target))}")
        if "sensevoice" in models:
            print(f"[2/2] 复制 SenseVoice 模型 …")
            os.makedirs(sv_target, exist_ok=True)
            for f in ("model.int8.onnx", "tokens.txt", "model.onnx"):
                src = os.path.join(models["sensevoice"], f)
                if os.path.isfile(src):
                    shutil.copy2(src, os.path.join(sv_target, f))
            print(f"      完成：{human(dir_size(sv_target))}")
        dlls = collect_dlls(args.out)
        print(f"      运行库：{len(dlls)} 个已拷贝"
              + ("（其余已是同版本，跳过）" if not dlls else ""))
        for name, size in dlls[:12]:
            print(f"        · {name}  ({size})")
        if len(dlls) > 12:
            print(f"        … 另有 {len(dlls) - 12} 个")

    # 收尾校验：按程序自己的判据核对
    print("\n校验（与 speech.rs 的查找规则一致）：")
    ok = True
    v = looks_like_vosk_model(vosk_target)
    s = looks_like_sensevoice(sv_target)
    print(f"  {'OK' if v else 'NG'}  Vosk        {vosk_target}")
    print(f"  {'OK' if s else 'NG'}  SenseVoice  {sv_target}")
    if not v:
        print(f"      → 缺 am/ 或 conf/；拷 {models.get('vosk', '(未找到)')} 试试")
    if not s:
        print(f"      → 缺 model.int8.onnx 或 tokens.txt")
    key_dll = any(
        f.lower().startswith(("sherpa", "onnxruntime"))
        for f in os.listdir(args.out)
        if f.lower().endswith(".dll")
    ) if os.path.isdir(args.out) else False
    print(f"  {'OK' if key_dll else 'NG'}  运行库在 exe 同级（找 sherpa-/onnxruntime- 开头的 dll）")
    ok = ok and v and s and key_dll

    print("\n" + ("全部就绪，可以打包了。" if ok else "有缺项，见上面 NG 行。"))
    print("提示：日志里 [语音] Vosk 查找 / SenseVoice 查找 两行会打印程序实际用的路径，")
    print("      打包后先看那两行，比翻目录快得多。")

    if ok and args.split:
        print()
        make_split(args.out, models, vosk_target, sv_target)
    elif args.split:
        print("\n[跳过 --split] 上一步有 NG 项，先把缺项补齐再分包。")

    return 0 if ok else 1


# ───────────────────────────── 分包（--split） ─────────────────────────────

README = """AmengBoard {ver} —— 怎么装
==========================

【第 1 步】解压 AmengBoard-{ver}.zip 到任意目录（建议路径不含中文/空格）。
        直接运行 amengboard.exe 即可开始使用。

        ⚠️ 别只拷 exe 出来单文件用 —— 它需要同目录下的 8 个 .dll。
        ⚠️ 别把整个目录塞 U 盘里跑：需要在本地磁盘上运行。

【第 2 步（可选）】需要语音识别的话，再取一个模型包解压到本目录的 models\\ 下：

        models-vosk.zip        （65 MB）中文识别，课堂够用，推荐这个
        models-sensevoice.zip  （229 MB）中/英/日/韩/粤，混合语言更准

        解压后目录应该长这样：
            AmengBoard-{ver}\\models\\vosk-model-small-cn-0.22\\...
            AmengBoard-{ver}\\models\\sense-voice\\...

        两个都可以装，程序会优先用 SenseVoice。都不装也能正常用，
        只是语音转文字不可用。

【不需要装成程序】本包是绿色版：删掉整个目录就卸载干净了，不写注册表。
"""


def make_split(out_root, models, vosk_target, sv_target):
    """产出「主包 + 两个模型分包 + 说明」三卷。

    🔴 为什么要分包（2026-10-11 定）：模型 294 MB 占整个包 **77%**，
    而对「只要能批注」的用户来说 SenseVoice 那 229 MB 完全用不上。
    主包 88 MB（压缩后约 40 MB）对网盘/微信 transmission 都友好得多。

    分包后主包**不含 models/** —— 程序对此有天然支持：启动时按
    「设置项 → exe 同级 models\\ → %ProgramData%\\AmengBoard\\」依次找，
    都找不到就退化成"语音不可用、其余全正常"，**不崩、不弹错窗**。
    """
    import zipfile

    ver = read_version()
    main_dir = os.path.join(out_root, f"AmengBoard-{ver}")
    print("=" * 64)
    print(f"分包模式：主包 + 两个模型包 → {out_root}")
    print("=" * 64)

    # ── 1. 主包：拷运行库（模型稍后从主包里挪走）──
    os.makedirs(main_dir, exist_ok=True)
    dlls = collect_dlls(main_dir)
    print(f"[1/4] 主包运行库：{len(dlls)} 个")

    exe_src = find_exe()
    if exe_src and os.path.isfile(exe_src):
        shutil.copy2(exe_src, os.path.join(main_dir, "amengboard.exe"))
        print(f"      exe：{human(os.path.getsize(exe_src))}  ← {exe_src}")
    else:
        print("      [跳过] 没找到 amengboard.exe —— 先 cargo build --release")
        print(f"             查找位置：{find_exe.__doc__}")

    # 降噪模型：可选且实测无增益（见 docs/打包指南.md §4.3），故默认**不带**
    print("      降噪模型：默认不带（实测常规信噪比下无增益，只白付延迟）")

    # ── 2. 把模型压成两个独立 zip，再从主包里删掉 ──
    made = []
    for label, src, zname in (
        ("vosk", vosk_target, "models-vosk.zip"),
        ("sensevoice", sv_target, "models-sensevoice.zip"),
    ):
        if not os.path.isdir(src):
            print(f"[2/4] {label:11s} [跳过] 源目录不存在：{src}")
            continue
        zpath = os.path.join(out_root, zname)
        if os.path.exists(zpath):
            os.remove(zpath)
        print(f"[2/4] 压缩 {label:11s} → {zname} ({human(dir_size(src))})")
        with zipfile.ZipFile(zpath, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
            for root, _dirs, files in os.walk(src):
                for f in files:
                    full = os.path.join(root, f)
                    # 归档里统一挂在 models/ 下 ⇒ 用户直接解压到程序目录即可
                    rel = os.path.join(
                        MODELS_SUBDIR, os.path.basename(src),
                        os.path.relpath(full, src),
                    )
                    zf.write(full, rel)
        made.append((zname, human(os.path.getsize(zpath))))

    models_dir = os.path.join(main_dir, MODELS_SUBDIR)
    if os.path.isdir(models_dir):
        shutil.rmtree(models_dir)
        print("[3/4] 主包里的 models/ 已移除（模型在独立 zip 里）")

    # ── 3. 说明文件 ──
    with open(os.path.join(out_root, "PACK-README.txt"), "w", encoding="utf-8") as f:
        f.write(README.format(ver=ver))
    print("[4/4] 已生成 PACK-README.txt")

    print("\n产出：")
    total = 0
    for name in [f"AmengBoard-{ver}"] + [n for n, _ in made] + ["PACK-README.txt"]:
        p = os.path.join(out_root, name)
        if os.path.isdir(p):
            sz, total = dir_size(p), total + dir_size(p)
            print(f"  · {name:<28} {human(sz):>10}  （目录）")
        elif os.path.isfile(p):
            sz, total = os.path.getsize(p), total + os.path.getsize(p)
            print(f"  · {name:<28} {human(sz):>10}")
    print(f"  合计：{human(total)}")

    # 主包自检：必须真的没有 models/，但要有 dll
    print("\n主包自检：")
    has_models = os.path.isdir(models_dir)
    print(f"  {'NG' if has_models else 'OK'}  主包不含 models/（应为 OK）")
    ndll = len([f for f in os.listdir(main_dir) if f.lower().endswith(".dll")])
    print(f"  {'OK' if ndll >= 8 else 'NG'}  运行库 {ndll} 个（应为 8）")
    print(f"\n下一步：把 {out_root}\\AmengBoard-{ver} 与两个 models-*.zip 一起压缩分发。")


def find_exe():
    """定位构建好的 amengboard.exe。

    🔴 这里必须**逐级上溯**找 `target/release/`：STT 常被指到
    `…/amengboard/stt/`，而 exe 在 `…/amengboard/src-tauri/target/release/` ——
    早先写死 `os.path.dirname(STT)/target/release` 会算成
    `…/amengboard/target/release`（少一级 src-tauri），静默跳过后主包里就没有 exe。
    踩过一次：日志只说"没找到"，看不出是哪一级算错了。
    """
    d = os.path.abspath(STT)
    for _ in range(5):
        d = os.path.dirname(d)
        cand = os.path.join(d, "target", "release", "amengboard.exe")
        if os.path.isfile(cand):
            return cand
    return os.path.join(os.path.dirname(os.path.abspath(STT)),
                       "src-tauri", "target", "release", "amengboard.exe")


def read_version():
    for base in (os.path.dirname(STT),):
        pj = os.path.join(base, "package.json")
        if os.path.isfile(pj):
            try:
                with open(pj, encoding="utf-8") as f:
                    return json.load(f).get("version", "1.0.0")
            except Exception:
                pass
    return "1.0.0"


if __name__ == "__main__":
    sys.exit(main())