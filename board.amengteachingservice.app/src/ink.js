import { listen, emit } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
// 拟合圆 / 尺寸换算的纯函数抽到 eraser-geom.js，便于在 Node 下脱离真机单测（C3）。
import {
  clamp,
  PALM_AREA_BASE,
  PALM_CONTACT_BASE,
  eraserHeightOf,
  estimatePalmCircle,
  bboxOf,
  judgePalm,
  pickContacts,
  touchValidOf,
} from "./eraser-geom.js";
// 无边黑板：多指平移/缩放互斥（12-11）+ 图片双手中心缩放（12-14）。纯函数脱机可单测。
import {
  decideGestureKind,
  initialGestureKind,
  panZoomNextView,
  imageZoomRect,
} from "./gesture-lock.js";
// 笔画归属（12-11）：防第二指坐标串进第一指的笔画 / 提前提交。纯函数可单测。
import { strokeSamplesFor, shouldCommitStroke } from "./stroke-owner.js";
// 黑板分页导航（12-18）：[<][n/N][> 或 +] 的纯逻辑，脱机可单测。
import {
  clampPageIndex,
  pageLabel,
  nextButtonAction,
  nextPageTarget,
} from "./page-nav.js";
// 笔迹选区（全选 / 套索，12-19）：命中 / 包围盒 / 8 向缩放的纯函数，脱机可单测。
import {
  pointInPolygon,
  lassoSelectStrokes,
  selectionBounds,
  resizeSelectionBox,
  scaleAnchorOf,
  pointAfterScale,
  strokeScaleWidth,
  hitSelectionBox,
  selectionScreenRect,
} from "./ink-select.js";
// 主题 / 深浅色：与 dock / 设置窗口共用同一套令牌计算（12-18 截图浮条等要跟深浅走）
import { applyTheme, DEFAULT_SETTINGS } from "./theme.js";
// 指针事件诊断（12-22，codex #2）：ink / dock 两侧 pointer 取证，定位悬浮球附近串线。
import { createPointerDiag } from "./pointer-diag.js";

// 本窗口自己的主题状态（settings-changed 可能是只带黑板键的补丁，不能把主题冲回默认）
let inkTheme = DEFAULT_SETTINGS.theme;
let inkAccent = DEFAULT_SETTINGS.accent;
function applyInkTheme(cfg) {
  if (cfg && typeof cfg.theme === "string") inkTheme = cfg.theme === "dark" ? "dark" : "light";
  if (cfg && typeof cfg.accent === "string") inkAccent = cfg.accent;
  applyTheme({ theme: inkTheme, accent: inkAccent });
}

const canvas = document.getElementById("ink");
const ctx = canvas.getContext("2d");
// 冻结底图：垫在批注层之下，抓屏后画在这里，再在 #ink 上继续写
const bgCanvas = document.getElementById("bg");
const bgCtx = bgCanvas.getContext("2d");
const freezeTag = document.getElementById("freezeTag");
const eraserCursor = document.getElementById("eraserCursor");
const hud = document.getElementById("hud");
const liveEl = document.getElementById("live");
const downsEl = document.getElementById("downs");
const ptsEl = document.getElementById("pts");
const ctEl = document.getElementById("ct");
const strokesEl = document.getElementById("strokes");
const undoNEl = document.getElementById("undoN");
const redoNEl = document.getElementById("redoN");
const touchNEl = document.getElementById("touchN");
// 笔迹选区框（12-19 全选 / 套索）：纯视觉 DOM，命中走坐标数学，不接指针事件。
const inkSelBoxEl = document.getElementById("inkSelBox");
const touchDimsEl = document.getElementById("touchDims");
const touchValidEl = document.getElementById("touchValid");

// 指针诊断（12-22）：悬浮球附近串线取证。开调试窗（或 window.__AT_PTR_DIAG=true）全量记录
// （move 每指节流），平时只在同 ID 短时大跳变时把最近事件环写进日志。详见 pointer-diag.js。
const ptrDiag = createPointerDiag("ink", {
  isEnabled: () => debugOn || window.__AT_PTR_DIAG === true,
  log: (line) => invoke("js_log", { msg: line }).catch(() => {}),
});
ptrDiag.attach(window, (e) => {
  const t = e.target;
  return t && t.id ? `target=#${t.id}` : t && t.tagName ? `target=${t.tagName.toLowerCase()}` : "";
});

// ── 黑板设置抽屉（11-15）──────────────────────────────────────
// 🔴 状态和 DOM 引用故意**提前**声明：settings-changed 监听器在 1000 行附近注册，
//    若把 let 放到 1700 行附近，早到的设置广播会撞 ESM 顶层 TDZ。
const bbPanel = document.getElementById("bbPanel");
const bbSettings = document.getElementById("bbSettings");
const bbInsertStage = document.getElementById("bbInsertStage");
const bbStageCam = document.getElementById("bbStageCam");
const bbSaveSub = document.getElementById("bbSaveSub");
const bbGestureSwitch = document.getElementById("bbGestureSwitch");
const bbGestureState = document.getElementById("bbGestureState");
const bbPagePick = document.getElementById("bbPagePick");
const bbPagePickList = document.getElementById("bbPagePickList");
const bbPagePickAll = document.getElementById("bbPagePickAll");
const bbPagePickOk = document.getElementById("bbPagePickOk");
const bbPagePickCancel = document.getElementById("bbPagePickCancel");
/** 黑板底色默认值；当前值 bbBgColor 是唯一来源（屏幕 + 合成落盘同源）。 */
const BB_BG_DEFAULT = "#35544A";
let bbBgColor = BB_BG_DEFAULT;
/** board | stage —— 本轮只影响底栏与抽屉，不改画布行为。 */
let bbMode = "board";
/**
 * 多指手势开关（UI 原名「无边黑板」，底层字段仍叫 borderlessBlackboard 兼容旧配置）：
 *   on  = 操作黑板：多指平移 / 缩放黑板（原「无边黑板」行为，panEnabled 见下）
 *   off = 多人书写：每指各自成笔（activeStrokes 按 pointerId 并发）
 */
let borderlessBlackboard = false;
/** 展台侧只记状态，等 com 后端接入后由 syncStageControls() 一次性下发。 */
const stageState = { device: "", rotation: 0, frozen: false, focusPending: false };

// ── 无限平移（M3 第一刀，11-21）──────────────────────────────────
// 世界坐标 = 屏幕坐标 + (panX, panY)。屏幕看到的永远是视口 [panX, panX+viewW]，
// 而世界**没有边界**：pan 不设上下限，笔迹与贴图都存世界坐标，视口外的不画但不删。
// 🔴 pan 只在「黑板 + 无边开关」下生效；关开关时 bakePan() 把内容烘回屏幕系、
//    pan 归零 ⇒ 与旧版逐像素一致，普通透明批注层完全不受影响。
let panX = 0;
let panY = 0;
/** 视图缩放（无边模式）：1 = 1:1。世界坐标与缩放无关；屏幕 = (世界 - pan) * scale。 */
let viewScale = 1;
const VIEW_SCALE_MIN = 0.25;
const VIEW_SCALE_MAX = 4;
/**
 * 平移 / 缩放会话。{cx,cy,panX,panY,scale,dist} 是**即时基准**（手指增减时重设）；
 * {kind,startCx,startCy,startDist} 是**开局判定**：kind 一旦锁定本次手势不再改。
 *   kind = null 观察中（画面冻结） | "pan" 只平移 | "zoom" 只缩放（图片 or 视图）。
 *
 * 🔴 12-14 两处重构：
 *   ① 抓手并入「选择」工具 ⇒ 删除独立 panToolOn，单指空白平移由 tool==="select" 触发；
 *   ② 两指同落一张图 ⇒ kind 锁 "image-zoom"，缩放该图（中心不变），而非视图。
 */
let panGesture = null;
/** 「选择 + 点空白」轻点与拖动的位移分界（CSS px）：小于它算轻点 ⇒ 取消选中。 */
const TAP_SLOP_PX = 8;
/** 笔画包围盒缓存。用 WeakMap 而非挂在 stroke 上：不进草稿、不污染数据结构。 */
const strokeBoxes = new WeakMap();
/** 按内容包围盒合成时的输出上限（CSS px）；超过等比缩小，内容不丢。 */
const BB_SAVE_MAX = 4096;
/** 合成时给内容留的白边（CSS px）。 */
const BB_SAVE_PAD = 48;

function panEnabled() {
  return blackboard && borderlessBlackboard;
}
function toWorldX(x) { return x / viewScale + panX; }
function toWorldY(y) { return y / viewScale + panY; }

// ── PPT 彩蛋 toast（决定⑤）─────────────────────────────────────
// 翻页按钮已搬到独立不穿透小窗（pptpager.html），点页码 emit `ppt-easter`，
// 这里只在全屏批注层上弹个不挡操作的 toast（pointer-events:none）。
const pptToast = document.getElementById("pptToast");
let pptToastTimer = null;
/** 全屏批注层上的轻提示（pointer-events:none，不挡落笔）；彩蛋与黑板设置共用。 */
function showToast(msg) {
  if (!pptToast) return;
  pptToast.textContent = msg;
  pptToast.classList.add("show");
  if (pptToastTimer) clearTimeout(pptToastTimer);
  pptToastTimer = setTimeout(() => pptToast.classList.remove("show"), 2600);
}
listen("ppt-easter", () => {
  showToast("杂鱼～PPT不支持这个功能呢，不是希沃白板～真是杂鱼～");
});

// ── 当前绘图状态（由工具栏广播过来）─────────────────────────────
let tool = "pen";          // pen | eraser | select
let penColor = "#E24B4A";
let penWidth = 3;

// ── 橡皮的尺寸模型（2026-09-24 重构 ①）────────────────────────
//
// 两条铁律（A萌菌 2026-09-24 明确）：
//   1. 橡皮**始终是一个矩形**。拟合出来的那个圆**只负责定位** ——
//      拿它的**圆心**当橡皮中心、拿它的**直径**当矩形短边；圆本身不画出来。
//   2. 只有「短边（上/下边）长度」这一个尺寸参数；长边（左/右边）按
//      **固定比例等比**跟涨，**任何时刻都不允许单边拉伸**。
// 历史教训：旧实现把宽、高**分别**估算（外接/内接矩形取中值），数学上天然能长成任意椭圆；
// 指示器又与实际擦除宽度对不上 ⇒ "被拉伸 + 看到的比擦掉的大 + 橡皮偏小"三症同源。
let eraserWidth = 44; // 普通橡皮的用户设定短边（**实际擦除宽度**）；手掌拟合绝不写回这里
/**
 * 手掌临时橡皮的拟合短边（12-22）。
 * 只作用于本次手掌手势：触点数模式误触发一次大橡皮后，若像旧实现那样写进
 * `eraserWidth`，手势结束也不会恢复 ⇒ 后续普通橡皮一直沿用 320px 上限的大尺寸。
 */
let palmEraserWidth = 0;
/** 当前生效的橡皮短边：手掌态取拟合临时值，其余一律回落到用户设定值。 */
function currentEraserWidth() {
  return eraserGesture === "palm" && palmEraserWidth > 0 ? palmEraserWidth : eraserWidth;
}

/** 普通橡皮工具（非手掌）的默认短边。 */
const ERASER_DEFAULT_SHORT = 44;
/**
 * 短边防爆护栏、长边比例、判定基准面积、clamp、拟合函数等常量与纯函数
 * 已抽到 ./eraser-geom.js（从文件顶部 import）。这里只保留带状态的运行时变量。
 */

/**
 * 拟合圆直径 → 橡皮短边的**二次放大倍数**（设置里「橡皮二次缩放」，30%–250%）。
 * 1.0 = 严格「短边 = 拟合圆直径」。
 */
let eraserGain = 1.0;
/** 橡皮相对拟合圆圆心的偏移（设置里「橡皮偏移 X / Y」，-150~150 px）。 */
let eraserOffset = { x: 0, y: 0 };

// ── 手掌 / 右键 临时橡皮手势配置（集中标定，不写死魔法数）──
/** 判定为手掌的最少并发触点数（红外屏一般 5~6，教室机需真机标定；可在设置里调）。 */
let palmMinContacts = 5;
/** 最小触点有效尺寸（px）。低于此值的触点视为伪触点/噪声，不计入手掌接触面积求和。
 *  红外屏常报抖动小点（C1 待实测项），现场先开调试窗看实际尺寸再标定此值。 */
let minTouchSize = 12;
/**
 * 手掌判定基准面积 / 手掌触发大小倍率等常量已抽到 ./eraser-geom.js（import 进入）。
 */
/** 手掌触发大小倍率（设置里的百分比 ÷ 100）。 */
let palmSizeScale = 1;
/**
 * 手掌探测方式：
 *   "multi"（默认）= 并发点数 + 包围盒几何 —— 不依赖屏幕是否上报接触面积，兼容性最好；
 *   "area"          = 各触点上报的接触面积之和 —— 需要屏幕真的上报面积，
 *                     拿不到面积时自动退回 multi 并记一条日志（不静默失败）。
 */
let palmDetectMode = "contacts";
/** both 模式下两种信号的组合关系：and = 同时满足；or = 满足其一。 */
let bothMode = "and";
/** 面积模式是否已经因为"屏幕不上报面积"而退回几何模式（只提示一次，别刷屏）。 */
let areaModeFellBack = false;

/**
 * 临时橡皮手势状态：null | "palm" | "right"。
 * 设计：手掌 / 右键都是「临时手势」——摁下 = 大橡皮，抬起 = 恢复此前工具，
 * 且**不翻转工具栏卡片的显示模式**（和希沃一致），所以不走 tool-change 广播去翻 dock 高亮。
 */
let eraserGesture = null;
let toolBeforeGesture = null; // 进入手势前的工具，抬起后还原（本实现工具本身不变，仅作语义备忘）
let palmCentroid = { x: 0, y: 0 }; // 手掌触点包围盒中心，橡皮跟随它走

/** 当前「实际生效」的工具：有临时橡皮手势时一律当橡皮。 */
function effectiveTool() {
  return eraserGesture ? "eraser" : tool;
}

// ── 矢量操作栈 ────────────────────────────────────────────────
// 笔画以「操作步骤」的形式保存，而不是位图快照：
// 体积小得多，而且撤销/重做本质上就是在这个序列上加减，
// 顺带还能获得回放能力（与 PLAN.md 里草稿用 stepfiles 的设计一致）。
//   { type: "pen" | "eraser", color, width, points: [{x, y}] }
let strokes = [];
let redoStack = [];
/**
 * 正在写的笔画（12-22 多指同时批注）。
 *
 * 旧实现只有一个全局 `active`：第二指落下不建新笔（12-11 修串线时的策略），
 * 于是整屏只有一根手指能出墨。现在按触点分笔：
 *   · 普通书写/橡皮：key = pointerId，每根手指各自采样（ownerId 过滤）、各自抬指提交；
 *   · 手掌橡皮 / 右键临时橡皮：key = GESTURE_KEY，走各自专用分支，不与手指笔画混。
 * 注意：所有读写在空表/单笔时与旧 `active` 语义等价；手势优先级（手掌 > 无边手势 >
 * 选区 > 书写）仍在 pointerdown 里先于落笔判定。
 */
const GESTURE_KEY = "__gesture__";
const activeStrokes = new Map();
function activeStrokeOf(pointerId) {
  return activeStrokes.get(pointerId) || null;
}
function gestureStroke() {
  return activeStrokes.get(GESTURE_KEY) || null;
}
/** 清空全部进行中的笔画（回滚 pending / 手势抢占 / 翻页 / 退出），返回是否清掉了东西。 */
function clearActiveStrokes() {
  if (!activeStrokes.size) return false;
  activeStrokes.clear();
  return true;
}

// ── 笔迹选区（12-19 全选 / 套索）──────────────────────────────
// 选中一批笔迹后整体移动 / 8 向缩放。只作用于笔迹，不碰贴图。
//   - selectedStrokes：当前选中的 stroke 对象引用数组（不复制，就地改 points）；
//   - inkSelBox：世界坐标包围盒（selectionBounds 口径），空选区为 null；
//   - inkSelDrag：正在移动 / 缩放的会话（move | resize + 8 向 handle）；
//   - lassoDrag：套索绘制中的会话，path 存世界坐标；
//   - inkSelArmed：点了 dock「套索」后置位，下一次落笔画套索（一次性）。
let selectedStrokes = [];
let inkSelBox = null;
let inkSelDrag = null;
let lassoDrag = null;
let inkSelArmed = false;
/**
 * 普通透明层下「选择 = 系统穿透」，ink 窗口一个指针事件都收不到 ⇒ 全选 / 套索 /
 * 选框缩放全部无从触发（12-19 报障）。选区会话期间临时把穿透摘掉，用完还原。
 * 见 enterInkSelCapture / restoreInkSelThrough 的详细注释。
 */
let inkSelCapturing = false;
/** 接管前 canvas 的 opacity（让路态墨迹是隐的，选笔迹时必须看得见）。 */
let inkSelPrevOpacity = "1";
/** set_click_through 的串行链：clear→enter 连发时不许后发先到把穿透写反。 */
let inkSelThroughChain = Promise.resolve();
/**
 * 被清掉的笔画快照栈。
 *
 * 清屏要能撤销，就必须把「清掉的那一批」留下来——
 * 否则 `strokes` 一被清空，旧内容就真的没了，撤销无从下手。
 * 每次清屏压一份快照，撤销时整批还回来（而不是把清屏当成一条笔画）。
 */
let clearStack = [];

// ── 画布 ─────────────────────────────────────────────────────
let viewW = 0;
let viewH = 0;

/**
 * 设置视口原点（世界坐标）。pan 无上下限 ⇒ 黑板可以一直拖下去，
 * 像 inf 块黑板无缝拼接；底色 #bbBg 仍铺满视口不跟着走，所以拖到哪都是同一块板。
 * 贴图不用容器 transform（会连裁剪区一起搬走），而是逐张重算 DOM 的屏幕坐标：
 * 命中测试 / 手柄 / 浮条 / 拖拽全都继续读 style.left，天然不用改。
 */
function setView(nx, ny, ns = viewScale) {
  panX = nx;
  panY = ny;
  viewScale = clamp(ns, VIEW_SCALE_MIN, VIEW_SCALE_MAX);
  document.body.dataset.pan = `${Math.round(panX)},${Math.round(panY)}`;
  document.body.dataset.zoom = viewScale.toFixed(3);
  // 图片 DOM 存**屏幕** left/top；世界坐标 → 屏幕要乘缩放（wx 是世界单位）。
  for (const it of bbImages) {
    it.el.style.left = Math.round(((it.wx || 0) - panX) * viewScale) + "px";
    it.el.style.top = Math.round(((it.wy || 0) - panY) * viewScale) + "px";
    if (it.iw > 0) it.el.style.width = Math.round(it.iw * viewScale) + "px";
    if (it.ih > 0) it.el.style.height = Math.round(it.ih * viewScale) + "px";
  }
  renderBbHandles();
  renderInkSelBox(); // 选区框是屏幕坐标，视口变了要跟着摆
  redraw();
}
/** 只改视口原点、保持缩放不变（旧调用点零改动）。 */
function setPan(nx, ny) { setView(nx, ny, viewScale); }

/**
 * 关闭无边开关时把世界坐标烘回屏幕系：内容在屏幕上原地不动，
 * pan 归零 ⇒ 之后所有旧代码路径（保存 / 草稿 / 命中）逐像素等同旧版。
 */
function bakePan() {
  if (!panX && !panY && viewScale === 1) return;
  // 世界 → 屏幕：先减视口原点，再乘缩放（关无边后 scale=1、pan=0 ⇒ 屏幕系）。
  const toScreen = (p) => ({ x: (p.x - panX) * viewScale, y: (p.y - panY) * viewScale });
  for (const s of strokes) {
    s.points = s.points.map(toScreen);
    strokeBoxes.delete(s);
  }
  for (const st of activeStrokes.values()) st.points = st.points.map(toScreen);
  for (const it of bbImages) {
    it.wx = (it.wx - panX) * viewScale;
    it.wy = (it.wy - panY) * viewScale;
    // 图片尺寸从世界单位烘回屏幕像素：把当前显示尺寸作为新的固有尺寸。
    it.iw = (it.iw || it.el.offsetWidth || 0) * viewScale;
    it.ih = (it.ih || it.el.offsetHeight || 0) * viewScale;
  }
  setView(0, 0, 1);
}

/** 笔画 / 橡皮的影响范围（世界坐标）。橡皮要按矩形章尺寸外扩，否则会被误剔除。 */
function strokeBBox(s) {
  let box = strokeBoxes.get(s);
  if (box) return box;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of s.points || []) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  if (!isFinite(minX)) { minX = maxX = minY = maxY = 0; }
  const pad = s.type === "eraser"
    ? Math.max(s.width || 0, eraserHeightOf(s.width || 0)) / 2 + 2
    : (s.width || 2) / 2 + 2;
  box = { minX: minX - pad, minY: minY - pad, maxX: maxX + pad, maxY: maxY + pad };
  strokeBoxes.set(s, box);
  return box;
}

/** 视口剔除：只画与当前视口相交的笔画 ⇒ 无限平移下绘制量与内容总量无关。 */
function strokeVisible(s) {
  const b = strokeBBox(s);
  const vx1 = panX + viewW / viewScale;
  const vy1 = panY + viewH / viewScale;
  return b.maxX >= panX && b.minX <= vx1 &&
         b.maxY >= panY && b.minY <= vy1;
}

/** 全部内容的世界坐标包围盒；没有内容 / 没开无边时返回 null（沿用旧视口合成）。 */
/**
 * 指定页全部内容的世界坐标包围盒；没有内容 / 当前不是无边模式时返回 null
 * （沿用视口合成）。12-31 起按页计算：多页保存要能合成任意一页。
 * 页对象形如 { strokes, bbImages, view }。
 */
function pageContentBounds(page, withImages) {
  if (!panEnabled()) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const s of (page && page.strokes) || []) {
    const b = strokeBBox(s);
    if (b.minX < minX) minX = b.minX;
    if (b.minY < minY) minY = b.minY;
    if (b.maxX > maxX) maxX = b.maxX;
    if (b.maxY > maxY) maxY = b.maxY;
  }
  if (withImages) {
    for (const it of (page && page.bbImages) || []) {
      // 固有尺寸存的是世界单位（it.iw/ih），不是随缩放浮动的 DOM offsetWidth。
      const w = it.iw || (it.el ? it.el.offsetWidth : 0), h = it.ih || (it.el ? it.el.offsetHeight : 0);
      if (w < 1 || h < 1) continue;
      const x = it.wx || 0, y = it.wy || 0;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x + w > maxX) maxX = x + w;
      if (y + h > maxY) maxY = y + h;
    }
  }
  if (!isFinite(minX)) return null;
  return { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY };
}

function fit() {
  const dpr = window.devicePixelRatio || 1;
  viewW = window.innerWidth;
  viewH = window.innerHeight;
  canvas.width = Math.floor(viewW * dpr);
  canvas.height = Math.floor(viewH * dpr);
  canvas.style.width = viewW + "px";
  canvas.style.height = viewH + "px";
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  // 底图画布与批注层保持同分辨率，冻结底图才不会和笔迹错位
  bgCanvas.width = canvas.width;
  bgCanvas.height = canvas.height;
  bgCanvas.style.width = viewW + "px";
  bgCanvas.style.height = viewH + "px";
  bgCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  redraw();
}

/** 主画布上下文的别名：paintStroke 的函数体内会用局部 `ctx` 遮蔽它，默认参数得有个不被遮蔽的名字。 */
const ctxMain = ctx;
/**
 * 画一条笔画。`target` 是绘制上下文：默认主画布；按内容包围盒合成落盘时传离屏 ctx。
 * 函数内 `const ctx = target` 是**局部别名**（遮蔽上面的全局主画布），
 * 让下面这段绘制代码在「实时渲染」与「落盘合成」两种用途下一字不改。
 */
function paintStroke(stroke, target = ctxMain) {
  const ctx = target;
  // 🔴 兜底：坏笔画**跳过**而不是抛异常。
  //   抛异常的代价太大 —— redraw() 是所有墨迹的唯一绘制入口，
  //   一条坏笔画就能让整块板面变白板（用户所有墨迹一起看不见，
  //   而且之后连新写的笔画都画不出来，因为每次 redraw 都撞同一个异常）。
  //   加载入口已有全量校验（validateStrokes），这里是第二道防线。
  if (!stroke || !Array.isArray(stroke.points)) return;
  if (!stroke.points.length) return;
  const isEraser = stroke.type === "eraser";
  ctx.globalCompositeOperation = isEraser ? "destination-out" : "source-over";
  ctx.strokeStyle = isEraser ? "rgba(0,0,0,1)" : stroke.color;
  ctx.fillStyle = ctx.strokeStyle;
  ctx.lineWidth = stroke.width;

  // 🔴 橡皮**始终是矩形**（铁律）：短边 = stroke.width，长边 = 短边 × 固定比例。
  // 旧实现走 ctx.stroke() + lineCap="round"，擦出来的范围是「圆头线」= **圆形**，
  // 与指示器画的矩形对不上（实机反馈：大橡皮擦除范围是圆的）。
  // 这里改成沿路径盖矩形章；两点间隔大时插值补章，避免快速拖动擦出断续方块串。
  if (isEraser) {
    const w = stroke.width;
    const h = eraserHeightOf(stroke.width);
    const stamp = (x, y) => ctx.fillRect(x - w / 2, y - h / 2, w, h);
    if (stroke.points.length === 1) {
      stamp(stroke.points[0].x, stroke.points[0].y);
      return;
    }
    for (let i = 1; i < stroke.points.length; i += 1) {
      const b = stroke.points[i - 1];
      const a = stroke.points[i];
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      const step = Math.max(2, w / 2);
      const n = Math.min(200, Math.floor(dist / step));
      for (let k = 0; k < n; k += 1) {
        const t = k / n;
        stamp(b.x + (a.x - b.x) * t, b.y + (a.y - b.y) * t);
      }
      stamp(a.x, a.y);
    }
    return;
  }

  if (stroke.points.length === 1) {
    const p = stroke.points[0];
    ctx.beginPath();
    ctx.arc(p.x, p.y, stroke.width / 2, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  ctx.beginPath();
  ctx.moveTo(stroke.points[0].x, stroke.points[0].y);
  for (let i = 1; i < stroke.points.length; i += 1) {
    ctx.lineTo(stroke.points[i].x, stroke.points[i].y);
  }
  ctx.stroke();
}

function redraw() {
  const dpr = window.devicePixelRatio || 1;
  // 🔴 清屏必须在**无平移**的变换下做：带 translate 时 clearRect(0,0,viewW,viewH)
  //    清的是世界坐标原点那块矩形，平移后屏幕上的旧像素擦不干净 ⇒ 拖影。
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.globalCompositeOperation = "source-over";
  ctx.clearRect(0, 0, viewW, viewH);
  // 世界坐标 → 屏幕：整层统一「先平移再缩放」，stroke 数据本身一个字都不用改。
  // canvas 变换 a=dpr*scale，e=-panX*dpr*scale ⇒ 世界点 P 落到屏幕 (P-pan)*scale。
  ctx.setTransform(dpr * viewScale, 0, 0, dpr * viewScale, -panX * dpr * viewScale, -panY * dpr * viewScale);
  for (const stroke of strokes) {
    // 视口剔除：无限平移下只画看得见的笔，绘制量与内容总量无关。
    if (strokeVisible(stroke)) paintStroke(stroke);
  }
  for (const st of activeStrokes.values()) paintStroke(st);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.globalCompositeOperation = "source-over";
  paintLassoPreview(); // 套索预览线叠在笔迹之上（屏幕坐标）
  syncHud();
}

function syncHud() {
  strokesEl.textContent = String(strokes.length);
  undoNEl.textContent = String(strokes.length);
  redoNEl.textContent = String(redoStack.length);
  touchNEl.textContent = String(activePointers.size);
  updateHudTouch();
}

/** HUD 实时显示每个触点的接触尺寸（w×h@压力），被「最小触点尺寸」过滤的标 (x)，并给出有效计数。
 *  这是「触点大小检测」的现场标定依据：教室机先开调试窗看实际数值，再定阈值。 */
function updateHudTouch() {
  touchNEl.textContent = String(activePointers.size);
  let valid = 0;
  const parts = [];
  for (const p of activePointers.values()) {
    const w = Math.round(Number(p.w) || 0);
    const h = Math.round(Number(p.h) || 0);
    const pr = Number(p.pressure) || 0;
    const ok = touchValid(p);
    if (ok) valid += 1;
    parts.push(`${w}×${h}${pr ? "@" + pr.toFixed(2) : ""}${ok ? "" : "(x)"}`);
  }
  touchDimsEl.textContent = parts.length ? parts.join("  ") : "-";
  touchValidEl.textContent = String(valid);
}

// ── 触点跟踪（用于手掌识别）──────────────────────────────────
const activePointers = new Map();
/** 设置里的「显示调试窗」是否打开；顺便作为下面调试入口的开关。 */
let debugOn = false;
/** 调试入口画出的指示器要保留到的时刻（毫秒）。0 = 不保留。 */
let demoHoldUntil = 0;

/**
 * 【调试】在指定点跑一次"合成手掌"，把整条手掌橡皮链路真实走一遍。
 * 只替换触点来源；拟合圆、直径换算、指示器、擦除宽度全是生产代码。
 *
 * ⚠️ 它**绕过了 isPalm()**（直接拿坐标去拟合），因此验证不了三种判定方式；
 *    中键现在走的是下面的 `demoPalmJudged`（注入带尺寸的触点 + 真实判定链）。
 *    这个函数保留作对照，改动判定逻辑时可用它确认"拟合/指示器"这一段没被带坏。
 */
function demoPalmAt(x, y) {
  const r = 70; // 手掌半径（CSS px），接近真实手掌在红外屏上的落点散布
  const pts = [{ x, y }];
  for (let i = 0; i < 5; i++) {
    const ang = (Math.PI * 2 * i) / 5;
    pts.push({ x: x + r * Math.cos(ang), y: y + r * Math.sin(ang) });
  }
  const circle = estimatePalmCircle(pts, eraserGain, eraserOffset);
  if (!circle) {
    invoke("js_log", { msg: "[调试] 合成手掌拟合失败" }).catch(() => {});
    return;
  }
  // 🔴 12-22：不再写 eraserWidth（那是普通橡皮的用户设定值）。演示尺寸只存在于这一条笔画里
  //    —— 否则一次调试就永久污染普通橡皮大小（同 #3 手掌尺寸泄漏）。
  invoke("js_log", {
    msg:
      `[调试] 合成手掌 触点=${pts.length} 圆心=(${Math.round(circle.cx)},` +
      `${Math.round(circle.cy)}) 拟合直径=${(circle.raw.r * 2).toFixed(1)} ` +
      `橡皮短边=${circle.short} 长边=${Math.round(eraserHeightOf(circle.short))} 代价=${circle.raw.cost.toFixed(1)}` +
      `${circle.raw.degenerate ? " [退化保护]" : ""}`,
  }).catch(() => {});
  // 真擦一条短带：宽度与指示器用的是同一个 circle.short —— 用来验证"看到的 = 擦掉的"。
  // 注意不能借 beginStroke()：它按"当前工具"决定 type，此刻工具还是笔，
  // 会提交成一条红色笔迹（踩过）。这里显式构造橡皮笔画。
  const demoStroke = { type: "eraser", color: penColor, width: circle.short, points: [] };
  for (let k = 0; k <= 20; k++) {
    demoStroke.points.push({ x: toWorldX(circle.cx - 100 + (200 * k) / 20), y: toWorldY(circle.cy) });
  }
  strokes.push(demoStroke);
  redoStack = [];
  redraw();
  showEraserCursor(circle.cx, circle.cy, circle.short);
  // 中键松开时会立刻触发一次 pointerup → 那里"无触点且非手势态就藏指示器"，
  // 会把刚画的圆瞬间抹掉（踩过）。调试期内补一次重画，好让肉眼/截图都看得到。
  demoHoldUntil = performance.now() + 6000;
  setTimeout(() => {
    if (performance.now() < demoHoldUntil) {
      showEraserCursor(circle.cx, circle.cy, circle.short);
    }
  }, 250);
  // 调试入口刻意留久一点（6s），方便截图取证"正圆 + 与擦除同宽"
  setTimeout(hideEraserCursor, 6000);
}

/** 合成手掌的单个触点尺寸（CSS px）。取 40 让三种判定默认都能走通；
 *  把「最小触点尺寸」调到 40 以上即可复现现场那种"触点全被滤掉"的故障。 */
const DEMO_TOUCH_EDGE = 40;
/** 合成手掌演示的保持时长（ms）：够肉眼与截图取证，又不至于把手势拖太久。 */
const DEMO_HOLD_MS = 2000;

/**
 * 【调试】中键：注入一组**带尺寸的合成触点**，然后真实走一遍 `isPalm()` 判定链。
 *
 * 与 `demoPalmAt` 的区别（也正是加它的原因）：那个直接把坐标拿去拟合圆，
 * **绕开了三种判定方式** —— 于是开发机上根本没法验证「接触面积 / 并发点数 / 两者兼具」
 * 到底会不会触发，只能抱着机器去教室试。这里只替换"触点来源"，判定、拟合、指示器、
 * 擦除全是生产代码，所以它测的就是真实路径（项目 C3：开发机无触屏也要有脱机验证手段）。
 */
function demoPalmJudged(x, y) {
  const r = 70;
  const pts = [{ x, y }];
  for (let i = 0; i < 5; i++) {
    const a = (Math.PI * 2 * i) / 5;
    pts.push({ x: x + r * Math.cos(a), y: y + r * Math.sin(a) });
  }
  activePointers.clear();
  let id = 900001;
  for (const p of pts) {
    activePointers.set(id++, {
      x: p.x, y: p.y, w: DEMO_TOUCH_EDGE, h: DEMO_TOUCH_EDGE, pressure: 0.6,
    });
  }
  updateHudTouch();

  const bb = palmBoundingBox();
  const contactsOk = [...validPointers()].length >= palmMinContacts;
  const area = palmContactArea();
  const ok = isPalm();
  invoke("js_log", {
    msg:
      `[调试] 合成手掌(真实判定链) 方式=${palmDetectMode}${palmDetectMode === "both" ? "/" + bothMode : ""}` +
      ` 触点=${activePointers.size} 有效=${[...activePointers.values()].filter(touchValid).length}` +
      ` 单点=${DEMO_TOUCH_EDGE}×${DEMO_TOUCH_EDGE} 接触面积=${Math.round(area)}` +
      ` 包围盒面积=${bb ? Math.round(bb.area) : "-"} 最小触点=${minTouchSize}` +
      ` 并发判定=${contactsOk ? "✓" : "✗"} 面积阈值=${Math.round(PALM_CONTACT_BASE * palmSizeScale)}` +
      ` 判定=${ok ? "手掌 ✓" : "非手掌 ✗"}`,
  }).catch(() => {});

  if (!ok) {
    activePointers.clear();
    updateHudTouch();
    return;
  }
  enterPalmEraser();
  demoHoldUntil = performance.now() + DEMO_HOLD_MS;
  // 🔴 合成触点不会自己抬起：pointerup 只删真实 pointerId，合成的还留在表里 ⇒
  //    endPointer 会认为"还有触点按着"，手势永远不结束（橡皮卡死）。
  //    所以演示结束后必须主动清表 + 收手势。
  setTimeout(() => {
    activePointers.clear();
    updateHudTouch();
    if (eraserGesture === "palm") endEraserGesture();
  }, DEMO_HOLD_MS);
}

/**
 * 把一组触点拟合成**一个正圆**：最小化「各触点到圆周的距离之和」。
 *
 * 为什么用这个目标（A萌菌 2026-09-24 指定）：点到圆周的距离 = |点到圆心距离 − 半径|，
 * 所以它**同时**约束圆心和半径；而用**绝对值之和**（L1）而不是平方和，
 * 单个离群触点（多出来的手指、掌缘伪触点）只贡献线性代价，拉不动整体
 * —— 这正是"橡皮被异常拉长"的病根，也省掉了旧版那套"分位数 + 宽高各算"的土办法。
 *
 * 实现见下面这组函数：多起点 Gauss-Newton + IRLS 权重 + ε 延续 + 退化保护。
 * （第一版用"次梯度法"在最优解附近来回横跳，已废弃——残差为 0 时符号不连续。）
 */
// ── 拟合圆 / 尺寸换算的纯函数已抽到 ./eraser-geom.js ──
// 从文件顶部 import 进入（clamp / ERASER_* / PALM_AREA_BASE / eraserHeightOf /
// fitCircleToPoints / estimatePalmCircle）。两者逐字一致，改模块即改生产逻辑；
// 可在 Node 下用 tools/verify_eraser_geom.mjs 脱离真机单测。

/**
 * 画橡皮指示器：**矩形**，短边 = shortEdge，长边 = 短边 × 固定比例。
 * 只认短边这一个尺寸参数，所以不存在"单边被拉伸"的可能。
 */
function showEraserCursor(x, y, shortEdge) {
  const w = Math.round(shortEdge);
  const h = Math.round(eraserHeightOf(shortEdge));
  eraserCursor.style.display = "block";
  eraserCursor.style.width = w + "px";
  eraserCursor.style.height = h + "px";
  eraserCursor.style.left = x - w / 2 + "px";
  eraserCursor.style.top = y - h / 2 + "px";
  // 临时手势（手掌 / 右键）用虚线描边，和"选了橡皮工具"一眼可分
  eraserCursor.classList.toggle("gesture", !!eraserGesture);
}

function hideEraserCursor() {
  eraserCursor.style.display = "none";
}

/**
 * 橡皮指示器只在「真的按住」时出现。
 *
 * 悬停（没按下）时手指出现在哪儿是无法预判的，提前画一个框只会误导；
 * 而且指针事件在穿透模式下也收不到，靠悬停来预判本来就不可靠。
 * 所以判据统一成：有按下的触点 → 显示，否则 → 隐藏。
 */
function syncEraserCursor(x, y) {
  // ① 右键临时橡皮：**手势期间也要一直跟着**。
  //    这是"笔模式下右键一按，橡皮只闪一下就没了"的根因：
  //    接下来的 pointermove 走到这里，旧条件（工具是橡皮 && 非手势）不成立 → 直接藏掉。
  // ① 手掌大橡皮：手势期间要一直跟着，位置用拟合出的质心（不是某个手指的坐标）。
  //    旧代码这里只认 "right"，于是 "palm" 会掉到下面的 else 被 hideEraserCursor()
  //    直接藏掉 —— 表现就是「大橡皮不显示 / 只闪一下」（实机反馈）。
  if (eraserGesture === "palm") {
    showEraserCursor(palmCentroid.x, palmCentroid.y, currentEraserWidth());
    return;
  }
  // ② 右键临时橡皮：手势期间也要一直跟着（"笔模式下右键一按橡皮只闪一下"的旧根因）
  if (eraserGesture === "right") {
    showEraserCursor(x, y, eraserWidth);
    return;
  }
  // ③ 普通橡皮工具（非临时手势）且有按下触点时才显示跟随框
  if (effectiveTool() === "eraser" && activePointers.size > 0) {
    showEraserCursor(x, y, eraserWidth);
  } else {
    hideEraserCursor();
  }
}

// ── 输入处理 ─────────────────────────────────────────────────
let lastEventAt = performance.now();
let downs = 0;
let pts = 0;

function markLive() {
  lastEventAt = performance.now();
  if (liveEl.textContent !== "能") {
    liveEl.textContent = "能";
    liveEl.className = "yes";
  }
}

setInterval(() => {
  if (performance.now() - lastEventAt > 1500 && liveEl.textContent === "能") {
    liveEl.textContent = "不能";
    liveEl.className = "no";
  }
  syncHud();
}, 400);

function beginStroke(ownerId = null) {
  const stroke = {
    // 🔴 12-11 笔画归属：记下起笔手指。普通书写只有该 ID 的样本能进来、
    //    只有该 ID 抬起才能提交；手掌/右键/合成笔画不传 ID ⇒ null 不拦截。
    ownerId,
    type: effectiveTool() === "eraser" ? "eraser" : "pen",
    color: penColor,
    // 用户设定的笔宽/橡皮宽是**屏幕 px**；笔画存世界坐标 ⇒ 要除缩放，
    // 绘制时 ctx 再乘回去，缩放后视觉粗细与设定值/指示器保持一致。
    // 手掌临时橡皮走 currentEraserWidth() 的拟合值，普通橡皮永远是 eraserWidth。
    width: (effectiveTool() === "eraser" ? currentEraserWidth() : penWidth) / viewScale,
    points: [],
  };
  // 12-22 多指同时书写：ownerId 为 null（手掌/右键）落 GESTURE_KEY，其余按触点 ID 各存一笔。
  activeStrokes.set(ownerId === null || ownerId === undefined ? GESTURE_KEY : ownerId, stroke);
  // 真正动手了 ⇒ 工具栏上方的色板 / 清屏滑块该收起来（详见 notifyPanelsCollapse）
  notifyPanelsCollapse();
  return stroke;
}

/**
 * 把一次指针事件归一成"触点信息"。
 *
 * 为什么要存 width / height / pressure：
 * 手掌探测有「触控面积」这条方式（设置里可切），它读的就是这几个字段。
 * 红外屏到底报不报这些值属于待实测项 —— 报不出来时 isPalm() 会自动退回几何判定。
 */
function pointerInfoOf(e) {
  // 🔴 **红外一体机实测：`PointerEvent.width/height` 恒为 0/1**（10-11 教室机反馈
  //    「接触面积模式怎么调都触发不了」）。这不是本程序的取舍，而是 WebView2
  //    对 `pointerType === "touch"` 的上报口径 —— 它给的是**以 CSS 像素为单位的
  //    接触几何**，需要设备/浏览器上报真实值；而这类红外屏的驱动把接触框只交给
  //    Win32 的 `GetMessageExtraInfo`，WebView2 拿不到，于是退化值 1 传下来。
  //
  //    后果是连锁的：`touchValid()` 要求 `w>1 && h>1`，所以**所有触点都被判为
  //    无效** → `pickContacts` 全滤空兜底 → 判定退回"忽略阈值" → 于是
  //    「接触面积」这条判据实际上永远拿到 `contactArea = 0`，mode=area 走进
  //    `areaFellBackToGeom` 分支 ⇒ **只有「并发点数」这一条真的在生效**。
  //
  //    下面这行 `pressure` 兜底同理：压力也是接触物理量的另一条通道，
  //    在这类屏上通常有值（手指越重越大），拿它当尺寸的替代量比拿 1 好。
  const w = Number(e.width) || 0;
  const h = Number(e.height) || 0;
  const degraded = !(w > 1 && h > 1);
  const pressure = Number(e.pressure) || 0;
  const est = Math.round(Math.max(w, h, pressure * 10, 1));
  return {
    x: e.clientX,
    y: e.clientY,
    w: degraded ? est : w,
    h: degraded ? est : h,
    pressure,
    /** 尺寸是浏览器给的还是我们估的（诊断日志要用，别删） */
    sizeEstimated: degraded,
  };
}

/**
 * 触点是否有效（全局去噪层，三种手掌判定方式共用）。
 * 两条门槛：① 屏幕上报道了真实接触几何（w/h > 1，否则是浏览器退化值）；
 * ② 最大边 ≥ minTouchSize（过滤伪触点/噪声，见设置里「最小触点尺寸」滑块）。
 * 这是「最小触点尺寸」与「多点并发」共存的基础：无论选哪种监测方式，
 * 低于阈值的抖动小点都不计入并发点数 / 包围盒 / 接触面积和。
 */
function touchValid(p) {
  return touchValidOf(p, minTouchSize);
}

/**
 * 有效触点集合（去噪 + 兜底）——去噪/兜底的**判定本身**在 eraser-geom.js 的
 * `pickContacts()` 里（纯函数，可脱离真机单测），这里只负责把兜底事件落进日志。
 */
function* validPointers() {
  const picked = pickContacts([...activePointers.values()], minTouchSize);
  if (picked.fellBack) noteMinTouchFallback(picked.used, picked.maxEdge);
  for (const p of picked.used) yield p;
}

/** 「最小触点尺寸」把触点全滤空时的提示（只记一次，带实测值，直接告诉现场该调到多少）。 */
let minTouchFallbackLogged = false;
function noteMinTouchFallback(all, maxEdge) {
  if (minTouchFallbackLogged) return;
  minTouchFallbackLogged = true;
  const edge = Math.round(Number(maxEdge) || 0);
  invoke("js_log", {
    msg:
      `手掌判定：「最小触点尺寸」${minTouchSize}px 把全部 ${all.length} 个触点都滤掉了` +
      `（实测最大边 ${edge}px），已临时忽略该阈值继续判定。` +
      `建议把它调到 ${Math.max(1, Math.floor(edge / 2))}px 左右`,
  }).catch(() => {});
}

// 当前触点的包围盒（手掌质心与面积判定都靠它）。
// 默认用 validPointers()（已过最小触点去噪 + 全滤空兜底），让「多点并发」判定也只数有效触点，
// 这是「最小触点尺寸」与「多点」共存的落地点；传 pointers 可覆盖（如需要看全部触点）。
// 纯计算在 eraser-geom.js 的 bboxOf()（可单测），这里只是薄封装。
function palmBoundingBox(pointers) {
  return bboxOf(pointers ? [...pointers] : [...validPointers()]);
}

/** 各触点上报的「接触面积」之和（px²）。拿不到面积时返回 0。
 *  走的还是 `validPointers()`（含全滤空兜底）——去噪语义与几何判定保持一致，
 *  同时不会因为阈值设错而把面积信号整个清零。 */
function palmContactArea() {
  let sum = 0;
  for (const p of validPointers()) {
    sum += (Number(p.w) || 0) * (Number(p.h) || 0);
  }
  return sum;
}

/** 面积判定未达标时的提示（只记一次；达标后复位，方便下次再提示）。
 *
 * 🔴 两种"不达标"必须分开说，混淆它们会让现场调参完全无从下手（10-11 实机反馈）：
 *   · **设备没上报接触框**（`rawMaxEdge <= 1`）⇒ 拖「手掌触发大小」滑块**一点用都没有**，
 *     因为信号源本身就是空的。此时能调的只有「最小触点尺寸」（让兜底生效）或换判定方式。
 *   · 设备报了、只是面积不够 ⇒ 才轮到「手掌触发大小」滑块。
 * 之前那句"把触发大小降到 X%"在第一种情况下是**误导**——用户会照着调，然后更困惑。
 */
let areaMissLogged = false;
function noteAreaMiss(r) {
  if (areaMissLogged) return;
  areaMissLogged = true;
  const area = r.contactArea;
  const threshold = r.areaThreshold;
  const noReport = r.rawMaxEdge <= 1;
  const pct = Math.max(10, Math.min(250, Math.round((area / PALM_CONTACT_BASE) * 100 * 0.8)));
  const common = `触点 ${r.contactsUsed} 个、接触面积=${Math.round(area)} < 阈值=${Math.round(threshold)}`;
  invoke("js_log", {
    msg: noReport
      ? `手掌判定(接触面积)：${common}，未判为手掌。` +
        `⚠️ **这块屏幕没有上报触点接触框（原始尺寸最大边仅 ${r.rawMaxEdge}px）**——` +
        `「接触面积」这条判据在本机上没有真实信号源，调「手掌触发大小」不会有任何变化。` +
        `可选：① 把「最小触点尺寸」调到 ${Math.max(1, Math.floor((r.maxEdge || 8) / 2))}px 以下让兜底生效` +
        `② 改用「并发点数」判定（在该屏上已被实测可用）`
      : `手掌判定(接触面积)：${common}，未判为手掌。` +
        `设备已上报接触尺寸（原始最大边 ${r.rawMaxEdge}px），` +
        `把「手掌触发大小」降到约 ${pct}% 即可触发（或改用「并发点数」判定）`,
  }).catch(() => {});
}

/**
 * 黑板 / 展台模式强制用「面积 / 散布」信号判手掌，**屏蔽点数判**（PLAN §M2，11-25 落地）。
 *
 * 🔴 为什么非做不可（大橡皮"更新后用不了"的真凶）：
 *   希沃红外一体机经 WebView2 **常把整只手掌识别成单个大触点**（10-11 教室机实测），
 *   而 `contacts` 判据要 ≥5 个有效触点 ⇒ 单点手掌必然判不出来 ⇒ 大橡皮彻底失效。
 *   11-23 只把「手掌判定」挪到手势分流之前，但判定本身仍走 `palmDetectMode`（默认 contacts）
 *   ⇒ 顺序对了、判据还是错的，现场表现一点没变。
 *
 *   改走 area 信号后：单点大框走 `bigSingle`（60×80 即达标），屏幕不报接触框时走
 *   「触点散布代理」（手掌挤在一起 156px < 190px 门槛）；而 2/3 指平移的触点
 *   既不密集（321/206px）也不够大 ⇒ 不会被误判成手掌，平移照旧。
 *   单测依据：verify_palm_judge.mjs §5 / §8（40/40）。
 *
 *   作用域**仅限黑板/展台**：普通透明批注层完全尊重用户在设置里的选择，不偷改全局。
 */
function palmJudgeMode() {
  return blackboard ? "area" : palmDetectMode;
}

/**
 * 当前触点集合是否构成「手掌」。
 *
 * 判定**本身**在 eraser-geom.js 的 `judgePalm()`（纯函数，脱离真机可单测）：
 * 三种监测方式（并发点数 / 接触面积 / 两者兼具）与各自独立的基准面积、去噪与全滤空兜底
 * 全在那里。这里只做两件事：把判定所需的运行时状态喂进去，再把两条诊断日志落盘。
 */
function isPalm() {
  const contacts = [...activePointers.values()];
  const judgeMode = palmJudgeMode();
  const r = judgePalm(contacts, {
    minTouchSize,
    mode: judgeMode,
    bothMode,
    palmMinContacts,
    palmSizeScale,
  });

  // 「最小触点尺寸」把触点全滤空 → 兜底已生效，记一条（带实测值，直接告诉现场该调到多少）
  if (r.fellBack) noteMinTouchFallback(contacts, r.maxEdge);

  if (judgeMode === "area") {
    if (!r.hasRealArea) {
      // 🔴 2026-10-11：屏幕不报接触框时**不再退回几何判定**，改走「触点密度代理」
      //    （见 eraser-geom.js 的 spreadProxyOf）。退回几何是错的 —— 那一等于把
      //    用户选的「接触面积」偷换成「并发点数」，观感就是"怎么调都没区别"。
      if (!areaModeFellBack) {
        areaModeFellBack = true;
        invoke("js_log", {
          msg:
            "手掌探测：这块屏幕不上报触点接触框（width/height ≤ 1），" +
            "「接触面积」判定已自动改用**触点密度代理信号**（手掌五指并排挨着 vs 手指隔开）。" +
            `判定仍然可用；若要恢复真正的接触面积判据，需驱动或 WebView2 能上报接触框。` +
            `当前代理门槛=${Math.round(r.spreadThreshold)}px，可用「手掌触发大小」缩放滑块微调。`,
        }).catch(() => {});
      }
    } else if (r.areaOk) {
      areaMissLogged = false;
    } else {
      noteAreaMiss(r);
    }
  }
  return r.ok;
}

/** 进入 / 更新手掌橡皮。若还在出墨阶段，先回滚 pending 笔画（后悔窗口回滚）。 */
function enterPalmEraser() {
  // 手掌橡皮的几何完全由「拟合圆」决定：圆心 → 橡皮中心（可加偏移），
  // 拟合圆直径 → 橡皮直径。面积/尺寸不再依赖包围盒，因此不可能被拉伸。
  const circle = estimatePalmCircle([...validPointers()], eraserGain, eraserOffset);
  if (eraserGesture === "palm") {
    // 已在手掌态：用最新触点重算圆心与直径（正圆 ⇒ 没有朝向问题）
    if (circle) {
      palmCentroid = { x: circle.cx, y: circle.cy };
      // 12-22：拟合尺寸只写临时变量 palmEraserWidth，**绝不写回 eraserWidth** ——
      // 否则触点数模式误触发一次大橡皮后，手势结束也不恢复，普通橡皮被永久撑大。
      palmEraserWidth = circle.short;
      // 🔴 必须把新尺寸同步进**当前笔画**。
      // `stroke.width` 是 beginStroke() 那一刻的快照，而手掌刚落下时触点还少、
      // 拟合直径偏小；若不同步，之后整条擦除都会一直用那个偏小的宽度。
      // 笔画 width 存世界单位（屏幕 px ÷ viewScale）；旧版漏了除缩放，放大视图时大橡皮会偏宽。
      const g = gestureStroke();
      if (g) g.width = palmEraserWidth / viewScale;
      showEraserCursor(palmCentroid.x, palmCentroid.y, palmEraserWidth);
    }
    // 这一支走不到下方的 beginStroke()（那只在"切入手掌态"时调），
    // 所以工具面板的收起通知也得在这里补一次，否则"手掌已在屏上、又落下手指去写字"
    // 这种连续手势会让面板留在屏上。
    notifyPanelsCollapse();
    return;
  }
  // 从出墨态切入：丢弃 pending 笔画（实时出墨 → 判定为手掌 → 回滚；多指时全部回滚）
  clearActiveStrokes();
  redraw();
  if (toolBeforeGesture === null) toolBeforeGesture = tool;
  // 先备好临时尺寸再切 eraserGesture，让 subsequent beginStroke 的 currentEraserWidth 取到拟合值
  palmEraserWidth = circle ? circle.short : 0;
  eraserGesture = "palm";
  // 拟合退化时退回「包围盒中心」，**绝不留 (0,0)** —— 否则会在屏幕左上角凭空擦一下。
  const bb0 = circle ? null : palmBoundingBox();
  palmCentroid = circle
    ? { x: circle.cx, y: circle.cy }
    : bb0
      ? { x: bb0.cx, y: bb0.cy }
      : palmCentroid;
  // 标定日志：**一次手势只记一条**（不是每帧刷屏）。
  // 一行里同时给出「判据值」与「结果值」，真机上调参只靠它：
  //   · 两条判据各自的阈值与实测值都打出来 —— 不管用哪条都能据此定合适的 %
  //     （几何阈值比包围盒面积，面积阈值比接触面积之和，两者量纲不同，别混看）
  //   · 拟合结果 + 偏差代价 —— 用来判断圆拟合得准不准
  if (circle) {
    const bb = palmBoundingBox();
    invoke("js_log", {
      msg:
        `掌擦标定 方式=${palmJudgeMode()}${palmJudgeMode() === "both" ? "/" + bothMode : ""}${blackboard && palmJudgeMode() !== palmDetectMode ? "(黑板强制面积判)" : ""} 触点=${activePointers.size}` +
        ` 包围盒面积=${bb ? Math.round(bb.area) : "-"}` +
        ` 接触面积=${Math.round(palmContactArea())}` +
        ` 最小触点=${minTouchSize} 有效触点=${[...activePointers.values()].filter(touchValid).length}` +
        ` 几何阈值=${Math.round(PALM_AREA_BASE * palmSizeScale)} 面积阈值=${Math.round(PALM_CONTACT_BASE * palmSizeScale)}` +
        ` 圆心=(${Math.round(circle.cx)},${Math.round(circle.cy)})` +
        ` 拟合直径=${circle.raw ? (circle.raw.r * 2).toFixed(1) : "-"}` +
        ` 橡皮短边=${circle.short} 长边=${Math.round(eraserHeightOf(circle.short))}` +
        ` 缩放=${Math.round(eraserGain * 100)}% 偏移=(${Math.round(eraserOffset.x)},${Math.round(eraserOffset.y)})` +
        ` 代价=${circle.raw ? circle.raw.cost.toFixed(1) : "-"}` +
        `${circle.raw && circle.raw.degenerate ? " [退化保护]" : ""}`,
    }).catch(() => {});
  }
  const palmStroke = beginStroke();
  palmStroke.points.push({ x: toWorldX(palmCentroid.x), y: toWorldY(palmCentroid.y) });
  showEraserCursor(palmCentroid.x, palmCentroid.y, currentEraserWidth());
  redraw();
}

/** 右键按下 → 临时橡皮（按住期间，松手回退）。 */
function enterRightEraser(e) {
  if (toolBeforeGesture === null) toolBeforeGesture = tool;
  eraserGesture = "right";
  // 右键手势不与其它手指正在写的半截笔画共存（旧版 beginStroke 覆盖单 active，同样丢弃）
  clearActiveStrokes();
  const g = beginStroke();
  g.points.push({ x: toWorldX(e.clientX), y: toWorldY(e.clientY) });
  showEraserCursor(e.clientX, e.clientY, eraserWidth);
  redraw();
}

/** 结束临时橡皮手势：提交橡皮笔画、清状态、藏光标。 */
function endEraserGesture() {
  const g = gestureStroke();
  if (g && g.points.length) {
    strokes.push(g);
    redoStack = [];
  }
  activeStrokes.delete(GESTURE_KEY);
  // 12-22：手掌临时尺寸在本手势结束即失效 ⇒ 后续普通橡皮回到用户设定值
  palmEraserWidth = 0;
  eraserGesture = null;
  hideEraserCursor();
  redraw();
}

let captionRefreshTimer = 0;

/**
 * 请后端把 DWM 画在批注层顶部的那条「活动窗口标题栏」擦掉。
 *
 * 为什么需要：批注层被点中后会**成为前台窗口**，DWM 随即给它合成一条
 * 「白→天蓝渐变 + 窗口标题文字」的标题栏，而且**一旦画出就常驻**。
 * 它跟窗口样式无关 —— `GWL_STYLE` 里没有 `WS_CAPTION`、非客户区是 0，
 * 剥样式位 / DWM 属性 / 换主题都无效；唯一零代价的擦除手段是让整窗重绘一次
 * （详见后端 `win32::refresh_caption` 的完整记录）。
 *
 * 为什么延迟：那条栏是 DWM 在鼠标消息处理**之后**才合成的，立刻重绘会赶在它前面。
 * 这里用防抖合并连续点击，避免每落一笔都跑一次 IPC。
 */
function scheduleCaptionRefresh() {
  clearTimeout(captionRefreshTimer);
  // 前端只负责「叫一声」——具体重绘时序（短窗口内连续多次）交给后端。
  // 原因：那条栏是 DWM 在鼠标消息处理**之后**才合成的，前端无从预知它何时落笔，
  // 自己算延迟必然有时灵、有时落空。0ms 防抖只为合并同一帧内的多次事件、省掉多余 IPC。
  captionRefreshTimer = setTimeout(() => {
    invoke("refresh_ink_caption").catch(() => {});
  }, 0);
}

// ── 笔迹选区：全选 / 套索 → 整体移动 / 8 向缩放（12-19）────────────
// 只作用于笔迹（strokes），不碰贴图。几何全走 ink-select.js 纯函数，这里只管会话与 DOM。
// 所有坐标：笔迹 points / inkSelBox 用世界坐标；命中与 DOM 摆位用屏幕坐标。
const INK_SEL_GRAB = 12; // 手柄命中外扩（CSS px），与图片 BB_GRAB 同口径

/** set_click_through 排进串行链：clear→enter 连发时不许后发先到把穿透写反。返回是否成功。 */
function pushInkSelThrough(enable) {
  inkSelThroughChain = inkSelThroughChain
    .then(() => invoke("set_click_through", { enable }).then(() => true))
    .catch((err) => {
      invoke("js_log", { msg: `[ink] 笔迹选区切换穿透 enable=${enable} 失败：${err}` }).catch(() => {});
      return false; // 链保持 resolved，后续写入不会被卡死
    });
  return inkSelThroughChain;
}

/**
 * 12-19 报障：普通透明层「选择」= 系统穿透（WS_EX_TRANSPARENT|LAYERED），ink 窗口
 * 一个指针事件都收不到 ⇒ 全选出的选框点不动、套索根本画不出来。修法与「框选截图」
 * 同思路：选区会话期间临时摘掉穿透，用完收敛回不变式。
 *
 * 刻意**不发** `click-through` 广播：那条会触发自动冻结铺底图、改调试窗文案，
 * 而这里只是「临时接管指针」，用户看到的工具语义（选择 / 穿透）没变，dock 的
 * 悬浮球样式也不该跟着抖。挖洞是 SetWindowRgn 持久区域，关穿透不影响 dock 可点性。
 */
function enterInkSelCapture() {
  if (inkSelCapturing || !throughOn) return; // 本来就非穿透（冻结 / 黑板）无需接管
  inkSelCapturing = true;
  throughOn = false;                        // 同步记账（同 setThrough 的教训）
  inkSelPrevOpacity = canvas.style.opacity || "1";
  canvas.style.opacity = "1";              // 让路态墨迹是隐的，选笔迹必须看得见
  pushInkSelThrough(false).then((ok) => {
    // IPC 没写进去就别把记账卡在「已接管」——否则穿透一直是开的，选区还是点不动。
    if (!ok) {
      inkSelCapturing = false;
      throughOn = tool === "select" && !blackboard;
      canvas.style.opacity = inkSelPrevOpacity;
    }
  });
  invoke("js_log", { msg: "[ink] 笔迹选区：临时接管穿透 enable=false，墨迹显出" }).catch(() => {});
}

/** 会话结束：按「工具 + 黑板态」收敛回不变式（不是死记 prev，切工具竞态也自洽）。 */
function restoreInkSelThrough() {
  if (!inkSelCapturing) return;
  inkSelCapturing = false;
  const want = tool === "select" && !blackboard; // 与 dock 的 applyToolPenetration 同一口径
  throughOn = want;
  canvas.style.opacity = inkSelPrevOpacity;
  pushInkSelThrough(want);
  invoke("js_log", { msg: `[ink] 笔迹选区：还原穿透 enable=${want}` }).catch(() => {});
}

/** 中断套索 / 选区拖动会话，摘掉挂在 window 上的 move/up 监听（手掌抢占、翻页都走它）。 */
function abortInkSelSession() {
  lassoDrag = null;
  inkSelArmed = false;
  if (inkSelDrag) {
    window.removeEventListener("pointermove", onInkSelDragMove);
    window.removeEventListener("pointerup", onInkSelDragEnd);
    window.removeEventListener("pointercancel", onInkSelDragEnd);
    inkSelDrag = null;
  }
  // 手掌抢占把「套索待命」掐了、又还没有选区 ⇒ 别把穿透卡在关闭态。
  if (!selectedStrokes.length) restoreInkSelThrough();
}

/** 清空笔迹选区并隐藏选框；redraw 由调用方按需再做（这里统一做一次，省得漏）。 */
function clearInkSelection() {
  const had = selectedStrokes.length || inkSelBox || lassoDrag || inkSelArmed || inkSelDrag;
  abortInkSelSession();
  selectedStrokes = [];
  inkSelBox = null;
  if (inkSelBoxEl) inkSelBoxEl.classList.remove("on");
  restoreInkSelThrough();
  if (had) redraw();
}

/** 选中一组笔迹 → 算世界包围盒 → 摆选框。空集合等同清空。 */
function setInkSelection(list) {
  const picked = Array.isArray(list) ? list.filter(Boolean) : [];
  if (!picked.length) { clearInkSelection(); return; }
  selectedStrokes = picked;
  inkSelBox = selectionBounds(picked);
  renderInkSelBox();
  redraw();
}

/** 把世界包围盒换成屏幕框，摆到 #inkSelBox（纯视觉、不接事件）。 */
function renderInkSelBox() {
  if (!inkSelBoxEl) return;
  // 12-19：普通透明层也能选笔迹（临时接管穿透），不再要求 blackboard。
  if (!inkSelBox) { inkSelBoxEl.classList.remove("on"); return; }
  const r = selectionScreenRect(inkSelBox, panX, panY, viewScale);
  if (!r) { inkSelBoxEl.classList.remove("on"); return; }
  inkSelBoxEl.style.left = Math.round(r.x) + "px";
  inkSelBoxEl.style.top = Math.round(r.y) + "px";
  inkSelBoxEl.style.width = Math.round(r.w) + "px";
  inkSelBoxEl.style.height = Math.round(r.h) + "px";
  inkSelBoxEl.classList.add("on");
}

/** 屏幕坐标命中选区：`""`=内部(移动)、手柄串=缩放、`null`=框外。 */
function inkSelHandleHit(x, y) {
  if (!inkSelBox || !selectedStrokes.length) return null;
  const r = selectionScreenRect(inkSelBox, panX, panY, viewScale);
  return hitSelectionBox(r, x, y, INK_SEL_GRAB);
}

/** 把变换后的包围盒写回，并让所有选中笔迹的 bbox 缓存失效。 */
function commitInkSelBox(box) {
  inkSelBox = box;
  for (const s of selectedStrokes) strokeBoxes.delete(s);
  renderInkSelBox();
}

/** 开始移动 / 8 向缩放选中的笔迹（move/up 挂 window：指针可滑出选框）。 */
function beginInkSelDrag(handle, e) {
  if (inkSelDrag) return;
  const base = inkSelBox;
  inkSelDrag = {
    id: e.pointerId,
    handle,
    sx: e.clientX,
    sy: e.clientY,
    base: { ...base },
    // 每笔的初始点快照：move/resize 都从它算，避免逐帧累积漂移。
    points: selectedStrokes.map((s) => (s.points || []).map((p) => ({ x: p.x, y: p.y }))),
    widths: selectedStrokes.map((s) => s.width),
  };
  window.addEventListener("pointermove", onInkSelDragMove);
  window.addEventListener("pointerup", onInkSelDragEnd);
  window.addEventListener("pointercancel", onInkSelDragEnd);
  hideEraserCursor();
}

function onInkSelDragMove(e) {
  const s = inkSelDrag;
  if (!s || e.pointerId !== s.id) return;
  e.preventDefault();
  // 屏幕位移 → 世界位移（缩放视图下除回 viewScale）。
  const dx = (e.clientX - s.sx) / viewScale;
  const dy = (e.clientY - s.sy) / viewScale;
  if (s.handle === "") {
    // 移动：每点平移，世界框整体跟着走。
    selectedStrokes.forEach((st, i) => {
      const snap = s.points[i];
      st.points.forEach((p, j) => { p.x = snap[j].x + dx; p.y = snap[j].y + dy; });
    });
    const b = s.base;
    commitInkSelBox({ minX: b.minX + dx, minY: b.minY + dy, maxX: b.maxX + dx, maxY: b.maxY + dy, w: b.w, h: b.h });
  } else {
    // 缩放：resizeSelectionBox 出世界新框 → 对每点按锚点缩放、笔宽按比例。
    // 角手柄保比例（与贴图缩放手感一致），边手柄自由拉伸；不翻面、守最小尺寸。
    const nb = resizeSelectionBox(s.base, s.handle, dx, dy, {
      minW: 12 / viewScale, minH: 12 / viewScale, keepAspect: s.handle.length === 2,
    });
    const sx = nb.w / (s.base.w || 1);
    const sy = nb.h / (s.base.h || 1);
    const anchor = scaleAnchorOf(s.base, s.handle);
    selectedStrokes.forEach((st, i) => {
      const snap = s.points[i];
      st.points.forEach((p, j) => {
        const np = pointAfterScale(snap[j], anchor, sx, sy);
        p.x = np.x; p.y = np.y;
      });
      st.width = strokeScaleWidth(s.widths[i], sx, sy);
    });
    commitInkSelBox(nb);
  }
  redraw();
}

function onInkSelDragEnd(e) {
  const s = inkSelDrag;
  if (!s || e.pointerId !== s.id) return;
  inkSelDrag = null;
  window.removeEventListener("pointermove", onInkSelDragMove);
  window.removeEventListener("pointerup", onInkSelDragEnd);
  window.removeEventListener("pointercancel", onInkSelDragEnd);
  redraw();
}

/** 开始套索：这一笔不当笔迹、不平移，只沿轨迹收集世界坐标点。 */
function beginLasso(e) {
  if (lassoDrag) return;
  lassoDrag = { id: e.pointerId, path: [{ x: toWorldX(e.clientX), y: toWorldY(e.clientY) }] };
  hideEraserCursor();
  redraw();
}

function onLassoMove(e) {
  const s = lassoDrag;
  if (!s || e.pointerId !== s.id) return;
  const samples = e.getCoalescedEvents ? e.getCoalescedEvents() : null;
  const add = (ce) => s.path.push({ x: toWorldX(ce.clientX), y: toWorldY(ce.clientY) });
  if (samples && samples.length) samples.forEach(add); else add(e);
  redraw(); // redraw 末尾会叠画套索预览线
}

/** 套索结束：圈选当前页笔迹 → 换成矩形选区；端点不要求闭合（纯函数自动连回）。 */
function finishLasso(e) {
  const s = lassoDrag;
  if (!s || e.pointerId !== s.id) return;
  lassoDrag = null;
  const hit = lassoSelectStrokes(strokes, s.path);
  if (hit.length) {
    setInkSelection(hit);
    invoke("js_log", { msg: `[ink] 套索圈选 ${hit.length} 条笔迹（路径 ${s.path.length} 点）` }).catch(() => {});
  } else {
    restoreInkSelThrough(); // 一次性动作没成 ⇒ 立刻让路回去，别把穿透卡在关闭态
    redraw();
    showToast("套索没圈到笔迹");
  }
}

/** 套索预览线：在 redraw 清屏并复位 transform 之后调用（屏幕坐标）。 */
function paintLassoPreview() {
  if (!lassoDrag || lassoDrag.path.length < 2) return;
  const dpr = window.devicePixelRatio || 1;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.save();
  const accent = (getComputedStyle(document.documentElement).getPropertyValue("--accent") || "#0b7c6b").trim();
  ctx.strokeStyle = accent;
  ctx.lineWidth = 1.5;
  ctx.setLineDash([6, 4]);
  ctx.beginPath();
  lassoDrag.path.forEach((p, i) => {
    const x = (p.x - panX) * viewScale;
    const y = (p.y - panY) * viewScale;
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.stroke();
  ctx.restore();
}

canvas.addEventListener("pointerdown", (e) => {
  markLive();
  downs += 1;
  downsEl.textContent = String(downs);
  activePointers.set(e.pointerId, pointerInfoOf(e));
  updateHudTouch();
  // 🔴 2026-10-02 起**不再调用 setPointerCapture**：实测它与「落笔后点工具栏收不到事件」
  //    高度相关（连同拦 WM_NCACTIVATE 一起移除后功能才完全恢复）；ink 是全屏窗口，
  //    指针几乎不会移出，捕获本身价值不大，去掉更稳。
  e.preventDefault();

  // ── 无限平移：手掌判定**优先于**多指手势（11-23 bugfix）──
  // 🔴 上一版这里 n>=2 一律抢进平移，把 isPalm()/enterPalmEraser() 整条掐死 ⇒
  //    「更新后彻底无法触发大橡皮」。contacts 模式要 ≥5 指才判手掌，2/3 指平移不会
  //    误判；面积模式靠绝对面积区分手指/手掌。所以先判手掌、再分流手势，两者共存。
  //    只在「黑板 + 无边」生效；普通透明批注层完全走原链路。
  // 🔴 12-19：手掌判定必须排在笔迹选区会话之前——选区拖动/套索中途若落满手掌，
  //    要能抢占成大橡皮（先掐掉选区会话），否则大橡皮在选中笔迹后彻底失灵。
  if (panEnabled() && !eraserGesture) {
    const n = activePointers.size;
    if (n >= 2 && isPalm()) {
      if (panGesture) panGesture = null;   // 手势中途升级成手掌 ⇒ 收回会话
      abortInkSelSession();               // 选区会话让位给大橡皮
      enterPalmEraser();
      return;
    }
    if (panGesture) return;                 // 手势中新增触点：只记账，不改基准
    // 笔迹选区会话（移动/缩放/套索）进行中：其余手指只记账，不另起平移/缩放手势。
    // 放在手掌判定之后 ⇒ 落满手掌仍能被上面抢成大橡皮，这里 return 不挡它。
    if (lassoDrag || inkSelDrag) return;

    const pts = [...activePointers.values()];

    // 🆕 12-14「图片双手中心缩放」：两指**都落在同一张图**上 ⇒ 锁 image-zoom。
    //    跨两张图 / 一图一空 ⇒ 不进这里，落到下面的视图手势（缩视图 / 平移）。
    //    判定用屏幕坐标命中（触点都是 clientX/Y），与拖图命中测试同一套 bbHitTest。
    if (pts.length === 2) {
      const imgA = bbHitTest(pts[0].x, pts[0].y);
      const imgB = bbHitTest(pts[1].x, pts[1].y);
      if (imgA && imgA === imgB) {
        // 可能第一指先在拖这张图 ⇒ 撤销拖图 / resize 会话，避免两套 move 打架。
        abortBbSessions();
        if (clearActiveStrokes()) redraw();
        syncBbWorld(imgA); // 取最新世界尺寸与中心
        const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
        const cx = (pts[0].x + pts[1].x) / 2;
        const cy = (pts[0].y + pts[1].y) / 2;
        // 记录开局这两指的 ID：缩放全程只认它们的间距，第三指落下/抬起都不干扰
        // （否则 pts.length!==2 ⇒ dist=0 ⇒ 图片瞬间缩到最小）。
        const ids = [...activePointers.keys()];
        panGesture = {
          cx, cy, panX, panY, scale: viewScale, dist,
          startCx: cx, startCy: cy, startDist: dist,
          kind: "image-zoom",
          imageIds: [ids[0], ids[1]],
          imageItem: imgA,
          imageBase: {
            iw: imgA.iw, ih: imgA.ih,
            cx: imgA.wx + imgA.iw / 2,
            cy: imgA.wy + imgA.ih / 2,
          },
        };
        console.log(`[手势] 开局 kind=image-zoom（图片中心缩放）间距=${dist.toFixed(1)}`);
        hideEraserCursor();
        return;
      }
    }

    // 🆕 12-14「抓手并入选择」：选择工具单指点**空白** ⇒ 开单指平移会话
    //    （命中图片 / 手柄不在这里，落到下面的 select 分支做拖图 / resize）。
    //    抬手时按位移判：轻点 = 取消选中；拖过 = 平移画布（保留选中）。
    // 🔴 12-19：选区命中（内部 / 手柄）不算「点空白平移」——否则选区移动/缩放
    //    会被这一步抢进 panGesture，手感变成拖画布。
    const singleSelectBlank =
      n === 1 && tool === "select" &&
      !bbHandleHit(pts[0].x, pts[0].y) && !bbHitTest(pts[0].x, pts[0].y) &&
      inkSelHandleHit(pts[0].x, pts[0].y) === null;
    if (singleSelectBlank || n >= 2) {
      abortBbSessions();
      // 多指落下 ⇒ 撤销正在写的笔画（PLAN 待拍板 #2 已确认：希沃口径），不进 strokes
      if (clearActiveStrokes()) redraw();
      const cx = pts.reduce((a, p) => a + p.x, 0) / pts.length;
      const cy = pts.reduce((a, p) => a + p.y, 0) / pts.length;
      const dist = pts.length === 2 ? Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) : 0;
      panGesture = {
        cx, cy, panX, panY, scale: viewScale, dist,
        startCx: cx, startCy: cy, startDist: dist,
        // 单指选择空白 / 3 指 ⇒ 开局锁 pan；真两指 ⇒ null 观察前几帧再定 pan/zoom。
        kind: initialGestureKind({ count: pts.length, dist }),
        tapDeselect: singleSelectBlank,
      };
      console.log(`[手势] 开局 kind=${panGesture.kind ?? "观察中"} 触点=${pts.length} 间距=${dist.toFixed(1)}`);
      hideEraserCursor();
      return;
    }
  }

  // ── 笔迹选区（12-19）：放在手掌 / 手势分流**之后**，不抢大橡皮 ──
  // 选区会话进行中：别的手指落下只记账，不另起平移/手势，避免两套 move 抢同一批点。
  // （手掌已在上面抢先处理，这里 return 不会挡住大橡皮。）
  if (lassoDrag || inkSelDrag) return;
  // 黑板（本来就不穿透）或普通层已临时接管穿透时都生效；
  // 普通层未接管 = 仍是系统穿透，事件本来也到不了这里（末尾有兜底忽略）。
  if (tool === "select" && (blackboard || inkSelCapturing) && !eraserGesture && e.button !== 2) {
    // 套索待命（dock 点了「套索」）：这一笔画套索，不写墨、不平移。
    if (inkSelArmed) {
      inkSelArmed = false;
      beginLasso(e);
      return;
    }
    // 已有选区：命中手柄/内部 ⇒ 移动或缩放选中笔迹；点选框外 ⇒ 清选区再走原逻辑。
    if (inkSelBox) {
      const hit = inkSelHandleHit(e.clientX, e.clientY);
      if (hit !== null) {
        abortBbSessions();
        beginInkSelDrag(hit, e);
        return;
      }
      clearInkSelection();
    }
  }

  // 🔴 点画布 = 批注层即将成为前台窗口 = DWM 即将给它画标题栏，随即擦掉。
  scheduleCaptionRefresh();

  // 黑板模式下「选择」是**操作贴图**的形态：命中手柄 → 缩放；命中图片 → 移动；
  // 点空白 → 取消选中（不落笔）。
  //
  // 为什么要按工具分流：笔 / 橡皮时图片只是"背景"，点上去应该在图上写字、擦除；
  // 只有「选择」才把这一下解释成"操作这张图"。另外画布是压在图片之上的（否则笔迹
  // 会被图片挡在下面），图片自己收不到任何指针事件 —— 命中转交只能在这里做。
  if (blackboard && tool === "select") {
    const handle = bbHandleHit(e.clientX, e.clientY);
    if (handle && bbSelected) {
      startBbResize(bbSelected, handle, e);
      return;
    }
    const hit = bbHitTest(e.clientX, e.clientY);
    if (hit) {
      selectBbImage(hit);
      startBbDrag(hit, e);
      return;
    }
    selectBbImage(null); // 点空白 = 取消选中
    return;
  }

  // 非黑板的穿透态：事件本不该到这，兜底忽略。
  if (tool === "select") return;

  // 已在临时橡皮手势中（手掌多点陆续落下 / 右键按住期间又落下别的）：只更新，不起新笔画
  if (eraserGesture) {
    if (eraserGesture === "palm") enterPalmEraser();
    return;
  }

  // 【调试】中键（滚轮键）= 在该点跑一次「合成手掌」，把整条手掌橡皮链路
  // （拟合圆 → 直径 → 指示器 → 擦除宽度）真实走一遍。仅在设置里开了「显示调试窗」时可用。
  //
  // 为什么需要它：开发机没有多点触摸屏 —— 本机 SM_MAXIMUMTOUCHES = 1，
  // Win32 触点注入（InjectTouchInput）一律被参数校验拒绝（错 87），
  // 手掌路径平时无从验证。这条入口只替换"触点来源"，
  // 拟合与绘制全是生产代码 —— 属于计划里「输入抽象层 + 脱离真机验证」的一部分。
  // 选鼠标中键是因为它在本程序里没有别的用途，且不需要按住修饰键。
  if (debugOn && e.button === 1) {
    e.preventDefault();
    demoPalmJudged(e.clientX, e.clientY);
    return;
  }

  // 右键 → 临时橡皮（按住期间）
  if (e.button === 2) {
    enterRightEraser(e);
    return;
  }

  // 12-22 多指同时批注：每根落下的手指各自建一笔（旧版 `if (!active)` 只有第一指能出墨），
  // 各自按 pointerId 采样、各自抬指提交；触点数够手掌阈值时下面仍整体回滚切大橡皮。
  if (!activeStrokeOf(e.pointerId)) {
    // 绑定起笔手指：只有该 ID 的 move 样本写进这一笔，别的指头不串线。
    const st = beginStroke(e.pointerId);
    // 存**世界坐标**：平移后这一笔仍钉在黑板上的同一位置，不会跟着视口跑。
    st.points.push({ x: toWorldX(e.clientX), y: toWorldY(e.clientY) });
    redraw();
  }
  if (isPalm()) enterPalmEraser();
});

canvas.addEventListener("pointermove", (e) => {
  markLive();
  pts += 1;
  ptsEl.textContent = String(pts);

  // 正在拖 / 缩放黑板贴图：这一串 move 属于那个会话（由 window 上的监听处理），
  // 不能顺手把橡皮指示器也刷出来。
  if (bbDrag || bbResize) return;
  // 笔迹选区会话：套索绘制 / 选区移动缩放各自接管 move（后者在 window 上监听）。
  if (lassoDrag) { onLassoMove(e); return; }
  if (inkSelDrag) return;

  // 高频采样：红外屏刷新率高，取合并事件里的每个点，连线更平滑也不容易「断」
  const samples = e.getCoalescedEvents ? e.getCoalescedEvents() : null;
  const applyMove = (ce) => {
    if (activePointers.has(ce.pointerId)) {
      activePointers.set(ce.pointerId, pointerInfoOf(ce));
    }
  };
  // 🔴 空合并事件回退（12-22）：有些环境 pointermove 的 getCoalescedEvents() 返回 []，
  //    而 [] 在 JS 里是**真值** —— `if (samples)` 会当它存在、forEach 一个不跑，
  //    结果外层事件被吞：手掌拟合读到旧触点原地停帧、右键橡皮漏掉路径点。
  //    这里统一成「非空合并样本才用 samples，否则回退外层 e」（与 strokeSamplesFor 同口径）。
  const liveSamples = samples && samples.length ? samples : [e];

  // 平移 / 缩放会话（12-11 互斥）：开局动作幅度锁定哪一种，本次手势另一种永久失效。
  // 手指向右 ⇒ 内容跟着向右 ⇒ 视口原点左移。世界没有边界，pan 不夹范围。
  if (panGesture) {
    // 🔴 空合并事件回退：samples 为 [] 时也要把外层 e 记进触点表，否则掌擦/手势
    //    读到的触点位置滞后一帧（codex 12-14 指出的遗漏）。
    liveSamples.forEach(applyMove);
    updateHudTouch();
    const pts = [...activePointers.values()];
    if (pts.length) {
      const cx = pts.reduce((a, p) => a + p.x, 0) / pts.length;
      const cy = pts.reduce((a, p) => a + p.y, 0) / pts.length;
      const dist = pts.length === 2 ? Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) : 0;

      // 🆕 12-14 图片中心缩放：只按间距比改这张图的固有尺寸，中心世界坐标钉死不动。
      //    与平移天然互斥（本分支不 setView），任何工具下都走这条。
      if (panGesture.kind === "image-zoom") {
        // 只认开局那两指的间距（第三指落下不参与）；任 getId 抬起即由 endPointer 收尾。
        const p0 = activePointers.get(panGesture.imageIds[0]);
        const p1 = activePointers.get(panGesture.imageIds[1]);
        if (!p0 || !p1) return;
        const imgDist = Math.hypot(p0.x - p1.x, p0.y - p1.y);
        const b = panGesture.imageBase;
        const ratio = imgDist / (panGesture.startDist > 0 ? panGesture.startDist : 1);
        const rect = imageZoomRect(b, ratio, {
          minW: BB_MIN_W / viewScale,
          minH: BB_MIN_H / viewScale,
          maxW: BB_SAVE_MAX / viewScale,
          maxH: BB_SAVE_MAX / viewScale,
        });
        const it = panGesture.imageItem;
        it.iw = rect.iw; it.ih = rect.ih;
        it.wx = rect.wx; it.wy = rect.wy;
        it.el.style.width = Math.round(rect.iw * viewScale) + "px";
        it.el.style.height = Math.round(rect.ih * viewScale) + "px";
        it.el.style.left = Math.round((rect.wx - panX) * viewScale) + "px";
        it.el.style.top = Math.round((rect.wy - panY) * viewScale) + "px";
        renderBbHandles();
        renderBbToolbar();
        return;
      }

      // 观察期触点数变了（加/减到非 2 指）⇒ 这手势不可能缩放，直接锁平移。
      if (panGesture.kind === null && pts.length !== 2) panGesture.kind = "pan";

      // 前几帧：比「中点位移」与「间距变化」，谁明显更大就锁谁。判定期间画面冻结，
      // 锁定那一刻把即时基准同步过来 ⇒ 不会有从冻结位置跳一下的问题。
      if (panGesture.kind === null && pts.length === 2) {
        const kind = decideGestureKind(
          { cx: panGesture.startCx, cy: panGesture.startCy, dist: panGesture.startDist },
          { cx, cy, dist }
        );
        if (kind) {
          panGesture.kind = kind;
          panGesture.cx = cx; panGesture.cy = cy;
          panGesture.panX = panX; panGesture.panY = panY; panGesture.scale = viewScale;
          panGesture.dist = dist;
          console.log(
            `[手势] 锁定 kind=${kind} 间距=${dist.toFixed(1)}` +
            (kind === "zoom" ? "（本次平移无效）" : "（本次缩放无效）")
          );
        }
      }

      // 未锁定时 next=null ⇒ 不动视口；锁定后只执行那一种变换。
      const next = panZoomNextView(panGesture, { cx, cy, dist }, viewScale);
      if (next) setView(next.panX, next.panY, next.scale);
    }
    return;
  }

  if (eraserGesture === "right") {
    liveSamples.forEach(applyMove);
    syncEraserCursor(e.clientX, e.clientY);
    const g = gestureStroke();
    if (g) {
      liveSamples.forEach((ce) => g.points.push({ x: toWorldX(ce.clientX), y: toWorldY(ce.clientY) }));
      redraw();
    }
    return;
  }

  if (eraserGesture === "palm") {
    liveSamples.forEach(applyMove);
    updateHudTouch();
    // 用最新触点更新质心与尺寸（内部会把新宽度同步进 gestureStroke().width）
    enterPalmEraser();
    // 🔴 擦除路径点必须用**拟合圆心** palmCentroid，不能用包围盒中心 bb.cx/bb.cy：
    // 指示器画的就是拟合圆心（+偏移），两者若不同源会**错位** —— 手指看到的擦除框在 A 处，
    // 实际擦掉的却在 B 处，看起来就是"橡皮擦不掉"。
    const g = gestureStroke();
    if (g) {
      // 拟合圆心是**屏幕坐标**（指示器画在屏幕上），落成擦除路径要转世界坐标。
      g.points.push({ x: toWorldX(palmCentroid.x), y: toWorldY(palmCentroid.y) });
      redraw();
    }
    return;
  }

  liveSamples.forEach(applyMove);
  updateHudTouch();
  if (effectiveTool() === "eraser") syncEraserCursor(e.clientX, e.clientY);
  // 12-22 多指同时书写：按**本事件的 pointerId** 找自己的那一笔（旧版只有一个 active）。
  const st = activeStrokeOf(e.pointerId);
  if (!st) return;
  // 🔴 12-11 串笔修复：合并事件**逐样本**按 ownerId 过滤；别的触点的抖动点不进来
  //    （renderer 的 lineTo 才会画出的那条飞线）。
  const owned = strokeSamplesFor(samples, e, st.ownerId);
  for (const ce of owned) {
    st.points.push({ x: toWorldX(ce.clientX), y: toWorldY(ce.clientY) });
  }
  if (owned.length) redraw();
});

function endPointer(e) {
  activePointers.delete(e.pointerId);
  updateHudTouch();

  // 笔迹选区会话：套索抬起即圈选；选区移动/缩放的收尾由 window 上的监听处理。
  if (lassoDrag) { finishLasso(e); return; }
  if (inkSelDrag) return;

  // 平移/缩放手势结束。image-zoom 与单指选择平移抬起即收；多指视图手势抬掉一根
  // 手指时**重设基准**，否则 3 指→2 指中点会跳，画面跟着抖一下。
  if (panGesture) {
    if (panGesture.kind === "image-zoom") {
      // 只有开局那两指之一抬起才收会话；第三指落下 / 抬起不干扰缩放。
      if (panGesture.imageIds.includes(e.pointerId)) panGesture = null;
    } else if (panGesture.tapDeselect) {
      // 「选择 + 轻点空白」：位移没超过阈值 ⇒ 取消选中（拖过就算平移，保留选中）。
      const moved = Math.hypot(e.clientX - panGesture.startCx, e.clientY - panGesture.startCy);
      if (moved < TAP_SLOP_PX) selectBbImage(null);
      panGesture = null;
    } else if (activePointers.size >= 2) {
      const pts = [...activePointers.values()];
      // 抬掉一根手指 ⇒ 重设**即时**基准（中点 / pan / scale / 两指间距），
      // 否则 3 指→2 指时中点会跳、或 2 指缩放会突然弹回旧倍率。
      const cx = pts.reduce((a, p) => a + p.x, 0) / pts.length;
      const cy = pts.reduce((a, p) => a + p.y, 0) / pts.length;
      const dist = pts.length === 2
        ? Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) : 0;
      panGesture.cx = cx; panGesture.cy = cy;
      panGesture.panX = panX; panGesture.panY = panY; panGesture.scale = viewScale;
      panGesture.dist = dist;
      // 🔴 12-11 互斥：kind 一旦锁定就不因增减手指重判（用户要求「一开始判定」）。
      //    只有还在观察期才把判定基准挪到当前状态，让新触点重新比幅度。
      if (panGesture.kind === null) {
        panGesture.startCx = cx; panGesture.startCy = cy; panGesture.startDist = dist;
      }
    } else {
      panGesture = null;
    }
    return;
  }

  // 右键橡皮：松开或系统取消（pointercancel）都结束手势。
  // 注意 pointercancel 的 button 不是 2，若只判 button===2 会卡死在橡皮态——
  // 真机上右键手势被系统打断（弹菜单、焦点抢走等）很常见，必须兜底。
  if (eraserGesture === "right") {
    endEraserGesture();
    return;
  }
  // 手掌：触点基本离屏（少于 2 个）才结束，避免个别触点抖动误判抬起
  if (eraserGesture === "palm") {
    if (activePointers.size < 2) endEraserGesture();
    return;
  }

  // 🔴 12-11 笔画归属 / 12-22 多指：每根手指只收尾自己那一笔。
  //    第二指抬起（含 pointercancel）不会提前结束第一指仍在写的笔画，反之亦然。
  const st = activeStrokeOf(e.pointerId);
  if (st && shouldCommitStroke(e.pointerId, st.ownerId)) {
    if (st.points.length) {
      strokes.push(st);
      redoStack = [];
    }
    activeStrokes.delete(e.pointerId);
  }
  // 调试入口保留期内不藏（否则中键一松手圆就没了）
  if (activePointers.size === 0 && performance.now() >= demoHoldUntil) hideEraserCursor();
  redraw();
}

for (const name of ["pointerup", "pointercancel"]) {
  canvas.addEventListener(name, (e) => {
    endPointer(e);
    // 「结束一笔」同样可能让系统重新合成那条标题栏（尤其触摸输入），一并擦一次。
    scheduleCaptionRefresh();
  });
}

canvas.addEventListener("pointerleave", () => {
  if (activePointers.size === 0 && !eraserGesture && performance.now() >= demoHoldUntil) {
    hideEraserCursor();
  }
});

// ── 来自工具栏的指令 ──────────────────────────────────────────
listen("tool-change", (event) => {
  tool = String(event.payload);
  if (tool !== "eraser") {
    hideEraserCursor();
  }
  // 切工具时所有进行中的笔画一并提交（多指时可能同时有几笔，别丢字）
  for (const st of activeStrokes.values()) {
    if (st.points.length) strokes.push(st);
  }
  activeStrokes.clear();
  redraw();
  // 切到笔 / 橡皮时立刻收起图片操作条：它是 z-index 8 的真按钮，留着会挡落笔。
  renderBbToolbar();
  // 落一条日志。真机上「工具到底切没切过去」是高频问题：按钮高亮与实际生效不一致时，
  // 光看界面分不出来。控制台那行 console.log 打包后看不到，所以改走 js_log。
  invoke("js_log", { msg: `[ink] 工具 → ${tool}` }).catch(() => {});
  // 离开「选择」：笔迹选区框不能留在笔/橡皮下方挡视线、误导命中。
  if (tool !== "select") clearInkSelection();
});

/**
 * dock「选择」二次点击卡的一次性动作（12-19）：全选当前页笔迹 / 待命套索。
 * 黑板与普通透明层**都**支持：普通层是穿透态，靠 enterInkSelCapture() 临时
 * 摘掉穿透才能收指针（12-19 报障「普通模式下无法正常全选、套索」）。
 * 卡片点完即收（dock 侧负责），工具不变。
 */
listen("ink-select-action", (event) => {
  const action = event && event.payload;
  if (action !== "all" && action !== "lasso") return;
  if (tool !== "select") return;
  if (action === "all") {
    if (!strokes.length) { showToast("本页还没有笔迹"); return; }
    enterInkSelCapture();
    setInkSelection(strokes.slice());
    invoke("js_log", { msg: `[ink] 全选笔迹 ${strokes.length} 条` }).catch(() => {});
  } else {
    // 套索待命：就地清掉旧选区但**保持穿透接管**（走 clearInkSelection 会先还原
    // 再接管，中间那一瞬窗口是穿透的，紧接着落笔会丢事件）。
    abortInkSelSession();
    selectedStrokes = [];
    inkSelBox = null;
    if (inkSelBoxEl) inkSelBoxEl.classList.remove("on");
    enterInkSelCapture();
    inkSelArmed = true;
    redraw();
    showToast("拖动画出套索，圈选笔迹（不必闭合）");
  }
});

listen("pen-color", (event) => {
  penColor = String(event.payload);
});

listen("pen-width", (event) => {
  penWidth = Number(event.payload) || 3;
});

listen("undo", () => {
  clearInkSelection(); // 选中笔迹可能被撤掉，引用会失效 ⇒ 先清选区
  if (activeStrokes.size) {
    activeStrokes.clear(); // 撤销优先取消进行中的笔画（可能多笔）
  } else if (strokes.length) {
    redoStack.push(strokes.pop());
  } else if (clearStack.length) {
    // 笔画已经撤空了还能再撤一步：把上一次清屏的内容整批还回来。
    // 顺序上先撤清屏之后新画的笔画，再撤清屏本身，符合"倒着回退"的直觉。
    strokes = clearStack.pop();
  }
  redraw();
});

listen("redo", () => {
  clearInkSelection();
  if (redoStack.length) {
    strokes.push(redoStack.pop());
    redraw();
  }
});

listen("clear-ink", () => {
  clearInkSelection();
  if (!strokes.length) return; // 本来就是空的，别记一次毫无意义的撤销
  clearStack.push(strokes.slice()); // 快照留底，清屏才可逆
  strokes = [];
  redoStack = [];
  activeStrokes.clear();
  redraw();
});

listen("click-through", (event) => {
  const on = event.payload === true;
  throughOn = on;
  ctEl.textContent = on ? "开启（点击会穿过本层）" : "关闭（可书写）";
  ctEl.className = on ? "no" : "yes";
  // 自动冻结：穿透被「关闭」（开始批注）的瞬间，若开了自动冻结且还没冻结，
  // 自动抓一帧屏幕焊死在底图上——语义是「关闭穿透→自动铺底」，而不是启动时冻。
  if (!on && autoFreezeOn && !frozen) {
    doAutoFreeze();
  }
});

// 收起工具栏时的联动：墨迹淡出隐藏（数据保留，不是删除）
listen("ink-visible", (event) => {
  const visible = event.payload !== false;
  canvas.style.transition = "opacity .2s cubic-bezier(0,0,0,1)";
  canvas.style.opacity = visible ? "1" : "0";
});

// 状态调试窗（#hud）的显隐由设置控制：默认隐藏，设置里开「显示调试窗」才显示
/** 上一次打印过的「判定参数指纹」，用于去重（拖滑块时不刷屏）。 */
let lastEraserCfgLog = "";

/**
 * 把「橡皮」页的设置应用到运行时变量。
 * 设置窗口拖动滑块时会广播 settings-changed，所以这里一改就立刻生效（不用重启）。
 * 越界值一律夹回合法区间：配置文件是给人手改的，写错也不能把橡皮搞成怪物。
 */
function applyEraserSettings(s) {
  if (!s) return;
  // 手掌监测方式：UI 用 eraserDetect（contacts/area/both），三值直接对应；
  // 旧 palmDetect 字段（multi/area）保留兼容，multi 映射到 contacts。
  // both 模式由 bothMode(and/or) 决定两种信号的组合关系（已真正落地，不再暂定）。
  if (s.eraserDetect === "contacts" || s.eraserDetect === "area" || s.eraserDetect === "both") {
    if (palmDetectMode !== s.eraserDetect) areaModeFellBack = false; // 换方式后允许再提示一次
    palmDetectMode = s.eraserDetect;
  } else if (s.palmDetect === "multi" || s.palmDetect === "area") {
    const mapped = s.palmDetect === "multi" ? "contacts" : "area";
    if (palmDetectMode !== mapped) areaModeFellBack = false;
    palmDetectMode = mapped;
  }
  if (s.bothMode === "and" || s.bothMode === "or") {
    bothMode = s.bothMode;
  }
  if (s.palmSizePct != null) {
    palmSizeScale = clamp(Number(s.palmSizePct) || 100, 10, 250) / 100;
  }
  if (s.eraserGain != null) {
    eraserGain = clamp(Number(s.eraserGain) || 100, 30, 250) / 100;
  }
  if (s.eraserDx != null) eraserOffset.x = clamp(Number(s.eraserDx) || 0, -150, 150);
  if (s.eraserDy != null) eraserOffset.y = clamp(Number(s.eraserDy) || 0, -150, 150);
  if (s.palmContacts) palmMinContacts = Number(s.palmContacts) || palmMinContacts;
  if (s.minTouchSize != null) {
    minTouchSize = clamp(Number(s.minTouchSize) || 0, 0, 200);
  }

  // 🔴 记一条「当前**真正生效**的判定参数」。
  // 为什么值得单独占一条日志：实机排查「设置改了但手感没变」时，第一步就得回答
  // "到底是设置没传到我这里，还是传到了但判据不达标"。之前只能靠手掌触发后那条
  // `掌擦标定` 日志，而"根本触发不了"的场景恰恰不会打它 —— 死循环。
  // 用指纹去重，拖动滑块时才不会刷屏。
  const fp = [
    palmDetectMode, bothMode, palmMinContacts, minTouchSize,
    palmSizeScale, eraserGain, eraserOffset.x, eraserOffset.y,
  ].join("|");
  if (fp !== lastEraserCfgLog) {
    lastEraserCfgLog = fp;
    invoke("js_log", {
      msg:
        `[ink] 手掌判定参数生效：方式=${palmDetectMode}${palmDetectMode === "both" ? "/" + bothMode : ""}` +
        ` 触点阈值=${palmMinContacts} 最小触点=${minTouchSize}px` +
        ` 触发大小=${Math.round(palmSizeScale * 100)}% 二次缩放=${Math.round(eraserGain * 100)}%` +
        ` 偏移=(${Math.round(eraserOffset.x)},${Math.round(eraserOffset.y)})`,
    }).catch(() => {});
  }
}

listen("settings-changed", (event) => {
  const s = event.payload;
  if (!s) return;
  if (typeof s.showDebug === "boolean") {
    debugOn = s.showDebug;
    hud.style.display = s.showDebug ? "" : "none";
  }
  if (typeof s.autoFreeze === "boolean") {
    autoFreezeOn = s.autoFreeze;
  }
  // 黑板专属设置（11-15）：抽屉里的改动、设置窗口的改动、config.json 预置
  // 都汇到这一条广播；只认自己那两个键，缺键不重置。
  if (typeof s.bbBgColor === "string") setBbBgColor(s.bbBgColor);
  if (typeof s.borderlessBlackboard === "boolean") setBorderlessBlackboard(s.borderlessBlackboard, false);
  if (typeof s.theme === "string" || typeof s.accent === "string") applyInkTheme(s);
  if (typeof s.toolbarScale === "number") applyInkUiScale(s.toolbarScale / 100);
  applyEraserSettings(s);
});

// 工具栏贴底居中（dockBottom / 黑板置底 / PPT 置底）时，toast 提示要上移避开工具栏。
// 高度由 dock 实际量好广播过来（缩放变化会变，不能在 ink 写死一个数）。
// 同一个广播顺带带 --ui-scale（toolbarScale）：以前只有 dock 缩放、ink 的 --ctl-size
// 固定 44px ⇒ 调小工具栏后截图浮条等比工具栏明显偏大（12-18 反馈「插入三按键偏大」）。
function applyInkUiScale(scale) {
  const s = Math.max(0.5, Math.min(2, Number(scale) || 1));
  document.documentElement.style.setProperty("--ui-scale", String(s));
}
function applyDockBottomMetrics(payload) {
  const bottom = !!(payload && payload.bottom);
  const h = Number(payload && payload.height) || 0;
  if (payload && payload.scale != null) applyInkUiScale(payload.scale);
  document.body.classList.toggle("dock-bottom", bottom);
  document.documentElement.style.setProperty("--dock-bottom-h", `${Math.max(0, Math.round(h))}px`);
}
listen("dock-bottom-metrics", (event) => applyDockBottomMetrics(event && event.payload));
// 在 dock 工具栏窗口点击任何按钮，都收起 ink 窗口这边的 flyout / 退出气泡 / 设置抽屉
listen("other-window-pointerdown", () => {
  if (bbMoreMenu && bbMoreMenu.classList.contains("on")) closeBbMoreMenu();
  if (bbPanel && bbPanel.classList.contains("on")) closeBbPanel();
  if (bbExitTip && bbExitTip.classList.contains("on")) closeBbExitTip();
});

// ── 来自「更多」面板的指令 ──────────────────────────────────────

/**
 * 通知工具栏**收起上方面板**（色板 / 清屏滑块 / 更多）。
 *
 * 🔴 为什么要这条单向通知，而不是让 dock 自己判断：
 * 「开始落笔」「橡皮落下」「穿透开启」这三件事**全部发生在批注层**（ink 窗口），
 * 而面板在 dock 窗口 —— 两个窗口没有共享状态，dock 只能被动等告知。
 * 反过来让 dock 猜（「当前工具是笔就收面板」）是错的：用户可能正打开色板挑颜色，
 * 这时切工具栏不是必然操作；**真正的信号是"用户已经在画布上动手了"**，
 * 那意味着挑完了，该把面板收起来腾出屏幕。
 *
 * 三个触发点都收敛在生产代码的入口函数上（不是散在事件里）：
 *   · `beginStroke()`        —— 第一笔落下（含右键临时橡皮与手掌橡皮起手）
 *   · `enterPalmEraser()`    —— 手掌判定成立
 *   · `setThrough(true)`     —— 穿透开启（= 切到「选择」，用户要去操作底层窗口）
 *
 * 只收**上方面板**（`panel` 是单一枚举，收掉即 `null`），不动工具本身 ——
 * 用户正在用的工具不该被这次通知改变。
 */
function notifyPanelsCollapse() {
  emit("panels-collapse").catch(() => {});
}

/** 切换穿透：冻结时关掉（才能往画面上写），解冻后恢复。 */
async function setThrough(on) {
  // 🔴 必须**同步**记账，不能只等 emit 的异步回执（A萌菌 11-14 issue #1）。
  //    throughOn 原本只在 listen("click-through") 回调里更新，而本函数先
  //    await invoke(...) 再 await emit(...)，比直接 emit 慢一个 IPC 往返。
  //    insertShot() 里 finishCapture() 不 await 就紧跟着 emit("screenshot-insert")
  //    ⇒ enterBlackboard() 读到的 bbPrevThrough 还是框选期间的 false，
  //      退出黑板就 setThrough(false)，表现＝「明明是穿透模式，退出后却穿不透」。
  //    放在第一个 await 之前，调用方读到的永远是这次调用的目标值。
  throughOn = on;
  try {
    // 12-19：与笔迹选区的临时接管共用同一条串行链，保证「还原 → 进黑板关穿透」
    // 这类连发不会后发先到，把黑板写成穿透态。
    if (!await pushInkSelThrough(on)) throw new Error("set_click_through 失败，详见文件日志");
    await emit("click-through", on);
    // 穿透开启 = 用户要去操作底下的窗口了，工具栏的面板这时只会碍事
    if (on) notifyPanelsCollapse();
  } catch (err) {
    console.error("[ink] 穿透切换失败", err);
  }
}

/** 把抓屏返回的 data URL 画到冻结底图上。 */
function drawBg(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      bgCtx.clearRect(0, 0, viewW, viewH);
      bgCtx.drawImage(img, 0, 0, viewW, viewH);
      resolve();
    };
    img.onerror = reject;
    img.src = url;
  });
}

let frozen = false;
/** 当前穿透态（与 dock 广播的 click-through 同步）。框选截图借它做「用后即还原」。 */
let throughOn = true;
/** 设置里的「自动冻结」开关——true 时，每次「关闭穿透（开始批注）」都自动铺一帧屏幕底图。 */
let autoFreezeOn = false;

// 冻结 / 解冻：抓一帧屏幕焊死在底图上，再关掉穿透让笔迹叠在上面；
// 解冻则隐藏底图并恢复穿透（让路）。冻结状态回传给工具栏，用来切按钮文案。
listen("toggle-freeze", async () => {
  try {
    if (!frozen) {
      const url = await invoke("capture_screen");
      await drawBg(url);
      frozen = true;
      bgCanvas.style.display = "block";
      freezeTag.style.display = "block";
      await setThrough(false);
    } else {
      frozen = false;
      bgCanvas.style.display = "none";
      bgCtx.clearRect(0, 0, bgCanvas.width, bgCanvas.height);
      freezeTag.style.display = "none";
      await setThrough(true);
    }
    emit("freeze-state", frozen).catch(() => {});
  } catch (err) {
    console.error("[ink] 冻结切换失败", err);
  }
});

// 工具栏启动早期可能错过 autoFreeze 的「初始广播」——它主动来要时，把当前真实冻结态回传。
listen("request-freeze-state", () => {
  emit("freeze-state", frozen).catch(() => {});
});

// 自动冻结：抓一帧屏幕当底图（不切换穿透，调用方已先关好穿透）。
// 先占住 frozen，避免穿透切换的瞬间被重复触发；失败再退回未冻结。
async function doAutoFreeze() {
  if (frozen) return;
  frozen = true;
  try {
    const url = await invoke("capture_screen");
    await drawBg(url);
    bgCanvas.style.display = "block";
    freezeTag.style.display = "block";
    emit("freeze-state", true).catch(() => {});
    console.log("[ink] 已按设置自动冻结（关闭穿透触发）");
  } catch (err) {
    frozen = false; // 失败了就退回未冻结，下次还能再试
    console.error("[ink] 自动冻结失败", err);
  }
}

// 启动时不冻结：自动冻结的语义是「关闭穿透时」冻，不是「启动时」冻。
// 这里只把设置读进来、决定调试窗显隐与 autoFreeze 开关，真正的铺底留给穿透切换。
(async () => {
  try {
    const raw = await invoke("get_settings");
    const cfg = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (cfg && !cfg.showDebug) hud.style.display = "none";
    debugOn = !!(cfg && cfg.showDebug);
    autoFreezeOn = !!(cfg && cfg.autoFreeze);
    if (cfg && typeof cfg.bbBgColor === "string") setBbBgColor(cfg.bbBgColor);
    if (cfg && typeof cfg.borderlessBlackboard === "boolean") setBorderlessBlackboard(cfg.borderlessBlackboard, false);
    applyInkTheme(cfg);
    // 启动兜底：dock 的缩放广播可能也在脚本就绪前就发过，先按设置落一次 --ui-scale
    applyInkUiScale((cfg && typeof cfg.toolbarScale === "number" ? cfg.toolbarScale : 100) / 100);
    if (cfg && typeof cfg.dockBottom === "boolean") {
      // 启动兜底：dock 的广播可能在脚本就绪前就发过，先按设置把提示上移状态落好
      applyDockBottomMetrics({ bottom: cfg.dockBottom, height: cfg.dockBottom ? 52 : 0 });
    }
    applyEraserSettings(cfg);
  } catch (err) {
    console.error("[ink] 读取设置失败", err);
  }
})();

// 保存矢量草稿（整条笔画栈序列化为 JSON）
listen("request-save", async () => {
  try {
    // 无限平面下 strokes 是**世界坐标**，pan 快照要一起进草稿。
    // 借第一条笔画挂 __view：Rust 的 load_draft 校验与 validateStrokes 都只查
    // points / width，多余字段被忽略 ⇒ 仍是纯数组、零 Rust 改动；旧草稿没这个
    // 字段就按 pan=0 解释，天然兼容。导出时才挂，运行时 strokes 保持干净。
    const exported = strokes.map((s) => ({ ...s }));
    if (exported.length && (panX || panY || viewScale !== 1)) {
      exported[0] = { ...exported[0], __view: { panX, panY, scale: viewScale } };
    }
    const json = JSON.stringify(exported);
    const path = await invoke("save_draft", { data: json });
    console.log("[ink] 草稿已保存 →", path);
  } catch (err) {
    console.error("[ink] 保存草稿失败", err);
  }
});

// 加载草稿：payload 里带着用户选中的文件名；没带就退化为「最近一份」
//
// 🔴🔴 **加载前必须校验每一条笔画**（2026-11-01 修「加载墨迹功能损坏」）：
//   `paintStroke()` 开头就是 `stroke.points.length` —— 只要有一条笔画的
//   `points` 不是数组（草稿被外部改过 / 旧版本格式 / 手写坏 JSON），
//   整个 `redraw()` 就抛异常，而 `redraw()` 是**所有**墨迹的唯一绘制入口
//   ⇒ 一次加载就把批注层画成空白，**用户手写的所有墨迹一起消失**
//   （数据还在 strokes 里，只是画不出来，而且再也画不了新的——因为
//     每次 redraw 都撞同一个异常）。
//
//   所以：**先全量校验、全通过才替换**。有坏数据就整份拒绝并报错，
//   保留原来的墨迹不动 —— 宁可不加载，也不能把用户的板面搞成白板。
//
//   校验规则（对齐 `beginStroke()` 写出的结构）：
//   { type: "pen"|"eraser", color: string, width: number, points: [{x,y}] }
function validateStrokes(arr) {
  if (!Array.isArray(arr)) return { ok: false, why: "草稿不是数组" };
  for (let i = 0; i < arr.length; i++) {
    const s = arr[i];
    if (!s || typeof s !== "object") return { ok: false, why: `第 ${i + 1} 条不是对象` };
    if (!Array.isArray(s.points)) return { ok: false, why: `第 ${i + 1} 条的 points 不是数组` };
    for (let j = 0; j < s.points.length; j++) {
      const p = s.points[j];
      if (!p || typeof p.x !== "number" || typeof p.y !== "number") {
        return { ok: false, why: `第 ${i + 1} 条的第 ${j + 1} 个点坐标非法` };
      }
    }
    if (typeof s.width !== "number" || !isFinite(s.width) || s.width <= 0) {
      return { ok: false, why: `第 ${i + 1} 条的线宽非法` };
    }
  }
  return { ok: true };
}

listen("request-load", async (event) => {
  try {
    const name = event.payload && event.payload.name ? event.payload.name : null;
    const json = await invoke("load_draft", { name });
    const parsed = JSON.parse(json);
    // 先校验再替换：坏数据整份拒绝，绝不让 redraw() 崩掉整个批注层
    const v = validateStrokes(parsed);
    if (!v.ok) {
      console.error("[ink] 加载草稿失败：数据不合法（已保留原有墨迹）", v.why);
      emit("ink-load-failed", { name: name || "(最近一份)", why: v.why }).catch(() => {});
      return;
    }
    // 有 __view ⇒ 恢复保存时的视口原点，世界坐标原样保留；
    // 旧草稿无 __view ⇒ pan 归零，按旧版屏幕坐标系解释（兼容 11-21 之前的草稿）。
    const view = parsed.length && parsed[0] && parsed[0].__view ? parsed[0].__view : null;
    setView(
      view && typeof view.panX === "number" ? view.panX : 0,
      view && typeof view.panY === "number" ? view.panY : 0,
      view && typeof view.scale === "number" ? view.scale : 1
    );
    clearInkSelection(); // 整批替换 strokes，旧选区引用全部作废
    strokes = parsed;
    redoStack = [];
    activeStrokes.clear();
    palmEraserWidth = 0;
    redraw();
    // 🔴 加载成功 ⇒ **墨迹必须可见**（2026-11-01 修「加载墨迹功能损坏」）。
    //   画布的显隐由 dock 广播的 `ink-visible` 控制（canvas.style.opacity），
    //   而那个广播只在「悬浮球展开/收起」时发。于是存在这条路径：
    //     dock 处于收起态 → opacity=0 → 用户点「更多→加载」→ 墨迹画上了，
    //     但**画布还是透明的** ⇒ 用户看到的是「加载了但什么都没变」，
    //     也就是"功能损坏"。
    //   加载是**用户主动要来看内容**的动作，所以这里直接把画布点亮。
    canvas.style.opacity = "1";
    console.log("[ink] 已加载草稿", name || "(最近一份)", "笔画数", strokes.length);
    emit("ink-load-done", { name: name || "(最近一份)", strokes: strokes.length }).catch(() => {});
  } catch (err) {
    console.error("[ink] 加载草稿失败", err);
    emit("ink-load-failed", { name: "(未知)", why: String(err) }).catch(() => {});
  }
});

// 截图：dock「更多 → 截图」的入口。
// 原来这里是「抓屏为底 + 叠加批注层 + 合成落盘」的整屏截图，
// 现在改成先进框选覆盖层（见下方 beginCapture("shot")），落盘时机挪到「保存」按钮——
// 那段抓屏合成代码一字未改，只是搬到了 saveShotAndClose()。

// ── 框选截图覆盖层（dock「更多 → 截图」与 AI 面板「截图」共用）──────────
// 两种模式：
//   · "ai"  ：AI 面板点「截图」→ 松手即裁剪回传（原逻辑，不做二次调整）
//   · "shot"：dock「更多 → 截图」→ 松手后**保留选区**，可整块拖动 / 四角四边拉伸，
//             再由选区外侧中部的「保存 / 取消 / 插入」三个按钮决定后续动作。
// 公共流程：进入时先关穿透（ink 才收得到指针）并抓一帧干净原图（此刻遮罩还没显示），
//          退出时还原穿透态。
const captureOverlay = document.getElementById("captureOverlay");
const capRect = document.getElementById("capRect");
const capTag = document.getElementById("capTag");
const capCancelLink = document.getElementById("capCancelLink");
const capTools = document.getElementById("capTools");
const capBtnSave = document.getElementById("capBtnSave");
const capBtnCancel = document.getElementById("capBtnCancel");
const capBtnInsert = document.getElementById("capBtnInsert");

const CAP_MIN = 8;    // 选区最小边长（CSS px）—— 与旧逻辑一致
const CAP_GRAB = 14;  // 边 / 角的抓取带宽（CSS px）

let captureMode = null;     // null | "ai" | "shot"
let capShotUrl = null;      // 进入框选时抓的整屏原图（遮罩未显示，画面干净）
let capPrevThrough = true;  // 框选前的穿透态，结束后还原
let capSel = null;          // 已确定的选区（视口 CSS px）：{ x, y, w, h }
let capDrag = null;         // 正在进行的拖拽会话
/** 黑板框选期间是否临时隐藏了 dock 工具栏窗口（finishCapture 必须对称恢复）。 */
let capDockHidden = false;

/** 命中区 → 鼠标光标。 */
const CAP_CURSOR = {
  nw: "nwse-resize", se: "nwse-resize",
  ne: "nesw-resize", sw: "nesw-resize",
  n: "ns-resize", s: "ns-resize",
  e: "ew-resize", w: "ew-resize",
  move: "move",
  new: "crosshair",
};

/** 把矩形夹进视口，保证不越界。 */
function clampCapRect(r) {
  const W = window.innerWidth;
  const H = window.innerHeight;
  const x0 = Math.max(0, Math.min(Math.min(r.x, r.x + r.w), W));
  const x1 = Math.max(0, Math.min(Math.max(r.x, r.x + r.w), W));
  const y0 = Math.max(0, Math.min(Math.min(r.y, r.y + r.h), H));
  const y1 = Math.max(0, Math.min(Math.max(r.y, r.y + r.h), H));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

function capRectOf(a, b) {
  return clampCapRect({
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    w: Math.abs(a.x - b.x),
    h: Math.abs(a.y - b.y),
  });
}

/** 整块平移，尺寸不变、不越出屏幕。 */
function moveCapRect(base, dx, dy) {
  return {
    x: Math.max(0, Math.min(base.x + dx, window.innerWidth - base.w)),
    y: Math.max(0, Math.min(base.y + dy, window.innerHeight - base.h)),
    w: base.w,
    h: base.h,
  };
}

/**
 * 按手柄拉伸：被拖的那条边跟着指针走，**对边钉住**；收到最小边长就停住。
 * 不做「翻面」（拖过头把矩形拉反）——那会让手柄含义瞬间颠倒，手感更差。
 */
function resizeCapRect(base, handle, dx, dy) {
  const W = window.innerWidth;
  const H = window.innerHeight;
  let x0 = base.x;
  let y0 = base.y;
  let x1 = base.x + base.w;
  let y1 = base.y + base.h;
  if (handle.includes("w")) x0 = Math.max(0, Math.min(base.x + dx, W));
  if (handle.includes("e")) x1 = Math.max(0, Math.min(base.x + base.w + dx, W));
  if (handle.includes("n")) y0 = Math.max(0, Math.min(base.y + dy, H));
  if (handle.includes("s")) y1 = Math.max(0, Math.min(base.y + base.h + dy, H));
  if (handle.includes("w")) x0 = Math.min(x0, x1 - CAP_MIN);
  if (handle.includes("e")) x1 = Math.max(x1, x0 + CAP_MIN);
  if (handle.includes("n")) y0 = Math.min(y0, y1 - CAP_MIN);
  if (handle.includes("s")) y1 = Math.max(y1, y0 + CAP_MIN);
  return clampCapRect({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
}

/** 命中判定 → "new"（选区外，重新框选）/ 八个手柄名 / "move"（选区内，整块拖动）。 */
function capHit(x, y) {
  if (!capSel || capSel.w < 1 || capSel.h < 1) return "new";
  const { x: sx, y: sy, w, h } = capSel;
  if (x < sx - CAP_GRAB || x > sx + w + CAP_GRAB || y < sy - CAP_GRAB || y > sy + h + CAP_GRAB) {
    return "new";
  }
  const vert = Math.abs(x - sx) <= CAP_GRAB ? "w" : Math.abs(x - (sx + w)) <= CAP_GRAB ? "e" : "";
  const horz = Math.abs(y - sy) <= CAP_GRAB ? "n" : Math.abs(y - (sy + h)) <= CAP_GRAB ? "s" : "";
  return vert + horz || "move";
}

function showCapRect(r) {
  capRect.style.display = "block";
  capRect.style.left = r.x + "px";
  capRect.style.top = r.y + "px";
  capRect.style.width = r.w + "px";
  capRect.style.height = r.h + "px";
}

/** 把「保存 / 取消 / 插入」摆在选区**外侧**中部；下方放不下就翻到上方。 */
function positionCapTools(s) {
  capTools.style.display = "flex"; // 先显示才量得到尺寸
  const tw = capTools.offsetWidth || 200;
  const th = capTools.offsetHeight || 40;
  const W = window.innerWidth;
  const H = window.innerHeight;
  const left = Math.max(8, Math.min(s.x + s.w / 2 - tw / 2, W - tw - 8));
  let top = s.y + s.h + 10;
  if (top + th > H - 8) top = s.y - 10 - th; // 下方塞不下 → 翻到上方
  if (top < 8) top = Math.max(8, Math.min(s.y + s.h + 10, H - th - 8)); // 上下都挤 → 贴底
  capTools.style.left = left + "px";
  capTools.style.top = top + "px";
}

/** 重绘与选区有关的一切：框、手柄、提示条、浮条。 */
function renderCapSel() {
  const s = capSel;
  const live = !!s && s.w > 0 && s.h > 0;
  const ready = !!s && s.w >= CAP_MIN && s.h >= CAP_MIN;
  if (live) showCapRect(s);
  else capRect.style.display = "none";
  // 手柄只在**截图模式**下展示（AI 模式松手即结束，不给二次调整）
  capRect.classList.toggle("adjustable", captureMode === "shot" && ready);
  capTag.style.display = live ? "none" : "";
  // 拖拽过程中不显示浮条，免得跟着选区乱跳
  if (captureMode === "shot" && ready && !capDrag) positionCapTools(s);
  else capTools.style.display = "none";
}

/** 按「原图物理像素 / 视口 CSS 像素」比例裁剪选区，返回 data URL。 */
function cropCapture(url, r) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const kx = img.naturalWidth / window.innerWidth;
      const ky = img.naturalHeight / window.innerHeight;
      const cx = Math.max(0, Math.round(r.x * kx));
      const cy = Math.max(0, Math.round(r.y * ky));
      const cw = Math.max(1, Math.round(r.w * kx));
      const ch = Math.max(1, Math.round(r.h * ky));
      const tmp = document.createElement("canvas");
      tmp.width = cw;
      tmp.height = ch;
      tmp.getContext("2d").drawImage(img, cx, cy, cw, ch, 0, 0, cw, ch);
      resolve(tmp.toDataURL("image/png"));
    };
    img.onerror = reject;
    img.src = url;
  });
}

/** 收起覆盖层并清空状态（**不动穿透态**，由 finishCapture 负责还原）。 */
function hideCaptureOverlay() {
  captureOverlay.classList.remove("on");
  captureOverlay.style.cursor = "crosshair";
  capRect.style.display = "none";
  capRect.classList.remove("adjustable");
  capTools.style.display = "none";
  capTag.style.display = "";
  captureMode = null;
  capSel = null;
  capDrag = null;
  capShotUrl = null;
}

/** 退出框选并还原穿透态（async：调用方必须 await，见 setThrough 的同步记账说明）。 */
async function finishCapture() {
  hideCaptureOverlay();
  // 黑板「透视」是 beginCapture 开的，取消 / 插入 / 保存 / Esc 都从这里对称关掉
  setBbPeek(false);
  await setThrough(capPrevThrough);
  // 黑板底栏属于 ink 窗口：抓帧前被临时藏起来了，框选结束必须还原
  // （否则插完图整条底栏都不见了）。
  if (blackboard) setBbBarVisible(true);
  // 黑板框选时临时隐藏的 dock 工具栏窗口：任何退出路径都必须恢复
  if (capDockHidden) {
    capDockHidden = false;
    await invoke("set_dock_capture_hidden", { hidden: false }).catch((err) =>
      invoke("js_log", { msg: `[ink] 恢复 dock 工具栏失败：${err}` }).catch(() => {})
    );
  }
}

/** 「取消」按钮 / Esc / pointercancel 共用：退出且不做任何事。 */
async function cancelCapture() {
  if (!captureMode) return;
  const mode = captureMode;
  await finishCapture();
  // 只有 AI 模式在等回执；截图模式的取消不需要通知任何人
  if (mode === "ai") emit("ai-capture-result", { cancel: true }).catch(() => {});
}

/** 进入框选：先关穿透（ink 才收得到指针），再抓一帧原图（此刻遮罩还没显示，画面干净）。 */
async function beginCapture(mode) {
  if (captureMode) return;
  captureMode = mode;
  capPrevThrough = throughOn;
  capSel = null;
  capDrag = null;
  // 🔴 黑板底栏在 ink 窗口里，而 capture_screen 默认只把 dock 排除出采集。
  //    不藏的话这一排按钮会被焊进选区底图，点「插入」就变成"图里长着按钮"；
  //    截图期间遮罩 z=10 盖满整屏，本来也不该让底栏还能被点到。
  //    还原统一交给 finishCapture()（取消 / 插入 / 保存 / Esc 都会走它）。
  if (blackboard) setBbBarVisible(false);
  // 🔴 黑板态【添加新截图】：要抓的是**电脑屏幕**，不是黑板自己（11-14 issue #3）。
  //    两层一起做：① 视觉上 peek —— 黑板底色 / 贴图 / 笔迹临时让位，露出底下
  //    的 PPT / 桌面，用户框选时「看到什么就抓到什么」；② 像素上 excludeInk ——
  //    Rust 用 WDA_EXCLUDEFROMCAPTURE 把整个 ink 窗口从捕获面剔除，连框选覆盖层
  //    和底栏都不可能入镜。ink 窗口本身不隐藏，覆盖层还要收指针事件。
  const peek = blackboard && mode === "shot";
  if (peek) {
    setBbPeek(true);
    // 🔴 黑板态【添加新截图】必须把 dock 工具栏窗口也一起临时藏起来：
    //    否则它贴在屏幕底部还亮着，用户会误以为已经退出黑板模式。
    //    只藏 ink 自己的底栏不够——工具栏是另一个窗口。
    try {
      await invoke("set_dock_capture_hidden", { hidden: true });
      capDockHidden = true;
    } catch (err) {
      invoke("js_log", { msg: `[ink] 隐藏 dock 工具栏失败：${err}` }).catch(() => {});
    }
  }
  try {
    await setThrough(false);
    capShotUrl = await invoke("capture_screen", { excludeInk: peek });
  } catch (err) {
    console.error("[ink] 框选准备失败", err);
    await finishCapture();
    if (mode === "ai") emit("ai-capture-result", { cancel: true }).catch(() => {});
    return;
  }
  renderCapSel();
  captureOverlay.classList.add("on");
}

listen("ai-capture-request", () => beginCapture("ai"));
// dock「更多 → 截图」：不再直接整屏落盘，改成先框选再选「保存 / 取消 / 插入」
listen("request-screenshot", () => beginCapture("shot"));

/**
 * 「保存」＝原有截图落盘逻辑：抓整屏 → 与批注层合成 → `save_screenshot`。
 * 与 dock 之前点「截图」立刻执行的那段完全一致，只是改成点按钮才触发。
 *
 * ⚠️ 抓屏前必须先把遮罩 / 选区 / 浮条藏起来：`#captureOverlay` 属于**批注层窗口**，
 *    普通态 `capture_screen` 只把**工具栏**排除出采集、不排除批注层——不藏的话那条
 *    绿色选框、八个手柄和三个按钮会被一起拍进图里。
 *    黑板态走 `excludeInk: true`，整个 ink 窗口都被 WDA 排除，抓到的是纯电脑屏幕，
 *    因此**不能再叠批注层 canvas**（否则黑板笔迹会错位焊到底层 PPT / 桌面上）。
 */
async function saveShotAndClose() {
  if (captureMode !== "shot") return;
  captureOverlay.classList.remove("on");
  capRect.style.display = "none";
  capTools.style.display = "none";
  capTag.style.display = "none";
  // 等合成器把「隐藏」生效；capture_screen 内部还会再等 40ms，这里 60ms 已足够
  await new Promise((r) => setTimeout(r, 60));
  try {
    const url = await invoke("capture_screen", { excludeInk: blackboard });
    const dataUrl = blackboard ? url : await compositeScreenshot(url);
    const data = dataUrl.split(",")[1];
    const path = await invoke("save_screenshot", { data });
    console.log("[ink] 截图已保存 →", path);
  } catch (err) {
    console.error("[ink] 截图保存失败", err);
  }
  await finishCapture();
}

/**
 * 「插入」＝把选区画面裁出来、送去**黑板**（黑板的入口就是这里）。
 * 黑板侧监听 `screenshot-insert`：没开黑板就先开，再把图贴上，随后可任意拖拽。
 */
async function insertShot() {
  if (captureMode !== "shot" || !capSel) return;
  const sel = { ...capSel };
  const url = capShotUrl;
  let dataUrl = null;
  try {
    dataUrl = await cropCapture(url, sel);
  } catch (err) {
    console.error("[ink] 插入裁剪失败", err);
  }
  // 🔴 顺序要紧：先**await** 退出框选（内部还原穿透态并同步记账 throughOn），
  //    再把图片发给黑板。反过来 / 不 await 的话，enterBlackboard() 读到的
  //    bbPrevThrough 是框选期间的旧值，退出黑板就恢复错穿透态（issue #1）。
  await finishCapture();
  if (!dataUrl) return;
  emit("screenshot-insert", { dataUrl }).catch(() => {});
  invoke("js_log", {
    msg: `[ink] 插入：已发出 screenshot-insert（${dataUrl.length} 字节）→ 黑板模式`,
  }).catch(() => {});
}

capBtnSave.addEventListener("click", () => saveShotAndClose());
capBtnCancel.addEventListener("click", () => cancelCapture());
capBtnInsert.addEventListener("click", () => insertShot());
// 提示条里的「取消」是 WinUI 下划线链接，点它等同取消框选（Esc 仍可用）
if (capCancelLink) capCancelLink.addEventListener("click", (e) => {
  e.stopPropagation();
  cancelCapture();
});

captureOverlay.addEventListener("pointerdown", (e) => {
  if (!captureMode) return;
  if (capTools.contains(e.target)) return; // 浮条上的按钮自己接管
  if (capTag.contains(e.target)) return;   // 「取消」下划线链接自己接管，别起新框
  const x = e.clientX;
  const y = e.clientY;
  const hit = capHit(x, y);
  capDrag = {
    kind: hit === "move" ? "move" : hit === "new" ? "new" : "resize",
    handle: hit,
    sx: x,
    sy: y,
    // 同时用作「拉伸/平移」的基准 和 「没拖出面积时」的回滚值
    base: capSel ? { ...capSel } : null,
  };
  captureOverlay.setPointerCapture?.(e.pointerId);
  if (capDrag.kind === "new") {
    capSel = { x, y, w: 0, h: 0 };
    renderCapSel();
  }
});

captureOverlay.addEventListener("pointermove", (e) => {
  if (!captureMode) return;
  const x = e.clientX;
  const y = e.clientY;
  if (!capDrag) {
    // 悬停：按命中区给出方向光标，让人知道这里能拖
    captureOverlay.style.cursor = CAP_CURSOR[capHit(x, y)] || "crosshair";
    return;
  }
  const dx = x - capDrag.sx;
  const dy = y - capDrag.sy;
  if (capDrag.kind === "new") {
    capSel = capRectOf({ x: capDrag.sx, y: capDrag.sy }, { x, y });
  } else if (capDrag.kind === "move") {
    capSel = capDrag.base ? moveCapRect(capDrag.base, dx, dy) : capSel;
  } else if (capDrag.base) {
    capSel = resizeCapRect(capDrag.base, capDrag.handle, dx, dy);
  }
  renderCapSel();
});

captureOverlay.addEventListener("pointerup", async (e) => {
  if (!captureMode || !capDrag) return;
  const drag = capDrag;
  capDrag = null;
  captureOverlay.releasePointerCapture?.(e.pointerId);

  // ── AI 模式：松手即裁剪回传（原逻辑，不给二次调整）──
  if (captureMode === "ai") {
    const r = capSel;
    const url = capShotUrl;
    finishCapture();
    if (!r || r.w < CAP_MIN || r.h < CAP_MIN) {
      // 没拖出面积：当作取消
      emit("ai-capture-result", { cancel: true }).catch(() => {});
      return;
    }
    try {
      emit("ai-capture-result", { dataUrl: await cropCapture(url, r) }).catch(() => {});
    } catch (err) {
      console.error("[ink] 裁剪选区失败", err);
      emit("ai-capture-result", { cancel: true }).catch(() => {});
    }
    return;
  }

  // ── 截图模式：选区没成型就回滚（太小的新框→恢复原选区；拉过头的拉伸→回滚）──
  if (!capSel || capSel.w < CAP_MIN || capSel.h < CAP_MIN) {
    capSel = drag.base;
  }
  captureOverlay.style.cursor = CAP_CURSOR[capHit(e.clientX, e.clientY)] || "crosshair";
  renderCapSel();
});

captureOverlay.addEventListener("pointercancel", () => {
  if (!captureMode) return;
  if (captureMode === "shot" && capDrag) {
    // 截图模式下被打断：只回滚这一下拖拽，别把整个框选也取消掉
    capSel = capDrag.base;
    capDrag = null;
    renderCapSel();
    return;
  }
  cancelCapture();
});

window.addEventListener("keydown", (e) => {
  // 笔迹选区会话优先于其它 Esc 语义：清掉选区并还原穿透（若键盘焦点在 ink 窗口）。
  // 普通层是 no-activate 窗口，Esc 未必收得到 ⇒ 主退出路径仍是「点选框外 / 切工具」。
  if (e.key === "Escape" && (inkSelCapturing || inkSelArmed || inkSelBox)) {
    clearInkSelection();
    return;
  }
  if (bbPagePick && bbPagePick.classList.contains("on")) {
    if (e.key === "Escape") closeBbPagePicker();
    return;
  }
  if (captureMode && e.key === "Escape") cancelCapture();
  else if (e.key === "Escape") closeBbMoreMenu();
  if (e.key === "Escape" && !captureMode) closeBbPanel();
});

/** 把抓到的屏幕底图与批注层合成成一张 PNG 的 data URL。 */
function compositeScreenshot(bgUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const tmp = document.createElement("canvas");
      tmp.width = canvas.width;
      tmp.height = canvas.height;
      const tctx = tmp.getContext("2d");
      // 底图按批注层实际像素分辨率铺满，避免拉伸错位
      tctx.drawImage(img, 0, 0, tmp.width, tmp.height);
      // 批注层（笔画）原样叠上去
      tctx.drawImage(canvas, 0, 0);
      resolve(tmp.toDataURL("image/png"));
    };
    img.onerror = reject;
    img.src = bgUrl;
  });
}

// 批注层自己也不弹右键菜单
window.addEventListener("contextmenu", (e) => e.preventDefault());

// ── 黑板模式（由框选截图的「插入」进入）──────────────────────────
//
// 语义（2026-10-07 定）：
//   · 一块简易黑板（灰绿色底），批注笔迹直接写在上面；
//   · 从框选截图「插入」来的图片贴在黑板上，可任意拖拽移动；
//   · 黑板期间工具栏走**底部模式**（参考 PPT 放映），左下角「退出」、右下角「保存批注」；
//   · 「保存批注」= 把「黑板底色 + 所有图片 + 笔迹」合成一张 PNG 落盘。
//
// 为什么保存**不抓屏**：抓屏是把屏幕上真实像素拍下来，那就必须先藏起左下/右下
// 两个按钮、还得赌合成器时序（框选截图的 saveShotAndClose 就为此写了 60ms 等待）。
// 而黑板内容在本层是**完全可知**的（纯色底 + 若干 img + 一条画布），直接合成即可：
// 零时序依赖、按钮天然不入镜、DPI 也天然对齐。
const bbBg = document.getElementById("bbBg");
const bbLayer = document.getElementById("bbLayer");
const bbHandles = document.getElementById("bbHandles");
const bbToolbar = document.getElementById("bbToolbar");
const bbExit = document.getElementById("bbExit");
const bbSave = document.getElementById("bbSave");
// 12-18 底栏折叠：左下角贴边「更多」入口 + 向上 flyout 菜单
const bbMoreWrap = document.getElementById("bbMoreWrap");
const bbMoreBtn = document.getElementById("bbMoreBtn");
const bbMoreMenu = document.getElementById("bbMoreMenu");
const bbExitTip = document.getElementById("bbExitTip");
const bbExitConfirm = document.getElementById("bbExitConfirm");
const bbAddShot = document.getElementById("bbAddShot");
// 12-18 黑板分页控件（右下角贴边 [<][n/N][> 或 +]）
const bbPagerWrap = document.getElementById("bbPagerWrap");
const bbPagePrev = document.getElementById("bbPagePrev");
const bbPageNum = document.getElementById("bbPageNum");
const bbPageNext = document.getElementById("bbPageNext");

/** 黑板底栏（左下角「更多」+ 右下角分页控件）显隐；收起时顺手关掉 flyout 与设置抽屉。 */
function setBbBarVisible(on) {
  bbMoreWrap.classList.toggle("on", on);
  bbPagerWrap.classList.toggle("on", on);
  if (!on) {
    closeBbMoreMenu();
    closeBbPanel();
  } else {
    renderBbPager();
  }
}

/* ── 黑板设置卡片抽屉（11-15）──────────────────────────────────
   口径（PLAN 的 >>> 修正）：黑板专属设置收进「黑板设置」下的抽屉，
   不再跳独立设置窗口；展台模式只在底栏多一个「作为截图插入」。
   🔴 本轮**只做 UI + 状态**：不改画布坐标、不屏蔽点数判橡皮（作用域仅限
      黑板/展台模式，属 M2）、不接摄像头（com 后端另开一轮）。 */

/** 关抽屉：与 ^ 菜单互斥；点外部 / Esc / 落笔 / 收底栏都走这里。 */
function closeBbPanel() {
  bbPanel.classList.remove("on");
  bbPanel.setAttribute("aria-hidden", "true");
  bbSettings.setAttribute("aria-expanded", "false");
}
function toggleBbPanel() {
  const on = !bbPanel.classList.contains("on");
  if (on) closeBbMoreMenu();       // 与「更多」flyout 互斥，两个都开只会互压
  bbPanel.classList.toggle("on", on);
  bbPanel.setAttribute("aria-hidden", String(!on));
  bbSettings.setAttribute("aria-expanded", String(on));
}

/** 模式切换：只改 body 属性（CSS 决定【作为截图插入】显隐）+ 广播给将来用。 */
function setBbMode(mode) {
  bbMode = mode === "stage" ? "stage" : "board";
  document.body.dataset.bbMode = bbMode;
  bbPanel.querySelectorAll("#bbModeTabs button[data-mode]").forEach((b) => {
    const on = b.dataset.mode === bbMode;
    b.classList.toggle("on", on);
    b.setAttribute("aria-selected", String(on));
  });
  emit("blackboard-mode", bbMode).catch(() => {});
}

/** 背景色：屏幕上的 #bbBg 与 compositeBlackboard 都读 bbBgColor，绝不出现两份。 */
function setBbBgColor(color) {
  const c = /^#[0-9a-fA-F]{6}$/.test(color) ? color : BB_BG_DEFAULT;
  bbBgColor = c;
  const el = document.getElementById("bbBg");
  if (el) el.style.background = c;
  bbPanel.querySelectorAll(".bbSwatch").forEach((b) => {
    b.classList.toggle("on", b.dataset.bg.toLowerCase() === c.toLowerCase());
  });
}

/**
 * 多指手势开关（旧称「无边黑板」，11-21 M3 第一刀）：**真的改变画布行为**。
 * on  = 操作黑板：允许 pan/缩放变化（画面不动，用户拖一下才走）；
 * off = 多人书写：bakePan() 把内容烘回屏幕系、pan 归零，每指各自落笔。
 * 只在黑板态生效；普通透明批注层 pan 恒 0。
 */
function setBorderlessBlackboard(on, persist = true) {
  const next = !!on;
  if (borderlessBlackboard && !next) {
    // 多页（12-18）：关无边要把**每一页**都烘回屏幕系，不能只烘当前页
    if (blackboard) bakeAllBlackboardPages();
    else bakePan();
    panGesture = null;
  }
  borderlessBlackboard = next;
  document.body.dataset.borderless = next ? "on" : "off";
  // 12-31：开关从黑板设置外移到「更多」菜单（TorF 胶囊，保留原持久化键）。
  if (bbGestureSwitch) {
    bbGestureSwitch.classList.toggle("on", next);
    bbGestureSwitch.setAttribute("aria-checked", String(next));
  }
  if (bbGestureState) bbGestureState.textContent = next ? "操作黑板" : "多人书写";
  if (persist) persistBbPatch({ borderlessBlackboard });
}

/** 设置落盘走 save_settings 的「补丁」语义：只发改过的键，不覆写别人存的项。 */
async function persistBbPatch(patch) {
  try {
    await invoke("save_settings", { json: JSON.stringify(patch) });
    await emit("settings-changed", patch);
  } catch (err) {
    console.error("[ink] 黑板设置保存失败", err);
    invoke("js_log", { msg: `[ink] 黑板设置保存失败：${err}` }).catch(() => {});
  }
}

/**
 * 展台控制预留接缝：com 后端落地后，这里把 stageState 一次性下发
 * （POST /control），并改成从 /devices 填下拉。本轮只记状态、不发设备命令。
 */
function syncStageControls() {
  // 后端未接入 ⇒ 不下发任何设备命令，避免「点了没反应却以为生效」。
}

/**
 * 「作为截图插入」唯一接缝：抓展台当前帧 → dataUrl。
 * com 摄像头后端（ATS_HOME/runtime/com.json + HTTP）落地后改成 await /frame，
 * 调用方一行都不用改；本轮返回 null ⇒ toast 提示，绝不造假帧。
 */
async function grabStageFrame() {
  return null;
}

/**
 * 黑板「透视」：框选电脑屏幕期间，把黑板自己的视觉层临时藏起来。
 *
 * 只藏 DOM，**不隐藏 ink 窗口** —— 框选覆盖层 `#captureOverlay` 还要收指针事件。
 * 笔迹 canvas 用的是 visibility:hidden（不是 display:none），位图数据还在，
 * 恢复后所见即原样；配合 Rust 侧 `excludeInk` 的 WDA 排除，做到「看到 = 抓到」。
 * 由 beginCapture 开、finishCapture 关，取消 / 插入 / 保存 / Esc 全走同一条还原链。
 */
function setBbPeek(on) {
  document.body.classList.toggle("bbPeek", on);
}

/** 黑板「退出」确认卡片（12-18 修正）：有内容时在更多菜单点「退出」，
 *  **菜单先收起**，原菜单位置弹出独立圆角矩形（提示文案 + 圆角矩形退出按钮）。
 *  点按钮才真退出；点任意空白只关闭卡片并吞掉这次点击。 */
function closeBbExitTip() {
  if (bbExitTip) bbExitTip.classList.remove("on");
}
function showBbExitTip() {
  if (bbExitTip) bbExitTip.classList.add("on");
}
/** 黑板任一页是否有内容（笔迹或贴图）——决定退出时要不要先提醒会丢笔迹。 */
function blackboardHasChanges() {
  if (strokes.length || bbImages.length) return true;
  return bbPages.some(
    (p) => (p.strokes && p.strokes.length > 0) || (p.bbImages && p.bbImages.length > 0)
  );
}

/** 12-18 折叠后的「更多」flyout 菜单（含原来的 保存/添加截图/退出/黑板设置）。
 *  与设置抽屉互斥（同为 z=9），与 ^ 菜单的旧逻辑合流到这里。 */
/** 保存子菜单：贴到「更多」菜单右侧展开；右侧放不下翻到左侧，上下夹在视口内。
 *  坐标相对 #bbMoreWrap（子菜单与主菜单同挂在它下面，避免被主菜单 overflow 裁剪）。 */
function positionBbSaveSub() {
  if (!bbMoreWrap || !bbMoreMenu || !bbSave || !bbSaveSub) return;
  const wrap = bbMoreWrap.getBoundingClientRect();
  const menu = bbMoreMenu.getBoundingClientRect();
  const item = bbSave.getBoundingClientRect();
  const w = bbSaveSub.offsetWidth || 170;
  const h = bbSaveSub.offsetHeight || 0;
  const gap = 6;
  let x = menu.right + gap;
  if (x + w > window.innerWidth - 4) x = menu.left - gap - w;
  x = Math.max(4, Math.min(x, window.innerWidth - 4 - w));
  let y = item.top;
  if (y + h > window.innerHeight - 4) y = window.innerHeight - 4 - h;
  y = Math.max(4, y);
  bbSaveSub.style.left = `${Math.round(x - wrap.left)}px`;
  bbSaveSub.style.top = `${Math.round(y - wrap.top)}px`;
}
/** 展开 / 收起保存子菜单（侧边浮层：仅保存笔迹 / 保存截图 / 保存为黑板文件）。 */
function setBbSaveSub(on) {
  if (bbSaveSub) {
    bbSaveSub.classList.toggle("on", !!on);
    if (on) positionBbSaveSub();
  }
  const saveBtn = document.getElementById("bbSave");
  if (saveBtn) saveBtn.setAttribute("aria-expanded", String(!!on));
}
function closeBbMoreMenu() {
  bbMoreMenu.classList.remove("on");
  bbMoreBtn.setAttribute("aria-expanded", "false");
  setBbSaveSub(false);
  closeBbExitTip();
}
function toggleBbMoreMenu() {
  const on = !bbMoreMenu.classList.contains("on");
  closeBbExitTip(); // 菜单与退出确认卡片同位置（更多按钮上方），互斥显示
  if (on) closeBbPanel();          // 与设置抽屉互斥（同为 z=9）
  if (!on) setBbSaveSub(false);
  bbMoreMenu.classList.toggle("on", on);
  bbMoreBtn.setAttribute("aria-expanded", String(on));
}

/** 黑板底色唯一来源是文件开头声明的 `bbBgColor`（11-15 起可在抽屉里改）。
 *  屏幕上的 #bbBg 与 compositeBlackboard() 都读它，别在这里再写死一份。 */
/** 新贴图初始尺寸上限（占屏幕比例）——太大一张图会把整块黑板糊满。 */
const BB_INIT_MAX = 0.6;
/** 贴图最小尺寸（CSS px）：缩到 0 就再也点不到、拿不回来了，必须留护栏。 */
const BB_MIN_W = 40;
const BB_MIN_H = 30;
/** 手柄抓取带宽（CSS px）。命中判定走坐标数学，手柄 DOM 自己 pointer-events:none。 */
const BB_GRAB = 12;

let blackboard = false;
/** 黑板上的图片列表，**顺序即层序**（后者在上），与 DOM 子节点顺序同步维护。 */
let bbImages = [];
/** 连续插入时的阶梯偏移序号，避免多张图叠死在同一点。 */
let bbSeq = 0;
/** 正在进行的图片拖拽会话（同一时刻只允许一个）。 */
let bbDrag = null;
/** 正在进行的缩放会话（与 bbDrag 互斥）。 */
let bbResize = null;
/** 当前**选中**的贴图（只有「选择」形态下点中图片才进入选中态，显示 8 向手柄）。 */
let bbSelected = null;
/** 进入黑板前的穿透态，退出时还原。 */
let bbPrevThrough = true;
/** --snapshot 启动：退出黑板时程序一并退出（一次性截图批注模式）。 */
let snapshotLaunch = false;

// ── 黑板分页（12-18，A萌菌「翻页 = 黑板多页」）──────────────────
// 每页独立保存：笔迹 / 撤销重做 / 清屏栈 / 贴图 / 视口（pan+scale）。
// 当前页的运行时状态仍在原来的全局变量里（strokes / bbImages / panX ...）；
// 切页时 saveCurrentBbPage() 回写当前页，再换入目标页的数组与视口 ⇒
// 所有旧代码（落笔、撤销、贴图、保存）天然只作用于当前页，不用逐处改。
let bbPages = [newBbPage()];
let bbPageIndex = 0;

/** 一张空白黑板页：所有容器都是独立的，视口从原点 1:1 开始。 */
function newBbPage() {
  return {
    strokes: [],
    redoStack: [],
    clearStack: [],
    bbImages: [],
    bbSeq: 0,
    view: { panX: 0, panY: 0, scale: 1 },
  };
}

/** 把当前页的全局运行时状态回写进 bbPages[bbPageIndex]（切页 / 关无边烘焙前调用）。 */
function saveCurrentBbPage() {
  if (!blackboard) return;
  const page = bbPages[bbPageIndex];
  if (!page) return;
  page.strokes = strokes;
  page.redoStack = redoStack;
  page.clearStack = clearStack;
  page.bbImages = bbImages;
  page.bbSeq = bbSeq;
  page.view = { panX, panY, scale: viewScale };
}

/** 把全局黑板状态重置为「只有第 1 张空页」。进入 / 退出黑板都走这里。 */
function resetBlackboardPages() {
  bbPages = [newBbPage()];
  bbPageIndex = 0;
  strokes = bbPages[0].strokes;
  redoStack = bbPages[0].redoStack;
  clearStack = bbPages[0].clearStack;
  bbImages = bbPages[0].bbImages;
  bbSeq = 0;
  renderBbPager();
}

/** 同步右下角分页控件：页码 n/N、上一页禁用、末页右按钮变「+」。 */
function renderBbPager() {
  if (!bbPagerWrap || !bbPageNum || !bbPagePrev || !bbPageNext) return;
  const total = bbPages.length;
  bbPageNum.textContent = pageLabel(bbPageIndex, total);
  bbPagePrev.disabled = bbPageIndex <= 0;
  const add = nextButtonAction(bbPageIndex, total) === "add";
  bbPageNext.classList.toggle("is-add", add);
  bbPageNext.title = add ? "新建页面" : "下一页";
  bbPageNext.setAttribute("aria-label", add ? "新建页面" : "下一页");
}

/** 切页前取消所有进行中的交互（书写半截笔画、手势、拖图、缩放、选中）。 */
function cancelBbPageInteractions() {
  panGesture = null;
  eraserGesture = null;
  activeStrokes.clear();
  palmEraserWidth = 0;
  hideEraserCursor();
  abortBbSessions();
  selectBbImage(null);
  clearInkSelection(); // 笔迹选区属于旧页，翻页/退出时作废
  resetBbConfirm();
}

/**
 * 切到第 index 页（0 基）：保存当前页 → 卸下当前页图片 DOM → 换入目标页状态 →
 * 挂回目标页图片（保持原层序）→ 恢复目标页视口（setView 内会 redraw）。
 */
function gotoBbPage(index) {
  if (!blackboard) return;
  const next = clampPageIndex(index, bbPages.length);
  if (next === bbPageIndex) return;
  closeBbMoreMenu();
  closeBbPanel();
  cancelBbPageInteractions();
  saveCurrentBbPage();
  // 只摘 DOM 节点：item / 图片对象仍在各自页的 bbImages 里，切回来重新 append。
  for (const it of bbImages) {
    if (it.el && it.el.parentNode) it.el.remove();
  }
  bbPageIndex = next;
  const page = bbPages[next];
  strokes = page.strokes;
  redoStack = page.redoStack;
  clearStack = page.clearStack;
  bbImages = page.bbImages;
  bbSeq = page.bbSeq;
  for (const it of bbImages) {
    if (!it.el) continue;
    it.el.classList.remove("selected", "dragging");
    bbLayer.appendChild(it.el);
  }
  setView(page.view.panX, page.view.panY, page.view.scale);
  renderBbPager();
  invoke("js_log", {
    msg: `[ink] 黑板翻页 → 第 ${bbPageIndex + 1}/${bbPages.length} 页（笔画 ${strokes.length} / 贴图 ${bbImages.length}）`,
  }).catch(() => {});
}

/** 在当前页之后插入一张空白页并切过去（末页时右按钮「+」走这里）。 */
function addBbPage() {
  if (!blackboard) return;
  saveCurrentBbPage();
  const insertAt = bbPageIndex + 1;
  bbPages.splice(insertAt, 0, newBbPage());
  gotoBbPage(insertAt);
  showToast(`已新建第 ${insertAt + 1} 页`);
}

/**
 * 关无边：把**每一页**的世界坐标内容烘回屏幕系、视口归零（不只当前页）。
 * 否则未激活页还藏着 pan/scale，切回来时无边已关、位置就错了。
 */
function bakeBbPage(page) {
  const px = page.view.panX || 0;
  const py = page.view.panY || 0;
  const s = page.view.scale || 1;
  if (!px && !py && s === 1) return;
  const toScreen = (p) => ({ x: (p.x - px) * s, y: (p.y - py) * s });
  const seen = new WeakSet();
  const bakeStroke = (st) => {
    if (!st || typeof st !== "object" || seen.has(st)) return;
    seen.add(st);
    if (Array.isArray(st.points)) {
      st.points = st.points.map(toScreen);
      strokeBoxes.delete(st);
    }
  };
  for (const st of page.strokes) bakeStroke(st);
  for (const st of page.redoStack) bakeStroke(st);
  for (const snap of page.clearStack) {
    if (Array.isArray(snap)) for (const st of snap) bakeStroke(st);
  }
  for (const it of page.bbImages) {
    it.wx = ((it.wx || 0) - px) * s;
    it.wy = ((it.wy || 0) - py) * s;
    it.iw = (it.iw || 0) * s;
    it.ih = (it.ih || 0) * s;
  }
  page.view = { panX: 0, panY: 0, scale: 1 };
}

function bakeAllBlackboardPages() {
  saveCurrentBbPage();
  // 正在写的半截笔画也按当前视口烘回去（多指时可能同时有几笔）
  for (const st of activeStrokes.values()) {
    if (Array.isArray(st.points)) {
      const px = panX, py = panY, s = viewScale;
      st.points = st.points.map((p) => ({ x: (p.x - px) * s, y: (p.y - py) * s }));
    }
  }
  for (const page of bbPages) bakeBbPage(page);
  // 当前页对象已烘成屏幕系 ⇒ 重新挂回全局并复位视口
  const page = bbPages[bbPageIndex];
  strokes = page.strokes;
  redoStack = page.redoStack;
  clearStack = page.clearStack;
  bbImages = page.bbImages;
  bbSeq = page.bbSeq;
  setView(0, 0, 1);
  renderBbPager();
}

/**
 * 把图片当前的**屏幕** left/top 记成世界坐标（初次布局 / 拖拽 / 缩放后都要调）。
 * DOM 永远存屏幕坐标 ⇒ 命中测试、8 向手柄、浮条摆位全都不用改；
 * setPan() 反向用 wx/wy 重排，平移时图与笔迹一起走。
 */
function syncBbWorld(item) {
  if (!item || !item.el) return;
  // 图片所属页可能不是当前页（切页后未激活页的图才加载完）：用它那一页的视口换算。
  const vp = item.page && item.page !== bbPages[bbPageIndex]
    ? item.page.view
    : { panX, panY, scale: viewScale };
  const sc = vp.scale || 1;
  // DOM left/top 是屏幕 px；世界坐标要除缩放再补视口原点。
  item.wx = (parseFloat(item.el.style.left) || 0) / sc + (vp.panX || 0);
  item.wy = (parseFloat(item.el.style.top) || 0) / sc + (vp.panY || 0);
  // 固有尺寸也存世界单位（DOM 的 offsetWidth 会随缩放变化；图不在 DOM 里时退回 style 宽高）。
  const w = item.el.offsetWidth || parseFloat(item.el.style.width) || 0;
  const h = item.el.offsetHeight || parseFloat(item.el.style.height) || 0;
  item.iw = w / sc;
  item.ih = h / sc;
}

/** 图片落回黑板内部（越界夹回），保证永远拖不出屏幕。
 *  🔴 无边模式下世界没有边界 ⇒ 不夹，图可以留在视口外，靠平移找回来。 */
function clampBbEl(el) {
  if (panEnabled()) return;
  const W = window.innerWidth;
  const H = window.innerHeight;
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  const x = clamp(parseFloat(el.style.left) || 0, 0, Math.max(0, W - w));
  const y = clamp(parseFloat(el.style.top) || 0, 0, Math.max(0, H - h));
  el.style.left = Math.round(x) + "px";
  el.style.top = Math.round(y) + "px";
}

/** 新贴图的初始尺寸与位置：按原图比例缩到屏幕 60% 以内，居中起步、逐张阶梯错开。 */
function layoutBbImage(el) {
  const W = window.innerWidth;
  const H = window.innerHeight;
  const nw = el.naturalWidth || 320;
  const nh = el.naturalHeight || 200;
  const k = Math.min(1, (W * BB_INIT_MAX) / nw, (H * BB_INIT_MAX) / nh);
  const w = Math.max(48, Math.round(nw * k));
  const h = Math.max(32, Math.round(nh * k));
  el.style.width = w + "px";
  el.style.height = h + "px";
  const step = (bbSeq++ % 6) * 30;
  el.style.left = Math.round(clamp((W - w) / 2 - 90 + step, 0, Math.max(0, W - w))) + "px";
  el.style.top = Math.round(clamp((H - h) / 2 - 60 + step, 0, Math.max(0, H - h))) + "px";
}

/** 把一张图提到最前（DOM 与 bbImages 顺序一起动，保证合成层序一致）。 */
function bringBbImageToFront(item) {
  const i = bbImages.indexOf(item);
  if (i >= 0) bbImages.splice(i, 1);
  bbImages.push(item);
  bbLayer.appendChild(item.el); // appendChild 会把节点从原位搬到末尾
}

/**
 * 命中测试：该点落在哪张贴图上（从最上层往回找）。没命中返回 null。
 *
 * 为什么不让图片元素自己接 pointerdown：**#ink 画布必须压在图片之上**，
 * 否则笔迹会被图片挡在下面（在黑板上圈画图片是刚需）。而画布是全屏透明的，
 * 压在上面就会把所有指针事件吃掉 ⇒ 图片自己永远收不到点击。
 * 所以改成「画布统一收事件 → 命中图片就把这一下转交给拖拽」，
 * 未命中则照常落笔。这样「图上有笔迹」与「图可拖」两者才能共存。
 */
function bbHitTest(x, y) {
  for (let i = bbImages.length - 1; i >= 0; i -= 1) {
    const el = bbImages[i].el;
    const l = parseFloat(el.style.left) || 0;
    const t = parseFloat(el.style.top) || 0;
    if (x >= l && x <= l + el.offsetWidth && y >= t && y <= t + el.offsetHeight) {
      return bbImages[i];
    }
  }
  return null;
}

function onBbDragMove(e) {
  const s = bbDrag;
  if (!s || e.pointerId !== s.id) return;
  e.preventDefault();
  const W = window.innerWidth;
  const H = window.innerHeight;
  const w = s.el.offsetWidth;
  const h = s.el.offsetHeight;
  const x = s.ox + (e.clientX - s.sx);
  const y = s.oy + (e.clientY - s.sy);
  // 无边模式不夹屏幕：图能停在视口外，平移回去还在原处。
  const lx = panEnabled() ? x : clamp(x, 0, Math.max(0, W - w));
  const ly = panEnabled() ? y : clamp(y, 0, Math.max(0, H - h));
  s.el.style.left = Math.round(lx) + "px";
  s.el.style.top = Math.round(ly) + "px";
  syncBbWorld(s.item);
  renderBbHandles(); // 手柄要跟着图走
}

function onBbDragEnd(e) {
  const s = bbDrag;
  if (!s || e.pointerId !== s.id) return;
  s.el.classList.remove("dragging");
  bbDrag = null;
  window.removeEventListener("pointermove", onBbDragMove);
  window.removeEventListener("pointerup", onBbDragEnd);
  window.removeEventListener("pointercancel", onBbDragEnd);
  renderBbHandles();
}

/**
 * 中断正在进行拖图 / 手柄缩放的会话（不依赖某个 pointer 事件）。
 * 用于手势抢先：第一指开始拖图、第二指落下判定为图片双手缩放 / 多指手势时，
 * 两套 pointermove 不能同时改同一张图，必须先收掉旧的。
 */
function abortBbSessions() {
  if (bbDrag) {
    bbDrag.el.classList.remove("dragging");
    bbDrag = null;
    window.removeEventListener("pointermove", onBbDragMove);
    window.removeEventListener("pointerup", onBbDragEnd);
    window.removeEventListener("pointercancel", onBbDragEnd);
  }
  if (bbResize) {
    bbResize = null;
    window.removeEventListener("pointermove", onBbResizeMove);
    window.removeEventListener("pointerup", onBbResizeEnd);
    window.removeEventListener("pointercancel", onBbResizeEnd);
  }
}

/**
 * 开始拖一张图。
 *
 * move / up 挂在 **window** 上（不是画布、也不是图片）：快速拖动时指针很容易
 * 滑出图片边界，挂在元素上会丢事件、图片就"粘"在手上不跟了。
 * 抬起后立刻摘掉监听，不留常驻负担。
 * 不用 setPointerCapture：本层是全屏窗口，指针不会移出窗口，捕获在这里只添乱。
 */
function startBbDrag(item, e) {
  if (bbDrag) return;
  // 🔴 点中图片**不再自动置顶**（A萌菌 11-14）：选中只改 bbSelected / 手柄 / 浮条，
  //    bbImages 的层序保持原样；抬层只由浮条的「置于顶层」按钮手动触发。
  //    自动置顶会让「只是点一下看看」也悄悄改变叠放顺序，破坏课堂上的版面。
  const el = item.el;
  bbDrag = {
    el,
    item,
    id: e.pointerId,
    sx: e.clientX,
    sy: e.clientY,
    ox: parseFloat(el.style.left) || 0,
    oy: parseFloat(el.style.top) || 0,
  };
  el.classList.add("dragging");
  window.addEventListener("pointermove", onBbDragMove);
  window.addEventListener("pointerup", onBbDragEnd);
  window.addEventListener("pointercancel", onBbDragEnd);
}

/**
 * 选中 / 取消选中一张贴图（只有「选择」形态下点中图片才会走到这里）。
 * 选中态做两件事：图片加虚线外框、把 8 向手柄摆到它身上。
 */
function selectBbImage(item) {
  if (bbSelected === item) {
    renderBbHandles();
    return;
  }
  // 换选 / 取消选中时，删除的两步确认必须作废 —— 否则"确认删除"会打到另一张图上
  resetBbConfirm();
  if (bbSelected) bbSelected.el.classList.remove("selected");
  bbSelected = item || null;
  renderBbHandles();
}

/** 把手柄层摆到当前选中图上（位置 / 尺寸一变就要调它）。 */
function renderBbHandles() {
  const el = bbSelected && bbSelected.el;
  if (!blackboard || !el) {
    bbHandles.classList.remove("on");
    renderBbToolbar();
    return;
  }
  el.classList.add("selected");
  bbHandles.style.left = el.style.left;
  bbHandles.style.top = el.style.top;
  bbHandles.style.width = el.offsetWidth + "px";
  bbHandles.style.height = el.offsetHeight + "px";
  bbHandles.classList.add("on");
  // 拖拽 / 缩放 / resize / 选中变化都汇到这里 ⇒ 操作条跟着同一个入口摆位，
  // 不用在每条事件链里各写一遍（漏一处就会出现"图动了、按钮没跟上"）。
  renderBbToolbar();
}

// ── M1：选中贴图的操作条（删除 / 复制 / 置顶）──────────────────
// 状态唯一来源是 #bbToolbar 的 data-confirm，不另设变量，避免两份状态打架。
function resetBbConfirm() {
  bbToolbar.dataset.confirm = "0";
}

/** 删图前掐掉指向该元素的进行中拖拽 / 缩放会话，否则会话会握着一个已移除的 el。 */
function abortBbGestureFor(el) {
  if (bbDrag && bbDrag.el === el) {
    window.removeEventListener("pointermove", onBbDragMove);
    window.removeEventListener("pointerup", onBbDragEnd);
    window.removeEventListener("pointercancel", onBbDragEnd);
    el.classList.remove("dragging");
    bbDrag = null;
  }
  if (bbResize && bbResize.el === el) {
    window.removeEventListener("pointermove", onBbResizeMove);
    window.removeEventListener("pointerup", onBbResizeEnd);
    window.removeEventListener("pointercancel", onBbResizeEnd);
    bbResize = null;
  }
}

/**
 * 把操作条摆到选中图**上方**，上方放不下就翻到下方（两端都放不下则夹回可视区）。
 * 只在「黑板 + 选择形态 + 有选中图」时显示：切到笔 / 橡皮必须立刻收起，
 * 否则浮条会挡住落笔。
 */
function renderBbToolbar() {
  const el = bbSelected && bbSelected.el;
  if (!blackboard || tool !== "select" || !el) {
    bbToolbar.classList.remove("on");
    resetBbConfirm();
    return;
  }
  // 先显示再量尺寸：display:none 时 offsetWidth / offsetHeight 恒为 0
  bbToolbar.classList.add("on");
  const W = window.innerWidth;
  const H = window.innerHeight;
  const l = parseFloat(el.style.left) || 0;
  const t = parseFloat(el.style.top) || 0;
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  const bw = bbToolbar.offsetWidth;
  const bh = bbToolbar.offsetHeight;
  const x = clamp(l + w / 2 - bw / 2, 8, Math.max(8, W - bw - 8));
  let y = t - bh - 12;
  if (y < 8) y = t + h + 12;
  if (y + bh > H - 8) y = clamp(t - bh - 12, 8, Math.max(8, H - bh - 8));
  bbToolbar.style.left = Math.round(x) + "px";
  bbToolbar.style.top = Math.round(y) + "px";
}

/** 删除一张贴图：数组 / DOM / 选中态 / 进行中手势 / 操作条一并收干净。 */
function deleteBbImage(item) {
  if (!item) return;
  abortBbGestureFor(item.el);
  const i = bbImages.indexOf(item);
  if (i >= 0) bbImages.splice(i, 1);
  item.el.remove();
  if (bbSelected === item) bbSelected = null;
  resetBbConfirm();
  renderBbHandles();
}

/** 复制一张贴图：沿用原图当前显示尺寸，向右下错开一格，并选中新图。 */
function copyBbImage(item) {
  if (!item || !item.dataUrl) return;
  const l = parseFloat(item.el.style.left) || 0;
  const t = parseFloat(item.el.style.top) || 0;
  const w = item.el.offsetWidth;
  const h = item.el.offsetHeight;
  const copy = addBbImage(item.dataUrl, (el) => {
    const W = window.innerWidth;
    const H = window.innerHeight;
    el.style.width = w + "px";
    el.style.height = h + "px";
    const nx = l + 28, ny = t + 28;
    el.style.left = Math.round(panEnabled() ? nx : clamp(nx, 0, Math.max(0, W - w))) + "px";
    el.style.top = Math.round(panEnabled() ? ny : clamp(ny, 0, Math.max(0, H - h))) + "px";
    renderBbHandles(); // 图片 load 完成后才有真实尺寸，补一次摆位
  });
  selectBbImage(copy); // 复制完选中新图，符合"接着操作刚复制出来的那张"的直觉
  return copy;
}

// 操作条是真按钮（z-index 8 压在 #ink 之上），直接收 click，无需坐标数学转发。
bbToolbar.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-act]");
  if (!btn || !bbSelected) return;
  const act = btn.dataset.act;
  if (act === "delete") {
    bbToolbar.dataset.confirm = "1";
    renderBbToolbar();
  } else if (act === "cancel-delete") {
    resetBbConfirm();
    renderBbToolbar();
  } else if (act === "confirm-delete") {
    deleteBbImage(bbSelected);
  } else if (act === "copy") {
    resetBbConfirm();
    copyBbImage(bbSelected);
  } else if (act === "front") {
    resetBbConfirm();
    bringBbImageToFront(bbSelected);
    renderBbHandles();
  }
  // 「置于顶层」是**唯一**改层序的入口（手动），点中 / 拖动图片都不动层序。
});

/**
 * 命中选中图的 8 向手柄之一；落在图片内部返回 `""`（含义是"移动"）；
 * 落在图片外返回 `null`（含义是"什么都没碰到"）。
 * 走坐标数学而不是 DOM 命中：手柄层是 `pointer-events:none` 的纯视觉元素。
 */
function bbHandleHit(x, y) {
  const el = bbSelected && bbSelected.el;
  if (!el) return null;
  const l = parseFloat(el.style.left) || 0;
  const t = parseFloat(el.style.top) || 0;
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  // 手柄画在图片边界**外侧**，所以判定范围要相应向外放 BB_GRAB
  if (x < l - BB_GRAB || x > l + w + BB_GRAB || y < t - BB_GRAB || y > t + h + BB_GRAB) {
    return null;
  }
  const vert = Math.abs(x - l) <= BB_GRAB ? "w" : Math.abs(x - (l + w)) <= BB_GRAB ? "e" : "";
  const horz = Math.abs(y - t) <= BB_GRAB ? "n" : Math.abs(y - (t + h)) <= BB_GRAB ? "s" : "";
  return vert + horz;
}

function onBbResizeMove(e) {
  const s = bbResize;
  if (!s || e.pointerId !== s.id) return;
  e.preventDefault();
  const b = s.base;
  const dx = e.clientX - s.sx;
  const dy = e.clientY - s.sy;
  const ratio = b.w / b.h;
  const corner = s.handle.length === 2;

  let l = b.l;
  let t = b.t;
  let w = b.w;
  let h = b.h;
  if (s.handle.includes("w")) { l = b.l + dx; w = b.w - dx; }
  if (s.handle.includes("e")) { w = b.w + dx; }
  if (s.handle.includes("n")) { t = b.t + dy; h = b.h - dy; }
  if (s.handle.includes("s")) { h = b.h + dy; }

  // 角手柄**保持宽高比**（边手柄自由拉伸）：拿"变化更明显的那一轴"当主导，另一轴跟着算。
  // 这样拉角的时候图片不会被压扁成奇怪的比例。
  if (corner) {
    if (Math.abs(w - b.w) / b.w >= Math.abs(h - b.h) / b.h) h = w / ratio;
    else w = h * ratio;
  }

  // 最小尺寸护栏：贴住下限就停，**不做翻面**（拖过头把图拉反过来，手柄含义瞬间颠倒、手感更差）
  if (w < BB_MIN_W) {
    if (s.handle.includes("w")) l -= BB_MIN_W - w;
    w = BB_MIN_W;
    if (corner) h = w / ratio;
  }
  if (h < BB_MIN_H) {
    if (s.handle.includes("n")) t -= BB_MIN_H - h;
    h = BB_MIN_H;
    if (corner) w = h * ratio;
  }

  // 只把**左上角**夹进屏幕内（保证这张图永远还能被点到、拖回来）；
  // 右边 / 下边**允许超出**——否则高图在宽屏幕上根本放不大。
  // 🔴 无边模式例外：世界无边界，左上角也不夹，平移回来图还在原处。
  if (!panEnabled()) {
    if (l < 0) l = 0;
    if (t < 0) t = 0;
  }

  s.el.style.left = Math.round(l) + "px";
  s.el.style.top = Math.round(t) + "px";
  s.el.style.width = Math.round(w) + "px";
  s.el.style.height = Math.round(h) + "px";
  syncBbWorld(s.item);
  renderBbHandles();
}

function onBbResizeEnd(e) {
  const s = bbResize;
  if (!s || e.pointerId !== s.id) return;
  bbResize = null;
  window.removeEventListener("pointermove", onBbResizeMove);
  window.removeEventListener("pointerup", onBbResizeEnd);
  window.removeEventListener("pointercancel", onBbResizeEnd);
  renderBbHandles();
}

/** 开始缩放选中贴图（move / up 同样挂 window：快速拖动时指针很容易滑出手柄）。 */
function startBbResize(item, handle, e) {
  if (bbResize || bbDrag) return;
  const el = item.el;
  bbResize = {
    el,
    item,
    id: e.pointerId,
    handle,
    sx: e.clientX,
    sy: e.clientY,
    base: {
      l: parseFloat(el.style.left) || 0,
      t: parseFloat(el.style.top) || 0,
      w: el.offsetWidth,
      h: el.offsetHeight,
    },
  };
  window.addEventListener("pointermove", onBbResizeMove);
  window.addEventListener("pointerup", onBbResizeEnd);
  window.addEventListener("pointercancel", onBbResizeEnd);
}

/**
 * 把一张 base64 图片贴到黑板上。
 * `layoutFn` 可选：默认按原图比例缩到屏幕 60% 并阶梯错开；复制时传入自定义摆位，
 * 用来沿用原图**当前显示**尺寸。item 存下 dataUrl —— 复制必须有原始图数据，
 * 以前只有 `{ el }` 所以复制无从下手。
 */
function addBbImage(dataUrl, layoutFn = layoutBbImage) {
  const el = document.createElement("img");
  el.src = dataUrl;
  el.draggable = false;
  el.alt = "";
  // page：所属页（切页后未激活页的图若此时才加载完，仍按原页视口换算世界坐标）。
  const item = { el, dataUrl, wx: 0, wy: 0, page: blackboard ? bbPages[bbPageIndex] : null };
  bbImages.push(item);
  bbLayer.appendChild(el);
  // 布局函数写的是**屏幕坐标**（命中 / 手柄都读它），落完立刻记一份世界坐标。
  const place = () => { layoutFn(el); syncBbWorld(item); };
  if (el.complete && el.naturalWidth) place();
  else el.addEventListener("load", place, { once: true });
  return item;
}

/**
 * 进入黑板模式。
 *
 * 坑一：必须关穿透 —— 否则写字/拖图会被穿到底下的窗口，看起来"黑板点不动"。
 * 坑二：**冻结态要关掉** —— 冻结底图（#bg）与黑板底色（#bbBg）同为 z-index 0，
 *       冻结那张屏幕快照会正好垫在黑板底下、由半透明处透出来，语义上也矛盾
 *       （黑板是自绘背景，不该压着一张屏幕快照）。
 * 坑三：进入前必须已经由调用方（insertShot → await finishCapture）还原穿透态，
 *       本函数读到的 bbPrevThrough 才是「进黑板之前的真实状态」。
 *       setThrough() 现在会**同步**记账 throughOn，所以不再依赖 emit 回执的到达顺序；
 *       本函数最后 setThrough(false) 关穿透，让黑板进入可写态。
 */
async function enterBlackboard() {
  if (blackboard) return;
  // 12-19：普通层的笔迹选区是「临时接管穿透」态，直接进黑板会让 bbPrevThrough
  // 记成 false ⇒ 退出黑板永远穿不透。先按普通层不变式收敛回来再记账。
  clearInkSelection();
  blackboard = true;
  bbPrevThrough = throughOn;
  bbBg.style.background = bbBgColor;
  bbBg.style.display = "block";
  bbLayer.style.display = "block";
  // 每次进黑板从「仅第 1 张空页」开始（多页不跨会话保留，退出即清空仍是旧约定）。
  resetBlackboardPages();
  closeBbPagePicker();
  // 每进一次黑板都从世界原点 + 1:1 开始（pan/scale 不跨会话保留；草稿要恢复视口自己带 __view）。
  setView(0, 0, 1);
  // 底栏（左下「更多」+ 右下分页）一次性显隐；收起态时两者一起藏。
  setBbBarVisible(true);
  if (frozen) {
    frozen = false;
    bgCanvas.style.display = "none";
    bgCtx.clearRect(0, 0, bgCanvas.width, bgCanvas.height);
    freezeTag.style.display = "none";
    emit("freeze-state", false).catch(() => {});
  }
  await setThrough(false);
  // dock 收到后进底部模式（参考 PPT 放映），并把右下角的退出球藏起来
  emit("blackboard-state", true).catch(() => {});
  invoke("js_log", { msg: "[ink] 进入黑板模式（底栏折叠：左下更多 / 右下分页 …工具栏…）" }).catch(() => {});
}

/** 退出黑板：按约定**清空黑板内容**（图片与笔迹都不留），回到普通透明批注层。 */
async function exitBlackboard() {
  if (!blackboard) return;
  blackboard = false;
  clearInkSelection(); // 退出黑板：选区框与选中笔迹一并作废（box 隐藏）
  // 多页（12-18）：所有页的贴图 DOM 全部摘掉（未激活页的图本来就不在 DOM 里）
  for (const page of bbPages) {
    for (const it of page.bbImages) {
      if (it.el && it.el.parentNode) it.el.remove();
    }
  }
  bbImages = [];
  bbSeq = 0;
  if (bbDrag) {
    window.removeEventListener("pointermove", onBbDragMove);
    window.removeEventListener("pointerup", onBbDragEnd);
    window.removeEventListener("pointercancel", onBbDragEnd);
    bbDrag = null;
  }
  if (bbResize) {
    window.removeEventListener("pointermove", onBbResizeMove);
    window.removeEventListener("pointerup", onBbResizeEnd);
    window.removeEventListener("pointercancel", onBbResizeEnd);
    bbResize = null;
  }
  bbSelected = null;
  bbHandles.classList.remove("on");
  bbToolbar.classList.remove("on");
  resetBbConfirm();
  bbBg.style.display = "none";
  bbLayer.style.display = "none";
  setBbBarVisible(false);
  // 退出即清空（约定）：图片已摘除，笔迹与撤销栈一并归零，多页也收回第 1 张空页
  strokes = [];
  redoStack = [];
  clearStack = [];
  activeStrokes.clear();
  palmEraserWidth = 0;
  resetBlackboardPages();
  hideEraserCursor();
  // 退出即回到单屏世界：pan / scale / 平移会话全部复位（内容已清空，不用 bake）。
  setView(0, 0, 1);
  panGesture = null;
  closeBbExitTip();
  closeBbPagePicker();
  redraw();
  // 退出必须按「进黑板之前」的穿透态还原；日志打实际值，真机可直接核对（issue #1）。
  const restoredThrough = bbPrevThrough;
  await setThrough(restoredThrough);
  emit("blackboard-state", false).catch(() => {});
  invoke("js_log", {
    msg: `[ink] 退出黑板模式（图片与笔迹已清空，穿透还原 bbPrevThrough=${restoredThrough}, throughOn=${throughOn}）`,
  }).catch(() => {});
  // --snapshot 模式：一次性截图批注，退出黑板后连程序（dock / 托盘）一起关掉。
  // 留 80ms 让上面的还原广播与日志先落地。
  if (snapshotLaunch) {
    invoke("js_log", { msg: "[启动] --snapshot：已退出黑板，程序一并退出" }).catch(() => {});
    setTimeout(() => invoke("quit_app").catch(() => {}), 80);
  }
}

/**
 * 合成**指定页**内容 → PNG data URL。顺序：底色 → 各图片（页内 bbImages 顺序 = 层序）→ 笔迹。
 *
 * 🔴 无边模式下按**该页全部内容包围盒**合成（A萌菌 11-21 拍板；12-31 扩展为任意页）：
 *    笔迹 / 贴图都是世界坐标，按 pageContentBounds() 的矩形新建离屏画布并逐条重放，
 *    不能再 drawImage(canvas)（那只是当前视口的位图，屏外内容会丢）。
 *    橡皮笔画走 destination-out，所以先重放到一张**透明**离屏画布，再盖到已填
 *    底色的 tmp 上 —— 否则橡皮会把底色一起挖穿（黑板橡皮只擦笔迹，不擦底色）。
 * 非无边 / 没有内容时按视口合成（底色 + 贴图 + 重放笔迹，等价旧行为）。
 * `withImages=false` 对应「仅保存笔迹」（不画贴图）。
 */
function compositeBlackboardPage(page, withImages = true) {
  const dpr = window.devicePixelRatio || 1;
  const pg = page || { strokes, bbImages, view: { panX, panY, scale: viewScale } };
  const bounds = pageContentBounds(pg, withImages);
  const drawImages = (tctx, ox, oy) => {
    if (!withImages) return;
    for (const it of pg.bbImages || []) {
      const el = it.el;
      const w = it.iw || (el ? el.offsetWidth || parseFloat(el.style.width) : 0);
      const h = it.ih || (el ? el.offsetHeight || parseFloat(el.style.height) : 0);
      if (!el || w < 1 || h < 1) continue;
      tctx.drawImage(el, ((it.wx || 0) - ox) * dpr, ((it.wy || 0) - oy) * dpr, w * dpr, h * dpr);
    }
  };
  const paintLayer = (w, h, ox, oy) => {
    const layer = document.createElement("canvas");
    layer.width = w;
    layer.height = h;
    const lctx = layer.getContext("2d");
    lctx.setTransform(dpr, 0, 0, dpr, -ox * dpr, -oy * dpr);
    for (const s of pg.strokes || []) paintStroke(s, lctx);
    return layer;
  };
  if (!bounds) {
    const tmp = document.createElement("canvas");
    tmp.width = canvas.width;
    tmp.height = canvas.height;
    const tctx = tmp.getContext("2d");
    tctx.fillStyle = bbBgColor;
    tctx.fillRect(0, 0, tmp.width, tmp.height);
    drawImages(tctx, 0, 0);
    tctx.drawImage(paintLayer(tmp.width, tmp.height, 0, 0), 0, 0);
    return tmp.toDataURL("image/png");
  }

  const W = Math.ceil(bounds.w + BB_SAVE_PAD * 2);
  const H = Math.ceil(bounds.h + BB_SAVE_PAD * 2);
  const ox = bounds.minX - BB_SAVE_PAD;
  const oy = bounds.minY - BB_SAVE_PAD;
  const tmp = document.createElement("canvas");
  tmp.width = Math.floor(W * dpr);
  tmp.height = Math.floor(H * dpr);
  const tctx = tmp.getContext("2d");   // 默认 transform=1，坐标一律物理像素
  tctx.fillStyle = bbBgColor;
  tctx.fillRect(0, 0, tmp.width, tmp.height);
  drawImages(tctx, ox, oy);
  tctx.drawImage(paintLayer(tmp.width, tmp.height, ox, oy), 0, 0);

  // 无界内容可能远超屏幕：超过上限就等比缩小输出，内容不丢、内存不爆。
  const scale = Math.min(1, BB_SAVE_MAX / tmp.width, BB_SAVE_MAX / tmp.height);
  if (scale < 1) {
    const small = document.createElement("canvas");
    small.width = Math.max(1, Math.floor(tmp.width * scale));
    small.height = Math.max(1, Math.floor(tmp.height * scale));
    small.getContext("2d").drawImage(tmp, 0, 0, small.width, small.height);
    invoke("js_log", { msg: `[ink] 保存范围 ${W}x${H} 超上限，等比缩到 ${small.width}x${small.height}` }).catch(() => {});
    return small.toDataURL("image/png");
  }
  invoke("js_log", { msg: `[ink] 保存范围（全部内容包围盒）${W}x${H} @dpr=${dpr}` }).catch(() => {});
  return tmp.toDataURL("image/png");
}

/** 当前页合成（兼容旧调用点）。 */
function compositeBlackboard(withImages = true) {
  return compositeBlackboardPage(bbPages[bbPageIndex], withImages);
}

// ── 12-31 黑板保存三件套：仅保存笔迹 / 保存截图 / 保存为黑板文件 ───────────
// 任一选项在**有分页（>1 页）**时都先弹页面多选弹窗；单页直接按第 1 页保存。
let bbPagePickAction = null;
let bbPagePickSelected = new Set();

/** 按所选页面把图像落盘到 snapshots/；withImages=true 为「保存截图」，false 为「仅保存笔迹」。 */
async function saveBlackboardPages(indices, withImages) {
  if (!blackboard) return;
  saveCurrentBbPage();
  const tag = withImages ? "保存截图" : "仅保存笔迹";
  let ok = 0;
  for (const idx of indices) {
    const page = bbPages[idx];
    if (!page) continue;
    try {
      const data = compositeBlackboardPage(page, withImages).split(",")[1];
      const path = await invoke("save_screenshot", { data });
      ok += 1;
      invoke("js_log", { msg: `[ink] ${tag}（第 ${idx + 1}/${bbPages.length} 页）→ ${path}` }).catch(() => {});
    } catch (err) {
      console.error(`[ink] ${tag}失败`, err);
      invoke("js_log", { msg: `[ink] ${tag}（第 ${idx + 1} 页）失败：${err}` }).catch(() => {});
    }
  }
  if (ok) showToast(`已保存 ${ok} 页`);
}

/** 黑板文件默认名（另存为对话框里的初始文件名）。 */
function bbFileDefaultName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `黑板-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.amengbb`;
}

/** 单页序列化：笔迹（世界坐标）+ 贴图（dataUrl 与世界几何）+ 视口。 */
function serializeBlackboardPage(page) {
  return {
    view: {
      panX: (page.view && page.view.panX) || 0,
      panY: (page.view && page.view.panY) || 0,
      scale: (page.view && page.view.scale) || 1,
    },
    strokes: (page.strokes || []).map((s) => ({
      type: s.type,
      color: s.color,
      width: s.width,
      points: (s.points || []).map((pt) => ({ x: pt.x, y: pt.y })),
    })),
    images: (page.bbImages || [])
      .filter((it) => typeof it.dataUrl === "string" && it.dataUrl.startsWith("data:image/"))
      .map((it) => ({
        dataUrl: it.dataUrl,
        wx: it.wx || 0,
        wy: it.wy || 0,
        iw: it.iw || 0,
        ih: it.ih || 0,
      })),
  };
}

/** 组装黑板文件载荷（.amengbb JSON）：自包含，带底色与手势开关状态。 */
function buildBbFilePayload(indices) {
  saveCurrentBbPage();
  const curPos = indices.indexOf(bbPageIndex);
  return {
    format: "amengboard.blackboard",
    version: 1,
    savedAt: new Date().toISOString(),
    bg: bbBgColor,
    borderless: borderlessBlackboard,
    currentPage: curPos >= 0 ? curPos : 0,
    pages: indices.filter((i) => bbPages[i]).map((i) => serializeBlackboardPage(bbPages[i])),
  };
}

/** 「保存为黑板文件」：弹系统另存为对话框；取消（返回 null）不提示。 */
async function saveBlackboardFile(indices) {
  if (!blackboard) return;
  try {
    const payload = buildBbFilePayload(indices);
    const path = await invoke("save_blackboard_file", {
      data: JSON.stringify(payload),
      defaultName: bbFileDefaultName(),
    });
    if (!path) return;
    showToast(`已保存黑板文件（${payload.pages.length} 页）`);
    invoke("js_log", { msg: `[ink] 保存为黑板文件（${payload.pages.length} 页）→ ${path}` }).catch(() => {});
  } catch (err) {
    console.error("[ink] 保存黑板文件失败", err);
    showToast(`保存黑板文件失败：${err}`);
    invoke("js_log", { msg: `[ink] 保存黑板文件失败：${err}` }).catch(() => {});
  }
}

/** 打开黑板文件：校验页结构（笔迹走 validateStrokes），任何一页坏就整份拒绝。 */
function parseBbFile(text) {
  let obj;
  try { obj = JSON.parse(text); } catch (e) { throw new Error("不是合法 JSON"); }
  if (!obj || obj.format !== "amengboard.blackboard") throw new Error("不是黑板文件");
  if (!Array.isArray(obj.pages) || !obj.pages.length) throw new Error("黑板文件没有页面");
  const pages = obj.pages.map((raw, i) => {
    const p = raw && typeof raw === "object" ? raw : {};
    const strokes = Array.isArray(p.strokes) ? p.strokes : [];
    const v = validateStrokes(strokes);
    if (!v.ok) throw new Error(`第 ${i + 1} 页：${v.why}`);
    const images = Array.isArray(p.images)
      ? p.images.filter((it) => it && typeof it.dataUrl === "string" && it.dataUrl.startsWith("data:image/"))
      : [];
    const view = p.view && typeof p.view === "object" ? p.view : {};
    return {
      view: {
        panX: typeof view.panX === "number" && isFinite(view.panX) ? view.panX : 0,
        panY: typeof view.panY === "number" && isFinite(view.panY) ? view.panY : 0,
        scale: typeof view.scale === "number" && isFinite(view.scale) ? view.scale : 1,
      },
      strokes,
      images,
    };
  });
  return {
    bg: typeof obj.bg === "string" && /^#[0-9a-fA-F]{6}$/.test(obj.bg) ? obj.bg : null,
    borderless: typeof obj.borderless === "boolean" ? obj.borderless : null,
    currentPage: typeof obj.currentPage === "number" ? obj.currentPage : 0,
    pages,
  };
}

/** 把一份黑板文件替换进当前黑板：全部页（笔迹+贴图+视口）一次还原。 */
function applyBbFile(data) {
  if (!blackboard || !data || !data.pages || !data.pages.length) return;
  closeBbMoreMenu();
  closeBbPagePicker();
  closeBbPanel();
  cancelBbPageInteractions();
  // 先收敛多指手势开关：它若从开切成关会把**当前旧页**烘回屏幕系，不能等新页挂上再切。
  if (typeof data.borderless === "boolean" && data.borderless !== borderlessBlackboard) {
    setBorderlessBlackboard(data.borderless, false);
  }
  for (const p of bbPages) {
    for (const it of p.bbImages || []) {
      if (it.el && it.el.parentNode) it.el.remove();
    }
  }
  const pages = data.pages.map((raw) => {
    const page = newBbPage();
    page.strokes = raw.strokes;
    page.bbImages = raw.images.map((r) => {
      const el = document.createElement("img");
      el.src = r.dataUrl;
      el.draggable = false;
      el.alt = "";
      return {
        el, dataUrl: r.dataUrl,
        wx: Number(r.wx) || 0, wy: Number(r.wy) || 0,
        iw: Number(r.iw) || 0, ih: Number(r.ih) || 0,
        page,
      };
    });
    page.bbSeq = page.bbImages.length;
    page.view = { panX: raw.view.panX, panY: raw.view.panY, scale: raw.view.scale };
    return page;
  });
  bbPages = pages;
  bbPageIndex = clampPageIndex(data.currentPage, pages.length);
  const page = bbPages[bbPageIndex];
  strokes = page.strokes;
  redoStack = page.redoStack;
  clearStack = page.clearStack;
  bbImages = page.bbImages;
  bbSeq = page.bbSeq;
  for (const it of bbImages) bbLayer.appendChild(it.el);
  if (data.bg) setBbBgColor(data.bg);
  setView(page.view.panX, page.view.panY, page.view.scale);
  renderBbPager();
  showToast(`已打开黑板文件（${pages.length} 页）`);
  invoke("js_log", { msg: `[ink] 打开黑板文件：${pages.length} 页，当前第 ${bbPageIndex + 1} 页` }).catch(() => {});
}

async function openBlackboardFile() {
  closeBbMoreMenu();
  try {
    const text = await invoke("open_blackboard_file");
    if (!text) return;
    applyBbFile(parseBbFile(text));
  } catch (err) {
    console.error("[ink] 打开黑板文件失败", err);
    showToast(`打开黑板文件失败：${err}`);
    invoke("js_log", { msg: `[ink] 打开黑板文件失败：${err}` }).catch(() => {});
  }
}

/** 页面多选弹窗：列出所有页（当前页标注），可勾选 / 全选。 */
function renderBbPagePicker() {
  if (!bbPagePickList) return;
  bbPagePickList.textContent = "";
  bbPages.forEach((p, i) => {
    const row = document.createElement("label");
    row.className = "bbPickRow";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.dataset.page = String(i);
    cb.checked = bbPagePickSelected.has(i);
    const name = document.createElement("span");
    name.textContent = `第 ${i + 1} 页${i === bbPageIndex ? "（当前）" : ""}`;
    const meta = document.createElement("span");
    meta.className = "bbPickMeta";
    meta.textContent = `${(p.strokes || []).length} 笔 · ${(p.bbImages || []).length} 图`;
    row.append(cb, name, meta);
    bbPagePickList.appendChild(row);
  });
  syncBbPagePickAll();
}
function syncBbPagePickAll() {
  if (!bbPagePickAll) return;
  const total = bbPages.length;
  const sel = bbPagePickSelected.size;
  bbPagePickAll.checked = total > 0 && sel === total;
  bbPagePickAll.indeterminate = sel > 0 && sel < total;
  if (bbPagePickOk) bbPagePickOk.disabled = sel === 0;
}
function openBbPagePicker(action) {
  if (!bbPagePick) return;
  closeBbMoreMenu();
  bbPagePickAction = action;
  saveCurrentBbPage();
  bbPagePickSelected = new Set(bbPages.map((_, i) => i));
  renderBbPagePicker();
  bbPagePick.classList.add("on");
  bbPagePick.setAttribute("aria-hidden", "false");
}
function closeBbPagePicker() {
  bbPagePickAction = null;
  if (!bbPagePick) return;
  bbPagePick.classList.remove("on");
  bbPagePick.setAttribute("aria-hidden", "true");
}
function confirmBbPagePicker() {
  const action = bbPagePickAction;
  const indices = [...bbPagePickSelected].sort((a, b) => a - b);
  if (!action || !indices.length) return;
  closeBbPagePicker();
  runBbSaveAction(action, indices);
}
function runBbSaveAction(action, indices) {
  if (action === "ink-only") return saveBlackboardPages(indices, false);
  if (action === "screenshot") return saveBlackboardPages(indices, true);
  if (action === "bbfile") return saveBlackboardFile(indices);
}
/** 保存入口统一走这里：多页先选页，单页直接按第 1 页保存。 */
function requestBbSave(action) {
  if (!blackboard) return;
  closeBbMoreMenu();
  saveCurrentBbPage();
  if (bbPages.length <= 1) {
    runBbSaveAction(action, [0]);
    return;
  }
  openBbPagePicker(action);
}

// ── 黑板底栏折叠接线（12-18）────────────────────────────────────
// 点「更多」展开/收起 flyout 菜单；菜单里的条目统一委托，点完顺手收菜单。
bbMoreBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  toggleBbMoreMenu();
});

// ── 黑板分页控件接线（12-18）：[<] [n/N] [> 或 +] ─────────────────
bbPagePrev.addEventListener("click", (e) => {
  e.stopPropagation();
  if (bbPageIndex > 0) gotoBbPage(bbPageIndex - 1);
});
bbPageNext.addEventListener("click", (e) => {
  e.stopPropagation();
  const target = nextPageTarget(bbPageIndex, bbPages.length);
  if (target === "add") addBbPage();
  else gotoBbPage(target);
});
function onBbMoreClick(e) {
  const btn = e.target.closest("button");
  if (!btn) return;
  // 点其它菜单项时：气泡随之收起（仅「退出」首次点击保留菜单并弹确认气泡）
  if (btn.id !== "bbExit") closeBbExitTip();
  // 多指手势开关（12-31 从黑板设置外移到更多）：点后不关菜单，切换并落盘。
  if (btn.id === "bbGestureSwitch") {
    setBorderlessBlackboard(!borderlessBlackboard);
    return;
  }
  // 「保存」主项：展开 / 收起三项保存方式（不关菜单）。
  if (btn.id === "bbSave") {
    closeBbExitTip();
    setBbSaveSub(!bbSaveSub.classList.contains("on"));
    return;
  }
  // 三项保存方式：统一走 requestBbSave —— 多页先弹页面多选，单页直接保存。
  if (btn.dataset.save) {
    requestBbSave(btn.dataset.save);
    return;
  }
  switch (btn.id) {
    case "bbOpenFile": closeBbMoreMenu(); openBlackboardFile(); break;
    // 【添加新截图】复用已有「框选 → 插入」链路：框选完点「插入」会 emit
    // screenshot-insert → enterBlackboard()（已在黑板则直接跳过）→ addBbImage()。
    case "bbAddShot": closeBbMoreMenu(); beginCapture("shot"); break;
    // 【黑板设置】展开卡片抽屉（11-15）；独立设置窗口仍由 dock「更多 → 设置」进。
    case "bbSettings": closeBbMoreMenu(); toggleBbPanel(); break;
    // 【退出】有内容时：**先收起菜单**，原菜单位置弹独立圆角矩形（提示 + 退出按钮），
    // 点圆角矩形里的「退出」按钮才真退出（12-18 修正，不再是"再点一次菜单退出"）。
    case "bbExit":
      closeBbMoreMenu();            // 菜单收起；closeBbMoreMenu 内部先 closeBbExitTip
      if (blackboardHasChanges()) {
        showBbExitTip();
        invoke("js_log", { msg: "[ink] 黑板退出：有内容，菜单收起并弹出退出确认卡片" }).catch(() => {});
      } else {
        exitBlackboard();
      }
      break;
  }
}
// 「更多」主菜单与保存子菜单（独立浮层，挂在 #bbMoreWrap 下、不再嵌套于主菜单）共用委托
bbMoreMenu.addEventListener("click", onBbMoreClick);
bbSaveSub.addEventListener("click", onBbMoreClick);
// 主菜单内容滚动时重新对齐子菜单（避免子菜单漂在旧位置）
bbMoreMenu.addEventListener("scroll", () => {
  if (bbSaveSub.classList.contains("on")) positionBbSaveSub();
}, { passive: true });
// 退出确认卡片里的圆角矩形「退出」按钮：唯一真退出入口
bbExitConfirm.addEventListener("click", (e) => {
  e.stopPropagation();
  closeBbExitTip();
  closeBbMoreMenu();
  exitBlackboard();
});

// ── 保存前的页面选择弹窗接线（12-31）──────────────────────────────
bbPagePickList.addEventListener("change", (e) => {
  const cb = e.target.closest("input[data-page]");
  if (!cb) return;
  const idx = Number(cb.dataset.page);
  if (cb.checked) bbPagePickSelected.add(idx);
  else bbPagePickSelected.delete(idx);
  syncBbPagePickAll();
});
bbPagePickAll.addEventListener("change", () => {
  if (bbPagePickAll.checked) bbPagePickSelected = new Set(bbPages.map((_, i) => i));
  else bbPagePickSelected = new Set();
  renderBbPagePicker();
});
bbPagePickOk.addEventListener("click", confirmBbPagePicker);
bbPagePickCancel.addEventListener("click", closeBbPagePicker);
bbPagePick.addEventListener("click", (e) => {
  if (e.target === bbPagePick) closeBbPagePicker();
});

// 抽屉内部：模式 tab / 卡片折叠 / 背景色 / 无边开关 / 展台控制，全部委托到容器。
bbPanel.querySelector("#bbModeTabs").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-mode]");
  if (btn) setBbMode(btn.dataset.mode);
});
bbPanel.addEventListener("click", (e) => {
  const head = e.target.closest("button[data-card-toggle]");
  if (head) {
    const collapsed = head.closest(".bbCard").classList.toggle("collapsed");
    head.setAttribute("aria-expanded", String(!collapsed));
    return;
  }
  const sw = e.target.closest("button[data-bg]");
  if (sw) {
    setBbBgColor(sw.dataset.bg);
    persistBbPatch({ bbBgColor });
    return;
  }
  const stage = e.target.closest("button[data-stage]");
  if (stage) {
    switch (stage.dataset.stage) {
      case "rotL": stageState.rotation -= 1; break;
      case "rotR": stageState.rotation += 1; break;
      case "focus": stageState.focusPending = true; break;
      case "freeze":
        stageState.frozen = !stageState.frozen;
        stage.classList.toggle("on", stageState.frozen);
        stage.setAttribute("aria-pressed", String(stageState.frozen));
        break;
    }
    syncStageControls();
    showToast("展台后端未接入（com 摄像头服务待实现），仅记录状态");
  }
});
bbStageCam.addEventListener("change", () => {
  stageState.device = bbStageCam.value;
  syncStageControls();
});

// 【作为截图插入】展台当前帧 → 直接贴图，不框选、不落盘。
// 本轮 grabStageFrame() 返回 null ⇒ toast 提示，不造假帧。
bbInsertStage.addEventListener("click", async () => {
  closeBbMoreMenu();
  closeBbPanel();
  const dataUrl = await grabStageFrame();
  if (!dataUrl) {
    showToast("展台后端未接入（com 摄像头服务待实现）");
    invoke("js_log", { msg: "[ink] 作为截图插入：展台帧不可用（后端未接入）" }).catch(() => {});
    return;
  }
  emit("screenshot-insert", { dataUrl }).catch(() => {});
});
// 初始模式：黑板模式 ⇒ 【作为截图插入】默认藏（抓手已并入选择工具，无独立按钮）。
setBbMode("board");
document.body.dataset.borderless = borderlessBlackboard ? "on" : "off";
document.body.dataset.pan = "0,0";

// 点「更多」入口以外的地方收起 flyout 菜单、设置抽屉与退出气泡。
// 🔴 用捕获阶段：canvas / 浮条上的 pointerdown 若有 stopPropagation，冒泡监听会收不到；
//    且要赶在落笔前处理。退出气泡打开时，点空白只关闭气泡并吞掉这次点击（避免误画）。
window.addEventListener("pointerdown", (e) => {
  if (bbExitTip && bbExitTip.classList.contains("on")) {
    // 退出确认卡片：点卡片（含圆角矩形退出按钮）或「更多」按钮本身不拦；
    // 其余任意位置只关卡片并吞掉这次点击（菜单此时已收起）。
    const inside = bbExitTip.contains(e.target) || bbMoreBtn.contains(e.target);
    if (!inside) {
      closeBbExitTip();
      closeBbMoreMenu();
      e.stopPropagation();
      if (e.cancelable) e.preventDefault();
      return;
    }
  }
  if (bbMoreMenu.classList.contains("on") && !bbMoreWrap.contains(e.target)) closeBbMoreMenu();
  if (bbPanel.classList.contains("on") && !bbPanel.contains(e.target) && !bbMoreWrap.contains(e.target)) {
    closeBbPanel();
  }
}, true);

// 框选截图的「插入」= 黑板入口：黑板没开就先开，然后把选区图贴上去。
listen("screenshot-insert", async (event) => {
  const dataUrl = event && event.payload ? event.payload.dataUrl : null;
  if (!dataUrl) return;
  await enterBlackboard();
  addBbImage(dataUrl);
});

fit();
window.addEventListener("resize", () => {
  fit();
  // 窗口尺寸变了，贴图要重新夹回可视范围（否则可能整张留在屏幕外找不回来）；
  // 🔴 无边模式下 clampBbEl() 自觉放行 ⇒ 图留在世界坐标里，靠平移找回。
  // 选中手柄也要跟着重新定位。
  if (blackboard) {
    for (const it of bbImages) clampBbEl(it.el);
    renderBbHandles();
  }
});

// ── 启动参数 --snapshot（外部程序命令行拉起）────────────────────
// 启动后打开「框选截图」覆盖层（与「添加新截图」同一套）：用户拖出选区 → 点「插入」
// 走 screenshot-insert 进黑板并贴图。不再是整屏直拍，启动截图也能自己选区。
// 🔴 时序两道保险：
//   ① 主动查询 get_launch_flags（不靠 emit，避开 WebView 未加载完被丢）；
//   ② 延迟 350ms 再抓——刚启动时 ink 全屏层 / dock 排除标志可能还没稳，
//      过早抓会拍到自己的窗口。capture_screen 内部还会再等 40ms。
invoke("get_launch_flags")
  .then(async (flags) => {
    if (!flags || !flags.snapshot) return;
    snapshotLaunch = true;
    invoke("js_log", { msg: "[启动] --snapshot：350ms 后打开框选截图" }).catch(() => {});
    await new Promise((r) => setTimeout(r, 350));
    try {
      // 启动默认 dock 广播过 ink-visible=false ⇒ canvas opacity=0。黑板底图/贴图
      // 在 bbLayer 不受影响，但**笔迹画布**还是透明的；进黑板要能立刻批注，先点亮。
      canvas.style.opacity = "1";
      await beginCapture("shot");
      invoke("js_log", { msg: "[启动] --snapshot：框选截图已打开" }).catch(() => {});
    } catch (err) {
      invoke("js_log", { msg: `[启动] --snapshot 打开框选失败：${err}` }).catch(() => {});
      showToast("启动截图失败，请手动点「添加新截图」");
    }
  })
  .catch((err) =>
    invoke("js_log", { msg: `[启动] 查询启动标志失败：${err}` }).catch(() => {})
  );
