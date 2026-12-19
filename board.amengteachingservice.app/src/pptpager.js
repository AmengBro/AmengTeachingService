import { emit, listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
// 🔴🔴 窗口 API 必须**静态 import**（2026-10-17 修「点页码打不开面板 / 卡死」的真凶）。
//
// 原来这里写的是 `await import("@tauri-apps/api/window")` —— vite 只在**构建时**
// 静态解析 bare specifier，运行时的动态 import 原样保留 ⇒ WebView2 解析不了这个
// 裸名 ⇒ 整段抛错 ⇒ 被 `catch` 吞掉。
//
// 后果链条（用户实机截图：只露出左上角一小块"点任意页切换"）：
//   setWindowSize(true) 失败 ⇒ 窗口仍是收起态 112×46
//   ⇒ #gMain 的 y=64 已在窗口外 ⇒ #gBody 缩到 18×18
//   ⇒ 10 个格子建好了但全被裁掉 ⇒ 用户观感 = "打不开 / 卡死"
// （**不是没打开，是打开了但被裁在窗口外** —— 排查时先量 `innerWidth/innerHeight`）
//
// 其它 5 个页面（ai/dock/exitorb/pptwait/speech-setup）都是静态 import，只有这里写成动态的。
import {
  getCurrentWindow,
  currentMonitor,
  PhysicalSize,
  PhysicalPosition,
} from "@tauri-apps/api/window";
// 左右两窗的协同决策（纯函数，可被 tools/verify_pager_relay.mjs 离线单测）
import { relayDecision, shouldYieldOnPeerOpen } from "./pager-relay.js";
// 占位图（灰底 + 橙色 PowerPoint 图标，A萌菌提供）。
//
// 🔴 **必须先显示占位图、再显示转圈、最后才换真图**，三态缺一不可：
//   · 占位图 —— 格子一建出来就有内容，**不会看到"一排空白框"**；
//   · 转圈   —— 明确告知"正在取这一页"，而不是让人以为卡片是坏的；
//   · 真图   —— 到了才替换。
// 之前只做了"占位图标（内联 SVG）+ 无转圈"，用户反馈「加载时没有转圈」；
// 而一旦没有占位图兜底，转圈之前那一段就是纯白，等于没有任何反馈。
import thumbPlaceholder from "./img/thumb-placeholder.png";

/**
 * 翻页小窗脚本（左 / 右两个窗口**完全一致**，都渲染 [<] [i/n] [>]）。
 *
 * 这个窗口**永远不穿透、永远可点**（Rust 侧没给它加 WS_EX_TRANSPARENT，
 * 且加了 WS_EX_NOACTIVATE），所以放映模式下点它不会点穿到 PPT，
 * 也不会抢走 PPT 的焦点 —— 这正是之前「按钮没反应、点了都只翻下一页」的根因。
 *
 * 三个独立按钮：
 *   <  → emit ppt-prev   （上一页）
 *   i/n → 开合缩略图网格（跳页面板，见下）
 *   >  → emit ppt-next   （下一页）
 *
 * 可见性由后端 ppt 常驻线程统一控制（进入放映 show / 退出 hide）。
 *
 * 【首帧竞态修复】翻页窗是「进放映后才动态创建」的，后端在创建窗口的同一轮
 * 就 emit 了首帧 ppt-state（带真实页码），但那时 WebView 还没加载完本脚本、
 * 监听还没注册 → 这帧被丢掉；之后只要页码不变就不再发新帧，
 * 窗口会永久停在 HTML 写死的 "?/?"。所以窗口一加载完就主动 emit ppt-request-state，
 * 让后端把最近一次真实状态回放过来。
 *
 * ── 缩略图跳页面板 ──────────────────────────────────────────────
 * 点页码 → 窗口撑大成一格一格的缩略图，点哪跳哪。
 *
 * 🔴 **占位图先出、真图渐进替换**（这是整个功能能落地的关键）：
 * 导出缩略图要几秒（COM `Presentation.Export`），若等导出完才弹面板，
 * 点页码会"没反应"；若一开始就依赖真图，WPS 导出不支持时功能直接废掉。
 * 所以格子先用占位图（近白底 + MSPPT 图标 + 页码）铺满，后端 emit `ppt-thumbs`
 * 后逐格换成真图 —— 慢只影响"图晚点出现"，不影响能不能用、会不会点错页。
 *
 * 缩略图按需加载：只读**当前可见**那几页（`ppt_thumb_data` 返回 base64），
 * 几十页一次性全读会让这个小窗吃掉几十 MB 内存。已读过的缓存在 `thumbCache`，
 * 开关面板不重复读。
 */

const count = document.getElementById("count");
const prev = document.getElementById("prev");
const next = document.getElementById("next");

const grid = document.getElementById("grid");
const gBody = document.getElementById("gBody");
const gLoad = document.getElementById("gLoad");
const gHint = document.getElementById("gHint");
// 预览面板里的侧边栏（退出放映 / 收起）
const gTotal = document.getElementById("gTotal");
const gExit = document.getElementById("gExit");
const gAnnotRow = document.getElementById("gAnnotRow");
const gClose2 = document.getElementById("gClose2");
const gProgFill = document.getElementById("gProgFill");
const gProgNum = document.getElementById("gProgNum");
const gProgTot = document.getElementById("gProgTot");

/**
 * 侧边栏的缩略图进度条。
 *
 * 🔴 为什么要有它：用户要求「缩略图加载时侧边栏显示出来」——
 * 侧边栏不能是块空占位，它得在导出期间**持续给出进展**，
 * 否则「占位图 + 转圈」之外没有任何整体进度感，用户不知道还要等多久。
 * 逐格进度比"已完成 N / 共 M"更实在，因为真图是一张张替换上去的。
 */
function updateProgress() {
  if (!gProgFill) return;
  const total = tot > 0 ? tot : 0;
  let ready = 0;
  for (const [, c] of cells) if (c.el.classList.contains("has")) ready++;
  const pct = total > 0 ? Math.round((ready / total) * 100) : 0;
  gProgFill.style.width = pct + "%";
  if (gProgNum) gProgNum.textContent = String(ready);
  if (gProgTot) gProgTot.textContent = total > 0 ? String(total) : "?";
}

/**
 * 「退出放映」—— **单击即退，无两步确认**。
 *
 * 🔴 2026-10-18 改（A萌菌明确要求：「退出放映按钮不用二次确认，
 *    包括工具栏和点页切换」）。原先是两步（首点把按钮染成警示色"武装"，
 *    2.5 秒内再点才真发 `ppt-exit`），理由是"退出会丢放映位置、误触代价大"。
 *
 *    为什么最终去掉：那个代价被高估了 —— 退出放映只是结束放映，PPT 本身
 *    还在，重新放映能从当前页附近继续；而两步给"我想退出"这个**明确意图**
 *    平添一次摩擦。用户口径优先。
 *
 *    保留 `armExit` 这个名字只是为了让调用点不用改；它现在只是个直通绑定。
 */
function armExit(btn, onFire) {
  return btn.addEventListener("click", (e) => {
    e.stopPropagation();
    onFire();
  });
}

let lastLabel = "";
function setLabel(text) {
  if (text && text !== lastLabel) {
    count.textContent = text;
    lastLabel = text;
  }
}

// 页码字符串与"来源"是**两件独立的事**：页码可能不变（`5/?` → `5/?`），
// 但来源从 com 变成了 fallback —— 那正是最该让用户看到的时刻。
// 所以比较签名时把来源一起算进去，否则那一帧的配色/提示会卡住不更新。
let lastSrcSig = "";
function setSrcSig(sig) {
  if (sig === lastSrcSig) return false;
  lastSrcSig = sig;
  return true;
}

// 三键各自独立点击，互不串台
prev.addEventListener("click", () => {
  emit("ppt-prev").catch(() => {});
});
next.addEventListener("click", () => {
  emit("ppt-next").catch(() => {});
});

// ── 「内部批注器」按钮（2026-11-25 按 A萌菌决策重做）────────────────
//
// 🔴 旧版是个来回切换的开关，标签在「内置批注器 / 外部批注器」之间变，
//    和设置里的「PPT 放映时默认隐藏工具栏」两个概念叠在一起 ⇒ 用户反馈「开关混乱」。
//
// 新版收敛成**单向按钮**：
//   · 放映默认 = 外部批注器（工具栏 + 悬浮球全藏，只留翻页器侧边栏）⇒ 按钮显示；
//   · 点一下 ⇒ 启用内置批注器（ink + dock 显示、悬浮球出来）⇒ **按钮自身消失**；
//   · 本次放映内不再切回外部（不想再给一个反向入口），退出放映由后端恢复默认值，
//     下次放映按钮重新出现。
//
// 状态真源在后端 `PPT_ANNOTATOR`，两侧翻页窗都监听 `ppt-annotator-changed` 同步。
let annotOn = false; // 放映默认 = 外部批注器（按钮可见）

function renderAnnot() {
  if (!gAnnotRow) return;
  // 已启用内置 ⇒ 按钮整个藏起来；没启用 ⇒ 显示「内部批注器」按钮。
  gAnnotRow.classList.toggle("gone", annotOn);
  gAnnotRow.setAttribute("aria-hidden", String(annotOn));
  gAnnotRow.classList.toggle("on", annotOn);
}

async function loadAnnotState() {
  try {
    annotOn = (await invoke("ppt_get_annotator")) !== false;
    renderAnnot();
  } catch (err) {
    console.error("[pptpager] 读取内置批注器状态失败", err);
  }
}

if (gAnnotRow) {
  // 单向：只有「启用内置批注器」一个动作，点了不会反向切回外部。
  gAnnotRow.addEventListener("click", async () => {
    if (annotOn) return;
    try {
      // Rust 侧同步 ink + dock 显隐，并广播 ppt-annotator-changed（含另一侧翻页窗）
      annotOn = (await invoke("ppt_set_annotator", { enable: true })) !== false;
      renderAnnot();
    } catch (err) {
      console.error("[pptpager] 启用内置批注器失败", err);
    }
  });
  // 后端是唯一真源：进入放映会置 false、退出会置 true、点按钮会置 true，
  // 三条路径都通过这条事件同步到本窗（原来只有前端 emit、后端不广播 ⇒ 另一侧收不到）。
  listen("ppt-annotator-changed", (event) => {
    const on = event && event.payload && typeof event.payload.on === "boolean"
      ? event.payload.on
      : false;
    annotOn = on;
    renderAnnot();
  });
  loadAnnotState();
}

// ── 缩略图网格状态 ──────────────────────────────────────────────
let cur = 0;
let tot = 0;
let gridOpen = false;
const cells = new Map(); // 页码 → { el, img }
/** 页码 → dataURL。已读过的不再重复读（开关面板/滚动来回都不会再请求）。 */
const thumbCache = new Map();

/** 收起态窗口尺寸（CSS 逻辑像素）。🔴 必须与 Rust 的 `PAGER_W/PAGER_H` 一致
 *  （lib.rs 的 set_ppt_pager_blocking）—— 两边不一致的话收起时窗口被拉回旧宽度，
 *  新加的「退出放映」按钮会被裁掉。 */
const PAGER_W = 112;
const PAGER_H = 46;
/** 展开态（缩略图网格）的尺寸。 */
const GRID_W = 680;  // 含右侧边栏（96px）
const GRID_H = 400;

/**
 * 展开/收起时改窗口尺寸。**必须改**，否则 142×46 的小窗会把网格裁得只剩一条。
 *
 * 用 `PhysicalSize`（物理像素）+ `scaleFactor` 换算：教室机是 300% 缩放，
 * 直接拿 CSS 尺寸当物理尺寸会让窗口只有应有大小的一半。
 *
 * 🔴 **顺带把窗口挪回屏幕内**：翻页小窗默认贴在屏幕**右下角**（左窗贴左下角），
 * 尺寸一变，右边缘/下边缘就跑到屏幕外去了 —— 表现是"网格右边一截点不到"。
 * 所以每次改完尺寸都按当前矩形夹回屏幕内（右下角窗夹右+下，左下角窗夹左）。
 */
async function setWindowSize(open) {
  try {
    const win = getCurrentWindow();
    const sc = (await win.scaleFactor()) || 1;
    const cw = open ? GRID_W : PAGER_W;
    const ch = open ? GRID_H : PAGER_H;
    const pw = Math.round(cw * sc);
    const ph = Math.round(ch * sc);
    // 🔴🔴 **边距归零 = 真贴边**（2026-10-25 修 B1「翻页器没贴到底部」）。
    //   原来用 `18 × sc`：一体机 300% 缩放下 sc=1.5~3 ⇒ 边距 27~54px，
    //   屏幕上看着就是"悬在底部上方一截"，用户明确报"没贴到底部"。
    //   「贴底」的语义就是**底边与屏幕底边重合**，不是"离底 18px"。
    //   Rust 的 anchor_pager 已同步归零（两边必须一致，否则位置来回跳）。
    const margin = 0;

    // 🔴🔴 `currentMonitor` 是**模块级函数**，不是 Window 实例方法
    //    （2026-10-17 被这个坑住：`win.currentMonitor is not a function`，
    //      害得窗口永远不变大、面板被裁。运行时 dump Window 原型才定位到）。
    const mon = await currentMonitor();
    const ms = mon ? mon.size : null;
    const mp = mon ? mon.position : null;
    let x, y;
    if (ms && mp) {
      // 🔴 **贴哪侧用 MY_SIDE 判定，不再用"当前矩形离哪边近"的启发式**（10-23 起）。
      //    旧判据 `stickRight = pos.x + size.width > 屏幕右边 - 8` 依赖
      //    `outerPosition()/outerSize()` 回读 —— 而标题栏被剥掉/加回来的瞬间，
      //    这两个回读值是**过渡态**（带着标题栏的更大尺寸），足以让 stickRight 翻面，
      //    窗口忽左忽右。MY_SIDE 来自后端建窗时的 `?side=left|right`，是恒定值。
      x = MY_SIDE === "left"
        ? mp.x + margin
        : mp.x + ms.width - pw - margin;
      y = mp.y + ms.height - ph - margin; // 始终贴底（原本就是贴底设计的）
      x = Math.max(mp.x, Math.min(x, mp.x + ms.width - pw));
    } else {
      // 拿不到显示器信息就别动位置，只改尺寸（回退路径：保持原样好过瞎猜）
      const pos = await win.outerPosition();
      x = pos.x;
      y = pos.y;
    }
    await win.setSize(new PhysicalSize(pw, ph));
    await win.setPosition(new PhysicalPosition(x, y));
    // 🔴 这条不能省：窗口尺寸变了 = 面板可见区域变了，得让用户看得见。
    //   之前这里什么都不打，改坏了（上面那个动态 import）也只有
    //   console.warn 一行、真机看不到 ⇒ 「面板打不开」查了半天才定位到尺寸没变。
    // 顺带把「底边距」算出来 —— B1 这类"没贴底"的问题，看这行就能直接读实际值。
    const gap = ms && mp ? mp.y + ms.height - (y + ph) : -1;
    invoke("js_log", {
      msg: `[pptpager] 窗口 ${open ? "展开" : "收起"} → ${pw}×${ph} @ (${x},${y})，底边距=${gap}px（期望 ${margin}）`,
    }).catch(() => {});
  } catch (e) {
    // 🔴 拿不到窗口 API 就不致命（面板还能用，只是尺寸/位置不对），
    //    但**必须落日志**：上一次这个 catch 吞掉了"面板打不开"的真凶。
    invoke("js_log", { msg: `[pptpager] 调整窗口尺寸失败：${e && e.message ? e.message : e}` })
      .catch(() => {});
  }
}

/**
 * 🔴 **总页未知时也建一个可用的骨架**（2026-10-17，A萌菌明确要求）。
 *
 * 以前这里 `n = tot > 0 ? tot : 0` ⇒ 读不到页数时**一个格子都不建**，
 * 于是「点页码没反应、没有占位图、侧边栏像不存在」—— 这三个现象是**同一件事**，
 * 而它们恰好就是用户 10-12 报的那三条（"侧边栏实际上没有出现，也没有占位图"）。
 *
 * 用户定的规格：**固定 10 格**。理由：COM 读不到页数时不代表用户不需要面板，
 * 恰恰是**最需要**看到"现在连不上、但我能翻页"的时候。
 * 拿到真实 `tot` 后由 ppt-state 处理器里的 `cells.size !== total` 分支重建。
 *
 * `skeleton` 标记用于日志与侧边栏文案区分"这是猜的骨架，不是真实页数"。
 */
const SKELETON_CELLS = 10;

function buildGrid() {
  gBody.innerHTML = "";
  cells.clear();
  const skeleton = tot <= 0;
  const n = tot > 0 ? tot : SKELETON_CELLS;
  const frag = document.createDocumentFragment();
  for (let i = 1; i <= n; i++) {
    const el = document.createElement("div");
    el.className = "cell" + (i === cur ? " cur" : "");
    el.dataset.page = String(i);
    el.title = skeleton ? `第 ${i} 页（页数未知，骨架格）` : `第 ${i} 页`;
    // 三层叠在一起：占位图（底）→ 转圈（中，真图到达前可见）→ 真图（上，到达后盖住）
    el.innerHTML =
      `<img class="ph-img" src="${thumbPlaceholder}" alt="" draggable="false">` +
      `<span class="ph-load"><i></i></span>` +
      `<img class="real" alt="" draggable="false"><span class="n">${i}</span>`;
    // 🔴 骨架格也绑跳页：用户点它就是"我想去第 i 页"，
    //    后端 ppt_goto 会把页码 clamp 到 1..=total（total>0 时）或至少 >=1。
    //    不绑的话骨架格看起来能点、实际没反应，比不建更糟。
    el.addEventListener("click", () => gotoPage(i));
    frag.appendChild(el);
    cells.set(i, { el, img: el.querySelector("img.real") });
  }
  gBody.appendChild(frag);
  // 缓存里已有的先贴上（第二次开面板秒开，不用等后端）
  for (const [i, url] of thumbCache) applyThumb(i, url);
  loadVisibleThumbs();
}

/** 只加载当前滚动可见的格子。IntersectionObserver 比算 offsetTop 稳（网格会重排）。 */
let io = null;
function loadVisibleThumbs() {
  if (io) io.disconnect();
  io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        const p = Number(e.target.dataset.page);
        if (p) ensureThumb(p);
      }
    },
    { root: gBody, rootMargin: "160px" },
  );
  for (const [, c] of cells) io.observe(c.el);
}

async function ensureThumb(page) {
  if (thumbCache.has(page)) {
    applyThumb(page, thumbCache.get(page));
    return;
  }
  // 🔴 导出尚未完成 ⇒ 什么都不做，**保持转圈**。
  //    此时读图必然返回 null，若当成"失败"就会给用户一片红叹号，
  //    而且导出完成后也不会自愈（那个事件只重置缓存、不清 failed 类）。
  if (!thumbsReady) return;
  try {
    const url = await invoke("ppt_thumb_data", { index: page });
    if (url) {
      thumbCache.set(page, url);
      applyThumb(page, url);
    } else {
      // 已就绪却读不到这一页 ⇒ 真的是缺图（导出失败 / 该页异常）
      markThumbFailed(page);
    }
  } catch (_) {
    markThumbFailed(page);
  }
}

function applyThumb(page, url) {
  const c = cells.get(page);
  if (!c || !url) return;
  c.img.src = url;
  c.el.classList.add("has");
  c.el.classList.remove("failed");
  updateProgress(); // 侧边栏逐格跟着走
}

/**
 * 读不到缩略图时也要**停下来**，不能一直转 —— 转圈是"正在处理"的信号，
 * 永远转下去就变成"卡住了"。所以失败时转圈改成红色叹号 + 提示。
 */
function markThumbFailed(page) {
  const c = cells.get(page);
  if (!c) return;
  c.el.classList.add("failed");
}

/** 后端是否已导出完（false 时读图必然为空，不能判"失败"）。 */
let thumbsReady = false;

/**
 * 本窗口的身份（left / right）—— 用于左右互斥。
 *
 * 来源是后端建窗时传的 `?side=left|right`（见 lib.rs 的 set_ppt_pager_blocking）。
 * 🔴 **不要改回"按屏幕左右半边猜"**：那依赖 screenX/innerWidth，
 *   而展开态 innerWidth 是 680、收起态是 112，值会随状态变 ⇒ 身份不稳。
 */
const MY_SIDE = new URLSearchParams(window.location.search).get("side") || "unknown";

async function openGrid() {
  if (gridOpen) return;
  gridOpen = true;
  // 🔴 **左右互斥**（2026-10-17，A萌菌要求「一边展开时另一边自动收起」）。
  //    两个 pager 是同一份 html 的两个独立窗口，各有一份 gridOpen 状态，
  //    天然会同时展开（用户实机截图：左右两块面板并排杵在屏幕上）。
  //    广播带自己的 side，收到**别的** side 就收起。
  emit("ppt-grid-opened", { side: MY_SIDE }).catch(() => {});
  grid.classList.add("open");
  gLoad.className = "";
  gLoad.textContent = "";
  // 🔴 页数未知时侧边栏要说清"这是猜的骨架，不是真实页数"（A萌菌要求
  //   "缩略图可以无法获取，但不可以让用户以为页数就是这么多"）。
  if (gTotal) gTotal.textContent = tot > 0 ? String(tot) : "?";
  if (gHint) {
    gHint.textContent = tot > 0 ? "点任意页切换" : "页数未知 · 点格子仍可跳页";
  }
  buildGrid();
  updateProgress(); // 从 0 开始走
  await setWindowSize(true);

  // 🔴 **绝不无限等待**（2026-10-17，A萌菌要求"不可以出现超时不返回"）。
  //
  // 这里曾有一个真 bug：`await invoke("ppt_thumbs_request")` 会一直挂着 ——
  // 后端 `run_thumb_export()` 用 `Command::output()` **阻塞等 powershell 退出**，
  // 而无 COM 时那个 powershell 自己要等 `GetActiveObject` 超时 ⇒ 前端 await 挂死，
  // 面板永远停在"正在导出缩略图…"，用户看到的就是"点页码没反应"。
  //
  // 现在改成**带超时的竞速**：3.5 秒内没回来就当场放弃，走占位图兜底。
  // （后端那边另外加了 8 秒硬超时 + THUMBS_BUSY 到期释放，双保险。）
  const withTimeout = (p, ms) =>
    Promise.race([
      p,
      new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), ms)),
    ]);

  try {
    const [hash] = await invoke("ppt_thumbs_state");
    if (hash) {
      thumbsReady = true;
      for (let i = 1; i <= (tot > 0 ? tot : SKELETON_CELLS); i++) ensureThumb(i);
    } else {
      thumbsReady = false;
      gLoad.textContent = "正在导出缩略图…";
      try {
        await withTimeout(invoke("ppt_thumbs_request", { width: 320, height: 180 }), 3500);
      } catch (_) {
        // 超时/失败 ⇒ **保持占位图，不标红**。
        // 标红会让用户以为"功能坏了"，而实际情况只是缩略图没拿到 ——
        // 占位图 + "缩略图不可用"的说明才是诚实的表达。
        logThumbDegraded("导出超时（占位图兜底）");
      }
    }
  } catch (e) {
    logThumbDegraded(`读取失败（占位图兜底）：${e && e.message ? e.message : e}`);
  }
}

/** 缩略图降级到占位图：**不标红、不停转圈**，只把状态说明写出来。 */
function logThumbDegraded(reason) {
  thumbsReady = false;
  gLoad.className = "warn";   // 黄/橙，不是 err 的红
  gLoad.textContent = "缩略图不可用 · 已用占位图，点格子仍可跳页";
  invoke("js_log", { msg: `[pptpager] ${reason}` }).catch(() => {});
}

async function closeGrid() {
  if (!gridOpen) return;
  gridOpen = false;
  grid.classList.remove("open");
  await setWindowSize(false);
}

// 收起态与侧边栏两枚退出键共用两步确认实现
//
// 🔴 **发完 ppt-exit 必须本地 closeGrid()**（2026-10-18 修「用点页面板退出放映，
//    那一侧显示错误」）。原来只 emit 不收面板：
//     面板开着点「退出放映」→ PPT 退出 → 后端把两个翻页窗一起隐藏
//     → 但本窗 gridOpen 仍是 true、#grid 仍带 .open
//     → 下次放映窗口重新显示，那个还开着的大面板直接回来，
//       而后端只把窗口尺寸钉回 112×46 ⇒ **面板被裁成一条**，显示错乱
//     → 现象就是用户看到的「那一侧显示错误，另一侧翻一页才好」
//   （另一侧之所以能"修好"：它那边面板本来是关的，翻页只更新页码）
const fireExit = async () => {
  await closeGrid();
  emit("ppt-exit").catch(() => {});
};
if (gExit) armExit(gExit, fireExit);
if (gClose2) gClose2.addEventListener("click", closeGrid);

// 🔴 左右互斥的接收端（2026-10-17）：别的窗口展开了，我这边就让位。
listen("ppt-grid-opened", async (event) => {
  if (!shouldYieldOnPeerOpen(event && event.payload, MY_SIDE, gridOpen)) return;
  await closeGrid();
});

// 🔴🔴 **标题栏看门狗剥掉标题栏后，由本窗重算几何**（2026-10-23 修 B1）。
//
// 为什么必须交给前端：原先看门狗在 Rust 侧直接调 `anchor_pager()`，
// 而那个函数用 `outer_size()` **回读**当前尺寸来算 y。问题是 ——
// `strip_caption()` 只改样式位、用 `SWP_NOSIZE` 明确不动尺寸，
// 于是标题栏「加回来 → 剥掉」的循环里，回读值会停在**带标题栏的过渡态**（更大），
// y 因此算高，窗口整体上浮一个标题栏高。
// 实机表现就是 A萌菌报的「**收起 / 展开都没有贴到底部**」。
//
// 而前端算几何用的是**常量**（收起 112×46 / 展开 680×400，见文件头），
// `setSize` + `setPosition` 一把出，没有回读、没有过渡态 ⇒ 结果确定。
listen("ppt-pager-reanchor", () => {
  setWindowSize(gridOpen);
});

/** 点某格 → 跳到那一页（后端 clamp 到 1..total）。 */
async function gotoPage(page) {
  try {
    const ok = await invoke("ppt_goto", { page, total: tot });
    if (!ok) {
      // 键盘兜底模式（COM 不可用）跳不了页，如实告知而不是假装跳了。
      gLoad.className = "err";
      gLoad.textContent = "当前演示软件不支持跳页，请用上一页 / 下一页";
    }
  } catch (_) {
    /* 忽略：翻页失败不该让面板卡住 */
  }
  await closeGrid();
}

count.addEventListener("click", (e) => {
  e.stopPropagation();
  // 🔴 **总页未知时也开面板**（2026-10-17，A萌菌明确要求"侧边栏一定要显示"）。
  //
  // 以前这里 `tot<=0` 就 emit 彩蛋然后 return ⇒ 面板根本不弹、格子一个不建、
  // 侧边栏也不显示 —— 用户 10-12 报的「侧边栏实际上没有出现，也没有占位图」
  // 就是这一行造成的，而我当时还去查了三个别的方向（占位图加载失败 /
  // CSS 叠放 / 窗口尺寸），全查错了。
  //
  // 彩蛋留给"真的什么都干不了"的场景：现在 tot<=0 只是"页数读不到"，
  // 面板照样能开、能翻页（后端 clamp）、侧边栏显示"共 ? 页"。
  if (gridOpen) closeGrid();
  else openGrid();
});

// 【调试】后端 `ppt_debug_windows("grid")` 触发 —— 与真实点击**完全同一条路径**
// （复用上面那个处理函数，不是另开一条），避免调试路径与真实路径行为不一致。
// 用途：`tot<=0` 时面板/骨架格/占位图这条新行为要能稳定复现，
// 而用鼠标去点 112px 小窗里的页码键极易落空（本轮实测点空了好几次）。
listen("ppt-debug-open-grid", () => {
  if (gridOpen) closeGrid();
  else openGrid();
});

// 后端导出完成 → 逐格换真图
listen("ppt-thumbs", (event) => {
  const s = (event && event.payload) || {};
  // 🔴 **缓存失效必须无条件执行**（2026-10-18 修 「换 PPT 后缩略图还是旧的」）。
  // 原来第一行是 `if (!gridOpen) return;` —— 面板关着就整段跳过，
  // 而换文件时面板通常是关的 ⇒ `thumbCache` 里旧文件的缩略图全留着，
  // 下次开面板直接 applyThumb 贴上去 ⇒ 张冠李戴。
  // 缓存失效只与"导出结果到没到"有关，与"面板开不开"无关。
  if (s.ok) {
    // 换文件 ⇒ 旧缓存作废（thumbCache 按页码索引、不按文件，所以必须清空）
    thumbCache.clear();
    // 上一轮留下的红叹号也清掉：真图早就到了，不该一直贴着
    for (const [, c] of cells) c.el.classList.remove("failed");
    thumbsReady = true;
    if (gridOpen) {
      gLoad.className = "";
      gLoad.textContent = "";
      // 可见的先到，滚动到哪加载到哪（IntersectionObserver 自己会补）
      loadVisibleThumbs();
    }
  } else {
    thumbsReady = false;
    if (gridOpen) {
      for (const [, c] of cells) c.el.classList.add("failed");
      gLoad.className = "err";
      gLoad.textContent = "缩略图不可用（不影响按页码跳转）";
    }
  }
});

// 放映态：只更新页码（可见性由后端管）
listen("ppt-state", (event) => {
  const s = (event && event.payload) || {};
  const total = typeof s.total === "number" ? s.total : 0;
  const current = typeof s.current === "number" ? s.current : 0;
  tot = total;
  cur = current;
  const label =
    total > 0
      ? current + "/" + total
      : current > 0
      ? current + "/?"
      : "?/?";
  setLabel(label);

  // 🔴 **把"页数从哪来"如实标在页码按钮上**（2026-10-15）。
  //
  // 为什么必须做在 UI 上而不只落日志：这个项目在 PPT 联动上连续三次把症状当根因
  // （10-10 归"换文件 COM 失效"、10-11 归"管道耗尽"、10-11 归"误判自己"），
  // 根源都是**"翻页器能用"被当成了"COM 连上了"的证据** —— 键盘兜底在 COM 完全失败时
  // 也会让翻页器出现、翻页也能用，但总页是猜的。
  //
  // 现在把状态写进 title（悬停可见）与副标题（页面模式下直接可见）：
  //   · 绿色   = COM 已连上，页数是真实的
  //   · 橙色   = 兜底模式：能翻页，但**总页未知、当前页是自己数的**
  // ⚠️ 旧版这里写死 `total>0 ? … : 固定占位` —— 连"不知道"都不说，
  //    那个占位文字是 HTML 里的写死值，用户会当成真实页码。
  //    现在真实未知一律显示 `?/?`（当前页未知 / 总页未知）。
  const src = s.total_source || "none";
  const activeSrc = s.active_source || "none";
  const workerOk = s.com_worker_ok === true;
  if (count && setSrcSig(`${src}|${activeSrc}|${workerOk}`)) {
    count.classList.toggle("src-com", src === "com");
    count.classList.toggle("src-fallback", src === "fallback");
    count.classList.remove("src-none");
    const srcText =
      src === "com"
        ? "页数来自 COM（精确）"
        : src === "fallback"
        ? "⚠ 键盘兜底模式：能翻页但总页未知、当前页为内部计数（COM 未连上）"
        : "未知";
    count.title =
      `点开缩略图跳页｜放映判定=${activeSrc} COM worker=${
        workerOk ? "可用" : "不可用"
      }｜${srcText}`;
  }

  // 当前页变了：网格开着就把高亮跟着挪
  if (gridOpen && total > 0 && cells.size !== total) {
    buildGrid();
  } else if (gridOpen) {
    for (const [i, c] of cells) c.el.classList.toggle("cur", i === current);
  }

  // 🔴 **放映结束就强制收起面板**（2026-10-18，上面 fireExit 那条的兜底）。
  //    只靠 fireExit 本地收是不够的：退出放映的路径不止一条
  //    （PPT 自己按 Esc、点黑屏、别的窗口发 ppt-exit…），任一条漏掉都会留下
  //    "面板开着 + 窗口被后端钉回 112×46" 的组合 ⇒ 面板被裁、显示错乱。
  //    这里是唯一覆盖全部路径的位置：放映态一翻 false 就收。
  if (s.active === false && gridOpen) {
    closeGrid();
  }

  // 🔴 **拿到后端的原始状态就转播给所有窗**（2026-10-17 修「右侧翻页器比左边慢 3 秒」）。
  //
  // 为什么需要：两个 pager 是各自独立加载的独立窗口，加载完成时刻差好几秒
  // （后端 for 循环串行 `build()`，日志实测 L 在 11:30:30、R 在 11:30:32 才被看门狗看到）。
  // 谁先加载完谁先知道页数 ⇒ 落后那一窗要等自己的 `ppt-request-state` 才追上。
  // 任一窗拿到有效状态就转播，两边立刻收敛。
  //
  // 决策函数在 pager-relay.js（纯函数，tools/verify_pager_relay.mjs 15 条单测覆盖，
  // 含**回环防护**这一条 —— 转播来的事件绝不能再转播，否则 A→B→A→B 事件风暴）。
  const relay = relayDecision(s, MY_SIDE);
  if (relay) emit("ppt-state", relay).catch(() => {});
});

// 窗口加载完立刻向后台要一次当前页码（见文件头说明的竞态修复）
emit("ppt-request-state").catch(() => {});