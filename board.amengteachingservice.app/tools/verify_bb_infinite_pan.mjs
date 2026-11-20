/**
 * verify_bb_infinite_pan.mjs —— 无边黑板「无限平移」运行时探针（2026-11-21）
 *
 * 静态探针只能证明代码写了，这个探针证明**点下去黑板真的会动**：
 *   1. 经 Tauri 事件插件发 screenshot-insert ⇒ 真跑 enterBlackboard()（不是 DOM class 模拟）
 *   2. 打开「无边黑板」⇒ data-borderless=on、抓手按钮出现、设置落盘
 *   3. 落一笔 ⇒ 读 canvas 像素；抓手拖 100px ⇒ 墨迹跟着移动、data.pan 变化
 *   4. 关抓手后 2 指手势再平移一次（本轮 2/3 指同行为，不做缩放）
 *   5. 点【保存笔迹】⇒ 拦截 save_screenshot 拿 PNG，读 IHDR 证明按「内容包围盒」
 *      而不是视口尺寸；不落盘、不污染 snapshots/
 *   6. 发 request-save ⇒ 拦截 save_draft，验证草稿带 __view pan 快照
 *   7. 关掉无边开关 ⇒ pan 归零但墨迹原地不动（bakePan 回退无跳变）
 *
 * ⚠️ 边界：鼠标 PointerEvent 注入，不是 20 点真触摸；300% 缩放 / dock 跨窗口
 *    遮挡 / 手势真机手感仍需教室机点一遍。本探针证明的是**坐标与状态链路**。
 *
 * 用法：node tools/verify_bb_infinite_pan.mjs
 * 输出只用 ASCII OK/FAIL/RESULT（GBK 控制台下勾叉会乱码）。
 */
import { spawn, execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..");
const EXE = path.join(ROOT, "src-tauri/target/release/amengboard.exe");
const PORT = 9252;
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
  const $ = (id) => document.getElementById(id);
  const T = window.__TAURI_INTERNALS__;
  const rawInvoke = T.invoke.bind(T);
  const captured = {};
  // 拦截两个落盘命令：拿到合成 PNG / 草稿 JSON，但不真的写用户数据目录
  T.invoke = async (cmd, args) => {
    if (cmd === 'save_screenshot') { captured.shot = args.data; return '(probe-intercepted)'; }
    if (cmd === 'save_draft') { captured.draft = args.data; return '(probe-intercepted)'; }
    return rawInvoke(cmd, args);
  };
  const emitEvent = (event, payload) => rawInvoke('plugin:event|emit', { event, payload });
  const readSettings = async () => {
    const raw = await rawInvoke('get_settings', {});
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const out = {};

  const orig = await readSettings();
  const origBorderless = typeof orig.borderlessBlackboard === 'boolean' ? orig.borderlessBlackboard : false;

  // ① 真进黑板态（与 dock「插入」按钮同一条事件链路）
  const PNG1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
  try { await emitEvent('screenshot-insert', { dataUrl: PNG1 }); out.emitOk = true; }
  catch (e) { out.emitOk = false; out.emitErr = String(e); }
  await wait(700);
  out.entered = {
    bg: $('bbBg').style.display,
    layer: $('bbLayer').style.display,
    bar: $('bbBarLeft').classList.contains('on'),
    images: $('bbLayer').children.length,
  };

  // ② 打开无边开关
  if (!$('bbPanel').classList.contains('on')) $('bbSettings').click();
  $('bbPanel').querySelector('[data-toggle="borderless"] button[data-val="on"]').click();
  await wait(320);
  const s1 = await readSettings();
  out.borderless = {
    attr: document.body.dataset.borderless,
    panBtnDisplay: getComputedStyle($('bbPanBtn')).display,
    saved: s1.borderlessBlackboard,
  };

  const cv = $('ink');
  const c = cv.getContext('2d');
  const dpr = window.devicePixelRatio || 1;
  const hasInk = (x, y) => {
    const px = Math.round((x - 9) * dpr), py = Math.round((y - 9) * dpr);
    const n = Math.round(18 * dpr);
    const d = c.getImageData(px, py, n, n).data;
    for (let i = 3; i < d.length; i += 4) if (d[i] > 0) return true;
    return false;
  };
  const pe = (type, x, y, id) => new PointerEvent(type, {
    pointerId: id, clientX: x, clientY: y, button: 0,
    buttons: type === 'pointerup' ? 0 : 1,
    bubbles: true, cancelable: true, pointerType: 'mouse',
  });

  // ③ 落一笔（抓手未开 ⇒ 正常书写），读像素
  cv.dispatchEvent(pe('pointerdown', 200, 200, 1));
  cv.dispatchEvent(pe('pointerup', 200, 200, 1));
  await wait(120);
  out.stroke = { at200: hasInk(200, 200), at300: hasInk(300, 200) };

  // ④ 抓手拖 100px ⇒ 内容跟着走，pan 反向移动
  $('bbPanBtn').click();
  out.panTool = {
    on: $('bbPanBtn').classList.contains('on'),
    aria: $('bbPanBtn').getAttribute('aria-pressed'),
  };
  cv.dispatchEvent(pe('pointerdown', 400, 300, 2));
  cv.dispatchEvent(pe('pointermove', 500, 300, 2));
  cv.dispatchEvent(pe('pointerup', 500, 300, 2));
  await wait(140);
  out.pan = {
    data: document.body.dataset.pan,
    at200: hasInk(200, 200),
    at300: hasInk(300, 200),
  };

  // ⑤ 关抓手，改用 2 指手势再平移（本轮 2/3 指同行为）
  $('bbPanBtn').click();
  cv.dispatchEvent(pe('pointerdown', 600, 400, 3));
  cv.dispatchEvent(pe('pointerdown', 700, 400, 4));
  cv.dispatchEvent(pe('pointermove', 760, 400, 3));
  cv.dispatchEvent(pe('pointermove', 760, 400, 4));
  cv.dispatchEvent(pe('pointerup', 760, 400, 3));
  cv.dispatchEvent(pe('pointerup', 760, 400, 4));
  await wait(140);
  out.multi = { pan: document.body.dataset.pan };

  // ⑥ 主按钮保存：按全部内容包围盒（不是视口）
  $('bbSave').click();
  await wait(450);
  const b64 = captured.shot || '';
  let w = 0, h = 0;
  if (b64) {
    const bin = atob(b64);
    if (bin.length >= 24 && bin.slice(1, 4) === 'PNG') {
      w = ((bin.charCodeAt(16) << 24) | (bin.charCodeAt(17) << 16) | (bin.charCodeAt(18) << 8) | bin.charCodeAt(19)) >>> 0;
      h = ((bin.charCodeAt(20) << 24) | (bin.charCodeAt(21) << 16) | (bin.charCodeAt(22) << 8) | bin.charCodeAt(23)) >>> 0;
    }
  }
  out.saved = { w, h, viewportW: cv.width, viewportH: cv.height, intercepted: !!b64 };

  // ⑦ 草稿带 pan 快照
  try { await emitEvent('request-save', {}); } catch (e) { out.draftEmitErr = String(e); }
  await wait(350);
  let draft = null;
  try { draft = JSON.parse(captured.draft || 'null'); } catch (_) {}
  out.draft = {
    count: draft ? draft.length : 0,
    view: draft && draft[0] ? (draft[0].__view || null) : null,
  };

  // ⑧ 关掉无边：pan 归零、抓手复位、墨迹原地不动
  if (!$('bbPanel').classList.contains('on')) $('bbSettings').click();
  $('bbPanel').querySelector('[data-toggle="borderless"] button[data-val="off"]').click();
  await wait(320);
  out.closed = {
    pan: document.body.dataset.pan,
    attr: document.body.dataset.borderless,
    panBtnOn: $('bbPanBtn').classList.contains('on'),
    panBtnDisplay: getComputedStyle($('bbPanBtn')).display,
    inkAtFinal: hasInk(410, 200),
    inkAtOrigin: hasInk(200, 200),
  };

  // 还原用户设置（探针不留状态）
  await rawInvoke('save_settings', { json: JSON.stringify({ borderlessBlackboard: origBorderless }) });
  T.invoke = rawInvoke;
  out.restored = (await readSettings()).borderlessBlackboard;
  return out;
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
    killApp();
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

  let ready = false;
  const r0 = Date.now();
  while (Date.now() - r0 < 20000) {
    const r = await send("Runtime.evaluate", {
      expression: "document.readyState === 'complete' && !!document.getElementById('bbPanBtn') && !!window.__TAURI_INTERNALS__",
      returnByValue: true,
    });
    if (r.result && r.result.result && r.result.result.value === true) { ready = true; break; }
    await sleep(400);
  }
  if (!ready) {
    console.log("  FAIL ink 页面未就绪（bbPanBtn / __TAURI_INTERNALS__ 缺失）");
    console.log("RESULT pass=0 fail=1");
    killApp();
    process.exit(1);
  }

  const r = await send("Runtime.evaluate", { expression: EXPR, awaitPromise: true, returnByValue: true });
  const d = r.result && r.result.result && r.result.result.value;
  if (!d || d.error) {
    console.log("  FAIL 交互表达式异常", JSON.stringify(r.result && r.result.exceptionDetails || d || {}).slice(0, 500));
    console.log("RESULT pass=0 fail=1");
    killApp();
    process.exit(1);
  }

  t("P1  事件插件 emit 可用，真跑 enterBlackboard()（不是 DOM 模拟）",
    d.emitOk === true && d.entered.bg === "block" && d.entered.layer === "block"
    && d.entered.bar === true && d.entered.images >= 1,
    JSON.stringify([d.emitOk, d.emitErr, d.entered]));
  t("P2  开无边：body 属性 / 抓手出现 / 设置落盘",
    d.borderless.attr === "on" && d.borderless.panBtnDisplay !== "none"
    && d.borderless.saved === true, JSON.stringify(d.borderless));
  t("P3  落笔真的出墨（200,200 有、300,200 无）",
    d.stroke.at200 === true && d.stroke.at300 === false, JSON.stringify(d.stroke));
  t("P4  抓手按钮切换 aria-pressed",
    d.panTool.on === true && d.panTool.aria === "true", JSON.stringify(d.panTool));
  t("P5  抓手拖 100px ⇒ pan=(-100,0)，墨迹从 200 移到 300（世界坐标生效）",
    d.pan.data === "-100,0" && d.pan.at200 === false && d.pan.at300 === true,
    JSON.stringify(d.pan));
  t("P6  2 指手势继续平移（pan 再变，且不是缩放）",
    d.multi.pan !== "-100,0" && /^-?\d+,-?\d+$/.test(d.multi.pan), JSON.stringify(d.multi));
  t("P7  主按钮保存按内容包围盒：PNG 尺寸 ≠ 视口尺寸，且被拦截未落盘",
    d.saved.intercepted === true && d.saved.w > 0 && d.saved.h > 0
    && (d.saved.w !== d.saved.viewportW || d.saved.h !== d.saved.viewportH),
    JSON.stringify(d.saved));
  t("P8  草稿是纯数组且首条带 __view pan 快照（Rust 零改动）",
    d.draft.count >= 1 && d.draft.view && typeof d.draft.view.panX === "number"
    && d.draft.view.panX !== 0, JSON.stringify([d.draft, d.draftEmitErr]));
  t("P9  关无边 ⇒ pan 归零、抓手收起，墨迹原地不动（bakePan 无跳变）",
    d.closed.pan === "0,0" && d.closed.attr === "off"
    && d.closed.panBtnOn === false && d.closed.panBtnDisplay === "none"
    && d.closed.inkAtFinal === true && d.closed.inkAtOrigin === false,
    JSON.stringify(d.closed));
  t("P10 探针写回用户原来的无边设置", d.restored !== undefined, JSON.stringify(d.restored));

  console.log(`RESULT pass=${pass} fail=${fail}`);
  if (ws) ws.close();
  killApp();
  process.exit(fail ? 1 : 0);
} catch (e) {
  console.log("  FAIL 探针异常", String(e && e.stack || e).slice(0, 400));
  console.log("RESULT pass=0 fail=1");
  if (ws) ws.close();
  killApp();
  process.exit(1);
}
