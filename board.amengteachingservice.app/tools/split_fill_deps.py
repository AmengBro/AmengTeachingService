#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
把 board 的 lib.rs 里 AI 相关代码连同**全部传递依赖**一起抽到 ai.rs。

为什么需要自动迭代：Rust 的依赖是"报一个补一个"——
补了 get_settings 露出 effective_settings，补了它又露出 default_settings……
人工一层层猜要十几轮。这里用「编译 → 从未解析符号反查 board → 追加 → 再编译」
的循环一次做完。

只补**函数与常量**（不补 struct/impl，那些已按段搬完）。
"""
import io, re, subprocess, os, sys

BOARD = "board.amengteachingservice.app/src-tauri/src/lib.rs"
AI = "ai.amengteachingservice.app/src-tauri/src/ai.rs"
MAX_ROUNDS = 30

lines = io.open(BOARD, encoding="utf-8").read().split("\n")

def find_end(start):
    """从 start（fn 定义行）往下找到函数结尾行。"""
    depth = 0; seen = False
    for i in range(start, len(lines) + 1):
        l = lines[i - 1]
        if re.match(r"^(pub )?(async )?fn \w+", l):
            if seen and depth == 0:
                return i - 1
            seen = True
        depth += l.count("{") - l.count("}")
        if seen and depth <= 0 and "}" in l:
            return i
    return len(lines)

def grab(name):
    """在 board 里找 `name` 的定义（fn 或 const/static），返回 (起始, 结尾, 文本)。"""
    for i, l in enumerate(lines, 1):
        if re.match(r"^(pub )?(async )?fn %s\b" % re.escape(name), l):
            a = i
            while a > 1 and re.match(r"^(///|//|#\[)", lines[a - 2]):
                a -= 1
            return a, find_end(i), "\n".join(lines[a - 1:find_end(i)])
        # const/static：**可能跨多行**（如 `const X: &[&str] = &[ ... ];`），
        # 只取一行会把数组定义截断 ⇒ 引入未闭合分隔符。往下累加到行尾分号为止。
        if re.match(r"^(pub )?(const|static) %s\b" % re.escape(name), l):
            a = i
            while a > 1 and re.match(r"^(///|//|#\[)", lines[a - 2]):
                a -= 1
            e = i
            while e <= len(lines) and not lines[e - 1].rstrip().endswith(";"):
                e += 1
            return a, e, "\n".join(lines[a - 1:e])
    return None

def build():
    r = subprocess.run(
        ["cargo", "build", "--release", "--offline"],
        cwd="ai.amengteachingservice.app/src-tauri",
        capture_output=True, text=True)
    return r.stderr + r.stdout

added = []
for round_no in range(MAX_ROUNDS):
    out = build()
    if "error: could not compile" not in out and "^error" not in out:
        print("✅ 编译通过（第 %d 轮）" % (round_no + 1))
        print("\n".join(l for l in out.split("\n") if "Finished" in l or "warning" in l)[:600])
        break
    # 收集未解析的函数 / 常量
    missing = []
    for m in re.finditer(r"cannot find (?:function|value|macro) `([A-Za-z_][A-Za-z0-9_]*)`", out):
        n = m.group(1)
        if n not in missing:
            missing.append(n)
    if not missing:
        print("🔴 没有可自动补齐的符号了，剩余错误：")
        print("\n".join(l for l in out.split("\n") if l.startswith("error"))[:1500])
        sys.exit(1)
    print("第 %d 轮：待补 %s" % (round_no + 1, missing))
    cur = io.open(AI, encoding="utf-8").read()
    appended = False
    for name in missing:
        g = grab(name)
        if not g:
            print("  ⚠️ board 里找不到 %s 的定义（可能是 struct/impl，需手工）" % name)
            continue
        a, e, text = g
        if re.search(r"^(pub )?(async )?fn %s\b" % re.escape(name), text, re.M) and name not in cur:
            pass
        cur += "\n\n// ── 依赖补齐：%s（board lib.rs:%d..%d）──\n%s\n" % (name, a, e, text)
        added.append("%s@%d" % (name, a))
        appended = True
    io.open(AI, "w", encoding="utf-8", newline="").write(cur)
    if not appended:
        print("🔴 这一轮什么都没补上，停")
        print("\n".join(l for l in out.split("\n") if l.startswith("error"))[:1200])
        sys.exit(1)
else:
    print("🔴 超过 %d 轮仍未通过" % MAX_ROUNDS)
    sys.exit(1)

print("\n共补齐 %d 个依赖：%s" % (len(added), ", ".join(added)))
