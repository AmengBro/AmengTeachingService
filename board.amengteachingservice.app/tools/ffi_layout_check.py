"""
比对 sherpa-onnx 头文件（C）与 Rust 手写绑定的**结构体字段布局**。

存在的意义：手写 FFI 绑定最容易出的错就是"照新版本写、配旧版本 DLL"——
结构体大小对不上，字段偏移全错，运行期表现为**访问违例崩溃**，
而且崩溃点离真正的错误很远（崩在 C 函数内部），极难定位。
这个脚本把两份定义机械对齐，一眼看出哪里不一致。

用法：
    python tools/ffi_layout_check.py                      # 比对默认头文件（1.13.8）
    python tools/ffi_layout_check.py <c-api.h 路径>        # 比对指定版本

⚠️ 默认头文件必须与**实际随程序发布的运行库同版本**（见 speech.rs 的
`SHERPA_LIB_SUBDIR`，当前 v1.13.8）。
比旧头文件会刷出一片"Rust 多出字段"的**假失败**——那是绑定照新版本写的正常结果，
不是缺陷。曾因此把 10 条版本差异误当成布局错误排查过一轮。
"""
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_HEADER = os.path.join(
    ROOT, "stt", "sherpa", "v1.13.8",
    "sherpa-onnx-v1.13.8-win-x64-shared-MT-Release-no-tts",
    "include", "sherpa-onnx", "c-api", "c-api.h",
)
HEADER = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_HEADER
RUST = os.path.join(ROOT, "src-tauri", "src", "speech.rs")

# Rust 侧加的前缀 → C 侧前缀
RUST_PREFIX = "Sherpa"
C_PREFIX = "SherpaOnnx"


def parse_header(path: str) -> dict[str, list[tuple[str, str]]]:
    """从 c-api.h 提取 {结构体名: [(类型, 字段名), ...]}，按声明顺序。

    ⚠️ 必须**按花括号配对**切出结构体正文，不能用 `re.S` + 非贪婪匹配：
    后者会跨过 `}` 一直找到下一个 `} Name;`，把多个结构体糊成一块，
    导致字段数普遍偏少（第一版就踩了这个坑，差点得出"22 个结构体全错"的假结论）。
    """
    with open(path, "r", encoding="utf-8", errors="replace") as f:
        text = f.read()

    structs: dict[str, list[tuple[str, str]]] = {}
    for m in re.finditer(r"typedef\s+struct\s+(\w+)\s*\{", text):
        name = m.group(1)
        # 从 '{' 开始做花括号配对，找到匹配的 '}'
        start = m.end() - 1
        depth = 0
        end = -1
        for i in range(start, len(text)):
            if text[i] == "{":
                depth += 1
            elif text[i] == "}":
                depth -= 1
                if depth == 0:
                    end = i
                    break
        if end < 0:
            continue
        # '}' 之后应紧跟结构体名 → 确认这是 `typedef struct X {...} X;`
        tail = text[end + 1:end + 80]
        tm = re.match(r"\s*(\w+)\s*;", tail)
        if not tm:
            continue
        structs[tm.group(1)] = parse_c_fields(text[start + 1:end])
    return structs


def parse_opaque(path: str) -> set[str]:
    """提取不透明句柄：`typedef struct X X;`（只有前向声明、没有 `{ }` 正文）。

    Rust 侧这类句柄写成零尺寸结构体（`struct X { _private: [u8; 0] }`）即可，
    没有字段可比，**不应算作布局不一致**（否则每个不透明句柄都误报一次）。
    """
    with open(path, "r", encoding="utf-8", errors="replace") as f:
        text = f.read()
    out: set[str] = set()
    for m in re.finditer(r"typedef\s+struct\s+(\w+)\s+(\w+)\s*;", text):
        if m.group(1) == m.group(2):
            out.add(m.group(1))
    return out


def parse_c_fields(body: str) -> list[tuple[str, str]]:
    """解析 C 结构体正文的字段声明，处理 `type a, b;` 一行多字段与行尾注释。"""
    fields: list[tuple[str, str]] = []
    # 去掉注释
    body = re.sub(r"//[^\n]*", "", body)
    body = re.sub(r"/\*.*?\*/", "", body, flags=re.S)
    for stmt in body.split(";"):
        stmt = " ".join(stmt.split())
        if not stmt:
            continue
        # `const char *a, *b` / `int32_t x, y` → 拆出各字段名
        parts = [p.strip() for p in stmt.split(",")]
        if not parts:
            continue
        # 第一段含类型
        first = parts[0]
        mm = re.match(r"^(.+?)[\s\*]+(\w+)$", first)
        if not mm:
            continue
        base_type = mm.group(1).strip()
        # 若第一段带 *，后续裸名也按指针处理
        ptr = "*" in first[len(base_type):] or base_type.endswith("*")
        fields.append((base_type, mm.group(2)))
        for p in parts[1:]:
            nm = re.match(r"^\**\s*(\w+)$", p)
            if nm:
                t = base_type + (" *" if ptr and "*" not in base_type else "")
                fields.append((t, nm.group(1)))
    return fields


def parse_rust(path: str) -> dict[str, list[tuple[str, str]]]:
    """从 speech.rs 提取 `#[repr(C)] struct X { ... }` 的字段，按声明顺序。"""
    with open(path, "r", encoding="utf-8", errors="replace") as f:
        text = f.read()

    structs: dict[str, list[tuple[str, str]]] = {}
    for m in re.finditer(r"#\[repr\(C\)\]\s*struct\s+(\w+)\s*\{(.*?)\n\}", text, re.S):
        name = m.group(1)
        body = m.group(2)
        fields: list[tuple[str, str]] = []
        for line in body.split("\n"):
            line = line.strip()
            if not line or line.startswith("//") or line.startswith("///"):
                continue
            mm = re.match(r"^(\w+)\s*:\s*(.+?),\s*$", line)
            if mm:
                fields.append((mm.group(2).strip(), mm.group(1)))
        structs[name] = fields
    return structs


# 类型归一化：Rust 写法 → 逻辑类别，只为比对"是不是同一类字段"
def norm_type(t: str) -> str:
    """把两侧写法归一到可比较的逻辑类别。

    注意两处**必须归一**的写法差异（不归一就会满屏误报）：
      1. 字符指针：C 侧写 `const char` / `char *`，Rust 侧写 `*const c_char`
         → 统一成 `char*`
      2. 嵌套结构体：C 前缀是 `SherpaOnnxXxx`，Rust 前缀是 `SherpaXxx`
         → 去掉 `Onnx` 这个中缀再比
    """
    t = t.replace("std::ffi::", "").replace("core::ffi::", "").strip()
    # 去掉指针 / const 修饰，只留基底类型：
    #   C 侧 `const float` / `const char` 与 Rust 侧 `*const f32` / `*const c_char`
    #   都归到同一基底再比（否则满屏"类型不一致"误报）
    base = t
    for pref in ("*const ", "*mut ", "const ", "*"):
        if base.startswith(pref):
            base = base[len(pref):]
    base = base.strip()
    if "c_char" in base or base in ("char", "char*"):
        return "char*"
    if base in ("i32", "int32_t"):
        return "i32"
    if base in ("f32", "float"):
        return "f32"
    if base in ("u32", "uint32_t"):
        return "u32"
    if base in ("i64", "int64_t"):
        return "i64"
    # 嵌套结构体：统一 C / Rust 的前缀差异
    return base.replace("SherpaOnnx", "Sherpa")


def main() -> int:
    if not os.path.isfile(HEADER):
        print(f"找不到头文件：{HEADER}")
        return 1

    hdr = parse_header(HEADER)
    opaque = parse_opaque(HEADER)
    rst = parse_rust(RUST)

    # 只比对我们真正翻译过的那些结构体
    targets = [k for k in rst if k.startswith(RUST_PREFIX)]
    print("=" * 78)
    print(f"sherpa-onnx 结构体布局比对（{os.path.basename(HEADER)} 所在版本 vs Rust 绑定）")
    print("=" * 78)
    print(f"头文件结构体 {len(hdr)} 个，Rust 结构体 {len(rst)} 个，比对 {len(targets)} 个\n")

    bad = 0
    version_only = 0  # 其中属于"绑定比头文件新"的版本差异（不是布局缺陷）
    for rname in sorted(targets):
        cname = C_PREFIX + rname[len(RUST_PREFIX):]
        if cname not in hdr:
            if cname in opaque:
                print(f"✅ {rname}  (不透明句柄，无字段可比)")
                continue
            print(f"❌ {rname}")
            print(f"     → 头文件里没有 {cname}（说明绑定照更新版本写的）")
            bad += 1
            version_only += 1
            continue

        rf = [(norm_type(t), n) for t, n in rst[rname]]
        cf = [(norm_type(t), n) for t, n in hdr[cname]]

        if rf == cf:
            print(f"✅ {rname}  ({len(rf)} 字段)")
            continue

        bad += 1
        # 关键判据：**前 len(cf) 个字段逐一完全相同、且 Rust 还有多的尾部字段**
        # → 这是"绑定照更新版本写的"，属版本差异；真正的布局错误不长这样。
        newer = len(rf) > len(cf) and rf[: len(cf)] == cf
        if newer:
            version_only += 1
        print(f"❌ {rname}   Rust {len(rf)} 字段 / C {len(cf)} 字段")
        if newer:
            print("     → 绑定比头文件新（多出字段全在尾部）——版本差异，非布局错误")
        rc, cc = {n for _, n in rf}, {n for _, n in cf}
        only_r = [n for _, n in rf if n not in cc]
        only_c = [n for _, n in cf if n not in rc]
        if only_r:
            print(f"     Rust 多出字段：{only_r}")
        if only_c:
            print(f"     C    多出字段：{only_c}  ← Rust 缺字段，会 ABI 错位")
        # 逐位置比对，指出**具体哪个字段的类型不同**
        for i, ((rt, rn), (ct, cn)) in enumerate(zip(rf, cf)):
            if rn == cn and rt != ct:
                print(f"     #{i} {rn}: Rust 类型 {rt!r} ≠ C 类型 {ct!r}  ← 类型不一致")
            elif rn != cn:
                print(f"     #{i} 顺序错位：Rust {rn!r} ≠ C {cn!r}  ← 最危险，后续全错")
                break

    print("\n" + "=" * 78)
    if not bad:
        print("全部一致。")
        return 0
    real = bad - version_only
    if version_only:
        print(f"{version_only} 个结构体属**版本差异**（绑定比头文件新），非布局缺陷。")
    if real:
        print(f"发现 {real} 个结构体布局真不一致 —— 这些会导致字段偏移错位、")
        print("轻则读出垃圾值，重则访问违例崩溃。必须修。")
    if version_only and not real:
        print("⚠ 但请确认默认头文件与**实际发布的运行库**同版本（见 speech.rs 的")
        print("  SHERPA_LIB_SUBDIR），否则这份「全部一致」证明的是错误的目标。")
    return 1 if real else 0


if __name__ == "__main__":
    sys.exit(main())
