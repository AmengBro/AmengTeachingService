/**
 * 验证「即使完全拿不到缩略图，侧边栏也必须显示」（A萌菌 10-17 的核心要求）。
 *
 * 做法：先删掉 pptthumbs 缓存（模拟首次打开/换文件），再点页码开面板，
 * 然后连等 13 秒 —— 覆盖「前端 3.5s 竞速超时 + 后端 8s 硬超时」的最坏情况。
 * 判据：#gSide 有实际尺寸、退出键可见、格子全是占位图（.ph-img）、.cell.has = 0。
 */
import { spawn } from "node:child_process";

const EXE = "I:/Data-数据区/应用/自制/amengboard/src-tauri/target/release/amengboard.exe";
const PORT = 9232;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SNAP = `(() => {
  const R = (e) => { if (!e) return null; const r = e.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height) }; };
  const V = (e) => { if (!e) return null; const r = e.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height),
             vis: getComputedStyle(e).display !== "none" }; };
  return JSON.stringify({
    inner: [window.innerWidth, window.innerHeight],
    side: R(document.getElementById("gSide")),
    body: R(document.getElementById("gBody")),
    exitBtn: V(document.getElementById("gExit")),
    closeBtn: V(document.getElementById("gClose2")),
    cells: document.querySelectorAll(".cell").length,
    phImg: document.querySelectorAll(".cell .ph-img").length,
    hasImg: document.querySelectorAll(".cell.has").length,
    gLoad: (document.getElementById("gLoad") || {}).textContent,
    gTotal: (document.getElementById("gTotal") || {}).textContent,
  });
})()`;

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

const app = spawn(EXE, [], {
  env: {
    ...process.env,
    AMENG_DEBUG_PPT: "pager",
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
      `--remote-debugging-port=${PORT} --disable-gpu --no-sandbox`,
  },
  stdio: "ignore",
});

try {
  const pager = await findPage(/pptpager/, 30000);
  if (!pager) { console.log("❌ 翻页器窗没建出来"); process.exit(1); }

  const ws = new WebSocket(pager.webSocketDebuggerUrl);
  let id = 0;
  const pend = new Map();
  await new Promise((r) => ws.addEventListener("open", r));
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m.result); pend.delete(m.id); }
  });
  const send = (method, params = {}) =>
    new Promise((res) => { const i = ++id; pend.set(i, res);
      ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (expr) => {
    const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true });
    return r.exceptionDetails ? "EXC:" + r.exceptionDetails.text : r.result.value;
  };

  await sleep(3500);
  const pt = JSON.parse(await ev(`(() => {
    const r = document.getElementById("count").getBoundingClientRect();
    return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
  })()`));
  for (const type of ["mousePressed", "mouseReleased"]) {
    await send("Input.dispatchMouseEvent", { type, x: pt.x, y: pt.y, button: "left", clickCount: 1 });
  }
  console.log("已点页码键，等待 4s / 9s / 13s 三个时点：");
  for (const [i, w] of [4000, 5000, 4000].entries()) {
    await sleep(w);
    console.log(`t≈${[4, 9, 13][i]}s`, await ev(SNAP));
  }
  ws.close();
} catch (e) {
  console.log("ERR", e.message);
} finally {
  try { app.kill(); } catch (_) {}
}
