/**
 * verify_bb_settings_panel.mjs —— 黑板设置卡片抽屉的运行时 DOM 探针（2026-11-15）
 *
 * 静态探针只能证明「代码写了」，这里证明**点下去真的会动**：
 *   抽屉开合 / ^ 菜单互斥 / 模式 tab 联动底栏按钮 / 卡片折叠 /
 *   背景色落到 #bbBg 并存进 settings.json / 无边开关存盘 /
 *   「作为截图插入」后端未接入时只 toast 不产生贴图 / 点外部与 Esc 收起。
 *
 * ⚠️ 边界（别当成整条业务链路已验）：黑板态底栏是用 DOM class 模拟出来的，
 *    没有真的走 enterBlackboard()（那会改穿透 / 清空笔迹）；也不是 300% 缩放
 *    真机触摸。跨窗口 dock 是否盖住抽屉仍需真机点一遍。
 *
 * 探针会把改过的两个设置项**写回原值**再退出，不留在用户配置里。
 * 用法：node tools/verify_bb_settings_panel.mjs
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
  const cs = (el) => getComputedStyle(el);
  const invoke = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);
  const readSettings = async () => {
    const raw = await invoke('get_settings', {});
    return typeof raw === 'string' ? JSON.parse(raw) : raw;
  };
  const panel = $('bbPanel'), settingsBtn = $('bbSettings'), insert = $('bbInsertStage');
  const moreBtn = $('bbMoreBtn'), moreMenu = $('bbMoreMenu');
  const out = {};

  const orig = await readSettings();
  const origBg = orig.bbBgColor || '#35544A';
  const origBorderless = typeof orig.borderlessBlackboard === 'boolean' ? orig.borderlessBlackboard : false;

  // 模拟黑板态底栏显隐（不跑 enterBlackboard，避免真的改穿透 / 清笔迹）
  $('bbMoreWrap').classList.add('on');

  out.initial = {
    panelOn: panel.classList.contains('on'),
    mode: document.body.dataset.bbMode,
    insertDisplay: cs(insert).display,
  };

  settingsBtn.click();
  out.afterOpen = {
    panelOn: panel.classList.contains('on'),
    aria: settingsBtn.getAttribute('aria-expanded'),
    panelDisplay: cs(panel).display,
  };

  moreBtn.click();
  out.exclusive1 = { panelOn: panel.classList.contains('on'), menuOn: moreMenu.classList.contains('on') };
  settingsBtn.click();
  out.exclusive2 = { panelOn: panel.classList.contains('on'), menuOn: moreMenu.classList.contains('on') };

  panel.querySelector('button[data-mode="stage"]').click();
  out.stage = {
    mode: document.body.dataset.bbMode,
    insertDisplay: cs(insert).display,
    tabOn: panel.querySelector('button[data-mode="stage"]').classList.contains('on'),
  };
  panel.querySelector('button[data-mode="board"]').click();
  out.board = { mode: document.body.dataset.bbMode, insertDisplay: cs(insert).display };

  const card = panel.querySelector('.bbCard[data-card="board"]');
  const head = card.querySelector('.bbCardHead');
  head.click();
  const collapsed = card.classList.contains('collapsed');
  head.click();
  out.card = { collapsed, reopened: !card.classList.contains('collapsed') };

  panel.querySelector('.bbSwatch[data-bg="#1A1A1A"]').click();
  await new Promise(r => setTimeout(r, 320));
  const s1 = await readSettings();
  out.color = {
    bg: cs($('bbBg')).backgroundColor,
    saved: s1.bbBgColor,
    swatchOn: panel.querySelector('.bbSwatch[data-bg="#1A1A1A"]').classList.contains('on'),
  };

  // 12-31 起多指手势开关外移到「更多」菜单（TorF 胶囊），不再在设置抽屉里。
  const gestSw = $('bbGestureSwitch');
  gestSw.click();
  await new Promise(r => setTimeout(r, 320));
  const s2 = await readSettings();
  out.borderless = {
    saved: s2.borderlessBlackboard,
    btnOn: gestSw.classList.contains('on'),
  };
  gestSw.click();
  await new Promise(r => setTimeout(r, 320));

  // 展台插入：本轮后端未接入 ⇒ 只 toast，不产生贴图、不框选
  panel.querySelector('button[data-mode="stage"]').click();
  const before = $('bbLayer').children.length;
  insert.click();
  await new Promise(r => setTimeout(r, 220));
  out.insert = {
    toast: $('pptToast').textContent,
    toastShown: $('pptToast').classList.contains('show'),
    imagesBefore: before,
    imagesAfter: $('bbLayer').children.length,
  };

  // 点外部收起（pointerdown 从 body 冒泡到 window）
  settingsBtn.click();
  document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
  out.outside = panel.classList.contains('on');

  // Esc 收起（captureMode 为空时才走这条）
  settingsBtn.click();
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  out.esc = panel.classList.contains('on');

  // 12-31 更多菜单：点「保存」展开三项子菜单 / 再点收起；菜单里的多指手势开关可切换
  moreBtn.click();
  await new Promise(r => setTimeout(r, 60));
  const menuOpen = moreMenu.classList.contains('on');
  $('bbSave').click();
  await new Promise(r => setTimeout(r, 60));
  const subOpen = $('bbSaveSub').classList.contains('on')
    && $('bbSave').getAttribute('aria-expanded') === 'true';
  gestSw.click();
  await new Promise(r => setTimeout(r, 320));
  const gestureAfter = {
    on: gestSw.classList.contains('on'),
    state: $('bbGestureState').textContent,
    menuStill: moreMenu.classList.contains('on'),
  };
  gestSw.click();
  await new Promise(r => setTimeout(r, 320));
  $('bbSave').click();
  await new Promise(r => setTimeout(r, 60));
  const subClosed = !$('bbSaveSub').classList.contains('on');
  out.menu = { menuOpen, subOpen, subClosed, gestureAfter };

  // 还原设置 + 模式，避免把探针状态留给用户配置
  await invoke('save_settings', { json: JSON.stringify({ bbBgColor: origBg, borderlessBlackboard: origBorderless }) });
  panel.querySelector('button[data-mode="board"]').click();
  const s3 = await readSettings();
  out.restored = {
    savedBg: s3.bbBgColor,
    savedBorderless: s3.borderlessBlackboard,
    origBg,
    origBorderless,
  };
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
      expression: "document.readyState === 'complete' && !!document.getElementById('bbPanel') && !!window.__TAURI_INTERNALS__",
      returnByValue: true,
    });
    if (r.result && r.result.result && r.result.result.value === true) { ready = true; break; }
    await sleep(400);
  }
  if (!ready) {
    console.log("  FAIL ink 页面未就绪（bbPanel / __TAURI_INTERNALS__ 缺失）");
    console.log("RESULT pass=0 fail=1");
    killApp();
    process.exit(1);
  }

  const r = await send("Runtime.evaluate", { expression: EXPR, awaitPromise: true, returnByValue: true });
  const d = r.result && r.result.result && r.result.result.value;
  if (!d || d.error) {
    console.log("  FAIL 交互表达式异常", JSON.stringify(r.result && r.result.exceptionDetails || d || {}).slice(0, 400));
    console.log("RESULT pass=0 fail=1");
    killApp();
    process.exit(1);
  }

  t("T1  初始：抽屉关、模式 board、【作为截图插入】隐藏",
    d.initial.panelOn === false && d.initial.mode === "board" && d.initial.insertDisplay === "none",
    JSON.stringify(d.initial));
  t("T2  点【黑板设置】展开抽屉（aria-expanded=true）",
    d.afterOpen.panelOn === true && d.afterOpen.aria === "true" && d.afterOpen.panelDisplay === "flex",
    JSON.stringify(d.afterOpen));
  t("T3  抽屉与 flyout 菜单互斥（两个方向都验）",
    d.exclusive1.panelOn === false && d.exclusive1.menuOn === true
    && d.exclusive2.panelOn === true && d.exclusive2.menuOn === false,
    JSON.stringify([d.exclusive1, d.exclusive2]));
  // 按钮是 flex 容器的直接子项 ⇒ CSS blockification 会把 inline-flex 计算成 flex，
  // 这里两种都算「可见」，真正要排除的是 none（上一态的值）。
  t("T4  切展台模式 ⇒ 按钮出现、tab 高亮",
    d.stage.mode === "stage" && (d.stage.insertDisplay === "flex" || d.stage.insertDisplay === "inline-flex")
    && d.stage.tabOn === true,
    JSON.stringify(d.stage));
  t("T5  切回黑板模式 ⇒ 按钮重新隐藏",
    d.board.mode === "board" && d.board.insertDisplay === "none", JSON.stringify(d.board));
  t("T6  卡片可折叠 / 可再展开", d.card.collapsed === true && d.card.reopened === true);
  t("T7  背景色改黑：#bbBg 生效 + 存进 settings.json",
    /26,\s*26,\s*26/.test(d.color.bg) && d.color.saved === "#1A1A1A" && d.color.swatchOn === true,
    JSON.stringify(d.color));
  t("T8  多指手势开关（更多菜单内）切换写进 settings.json",
    d.borderless.saved === true && d.borderless.btnOn === true, JSON.stringify(d.borderless));
  t("T9  「作为截图插入」后端未接入：只 toast、不产生贴图",
    d.insert.toastShown === true && /展台后端未接入/.test(d.insert.toast)
    && d.insert.imagesAfter === d.insert.imagesBefore,
    JSON.stringify(d.insert));
  t("T10 点外部收起抽屉", d.outside === false);
  t("T11 Esc 收起抽屉", d.esc === false);
  t("T12 探针把两个设置项写回原值",
    d.restored.savedBg === d.restored.origBg && d.restored.savedBorderless === d.restored.origBorderless,
    JSON.stringify(d.restored));
  t("T13 更多菜单「保存」展开三项子菜单，再点收起（aria-expanded 同步）",
    d.menu.menuOpen === true && d.menu.subOpen === true && d.menu.subClosed === true,
    JSON.stringify(d.menu));
  t("T14 更多菜单里多指手势开关可切换：状态文字同步、菜单保持打开",
    d.menu.gestureAfter.on === !d.restored.origBorderless
    && d.menu.gestureAfter.state === (d.menu.gestureAfter.on ? "操作黑板" : "多人书写")
    && d.menu.gestureAfter.menuStill === true,
    JSON.stringify(d.menu.gestureAfter));

  console.log("  INFO 初始态 =", JSON.stringify(d.initial));
  console.log(`RESULT pass=${pass} fail=${fail}`);
  killApp();
  process.exit(fail ? 1 : 0);
} finally {
  try { if (ws) ws.close(); } catch (_) {}
  killApp();
}
