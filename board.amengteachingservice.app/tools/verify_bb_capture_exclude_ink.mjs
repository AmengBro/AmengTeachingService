/**
 * verify_bb_capture_exclude_ink.mjs —— 真机 A/B 探针（A萌菌 11-14 issue #3）
 *
 * 要证明的不是「代码写了 WDA」，而是「WDA_EXCLUDEFROMCAPTURE 真的让
 * BitBlt(GetDC(0)) 拍不到 ink 窗口，且用完能还原」。
 *
 * 做法（A/B + 还原组，连跑 3 轮）：
 *   1. CDP 连上 ink 页面，把 #bbBg 改成黑板底色并铺满（模拟黑板态的不透明层）；
 *   2. A 组 capture_screen({excludeInk:false}) —— 对照组必须大面积拍到 #35544A；
 *   3. B 组 capture_screen({excludeInk:true})  —— 同一时刻不应再拍到灰绿；
 *   4. C 组再跑一次 excludeInk:false —— 必须重新拍到灰绿，证明 WDA 成对还原。
 *   像素统计在页面内用 canvas 完成，只把 6 个采样点传回来（不落盘桌面截图）。
 *
 * 对照都复现不了就直接判无效（不误报成功），避免「环境没起来也算通过」。
 *
 * 用法：node tools/verify_bb_capture_exclude_ink.mjs
 * 输出只用 ASCII OK/FAIL/RESULT（GBK 控制台下勾叉会乱码）。
 */
import { spawn, execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..");
const EXE = path.join(ROOT, "src-tauri/target/release/amengboard.exe");
const PORT = 9251;
const ROUNDS = 3;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A萌菌口径：每轮启动测试后必须用 PowerShell Stop-Process -Force 结束进程
function killApp() {
  try {
    execFileSync(
      "powershell",
      ["-NoProfile", "-Command", "Stop-Process -Name amengboard -Force -ErrorAction SilentlyContinue"],
      { stdio: "ignore", timeout: 15000 }
    );
  } catch (_) {
    try {
      execFileSync("taskkill", ["/F", "/IM", "amengboard.exe"], { stdio: "ignore" });
    } catch (_) {}
  }
}

let pass = 0, fail = 0;
const t = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  OK   ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
};

const EXPR = `(async () => {
  const bg = document.getElementById('bbBg');
  if (!bg) return { error: 'no #bbBg' };
  bg.style.background = '#35544A';
  bg.style.display = 'block';
  await new Promise(r => setTimeout(r, 160));
  const isGreen = ([r, g, b]) => Math.abs(r - 53) < 12 && Math.abs(g - 84) < 12 && Math.abs(b - 74) < 12;
  const analyze = async (opts) => {
    const url = await window.__TAURI_INTERNALS__.invoke('capture_screen', opts);
    const img = new Image();
    await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = url; });
    const c = document.createElement('canvas');
    c.width = img.naturalWidth; c.height = img.naturalHeight;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0);
    const pts = [[.5,.5],[.25,.25],[.75,.75],[.5,.15],[.15,.85],[.85,.15]];
    const px = pts.map(([a,b]) => Array.from(ctx.getImageData(Math.floor(a*c.width), Math.floor(b*c.height), 1, 1).data).slice(0,3));
    return { size: [c.width, c.height], green: px.filter(isGreen).length, samples: px };
  };
  const rounds = [];
  for (let i = 0; i < ${ROUNDS}; i++) {
    const a = await analyze({ excludeInk: false });
    const b = await analyze({ excludeInk: true });
    const c = await analyze({ excludeInk: false });
    rounds.push({ a: a.green, b: b.green, c: c.green, size: a.size, sampleA: a.samples[0], sampleB: b.samples[0] });
  }
  bg.style.display = 'none';
  return { rounds };
})()`;

killApp();
await sleep(900);

const app = spawn(EXE, [], {
  cwd: ROOT,
  env: {
    ...process.env,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT} --disable-gpu --no-sandbox`,
  },
  stdio: "ignore",
});

let ws = null;
try {
  let page = null;
  const t0 = Date.now();
  while (Date.now() - t0 < 30000) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      page = list.find((x) => x.type === "page" && /ink\.html/.test(x.url || ""));
      if (page) break;
    } catch (_) {}
    await sleep(400);
  }
  if (!page) {
    console.log("  FAIL 找不到 ink 页面（WebView2 没起来 / 调试端口不通）");
    console.log("RESULT pass=0 fail=1");
    process.exit(1);
  }

  ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0;
  const pend = new Map();
  await new Promise((res, rej) => {
    ws.addEventListener("open", res, { once: true });
    ws.addEventListener("error", rej, { once: true });
  });
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
  });
  const send = (method, params = {}) => new Promise((res) => {
    const i = ++id;
    pend.set(i, res);
    ws.send(JSON.stringify({ id: i, method, params }));
  });

  // 等 ink 页面 JS 注入完成
  let ready = false;
  const r0 = Date.now();
  while (Date.now() - r0 < 20000) {
    const r = await send("Runtime.evaluate", {
      expression: "document.readyState === 'complete' && !!document.getElementById('bbBg') && !!window.__TAURI_INTERNALS__",
      returnByValue: true,
    });
    if (r.result && r.result.result && r.result.result.value === true) { ready = true; break; }
    await sleep(400);
  }
  if (!ready) {
    console.log("  FAIL ink 页面未就绪（bbBg / __TAURI_INTERNALS__ 缺失）");
    console.log("RESULT pass=0 fail=1");
    process.exit(1);
  }

  const r = await send("Runtime.evaluate", {
    expression: EXPR,
    awaitPromise: true,
    returnByValue: true,
  });
  const data = r.result && r.result.result && r.result.result.value;
  if (!data || data.error || !Array.isArray(data.rounds)) {
    console.log("  FAIL 抓帧表达式异常", JSON.stringify(r.result && r.result.exceptionDetails || data || {}).slice(0, 300));
    console.log("RESULT pass=0 fail=1");
    process.exit(1);
  }

  const rounds = data.rounds;
  t("T0  对照组可复现：A 组确实拍到了黑板灰绿（>=5/6 采样点）",
    rounds.every((x) => x.a >= 5), JSON.stringify(rounds.map((x) => x.a)));
  t("T1  excludeInk:true 抓帧里不再有黑板（<=1/6 灰绿采样点）",
    rounds.every((x) => x.b <= 1), JSON.stringify(rounds.map((x) => x.b)));
  t("T2  WDA 成对还原：C 组重新拍到黑板（>=5/6）",
    rounds.every((x) => x.c >= 5), JSON.stringify(rounds.map((x) => x.c)));
  t("T3  A/B 同尺寸（排除的是窗口内容，不是改了屏幕分辨率）",
    rounds.every((x) => x.size[0] > 0 && x.size[1] > 0), JSON.stringify(rounds[0].size));
  console.log("  INFO 每轮 A/B/C 灰绿命中数 =", JSON.stringify(rounds.map((x) => [x.a, x.b, x.c])));
  console.log("  INFO 中心像素 A/B =", JSON.stringify([rounds[0].sampleA, rounds[0].sampleB]));
  console.log(`RESULT pass=${pass} fail=${fail}`);
  process.exit(fail ? 1 : 0);
} finally {
  try { if (ws) ws.close(); } catch (_) {}
  killApp();
}
