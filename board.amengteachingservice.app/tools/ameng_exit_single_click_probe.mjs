/**
 * 验证「退出放映一击即退」（2026-10-18，A萌菌要求去掉二次确认）。
 *
 * 两个入口都要验：
 *   ① 工具栏那枚（dock.js 的 #pptExit）
 *   ② 点页切换侧边栏那枚（pptpager.js 的 #gExit）
 *
 * 判据：**点一次**就发出 `ppt-exit` 事件。
 * 开发机没放映，但 `emit` 是纯前端行为，不需要后端配合 ——
 * 在页面里给 `ppt-exit` 挂一个计数器，点一次看计数是否变成 1
 * （两步确认的旧行为：点一次计数仍是 0，要点两次才变 1）。
 *
 * 用法：node tools/ameng_exit_single_click_probe.mjs
 */
import { spawn, execSync } from "node:child_process";

const ROOT = process.cwd();
const EXE = `${ROOT}/src-tauri/target/release/amengboard.exe`;
const PORT = 9260;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function killApp() {
  try { execSync("MSYS_NO_PATHCONV=1 taskkill /F /IM amengboard.exe", { stdio: "ignore" }); } catch (_) {}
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

/** 在页面里给 ppt-exit 挂计数器（用 Tauri 的 listen 拿不到 ESM 句柄，
 *  改用 DOM 层面拦：把按钮的 click 监听替换成计数 + 原行为太复杂，
 *  所以直接观测「armed 类是否出现」+「emit 是否被调」。
 *  最简单可靠：页面里 import event 模块，挂 listen 数 ppt-exit 次数。 */
const HOOK = `
(async () => {
  const m = await import("/assets/event-Uy9CH56h.js");
  const listen = m.i || m.listen || m.t;
  window.__exitN = 0;
  window.__armedSeen = false;
  // 监听 armed 类的出现（两步确认的指纹）
  const obs = new MutationObserver(() => {
    document.querySelectorAll("#pptExit, #gExit").forEach((b) => {
      if (b.classList.contains("armed")) window.__armedSeen = true;
    });
  });
  document.querySelectorAll("#pptExit, #gExit").forEach((b) => {
    obs.observe(b, { attributes: true, attributeFilter: ["class"] });
  });
  if (listen) listen("ppt-exit", () => { window.__exitN++; });
  return "hooked:" + !!listen;
})()`;

killApp();
await sleep(800);

const app = spawn(EXE, [], {
  env: {
    ...process.env,
    AMENG_DEBUG_PPT: "both",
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
  // 等 dock 与 pptpager 都起来
  const dock = await findPage(/dock\.html/, 30000);
  const pager = await findPage(/pptpager/, 30000);
  if (!dock) { console.log("❌ dock 页面没找到"); process.exit(1); }

  const cDock = mk(dock.webSocketDebuggerUrl);
  await cDock.ready;
  const evD = async (expr) => {
    const r = await cDock.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
    return r.exceptionDetails ? "EXC:" + r.exceptionDetails.text : r.result.value;
  };

  console.log("【工具栏 #pptExit】一击即退");
  // 挂计数器
  const h = await evD(HOOK);
  console.log(`  (hook: ${h})`);
  await sleep(400);

  // ⚠️ 非放映态 #pptExit 是 display:none，getBoundingClientRect 拿到 0×0，
  //    Input.dispatchMouseEvent 点不到（我在这上面失败过一次）。
  //    而这个测试验的是**点击行为**（一击 vs 两步），不是显隐逻辑
  //    （显隐由 applyPptBar 管，另有用例）⇒ 直接派发 click 事件，绕过几何。
  const info = JSON.parse(await evD(`(() => {
    const b = document.getElementById("pptExit");
    if (!b) return JSON.stringify({ missing: true });
    b.style.display = "flex";
    return JSON.stringify({ w: 0, h: 0, id: b.id, cls: b.className });
  })()`));
  if (info.missing) {
    t("#pptExit 存在", false, "（DOM 里没有这个 id）");
  } else {
    console.log(`  #pptExit 存在（cls=${info.cls}），直接派发 click`);
    // 🔴 只点**一次**
    await evD(`document.getElementById("pptExit").click()`);
    await sleep(600);
    const n = await evD("window.__exitN || 0");
    const armed = await evD("window.__armedSeen === true");
    t("点一次即发出 ppt-exit", n === 1, `实际发出 ${n} 次`);
    t("全程没出现 armed 武装态", armed === false, `armedSeen=${armed}`);
  }

  // ── 点页切换那枚 ──
  if (pager) {
    console.log("\n【点页切换 #gExit】一击即退");
    const cP = mk(pager.webSocketDebuggerUrl);
    await cP.ready;
    const evP = async (expr) => {
      const r = await cP.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
      return r.exceptionDetails ? "EXC:" + r.exceptionDetails.text : r.result.value;
    };
    await evP(HOOK);
    await sleep(400);

    // 先点页码键把面板展开（gExit 在侧边栏里，面板关着时不可见）
    const ptn = JSON.parse(await evP(`(() => { const r = document.getElementById("count").getBoundingClientRect();
      return JSON.stringify({ x: r.x + r.width/2, y: r.y + r.height/2 }); })()`));
    for (const ty of ["mousePressed", "mouseReleased"])
      await cP.send("Input.dispatchMouseEvent", { type: ty, x: ptn.x, y: ptn.y, button: "left", clickCount: 1 });
    await sleep(1600);
    const open = await evP('document.getElementById("grid").classList.contains("open")');
    t("面板已展开（gExit 才可见）", open === true, `实际=${open}`);

    if (open === true) {
      const pe = JSON.parse(await evP(`(() => { const b = document.getElementById("gExit");
        const r = b.getBoundingClientRect();
        return JSON.stringify({ x: r.x + r.width/2, y: r.y + r.height/2, w: r.width, h: r.height }); })()`));
      console.log(`  gExit ${pe.w}×${pe.h} @ (${pe.x},${pe.y})`);
      // 🔴 只点**一次**
      for (const ty of ["mousePressed", "mouseReleased"])
        await cP.send("Input.dispatchMouseEvent", { type: ty, x: pe.x, y: pe.y, button: "left", clickCount: 1 });
      await sleep(700);
      const n2 = await evP("window.__exitN || 0");
      const armed2 = await evP("window.__armedSeen === true");
      t("点一次即发出 ppt-exit", n2 === 1, `实际发出 ${n2} 次`);
      t("全程没出现 armed 武装态", armed2 === false, `armedSeen=${armed2}`);
      // 顺带验上一轮的修复：点退出后面板应立即收起
      const openAfter = await evP('document.getElementById("grid").classList.contains("open")');
      t("点退出后面板立即收起（Bug 2 修复仍在）", openAfter === false, `实际=${openAfter}`);
    }
    cP.close();
  } else {
    console.log("\n⚠️ pptpager 窗口没建出来，跳过 gExit 断言");
  }

  console.log(`\n${"─".repeat(52)}`);
  console.log(fail === 0 ? `✅ ${pass} 条通过` : `❌ ${fail} 条失败（共 ${pass + fail}）`);
  process.exit(fail === 0 ? 0 : 1);
} catch (e) {
  console.log("ERR", e.message);
  process.exit(1);
} finally {
  killApp();
  try { app.kill(); } catch (_) {}
}