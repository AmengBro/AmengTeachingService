"""
Vosk 资产加载自检（不依赖 vosk pip 包，直接 ctypes 调 DLL）。

存在的意义：在动 Rust 代码之前，先把「DLL 能不能加载 / 模型能不能建起来 /
识别器能不能吃音频」这三件事验证掉。这三件事任一失败，后面的 Rust 集成都无从谈起，
而它们的失败信息（缺哪个 DLL、模型哪个文件不合规）在这个脚本里最直观。

用法：python tools/vosk_selftest.py [模型目录]
退出码 0 = 全通。

不传参数时用仓库内 stt/model 下的默认模型。传参主要用于排查：
把模型拷到一个**纯 ASCII 路径**再跑一次，即可判断失败是"模型坏了"
还是"路径里的中文把 Kaldi 的文件层搞挂了"（2026-09-25 真踩过这个坑）。
"""
import ctypes
import io
import json
import math
import os
import struct
import sys
import wave

# ── 资产路径：以本脚本所在位置为锚，不依赖当前工作目录 ──
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LIB_DIR = os.path.join(ROOT, "stt", "vosk-win64-0.3.45")
MODEL_DIR = os.path.abspath(sys.argv[1]) if len(sys.argv) > 1 else os.path.join(
    ROOT, "stt", "model", "vosk-model-small-cn-0.22"
)


def fail(msg: str) -> None:
    print(f"  [失败] {msg}")
    sys.exit(1)


def ok(msg: str) -> None:
    print(f"  [通过] {msg}")


def rel(p: str) -> str:
    """相对路径，跨盘符时退回绝对路径。

    排查时会把模型拷到 C: 盘跑对照，而仓库在 I: 盘，
    os 的 relpath 跨 mount 会直接抛 ValueError，不能裸用。
    """
    try:
        return os.path.relpath(p, ROOT)
    except ValueError:
        return p


print("=== 1. 资产存在性 ===")
for p in (LIB_DIR, MODEL_DIR):
    if not os.path.isdir(p):
        fail(f"目录不存在：{p}")
    ok(f"目录存在 {rel(p)}")

# 模型的关键文件必须齐全。Vosk 的模型是 Kaldi 目录结构，
# 缺 am/final.mdl 或 graph 里的解码图都建不起来，但报错信息很含糊，
# 所以在这里逐个点名检查，把问题定位到具体文件。
# 注：小模型（-small-）用 Gr.fst + HCLr.fst 的**拆分解码图**，**没有** words.txt，
# 大模型才有。所以这里只查 acoustics / 配置 / 解码图三类里最关键的几个，
# 完整校验交给下面的 vosk_model_new —— 它才是权威裁判，不靠人猜文件清单。
model_required = [
    "am/final.mdl",
    "conf/mfcc.conf",
    "conf/model.conf",
    "graph/HCLr.fst",
    "graph/Gr.fst",
    "ivector/final.ie",
]
missing = [f for f in model_required if not os.path.isfile(os.path.join(MODEL_DIR, f))]
if missing:
    fail(f"模型缺少关键文件：{missing}")
ok(f"模型 {len(model_required)} 个关键文件齐全")

print("\n=== 2. 加载 libvosk.dll ===")
# 用 LoadLibraryExW + LOAD_WITH_ALTERED_SEARCH_PATH 的效果等价物：
# os.add_dll_directory 让 libvosk.dll 的兄弟 DLL（libgcc_s_seh-1 等）也能被找到。
# 这正是 Rust 侧要用 LoadLibraryExW 的理由 —— 直接把 DLL 目录加进搜索路径。
if hasattr(os, "add_dll_directory"):
    os.add_dll_directory(LIB_DIR)
try:
    vosk = ctypes.CDLL(os.path.join(LIB_DIR, "libvosk.dll"))
except OSError as e:
    fail(f"加载 libvosk.dll 失败：{e}")
ok("libvosk.dll 加载成功（含 libgcc_s_seh-1 / libstdc++-6 / libwinpthread-1 依赖解析）")

# 逐个签名声明。全部用 c_void_p 承接不透明句柄，避免结构体定义。
vosk.vosk_set_log_level.argtypes = [ctypes.c_int]
vosk.vosk_model_new.argtypes = [ctypes.c_char_p]
vosk.vosk_model_new.restype = ctypes.c_void_p
vosk.vosk_model_free.argtypes = [ctypes.c_void_p]
vosk.vosk_recognizer_new.argtypes = [ctypes.c_void_p, ctypes.c_float]
vosk.vosk_recognizer_new.restype = ctypes.c_void_p
vosk.vosk_recognizer_free.argtypes = [ctypes.c_void_p]
vosk.vosk_recognizer_accept_waveform.argtypes = [
    ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int
]
vosk.vosk_recognizer_accept_waveform.restype = ctypes.c_int
vosk.vosk_recognizer_result.argtypes = [ctypes.c_void_p]
vosk.vosk_recognizer_result.restype = ctypes.c_char_p
vosk.vosk_recognizer_final_result.argtypes = [ctypes.c_void_p]
vosk.vosk_recognizer_final_result.restype = ctypes.c_char_p

vosk.vosk_set_log_level(-1)  # 静音 Kaldi 的 INFO 刷屏

print("\n=== 3. 加载模型 ===")
model = vosk.vosk_model_new(MODEL_DIR.encode("utf-8"))
if not model:
    # 模型建不起来最常见的两种原因：路径含中文（本项目路径就是中文！）
    # 或模型文件与 libvosk 版本不匹配。
    fail(
        "vosk_model_new 返回 NULL。可能原因：\n"
        f"    · 路径含非 ASCII 字符：{MODEL_DIR}\n"
        "    · 模型与 libvosk 版本不匹配"
    )
ok("模型加载成功（约 300MB 内存已占用）")

print("\n=== 4. 创建识别器 ===")
rec = vosk.vosk_recognizer_new(model, ctypes.c_float(16000.0))
if not rec:
    fail("vosk_recognizer_new 返回 NULL")
ok("识别器创建成功（16000 Hz）")

print("\n=== 5. 喂音频并取结果 ===")
# 这里用一段纯正弦波，**故意不是人声**。目的不是测精度，
# 而是验证完整的「喂 PCM → Kaldi 解码 → 取 JSON」链路不崩、能返回。
# 返回空文本是正确结果，返回非空说明模型在硬凑，反而不正常。
SR = 16000
DUR = 1.0
frames = bytearray()
for i in range(int(SR * DUR)):
    frames += struct.pack("<h", int(3000 * math.sin(2 * math.pi * 440 * i / SR)))

# 按 4000 采样点一批喂进去，模拟真实的流式喂数据
CHUNK = 4000
consumed = 0
for off in range(0, len(frames) // 2, CHUNK):
    chunk = bytes(frames[off * 2:(off + CHUNK) * 2])
    ret = vosk.vosk_recognizer_accept_waveform(rec, chunk, len(chunk))
    if ret < 0:
        fail(f"accept_waveform 返回 {ret}（负数 = Kaldi 解码出错）")
    consumed += 1
ok(f"流式喂入 {consumed} 批，解码链路无错误")

res_raw = vosk.vosk_recognizer_final_result(rec)
res = json.loads(res_raw.decode("utf-8"))
if "text" not in res:
    fail(f"结果 JSON 里没有 text 字段：{res_raw[:200]}")
ok(f"final_result 可解析：text={res['text']!r}（纯音调识别为空属正常）")

# 再验证 partial_result 接口存在（前端实时预览要用）
vosk.vosk_recognizer_partial_result.argtypes = [ctypes.c_void_p]
vosk.vosk_recognizer_partial_result.restype = ctypes.c_char_p
partial = vosk.vosk_recognizer_partial_result(rec)
json.loads(partial.decode("utf-8"))
ok("partial_result 接口可用（实时预览用）")

print("\n=== 6. 16k 单声道 16bit WAV 写读回环（验证音频承载格式）===")
# 完全不落盘：用 BytesIO 做内存里的写-读回环。
# 为什么不写临时文件 —— 沙箱会拦系统临时目录的写入，而且这个音频只是自检产物，
# 留在工程里是垃圾、写到外面又可能被拒。内存回环两头都不得罪。
buf = io.BytesIO()
with wave.open(buf, "wb") as w:
    w.setnchannels(1)
    w.setsampwidth(2)
    w.setframerate(SR)
    w.writeframes(bytes(frames))
buf.seek(0)
with wave.open(buf, "rb") as r:
    got = (r.getnchannels(), r.getsampwidth(), r.getframerate())
    n = r.getnframes()
    r.readframes(n)
if got != (1, 2, SR):
    fail(f"WAV 参数读回不一致：{got}，期望 (1, 2, {SR})")
ok(f"16k/单声道/16bit WAV 写读回环正常（{n} 帧，纯内存，无落盘）")

vosk.vosk_recognizer_free(rec)
vosk.vosk_model_free(model)

print("\n全部通过。libvosk 与中文模型在本机可用。")
