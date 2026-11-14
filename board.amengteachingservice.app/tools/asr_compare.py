"""
Vosk ↔ SenseVoice 中文识别对打（同一段音频，同一套标准答案）。

存在的意义：换引擎是个大决定（SenseVoice 模型 240MB、常驻内存约 690MB），
不能靠"宣传说更准"就换。这个脚本用**真实音频 + 已知标准答案**给出可比数字：
识别文本、字错率、以及各自的耗时构成（加载 / 推理分开量）。

用法：
    python tools/asr_compare.py                       # 用默认那几段测试音频
    python tools/asr_compare.py 音频1.wav 音频2.wav    # 指定音频

注意：SenseVoice 侧走 sherpa-onnx 的现成命令行工具（不集成、纯外部调用），
Vosk 侧走 ctypes 直接调 DLL。两边都不需要联网。
"""
import ctypes
import json
import os
import re
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
VOSK_LIB = os.path.join(ROOT, "stt", "vosk-win64-0.3.45")
VOSK_MODEL = os.path.join(ROOT, "stt", "model", "vosk-model-small-cn-0.22")

# Vosk 读不了含中文的路径（Kaldi 用 ANSI 文件 API 打开模型文件），
# 而本工程路径就是中文的。所以对打时必须把模型摆到纯 ASCII 位置再测——
# 否则 Vosk 侧会全空，得出的"SenseVoice 完胜"是假结论。
# 优先用环境变量指定的 ASCII 副本；没设就退回仓库内路径（会失败并明确报错）。
VOSK_ASCII = os.environ.get("VOSK_ASCII_MODEL", "")


def _ascii(p: str) -> bool:
    return all(ord(c) < 128 for c in p)


def vosk_model_path() -> str:
    if VOSK_ASCII and os.path.isdir(VOSK_ASCII):
        return VOSK_ASCII
    if _ascii(VOSK_MODEL):
        return VOSK_MODEL
    raise RuntimeError(
        "Vosk 模型路径含非 ASCII 字符，Kaldi 无法读取。\n"
        "请先把模型拷到纯英文路径，再用环境变量指定，例如：\n"
        "  set VOSK_ASCII_MODEL=C:\\Temp\\vosk-model-small-cn-0.22\n"
        f"当前路径：{VOSK_MODEL}"
    )
SV_BIN = os.path.join(
    ROOT, "stt", "sherpa", "sherpa-onnx-v1.12.19-win-x64-shared-no-tts", "bin",
    "sherpa-onnx-offline.exe",
)
SV_MODEL = os.path.join(
    ROOT, "stt", "sherpa", "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17"
)

# 标准答案表：文件名片段 → 真实文本。
# 用 TTS 合成的样本知道原文；官方样本从已知输出反推（见注释）。
TRUTH = {
    "tts-test": "请把这段文字翻译成英文",
    "tts-long": "根据这页内容出三道练习题",
    "tts-question": "帮我讲解一下这道数学题是怎么解的",
    "sense-zh": "开放时间早上9点至下午5点",
    "itn-zh-number": "",  # 官方数字测试样本，无逐字标准答案
}


def truth_for(path: str) -> str:
    base = os.path.splitext(os.path.basename(path))[0]
    base = base.replace(".wav", "")
    for k, v in TRUTH.items():
        if k in base:
            return v
    return ""


def normalize(s: str) -> str:
    """比对前统一：去空白、去标点、全角转半角、去掉阿拉伯数字与汉字的差异干扰。

    只保留中日韩汉字与英数，这样"9点"和"九点"、"。"的有无都不会造成假错。
    """
    s = s.strip()
    s = s.replace("，", ",").replace("。", ".").replace("？", "?").replace("！", "!")
    # 中文数字转阿拉伯，便于与 ITN 输出对齐（只处理 0-10 这几个常见字）
    for zh, ar in zip("零一二三四五六七八九十", "012345678910"):
        s = s.replace(zh, ar)
    return "".join(ch for ch in s if ch.isalnum())


def cer(ref: str, hyp: str) -> float:
    """字错率（Levenshtein / 参考长度），按归一化后的字符算。"""
    r, h = normalize(ref), normalize(hyp)
    if not r:
        return float("nan")
    prev = list(range(len(h) + 1))
    for i, rc in enumerate(r, 1):
        cur = [i]
        for j, hc in enumerate(h, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (rc != hc)))
        prev = cur
    return prev[-1] / len(r)


def read_wav16k_mono(path: str):
    """读 16k 单声道 16bit WAV，返回 (采样率, bytes)。非 16k 会明确报错，
    因为 Vosk 对采样率敏感，静默喂错数据会得到假结论。"""
    import wave

    with wave.open(path, "rb") as w:
        ch, sw, sr, n = w.getnchannels(), w.getsampwidth(), w.getframerate(), w.getnframes()
        data = w.readframes(n)
    return ch, sw, sr, data


# ─────────────────────── Vosk ───────────────────────

class Vosk:
    def __init__(self):
        if hasattr(os, "add_dll_directory"):
            os.add_dll_directory(VOSK_LIB)
        v = ctypes.CDLL(os.path.join(VOSK_LIB, "libvosk.dll"))
        v.vosk_set_log_level(-1)
        v.vosk_model_new.argtypes = [ctypes.c_char_p]
        v.vosk_model_new.restype = ctypes.c_void_p
        v.vosk_model_free.argtypes = [ctypes.c_void_p]
        v.vosk_recognizer_new.argtypes = [ctypes.c_void_p, ctypes.c_float]
        v.vosk_recognizer_new.restype = ctypes.c_void_p
        v.vosk_recognizer_free.argtypes = [ctypes.c_void_p]
        v.vosk_recognizer_accept_waveform.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]
        v.vosk_recognizer_accept_waveform.restype = ctypes.c_int
        v.vosk_recognizer_final_result.argtypes = [ctypes.c_void_p]
        v.vosk_recognizer_final_result.restype = ctypes.c_char_p
        self.v = v
        self.model = None

    def load(self) -> float:
        """加载模型，返回耗时（秒）。模型路径必须是纯 ASCII（Vosk 的已知限制）。"""
        path = vosk_model_path()
        t = time.perf_counter()
        self.model = self.v.vosk_model_new(path.encode("utf-8"))
        dt = time.perf_counter() - t
        if not self.model:
            raise RuntimeError(f"Vosk 模型加载失败：{path}")
        return dt

    def recognize(self, pcm: bytes) -> tuple[str, float]:
        t = time.perf_counter()
        rec = self.v.vosk_recognizer_new(self.model, ctypes.c_float(16000.0))
        # 按 4000 采样点一批喂，模拟流式喂数据
        step = 4000 * 2
        for off in range(0, len(pcm), step):
            chunk = pcm[off:off + step]
            self.v.vosk_recognizer_accept_waveform(rec, chunk, len(chunk))
        raw = self.v.vosk_recognizer_final_result(rec)
        dt = time.perf_counter() - t
        self.v.vosk_recognizer_free(rec)
        return json.loads(raw.decode("utf-8")).get("text", ""), dt


# ─────────────────────── SenseVoice ───────────────────────

_sv_loaded = {"done": False, "load": 0.0}


def sv_recognize(path: str, threads: int = 4, itn: bool = True):
    """调 sherpa-onnx 现成 exe。返回 (文本, 加载秒, 推理秒)。

    首次调用会额外付出一次加载；脚本先做一次预热把加载成本单独量出来，
    之后每个样本只计推理成本——这样两个引擎的对比才是公平的。
    """
    args = [
        SV_BIN,
        f"--tokens={os.path.join(SV_MODEL, 'tokens.txt')}",
        f"--sense-voice-model={os.path.join(SV_MODEL, 'model.int8.onnx')}",
        f"--sense-voice-language=zh",
        f"--sense-voice-use-itn={'true' if itn else 'false'}",
        f"--num-threads={threads}",
        path,
    ]
    t = time.perf_counter()
    p = subprocess.run(args, capture_output=True, text=True, encoding="utf-8", errors="replace")
    dt = time.perf_counter() - t
    out = (p.stdout or "") + (p.stderr or "")
    m = re.search(r'"text":\s*"([^"]*)"', out)
    load = float(m2.group(1)) if (m2 := re.search(r"recognizer created in ([\d.]+) s", out)) else 0.0
    el = float(m3.group(1)) if (m3 := re.search(r"Elapsed seconds: ([\d.]+) s", out)) else dt
    return (m.group(1) if m else ""), load, el


def main():
    wavs = sys.argv[1:] or [
        os.path.join(ROOT, "stt", "samples", "tts-test.wav"),
        os.path.join(ROOT, "stt", "samples", "tts-long.wav"),
        os.path.join(ROOT, "stt", "samples", "tts-question.wav"),
        os.path.join(ROOT, "stt", "samples", "sense-zh.wav"),
        os.path.join(ROOT, "stt", "samples", "itn-zh-number.wav.wav"),
    ]
    wavs = [w for w in wavs if os.path.isfile(w)]
    if not wavs:
        print("没有可用的测试音频")
        return 1

    print("=" * 74)
    print("Vosk(small-cn) ↔ SenseVoice(int8) 中文识别对打")
    print("=" * 74)

    # 两个引擎各预热一次，把"加载"从"推理"里剥出来
    print("\n[预热] 加载各自模型，单独计时…")
    vk = Vosk()
    try:
        vk_load = vk.load()
        print(f"  Vosk       模型加载 {vk_load:.3f} s")
    except Exception as e:
        print(f"  Vosk 不可用：{e}")
        vk = None
    _, sv_load, _ = sv_recognize(wavs[0])
    print(f"  SenseVoice 模型加载 {sv_load:.3f} s")

    rows = []
    for w in wavs:
        ch, sw, sr, pcm = read_wav16k_mono(w)
        name = os.path.basename(w)
        dur = len(pcm) / 2 / sr
        if (ch, sw, sr) != (1, 2, 16000):
            print(f"\n⚠ {name} 不是 16k/单声道/16bit（实际 {sr}Hz/{ch}ch/{sw*8}bit），跳过")
            continue
        ref = truth_for(w)

        v_txt, v_dt, s_txt, s_dt = "", float("nan"), "", float("nan")
        if vk:
            v_txt, v_dt = vk.recognize(pcm)
        s_txt, _, s_dt = sv_recognize(w)
        rows.append((name, dur, ref, v_txt, v_dt, s_txt, s_dt))

    print("\n" + "=" * 74)
    print("结果")
    print("=" * 74)
    for name, dur, ref, v_txt, v_dt, s_txt, s_dt in rows:
        print(f"\n── {name}  ({dur:.2f}s 音频)")
        if ref:
            print(f"   标准答案     : {ref}")
        print(f"   Vosk        : {v_txt!r}")
        print(f"                 CER={cer(ref, v_txt):.3f}  推理 {v_dt:.3f}s" if ref
              else f"                 推理 {v_dt:.3f}s")
        print(f"   SenseVoice  : {s_txt!r}")
        print(f"                 CER={cer(ref, s_txt):.3f}  推理 {s_dt:.3f}s" if ref
              else f"                 推理 {s_dt:.3f}s")
        if ref:
            cv, cs = cer(ref, v_txt), cer(ref, s_txt)
            if cs < cv:
                print(f"   → SenseVoice 更准（CER 低 {cv - cs:.3f}）")
            elif cv < cs:
                print(f"   → Vosk 更准（CER 低 {cs - cv:.3f}）")
            else:
                print("   → 打平")

    print("\n" + "=" * 74)
    print("耗时构成汇总")
    print("=" * 74)
    if vk:
        print(f"  Vosk        : 加载 {vk_load:.3f}s  +  每次推理 ~{rows[0][4]:.3f}s")
    else:
        print("  Vosk        : 不可用（见上方原因）")
    print(f"  SenseVoice  : 加载 {sv_load:.3f}s  +  每次推理 ~{rows[0][6]:.3f}s")
    print("\n结论看的是「加载 + 推理」的总和，不是单看推理——")
    print("短句场景下 SenseVoice 的加载会被每次说话重复支付，除非预热。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
