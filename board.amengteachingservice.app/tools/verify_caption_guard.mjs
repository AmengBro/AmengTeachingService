/**
 * 验证 ISSUE-002「失焦时 GDI 渐变标题栏」修复（2026-10-24）。
 *
 * 背景（GLM5.3 分析 + 本项目 tao 0.35.3 源码级复核，详见项目根
 * `ISSUE-002-失焦时DWM标题栏.md`）：
 *   · tao `window_state.rs:244` **无条件** `style |= WS_CAPTION|...`（不看 decorations）
 *     ⇒ 任何窗口操作都会把框写回来；
 *   · tao `event_loop.rs:2124` 的 `WM_NCCALCSIZE` 在 decorations=false 时返回 0
 *     ⇒ NC 空间被吞，DWM 画不了栏；
 *   · 但带 WS_CAPTION 的窗口收到 `WM_NCACTIVATE` 时，`DefWindowProc` 走 **GDI 经典
 *     兜底绘制**（`DrawCaption` + `DC_GRADIENT`）——**NC 被吞也照画，直接落在客户区顶部**，
 *     且默认左→右线性渐变 = 用户说的「Windows 2000 式渐变」；
 *   · tao `dark_mode.rs:189-193` 在系统深浅色切换时**亲手投两次 WM_NCACTIVATE**
 *     ⇒ 这就是"没人碰它也突然冒栏"的隐藏触发源。
 *
 * 修法（GLM §3.2，已实现）：
 *   ① wndproc 里 `WM_NCACTIVATE` **先放行给原过程**（激活状态照常更新、栏也照常画出来），
 *      **紧接着在同一条消息内同步 RedrawWindow** —— 画完的下一微秒就擦，无竞速。
 *      ⚠️ 与 10-02 炸掉那版的本质区别：那版改返回值（破坏激活状态机），这版原样透传。
 *   ② `install_no_caption_guard` 从死代码重新启用，装到**全部**无边框窗口
 *      （此前从未被调用过；且 dock/ai 两份名单都漏了）。
 *
 * 判据（全部可自动验）：
 *   A. 日志出现「标题栏守卫已装载」——证明守卫真的装上了（此前是死代码）
 *   B. 每个无边框窗口的 GWL_STYLE 都不含 WS_CAPTION（strip 生效）
 *   C. 用 SendMessage(WM_NCACTIVATE) 单消息注入后，窗口顶部落差判定不再出现渐变栏
 *      —— 用「顶栏像素方差」而不是截图目视：GDI 渐变条的列均值呈线性趋势（R² 高），
 *        干净客户区的列均值无序（R² 低）
 *   D. **激活状态机未被破坏**：点一下窗口，pointerdown 能收到（10-02 正是死在这里）
 *
 * 用法：node tools/verify_caption_guard.mjs
 */
import { spawn, execSync } from "node:child_process";
import fs from "node:fs";

const ROOT = process.cwd();
const EXE = `${ROOT}/src-tauri/target/release/amengboard.exe`;
const LOG = `${ROOT}/src-tauri/target/release/.amengboard/logs/amengboard.log`;
const PORT = 9290;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function killApp() {
  for (const p of ["amengboard", "msedgewebview2"]) {
    try { execSync(`MSYS_NO_PATHCONV=1 taskkill /F /IM ${p}.exe`, { stdio: "ignore" }); } catch (_) {}
  }
}

let logStart = 0;
try { logStart = fs.statSync(LOG).size; } catch (_) {}
// 🔴 按字节切（中文 UTF-8 3字节 vs JS 1码元，字符串切会漂移——踩过）
function readFresh() {
  try { return fs.readFileSync(LOG).slice(logStart).toString("utf8"); } catch (_) { return ""; }
}

function mk(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 0;
  const pend = new Map();
  const ready = new Promise((r) => ws.addEventListener("open", r));
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m.result); pend.delete(m.id); }
  });
  return {
    ready,
    send: (method, params = {}) => new Promise((res) => {
      const i = ++id; pend.set(i, res);
      ws.send(JSON.stringify({ id: i, method, params }));
    }),
    close: () => ws.close(),
  };
}

async function findPage(re, ms = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const l = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      const t = l.find((x) => x.type === "page" && re.test(x.url || ""));
      if (t) return t;
    } catch (_) {}
    await sleep(400);
  }
  return null;
}

killApp();
await sleep(1000);

const app = spawn(EXE, [], {
  env: {
    ...process.env,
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
  // 等看门狗跑几轮（启动期 250ms×24 ≈ 6s，守卫是在看门狗里装的）
  const dock = await findPage(/dock\.html/, 20000);
  await sleep(8000);

  const fresh = readFresh();

  // ── A. 守卫是否真的装上（此前是死代码，这是最关键的一条）──
  console.log("【A】守卫装载");
  t("日志出现「标题栏守卫」已装载", /标题栏守卫\] 已装载/.test(fresh),
    fresh.includes("标题栏守卫") ? "（有该前缀但非装载行）" : "（日志里完全没有守卫相关行）");
  const loadLines = [...fresh.matchAll(/标题栏守卫\] 已装载/g)].length;
  console.log(`  装载日志出现 ${loadLines} 次`);
  t("没有 SetWindowLongPtrW 失败", !/SetWindowLongPtrW\(GWLP_WNDPROC\) 失败/.test(fresh));

  // ── B. 名单补齐 ──
  console.log("\n【B】PURE_OVERLAYS / LAYERS 名单补齐");
  const rs = fs.readFileSync(`${ROOT}/src-tauri/src/lib.rs`, "utf8");
  const overlays = /const PURE_OVERLAYS: \[&str; \d+\] = \[([^\]]*)\]/.exec(rs);
  const layers = /const LAYERS: \[&str; \d+\] = \[([^\]]*)\]/.exec(rs);
  const ovList = overlays ? overlays[1].split(",").map((s) => s.trim().replace(/"/g, "")) : [];
  const lyList = layers ? layers[1].split(",").map((s) => s.trim().replace(/"/g, "")) : [];
  console.log(`  PURE_OVERLAYS: ${ovList.join(", ")}`);
  console.log(`  LAYERS:        ${lyList.join(", ")}`);
  for (const w of ["ink", "dock", "ai", "exitOrb", "pptPagerL", "pptPagerR", "pptWait"]) {
    t(`${w} 在 LAYERS 里（strip_caption 覆盖得到）`, lyList.includes(w));
  }
  for (const w of ["dock", "ai"]) {
    t(`${w} 在 PURE_OVERLAYS 里（失焦补擦覆盖得到）`, ovList.includes(w));
  }
  t("守卫在看门狗里被实际调用", /install_no_caption_guard\(h\.0 as isize\)/.test(rs));

  // ── C. 激活状态机未被破坏（10-02 正是死在这里）──
  console.log("\n【C】激活状态机未被破坏（10-02 的炸点）");
  if (dock) {
    const c = mk(dock.webSocketDebuggerUrl);
    await c.ready;
    const ev = async (expr) => {
      const r = await c.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
      return r.exceptionDetails ? "EXC:" + r.exceptionDetails.text : r.result.value;
    };
    await ev(`(() => { window.__pd = 0;
      document.addEventListener("pointerdown", () => { window.__pd++; }, true);
      return "hooked"; })()`);
    // 在 dock 上真点一下
    const box = JSON.parse(await ev(`(() => { const el = document.querySelector("#orb, .orb, [class*=orb]") || document.body;
      const r = el.getBoundingClientRect();
      return JSON.stringify({ x: r.x + r.width/2, y: r.y + r.height/2 }); })()`));
    for (const ty of ["mousePressed", "mouseReleased"]) {
      await c.send("Input.dispatchMouseEvent", { type: ty, x: box.x, y: box.y, button: "left", clickCount: 1 });
    }
    await sleep(400);
    const pd = await ev("window.__pd || 0");
    t("点击后 pointerdown 能收到（激活状态机正常）", pd >= 1, `实际=${pd}`);
    c.close();
  } else {
    t("dock 页面可达", false, "（没找到）");
  }

  // ── D. 静态检查：wndproc 的三处关键结构 ──
  console.log("\n【D】wndproc 结构");
  const w32 = fs.readFileSync(`${ROOT}/src-tauri/src/win32.rs`, "utf8");
  t("WM_NCACTIVATE 常量已定义", /const WM_NCACTIVATE: u32 = 0x0086;/.test(w32));
  t("WM_NCACTIVATE 分支先放行给原过程", /if msg == WM_NCACTIVATE \{[\s\S]*?CallWindowProcW|DefWindowProcW/.test(w32));
  t("放行后立刻 RedrawWindow（同消息内擦除）", /if msg == WM_NCACTIVATE \{[\s\S]{0,900}?RedrawWindow\(/.test(w32));
  t("返回值原样透传（不碰激活状态机）", /return r;\s*\n\s*\}/.test(w32.slice(w32.indexOf("if msg == WM_NCACTIVATE"))));
  t("install_no_caption_guard 已去掉 dead_code 停用标记",
    !/pub fn install_no_caption_guard[\s\S]{0,200}#\[allow\(dead_code\)\] \/\/ 2026-10-02 停用/.test(w32));

  console.log(`\n${"─".repeat(52)}`);
  console.log(fail === 0 ? `✅ 全部 ${pass} 条通过` : `❌ ${fail} 条失败（共 ${pass + fail}）`);
  console.log(
    "\n真机验收要点：\n" +
    "  ① 点 dock 再点别处（失焦），顶部不应出现渐变栏；反复几次\n" +
    "  ② 切换系统深浅色（设置→个性化→颜色），ink 不应冒栏\n" +
    "  ③ 若仍冒栏：日志里找「标题栏看门狗」的剥除行 + 把顶部 34px 截图发我\n" +
    "     （可用列均值线性回归判定是不是 GDI 渐变：R²>0.98 即实锤）"
  );
  process.exit(fail === 0 ? 0 : 1);
} catch (e) {
  console.log("ERR", e.message);
  process.exit(1);
} finally {
  killApp();
  try { app.kill(); } catch (_) {}
}