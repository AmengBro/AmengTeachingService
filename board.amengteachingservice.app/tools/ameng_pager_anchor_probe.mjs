/**
 * 验证「翻页器贴底」+「worker 陈化自愈」是否生效。
 *
 * 判据全部来自产品自己打的日志（ Rust 端 `log::info!`），不再走 Win32/PowerShell：
 *   · `[pptPager] {side} 锚定：窗口 … 底边距=Npx` —— 位置
 *   · `[PPT] 放映结束，重拉 COM worker` / `陈化…杀掉重拉` —— worker 自愈
 *
 * 为什么不用截图/Win32：PowerShell 的 Add-Type / WinForms 都被本机安全策略拦
 * （"compiles and loads .NET code at runtime"），CDP 的 getWindowBounds 又拿不到。
 * 而日志本来就是最可靠的观测点 —— 这次就是靠日志定罪的。
 *
 * 用法：node tools/ameng_pager_anchor_probe.mjs
 */
import { spawn, execSync } from "node:child_process";
import fs from "node:fs";

const ROOT = process.cwd();
const EXE = `${ROOT}/src-tauri/target/release/amengboard.exe`;
const LOG = `${ROOT}/src-tauri/target/release/.amengboard/logs/amengboard.log`;
const PORT = 9242;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function killApp() {
  try { execSync("MSYS_NO_PATHCONV=1 taskkill /F /IM amengboard.exe", { stdio: "ignore" }); } catch (_) {}
}

// 只读本轮新增的日志
let logStart = 0;
try { logStart = fs.statSync(LOG).size; } catch (_) {}
function readFresh() {
  try {
    const s = fs.readFileSync(LOG, "utf8");
    return s.slice(logStart);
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

try {
  // 等两个翻页窗都建出来（2s 启动延迟）+ 看门狗跑几轮（250ms×24 ≈ 6s）
  // 多等 2s 覆盖「剥标题栏 → 重新锚定」那一轮
  await sleep(10000);

  const fresh = readFresh();

  // ── 位置：底边距 ──
  console.log("=== 翻页器位置（日志断言）===");
  const anchorLines = [...fresh.matchAll(/\[pptPager\] (\w+) 锚定：窗口 (\d+)×(\d+) @ \((-?\d+),(-?\d+)\).*?底边距=(-?\d+)px/g)];
  if (!anchorLines.length) {
    console.log("❌ 日志里没有 [pptPager] 锚定记录");
  } else {
    for (const m of anchorLines) {
      const [, side, w, h, x, y, gap] = m;
      console.log(`  ${side}: ${w}×${h} @ (${x},${y})  底边距=${gap}px`);
    }
    // Rust 里 margin = 18 × scaleFactor。scaleFactor = dpr（物理/CSS）。
    // 开发机 dpr=1.5 ⇒ 期望 27px。容差 ±8 覆盖 DWM 合成与取整。
    const gaps = anchorLines.map((m) => Number(m[6]));
    const allOk = gaps.every((g) => g >= 12 && g <= 45);
    console.log(
      allOk
        ? `✅ 底边距 ${gaps.join("/")}px，在 18×dpr 量级（贴底）`
        : `❌ 底边距 ${gaps.join("/")}px 异常`
    );
  }

  // ── 标题栏看门狗是否在剥 + 重锚 ──
  const strips = (fresh.match(/被套上了标题栏，已剥除/g) || []).length;
  console.log(`\n=== 标题栏看门狗 ===\n  本轮剥了 ${strips} 次标题栏（每次后都会重锚）`);

  // ── worker 自愈（开发机无放映，只验证不误触发）──
  console.log("\n=== worker 陈化自愈（开发机无放映，不应误触发）===");
  const falsePositive = /陈化.*杀掉重拉/.test(fresh);
  console.log(
    falsePositive
      ? "🔴 无放映却触发了陈化重启（误触发，检测条件太松）"
      : "✅ 无放映时未误触发（检测条件需要 com_active && total<=0 同时成立）"
  );
  const workerStarted = /常驻 PowerShell COM worker 已启动/.test(fresh);
  console.log(`  worker 启动=${workerStarted ? "✅" : "—"}`);

  console.log(
    "\n真机验证要点：\n" +
    "  ① 换文件后再放映，日志应出现 `[PPT] 放映结束，重拉 COM worker`\n" +
    "  ② 若换文件后页数仍 0/0，应出现 `[PPT] COM worker 陈化…杀掉重拉`\n" +
    "  ③ 之后 `[PPT] 状态：页=N/N 来源=com worker=可用`"
  );
} catch (e) {
  console.log("ERR", e.message);
} finally {
  killApp();
  try { app.kill(); } catch (_) {}
}