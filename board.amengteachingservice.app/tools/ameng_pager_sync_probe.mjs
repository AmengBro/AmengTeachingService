/**
 * 量「左右两个翻页器的页码是否同步」，以及展开是否互斥。
 *
 * 背景（2026-10-17，A萌菌报）：
 *   ① 左右两个面板能同时展开（要互斥）
 *   ② 右侧翻页器的页数比左边慢约 3 秒
 *
 * 做法：AMENG_DEBUG_PPT=pager 把两个窗都造出来，CDP 同时连上，
 * 各自读页码标签，重复采样若干次看两边的收敛时间差。
 */
import { spawn } from "node:child_process";

const EXE = "I:/Data-数据区/应用/自制/amengboard/src-tauri/target/release/amengboard.exe";
const PORT = 9233;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
    send: (method, params = {}) =>
      new Promise((res) => { const i = ++id; pend.set(i, res);
        ws.send(JSON.stringify({ id: i, method, params })); }),
  };
}

async function pages(port, ms = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const l = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      const list = l.filter((x) => x.type === "page" && /pptpager/.test(x.url || ""));
      if (list.length >= 1) return list;
    } catch (_) {}
    await sleep(400);
  }
  return [];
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
  const list = await pages(PORT, 30000);
  if (!list.length) { console.log("❌ 没有 pptpager 窗口"); process.exit(1); }
  console.log(`找到 ${list.length} 个翻页器窗口：`);
  for (const t of list) console.log("  ", t.url);

  // 按 URL 的 ?side= 分组并建连接
  const real = [];
  for (const t of list) {
    const c = mk(t.webSocketDebuggerUrl);
    await c.ready;
    real.push({ side: (/[?&]side=(\w+)/.exec(t.url || "") || [])[1] || "?", c });
  }

  const read = async (cl) => {
    const r = await cl.send("Runtime.evaluate", {
      returnByValue: true,
      expression: `(() => {
        const e = document.getElementById("count");
        const grid = document.getElementById("grid");
        return JSON.stringify({
          label: e ? e.textContent : "?",
          open: grid ? grid.classList.contains("open") : null,
          mySide: new URLSearchParams(location.search).get("side") || "null",
        });
      })()`,
    });
    return r.exceptionDetails ? "EXC" : JSON.parse(r.result.value);
  };

  console.log("\n采样（看两边页码收敛时间差）：");
  for (const ms of [500, 1000, 1500, 2000, 3000, 4000, 6000]) {
    await sleep(ms === 500 ? 500 : 500);
    const snap = [];
    for (const { side, c } of real) snap.push({ side, ...(await read(c)) });
    console.log(`t≈${ms}ms`, JSON.stringify(snap));
  }

  // 互斥测试：点左窗的页码，看右窗会不会自动收起
  console.log("\n互斥测试：展开左边后看右边状态");
  const clickCount = async (cl) => {
    const r = await cl.send("Runtime.evaluate", {
      returnByValue: true,
      expression: `(() => { const b = document.getElementById("count").getBoundingClientRect();
        return JSON.stringify({ x: b.x + b.width/2, y: b.y + b.height/2 }); })()`,
    });
    const p = JSON.parse(r.result.value);
    for (const t of ["mousePressed", "mouseReleased"])
      await cl.send("Input.dispatchMouseEvent", { type: t, x: p.x, y: p.y, button: "left", clickCount: 1 });
  };
  if (real.length >= 2) {
    // 先把两边都展开
    await clickCount(real[0].c); await sleep(1500);
    await clickCount(real[1].c); await sleep(1500);
    console.log("两边都点过后:", JSON.stringify(await Promise.all(real.map(async ({ side, c }) => ({ side, ...(await read(c)) })))));
  }
} catch (e) {
  console.log("ERR", e.message);
} finally {
  try { app.kill(); } catch (_) {}
}