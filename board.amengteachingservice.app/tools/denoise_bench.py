"""
降噪效果实测：同一段带噪音频，「降噪前识别」vs「降噪后识别」的字错率对比。

存在的意义：「降噪重要」是直觉，但值不值得接、接在哪一步、能提升多少，
必须用数字说话。本脚本用**可控 SNR 的合成噪声**（标准答案已知）扫出降噪的收益曲线。

流程：
    干净音频 --叠加粉红噪声(指定SNR)--> 带噪音频
       ├─ 直接喂 SenseVoice          → CER_before
       └─ GTCRN 降噪后喂 SenseVoice  → CER_after

用法：
    python tools/denoise_bench.py            # 默认 10/5/0 dB 三档
    python tools/denoise_bench.py 15 10 5 0  # 自定义 SNR 档位
"""
import math
import os
import random
import re
import struct
import subprocess
import sys
import wave

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SHERPA = os.path.join(ROOT, "stt", "sherpa")
BIN = os.path.join(SHERPA, "sherpa-onnx-v1.12.19-win-x64-shared-no-tts", "bin")
SV_MODEL = os.path.join(SHERPA, "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17")
GTCRN = os.path.join(SHERPA, "gtcrn_simple.onnx")
SAMPLES = os.path.join(ROOT, "stt", "samples")
WORK = os.path.join(SAMPLES, "_denoise_bench")

# 干净源音频 + 其标准答案。
# 选材要求：干净状态下 SenseVoice 要**完全识别正确**（否则无法区分"噪声导致的错"
# 和"模型本身的错"）。下面几条都是 TTS 合成、逐字可控的。
SOURCES = [
    ("itn-zh-number.wav.wav", "中文数字转阿拉伯数字的测试365天"),
    ("tts-long.wav", "根据这页内容出三道练习题"),
    ("tts-question.wav", "帮我讲解一下这道数学题是怎么解的"),
]


def babble(n: int, seed: int = 7) -> list[float]:
    """生成"人声嘈杂"型噪声：多个随机基频的类语音调制信号叠加。

    为什么必须单独测这个：稳态噪声（空调/风扇）和非稳态人声干扰
    在降噪上是两类完全不同的难题。神经网络降噪对前者效果好，
    对后者（尤其是"人声 vs 人声"）常常力不从心——
    而教室里的主要干扰恰恰是**旁边有人说话**，不是风扇。
    """
    random.seed(seed)
    # 6 条"声线"，每条用随机基频 + 谐波 + 音节包络调制
    voices = []
    for v in range(6):
        f0 = random.uniform(85, 255)          # 基频：男声~女声
        rate = random.uniform(2.5, 5.0)        # 音节速率
        phase = random.uniform(0, 6.28)
        voices.append((f0, rate, phase, random.uniform(0.5, 1.0)))

    sr = 16000
    out = []
    for i in range(n):
        t = i / sr
        s = 0.0
        for f0, rate, phase, amp in voices:
            # 音节包络（模拟说话时断时续）
            env = 0.5 + 0.5 * math.sin(2 * math.pi * rate * t + phase)
            env = env ** 2
            # 基频 + 2 个谐波
            s += amp * env * (math.sin(2 * math.pi * f0 * t)
                              + 0.6 * math.sin(2 * math.pi * 2 * f0 * t)
                              + 0.3 * math.sin(2 * math.pi * 3 * f0 * t))
        out.append(s / len(voices))
    return out


def add_noise(src: str, dst: str, snr_db: float, seed: int = 42, kind: str = "pink") -> None:
    """叠加噪声到指定 SNR。

    `kind`：`pink` = 粉红+白（空调/风扇）；`babble` = 人声嘈杂（旁边有人说话）。

    用粉红噪声是因为教室里的主要干扰（空调、风扇、投影仪）都是低频为主的，
    纯白噪声会低估降噪的难度、也高估它的收益。

    ⚠️ 功率归一化必须**直接量噪声本身**再缩放：
    早期版本写成 `s + (x - s) * scale`，而 `x` 已经是"信号+噪声"，
    等于把信号也一起缩放了，结果 0 dB 档实际只加了 0.04 dB 噪声——
    会得出"SenseVoice 在 0dB 也零错"这种**完全错误**的结论。
    """
    with wave.open(src, "rb") as w:
        sr, n, ch = w.getframerate(), w.getnframes(), w.getnchannels()
        assert (sr, ch) == (16000, 1), f"需要 16k 单声道，实际 {sr}Hz/{ch}ch"
        samples = list(struct.unpack(f"<{n}h", w.readframes(n)))

    # 1) 先只生成噪声，不碰信号
    if kind == "babble":
        noise = babble(len(samples), seed)
    else:
        random.seed(seed)
        noise, pink = [], 0.0
        alpha = 0.97
        for _ in samples:
            pink = alpha * pink + (1 - alpha) * random.gauss(0, 1)
            noise.append(pink)

    # 2) 直接量噪声功率与信号功率，按目标 SNR 求缩放系数
    p_sig = sum(s * s for s in samples) / len(samples)
    p_noise_raw = sum(x * x for x in noise) / len(noise)
    if p_noise_raw <= 0:
        raise RuntimeError("噪声生成异常（功率为 0）")
    target_p_noise = p_sig / (10 ** (snr_db / 10))
    scale = math.sqrt(target_p_noise / p_noise_raw)

    # 3) 叠到信号上（只缩放噪声）
    out = [max(-32768, min(32767, int(s + x * scale)))
           for s, x in zip(samples, noise)]

    with wave.open(dst, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr)
        w.writeframes(struct.pack(f"<{len(out)}h", *out))

    # 4) 回读校验：实际 SNR 必须接近目标，否则宁可报错也不要给出假结论
    with wave.open(dst, "rb") as w:
        got = list(struct.unpack(f"<{n}h", w.readframes(n)))
    p_out = sum(x * x for x in got) / len(got)
    actual = 10 * math.log10(p_sig / max(p_out - p_sig, 1e-9))
    if abs(actual - snr_db) > 1.5:
        raise RuntimeError(f"实际 SNR {actual:.1f}dB 偏离目标 {snr_db}dB 过多，拒绝使用")


def denoise(src: str, dst: str) -> float:
    """跑 GTCRN 降噪，返回耗时（秒）。"""
    import time
    t = time.perf_counter()
    p = subprocess.run(
        [os.path.join(BIN, "sherpa-onnx-offline-denoiser.exe"),
         f"--speech-denoiser-gtcrn-model={GTCRN}",
         f"--input-wav={src}", f"--output-wav={dst}", "--num-threads=1"],
        capture_output=True, text=True, encoding="utf-8", errors="replace")
    dt = time.perf_counter() - t
    if not os.path.isfile(dst):
        raise RuntimeError(f"降噪失败：{(p.stdout or '') + (p.stderr or '')}"[:300])
    return dt


def recognize(wav: str) -> tuple[str, float]:
    """用 SenseVoice 识别，返回 (文本, 耗时)。"""
    import time
    t = time.perf_counter()
    p = subprocess.run(
        [os.path.join(BIN, "sherpa-onnx-offline.exe"),
         f"--tokens={os.path.join(SV_MODEL, 'tokens.txt')}",
         f"--sense-voice-model={os.path.join(SV_MODEL, 'model.int8.onnx')}",
         "--sense-voice-language=zh", "--sense-voice-use-itn=true",
         "--num-threads=4", wav],
        capture_output=True, text=True, encoding="utf-8", errors="replace")
    dt = time.perf_counter() - t
    m = re.search(r'"text":\s*"([^"]*)"', (p.stdout or "") + (p.stderr or ""))
    return (m.group(1) if m else ""), dt


def norm(s: str) -> str:
    s = s.strip()
    for zh, ar in zip("零一二三四五六七八九十", "012345678910"):
        s = s.replace(zh, ar)
    return "".join(c for c in s if c.isalnum())


def cer(ref: str, hyp: str) -> float:
    r, h = norm(ref), norm(hyp)
    if not r:
        return float("nan")
    prev = list(range(len(h) + 1))
    for i, rc in enumerate(r, 1):
        cur = [i]
        for j, hc in enumerate(h, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (rc != hc)))
        prev = cur
    return prev[-1] / len(r)


def main() -> int:
    snrs = [10.0, 5.0, 0.0]
    kinds = ["pink", "babble"]
    # 允许用 --pink / --babble 只跑一类
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    if args:
        snrs = [float(x) for x in args]
    if "--pink" in sys.argv:
        kinds = ["pink"]
    elif "--babble" in sys.argv:
        kinds = ["babble"]
    os.makedirs(WORK, exist_ok=True)

    if not os.path.isfile(GTCRN):
        print(f"缺少 GTCRN 模型：{GTCRN}")
        return 1

    print("=" * 96)
    print("降噪效果实测（GTCRN，523 KB）")
    print("=" * 96)

    kind_label = {"pink": "粉红噪声（空调/风扇，稳态）", "babble": "人声嘈杂（旁边有人说话，非稳态）"}

    for src_name, ref in SOURCES:
        src = os.path.join(SAMPLES, src_name)
        if not os.path.isfile(src):
            print(f"跳过（缺文件）：{src_name}")
            continue
        print(f"\n源音频：{src_name}")
        print(f"标准答案：{ref}")

        clean_txt, _ = recognize(src)
        c_clean = cer(ref, clean_txt)
        print(f"干净基准：{clean_txt}   CER={c_clean:.3f}")
        if c_clean > 0.001:
            print("  ⚠ 干净状态下就不完全正确，本段不适合做降噪对比，跳过")
            continue

        for kind in kinds:
            print(f"\n  噪声类型：{kind_label[kind]}")
            print(f"  {'SNR':>6} | {'降噪前':<26} {'CER':>6} | {'降噪后':<26} {'CER':>6} | {'耗时':>7}")
            print("  " + "-" * 92)
            for snr in snrs:
                noisy = os.path.join(WORK, f"{kind}{int(snr)}.wav")
                enh = os.path.join(WORK, f"{kind}{int(snr)}e.wav")
                add_noise(src, noisy, snr, kind=kind)
                d_dt = denoise(noisy, enh)

                before, _ = recognize(noisy)
                after, _ = recognize(enh)
                c_b, c_a = cer(ref, before), cer(ref, after)

                if c_a < c_b - 1e-9:
                    flag = " ✅"
                elif c_a > c_b + 1e-9:
                    flag = " ❌变差"
                else:
                    flag = ""

                print(f"  {snr:>5.0f}dB | {before[:24]:<26} {c_b:>6.3f} | "
                      f"{after[:24]:<26} {c_a:>6.3f} | {d_dt:>6.2f}s{flag}")

    print("\n" + "=" * 96)
    print("说明：CER 按归一化字符算（去标点、中文数字转阿拉伯），越低越好。")
    print("GTCRN 模型仅 523 KB，降噪是**逐句**成本（与音频长度线性相关）。")
    print("噪声用合成方式生成，SNR 已回读校验；但合成噪声**不等于**真实教室录音，")
    print("结论只能作为方向判断，正式评估需真人课堂语音。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
