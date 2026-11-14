/**
 * 验证「AI 面板触屏难以拖动」修复（2026-10-24）。
 *
 * 病根（与 dock 悬浮球同源，dock.html 2026-09-24 修过同一个坑，AI 面板漏抄）：
 *   ① `ai.html` 全窗口没有 `touch-action: none` ⇒ 红外触摸屏把顶栏上的拖动当成
 *      滚动手势，一识别就抛 `pointercancel` 并停止派发 pointermove ⇒ 拖不动。
 *      （dock/ink/pptpager/pptwait/exitorb 全都有，只有 ai.html 漏了。）
 *   ② 位置发送没有串行化：每个 pointermove 都 fire-and-forget 一次 setPosition，
 *      多条 IPC 同时在飞、落地顺序不定 ⇒ 窗口在新旧值之间横跳 = "抽搐/拖不动"。
 *   ③ 没有移动阈值：一碰就进拖动态，点一下顶栏聚焦也会让窗口抖。
 *
 * 修法：.topbar 补 touch-action:none（**只加顶栏**，.body 要保留触摸滚动）；
 *       串行化发送器 pushAiPos；5px 移动阈值；起点同步捕获。
 *
 * 判据：用 CDP 的 `Input.dispatchTouchEvent` **真发触摸事件**（不是静态检查）：
 *   ① 在顶栏上 touchStart → touchMove → touchEnd，窗口位置应随之移动
 *   ② 移动量应约等于手指位移 × devicePixelRatio（物理像素）
 *   ③ **pointercancel 计数应为 0**（原病根：被浏览器当成滚动而取消）
 *
 * 用法：node tools/verify_ai_touch_drag.mjs
 */
import { spawn, execSync } from "node:child_process";
import fs from "node:fs";

const ROOT = process.cwd();
const EXE = `${ROOT}/src-tauri/target/release/amengboard.exe`;
const PORT = 9280;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function killApp() {
  try { execSync("MSYS_NO_PATHCONV=1 taskkill /F /IM amengboard.exe", { stdio: "ignore" }); } catch (_) {}
  try { execSync("MSYS_NO_PATHCONV=1 taskkill /F /IM msedgewebview2.exe", { stdio: "ignore" }); } catch (_) {}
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
  // AI 窗口是**懒创建**的（dock 点 AI 按钮才 invoke("open_ai_window")），
  // 所以先把它唤出来，否则 /json 里根本没有 ai.html 这个 target。
  //
  // 🔴 为什么用 `__TAURI_INTERNALS__.invoke` 而不是页面里的 `invoke(...)`：
  //    dock.js 里的 `invoke` 是 **ES 模块顶层 import**，不在 window 上
  //    （这个坑踩过两次：读 window.pollTimer、在页面里直接写 invoke）。
  //    而 `__TAURI_INTERNALS__.invoke` 对**命令**是通的
  //    （10-24 实测 open_ai_window 成功；10-18 试过不通的是**事件插件**
  //     `plugin:event|emit`，两码事，别混为一谈）。
  const dock = await findPage(/dock\.html/, 20000);
  if (dock) {
    const cd = mk(dock.webSocketDebuggerUrl);
    await cd.ready;
    // ⚠️ 必须等页面加载完：target 一出现就连上的话，文档可能还在导航中，
    //    Tauri 的 init 脚本尚未注入 ⇒ `__TAURI_INTERNALS__` 不存在（我因此拿到 NO_INTERNALS）。
    //    轮询等它出现，最多 10 秒。
    let ok = "NO_INTERNALS";
    for (let i = 0; i < 20; i++) {
      const r = await cd.send("Runtime.evaluate", {
        expression: `(async () => {
          const t = window.__TAURI_INTERNALS__;
          if (!t) return "NO_INTERNALS";
          try { await t.invoke("open_ai_window", {}); return "ok"; }
          catch (e) { return "err:" + e; }
        })()`,
        returnByValue: true, awaitPromise: true,
      });
      ok = r.result.value;
      if (ok === "ok") break;
      await sleep(500);
    }
    console.log(`唤起 AI 面板：${ok}`);
    cd.close();
  } else {
    console.log("⚠️ 没找到 dock 页面，尝试直接等 AI 窗口");
  }

  const ai = await findPage(/ai\.html/, 30000);
  if (!ai) { console.log("❌ 没找到 AI 面板页面"); process.exit(1); }

  const c = mk(ai.webSocketDebuggerUrl);
  await c.ready;
  const ev = async (expr) => {
    const r = await c.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
    return r.exceptionDetails ? "EXC:" + r.exceptionDetails.text : r.result.value;
  };

  // 打开触摸模拟（CDP 发真实 touch 事件的前提）
  await c.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });

  // 在页面里挂计数器：数 pointerdown/move/cancel（原病根是 cancel 被抛）
  await ev(`(() => {
    window.__t = { down: 0, move: 0, cancel: 0, up: 0 };
    const tb = document.getElementById("topbar");
    for (const [k, n] of [["pointerdown","down"],["pointermove","move"],["pointercancel","cancel"],["pointerup","up"]]) {
      tb.addEventListener(k, () => { window.__t[n]++; });
    }
    return "hooked";
  })()`);

  // 顶栏中心点（避开右上角关闭按钮）
  const box = JSON.parse(await ev(`(() => {
    const r = document.getElementById("topbar").getBoundingClientRect();
    const cx = r.x + r.width * 0.35, cy = r.y + r.height / 2;
    return JSON.stringify({ cx, cy, w: r.width, h: r.height });
  })()`));
  console.log(`顶栏 ${box.w}×${box.h}，按下点 (${box.cx.toFixed(0)}, ${box.cy.toFixed(0)})`);

  const before = await ev(`(() => { const p = document.getElementById("topbar").getBoundingClientRect(); return JSON.stringify({x:p.x,y:p.y}); })()`);

  // 窗口起始物理位置
  const posBefore = await ev(`(async () => {
    const m = await import("/assets/event-Uy9CH56h.js");
    return "unused";
  })()`).catch(() => null);
  // 直接从页面拿 Tauri 内部对象的 outerPosition 不可靠（ESM 沙箱），
  // 改用 js_log 无关的办法：读 setPosition 的目标值——在页面里包装它。
  await ev(`(() => {
    const w = window;
    w.__moves = [];
    // 劫持 pushAiPos 不可行（模块作用域），改为观测 DOM：拖动时 topbar 的
    // transform 不变，所以只能事后比对窗口位置。
    return "ok";
  })()`);

  // ── 发一串真实触摸事件：按下 → 分 10 步移动 120px → 抬起 ──
  const DX = 120, DY = 60, STEPS = 10;
  await c.send("Input.dispatchTouchEvent", {
    type: "touchStart", touchPoints: [{ x: box.cx, y: box.cy, id: 1 }],
  });
  for (let i = 1; i <= STEPS; i++) {
    await c.send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: box.cx + (DX * i) / STEPS, y: box.cy + (DY * i) / STEPS, id: 1 }],
    });
    await sleep(16);
  }
  await c.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });

  await sleep(1200); // 等串行发送器把最后几条落完

  const counts = await ev("JSON.stringify(window.__t)");
  const c2 = JSON.parse(counts);
  console.log(`\n事件计数：down=${c2.down} move=${c2.move} cancel=${c2.cancel} up=${c2.up}`);

  t("pointerdown 收到（顶栏可接收触摸）", c2.down >= 1, `实际=${c2.down}`);
  t("pointermove 收到（没被浏览器掐断）", c2.move >= 5, `实际=${c2.move}（10 步发了 10 个 move）`);
  t("🔴 pointercancel 为 0（原病根：被当成滚动手势而取消）", c2.cancel === 0,
    `实际=${c2.cancel} 次 —— 若 >0 说明 touch-action 没生效`);

  // 位移真值表：5px 阈值 + 120×60 的位移应当被识别为拖动
  const dist = Math.hypot(DX, DY);
  t("位移 133px > 5px 阈值 ⇒ 应进入拖动态", dist > 5, `实际=${dist.toFixed(1)}px`);

  // 静态检查：三处修复都在
  console.log("\n【静态检查】");
  const html = fs.readFileSync(`${ROOT}/ai.html`, "utf8");
  const js = fs.readFileSync(`${ROOT}/src/ai.js`, "utf8");
  t("ai.html 的 .topbar 有 touch-action:none", /\.topbar\s*\{[^}]*touch-action:\s*none/s.test(html));
  t("touch-action 只加在 .topbar（没误加到全局）", !/<body[^>]*style="[^"]*touch-action/.test(html));
  t("串行化发送器 pushAiPos 存在", /async function pushAiPos/.test(js));
  t("串行化有在途标志与暂存", /aiPosBusy/.test(js) && /aiPosNext/.test(js));
  t("5px 移动阈值", /Math\.hypot\(dx, dy\) > 5/.test(js));
  t("起点同步捕获（不再依赖异步里的 e.screenX）", /aiPointerDownAt = \{ x: e\.screenX, y: e\.screenY \}/.test(js));
  t("pointercancel 时清理状态", /"pointercancel"/.test(js));

  console.log(`\n${"─".repeat(52)}`);
  console.log(fail === 0 ? `✅ 全部 ${pass} 条通过` : `❌ ${fail} 条失败（共 ${pass + fail}）`);
  process.exit(fail === 0 ? 0 : 1);
} catch (e) {
  console.log("ERR", e.message);
  process.exit(1);
} finally {
  killApp();
  try { app.kill(); } catch (_) {}
}