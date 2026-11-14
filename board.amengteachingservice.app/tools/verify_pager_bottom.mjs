/**
 * 验证 B1「翻页器收起/展开都没贴底」的修复链（2026-10-23）。
 *
 * 修的是什么（三条一起）：
 *   ① Rust `anchor_pager()` 原来用 `outer_size()` **回读**算 y —— 而 `strip_caption()`
 *      用 `SWP_NOSIZE` 只改样式位、不动尺寸，于是标题栏「加回→剥掉」的循环里回读值
 *      停在**带标题栏的过渡态（更大）** ⇒ y 算高 ⇒ 窗口上浮一个标题栏高。
 *      ⇒ 改成**调用方显式传目标尺寸**（`set_ppt_pager_blocking` 刚钉过 112×46，尺寸已知）。
 *   ② 看门狗剥完标题栏后**不再自己重锚**，改为 emit `ppt-pager-reanchor` 通知前端。
 *      前端用**常量**（收起 112×46 / 展开 680×400）算几何，setSize+setPosition 一把出，
 *      没有回读、没有过渡态 ⇒ 结果确定。
 *   ③ 前端 `setWindowSize()` 原来 `y = 屏幕底 - ph`（**margin 0**），与 Rust 的
 *      `18×scaleFactor` 不是一套 ⇒ 两边交替执行时位置来回跳。现已统一为 18×sc。
 *
 * 判据（全部来自日志，开发机无 PowerPoint 也能验）：
 *   · Rust 锚定行：`底边距=Npx` 且 N == 18×dpr，且**不带**「回退」标记
 *   · 前端行：`窗口 收起 → …，底边距=Npx` 且 N == 18×dpr
 *     ⇒ 这行能出现，就证明「剥标题栏 → emit → 前端重算」整条链通了
 *
 * 用法：node tools/verify_pager_bottom.mjs
 */
import { spawn, execSync } from "node:child_process";
import fs from "node:fs";

const ROOT = process.cwd();
const EXE = `${ROOT}/src-tauri/target/release/amengboard.exe`;
const LOG = `${ROOT}/src-tauri/target/release/.amengboard/logs/amengboard.log`;
const PORT = 9270;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function killApp() {
  try { execSync("MSYS_NO_PATHCONV=1 taskkill /F /IM amengboard.exe", { stdio: "ignore" }); } catch (_) {}
}

let logStart = 0;
try { logStart = fs.statSync(LOG).size; } catch (_) {}
// 🔴 **必须按字节切，不能按字符串切**（本轮踩的坑）：
//    `logStart` 来自 `fs.statSync().size`（**字节数**），而日志里大量中文
//    在 UTF-8 下占 3 字节、在 JS 字符串里只占 1 个码元 ⇒
//    `str.slice(字节数)` 的起点会**向后漂移**，把开头一段日志切掉。
//    表现极具误导性：探针报「一行都没有」，而日志里明明是有的
//    （我因此误判过一轮，还差点回去改产品代码）。
//    正确做法：Buffer.slice（字节）→ 再 toString("utf8")。
function readFresh() {
  try {
    const buf = fs.readFileSync(LOG);
    return buf.slice(logStart).toString("utf8");
  } catch (_) { return ""; }
}

killApp();
await sleep(800);

const app = spawn(EXE, [], {
  env: {
    ...process.env,
    AMENG_DEBUG_PPT: "pager",
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT} --disable-gpu --no-sandbox`,
  },
  stdio: "ignore",
});

let pass = 0;
let fail = 0;
const t = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  ✅ ${name}`); }
  else { fail++; console.log(`  ❌ ${name} ${extra}`); }
};

try {
  // 等两个翻页窗建出来 + 看门狗跑够轮次
  // （启动期 250ms×24 ≈ 6s，之后 1.5s 一轮；10 秒足够覆盖至少一次剥标题栏）
  await sleep(11000);

  const fresh = readFresh();

  // ── dpr：从 Rust 锚定行里反推（margin=18×dpr 与底边距应当相等）──
  // ⚠️  deliberately 用 `.*?` 跳过中段：Rust 那条日志文案里**半角/全角括号混用**
  //    （坐标 `(27,1344)` 用半角，屏幕坐标 `(0,0）` 用全角），写严了会一条都匹配不上
  //    —— 我被这个骗过一次，探针报"没有锚定日志"而产品其实是好的。
  const rustLines = [...fresh.matchAll(/\[pptPager\] (\w+) 锚定：窗口 (\d+)×(\d+) @ \((-?\d+),(-?\d+)\).*?margin=(\d+)，底边距=(-?\d+)px(（尺寸为回读值，可能是过渡态）)?/g)];
  console.log("【Rust 侧锚定】");
  if (!rustLines.length) {
    t("出现 [pptPager] 锚定日志", false, "（一行都没有）");
  } else {
    for (const m of rustLines) {
      // 捕获组序号：[1]side [2]w [3]h [4]x [5]y [6]margin [7]底边距 [8]回退标记
      const side = m[1], w = m[2], h = m[3], margin = m[6], gap = m[7], fallback = m[8];
      console.log(`  ${side}: ${w}×${h}  margin=${margin}  底边距=${gap}px${fallback ? "  ⚠️尺寸为回读值" : ""}`);
    }
    const gaps = rustLines.map((m) => Number(m[7]));
    const margins = rustLines.map((m) => Number(m[6]));
    const noFallback = rustLines.every((m) => !m[8]);
    t("底边距 == margin（即 18×dpr）", gaps.every((g, i) => Math.abs(g - margins[i]) <= 1),
      `实际=${gaps.join("/")} 期望=${margins.join("/")}`);
    t("没有使用回读尺寸（过渡态）", noFallback,
      noFallback ? "" : "（有行用了回读值，说明尺寸仍不确定）");
    t("margin 是 18×dpr 而非 0", margins.every((m) => Number(m) > 0), `实际=${margins.join("/")}`);
  }

  // ── 前端侧：证明「剥标题栏 → emit → 前端重算」这条链通了 ──
  console.log("\n【前端侧重算（证明事件链通）】");
  const jsLines = [...fresh.matchAll(/\[pptpager\] 窗口 (展开|收起) → (\d+)×(\d+) @ \((-?\d+),(-?\d+)\)，底边距=(-?\d+)px（期望 (\d+)）/g)];
  if (!jsLines.length) {
    t("出现前端几何日志（事件链通）", false,
      "（没出现 ⇒ 看门狗没剥到标题栏，或 ppt-pager-reanchor 没送达前端）");
  } else {
    for (const m of jsLines) {
      const [, state, w, h, , , gap, want] = m;
      console.log(`  ${state}: ${w}×${h}  底边距=${gap}px  期望=${want}px`);
    }
    const gaps = jsLines.map((m) => Number(m[6]));
    const wants = jsLines.map((m) => Number(m[7]));
    t("前端底边距 == 期望值（18×dpr）", gaps.every((g, i) => g === wants[i]),
      `实际=${gaps.join("/")} 期望=${wants.join("/")}`);
  }

  // ── 静态检查：三处修复都在 ──
  console.log("\n【静态检查】");
  const src = fs.readFileSync(`${ROOT}/src/pptpager.js`, "utf8");
  const rs = fs.readFileSync(`${ROOT}/src-tauri/src/lib.rs`, "utf8");
  t("前端监听 ppt-pager-reanchor", /listen\("ppt-pager-reanchor"/.test(src));
  t("前端 margin = 18×sc（与 Rust 一致）", /const margin = Math\.round\(18 \* sc\)/.test(src));
  t("前端用 MY_SIDE 定左右（不再回读判定）", /MY_SIDE === "left"\s*\n\s*\? mp\.x \+ margin/.test(src));
  t("Rust 看门狗改为 emit 通知（不再自己重锚）", /w\.emit\(\s*"ppt-pager-reanchor"/.test(rs));
  // 静态检查用**子串**而不是正则：这些是要匹配 Rust/JS 源码里的签名，
  // 正则一遇到转义/全角就 silently 不中（本轮被坑两次），子串直观且不会骗人。
  t("Rust anchor_pager 接收显式尺寸", rs.includes("fn anchor_pager(win: &tauri::WebviewWindow, side: &str, want: Option<(f64, f64)>)"));
  t("Rust 调用处传收起态常量", /anchor_pager\(&win, side, Some\(\(PAGER_W, PAGER_H\)\)\)/.test(rs));

  console.log(`\n${"─".repeat(52)}`);
  console.log(fail === 0 ? `✅ 全部 ${pass} 条通过` : `❌ ${fail} 条失败（共 ${pass + fail}）`);
  console.log(
    "\n真机验收要点（学校一体机 300% DPI）：\n" +
    "  ① 收起态与展开态，翻页器底边都应距屏幕底 18×3 = 54px\n" +
    "  ② 日志里不应再出现「尺寸为回读值，可能是过渡态」\n" +
    "  ③ 若仍不贴底，把 `[pptPager] 锚定` 与 `[pptpager] 窗口` 两行的数字发我"
  );
  process.exit(fail === 0 ? 0 : 1);
} catch (e) {
  console.log("ERR", e.message);
  process.exit(1);
} finally {
  killApp();
  try { app.kill(); } catch (_) {}
}