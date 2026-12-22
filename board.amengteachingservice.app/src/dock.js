import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { applyTheme, DEFAULT_SETTINGS, mix } from "./theme.js";
// 指针事件诊断（12-22，codex #2）：ink / dock 两侧 pointer 取证，定位悬浮球附近串线。
import { createPointerDiag } from "./pointer-diag.js";

/**
 * 前端异常写进后端日志。
 *
 * 【为什么必须有】这个脚本是一串顶层语句：任何一处抛异常，
 * 它后面的绑定（悬浮球拖动、「更多」里的按钮、退出…）就全部不会执行，
 * 表现就是「窗口还在、但什么都点不动」。而 WebView2 的 console 在真机上
 * 根本看不到。所以把错误兜住，并落进 logs/amengboard.log。
 */
function jsError(msg) {
  console.error(msg);
  invoke("js_log", { msg: String(msg) }).catch(() => {});
}
window.addEventListener("error", (e) =>
  jsError(`error: ${e.message} @ ${e.filename}:${e.lineno}`)
);
window.addEventListener("unhandledrejection", (e) =>
  jsError(`unhandledrejection: ${e.reason}`)
);
// 起点标记：与文件末尾的「初始化完成」配对，
// 之后只要看日志就知道脚本是跑完了、还是中途被异常打断。
invoke("js_log", { msg: "dock 脚本开始执行" }).catch(() => {});

const stack = document.getElementById("stack");
const bar = document.getElementById("bar");
const dockEl = document.getElementById("dock");
const orb = document.getElementById("orb");
const popColor = document.getElementById("popColor");
const popClear = document.getElementById("popClear");
const popInkSelect = document.getElementById("popInkSelect");
const more = document.getElementById("more");

// 指针诊断（12-22）：dock 侧同样记录，与 ink 的 [ptr-diag] 行按时间戳/id 对照。
// 只在开调试窗（或 window.__AT_PTR_DIAG=true）时全量；平时仅同 ID 短时大跳变吐上下文环。
const ptrDiag = createPointerDiag("dock", {
  isEnabled: () => settings.showDebug === true || window.__AT_PTR_DIAG === true,
  log: (line) => invoke("js_log", { msg: line }).catch(() => {}),
});
ptrDiag.attach(window, (e) => {
  const t = e.target;
  if (!t) return "";
  if (t.id) return `target=#${t.id}`;
  return t.tagName ? `target=${t.tagName.toLowerCase()}` : "";
});
const draftList = document.getElementById("draftList");
const draftItems = document.getElementById("draftItems");
/** 「退出放映」按钮（仅 PPT 放映态显示，见 applyPptBar）。 */
const pptExit = document.getElementById("pptExit");
/**
 * --side 启动模式：dock「更多」按钮被改造成「退出程序」，点击直接退出。
 * 由文件末尾主动查询 get_launch_flags 设置（不靠 emit，避开 WebView 未加载完被丢的坑）。
 */
let sideQuitMode = false;
// ── PPT 放映态（置底策略 / 隐藏工具栏用）───────────────────────
// 翻页按钮 UI 已移到批注层 ink（固定屏幕左右下角，不随工具栏动）；
// dock 只消费 ppt-state 驱动「置底策略」与「隐藏工具栏」。
/** 是否处于 PPT 放映态（ppt-state.active 且确有总页数） */
let pptActive = false;
/** 进入放映前记录的置底状态，退出时还原，避免覆盖用户手动设置 */
let pptPrevBottomMode = false;
/** 退出置底球的「上次已下发的可见性」，用于去重（只在与期望不一致时下发命令） */
let lastOrbVisible = null;
/** 是否处于黑板模式（由批注层 ink 广播）。黑板自带左下角「退出」，不需要退出球。 */
let blackboardActive = false;
/** 进入黑板前记录的置底状态，退出时还原，避免覆盖用户手动设置 */
let bbPrevBottomMode = false;

/**
 * 黑板模式：工具栏**临时**走底部模式（参考 PPT 放映），退出时还原。
 *
 * 与 ppt-state 同一套路数——只改状态、不各自下发命令，最后统一走
 * applyDockBottom → syncExitOrb，避免两条异步命令互相打架。
 * 黑板期间右下角要让位给「保存批注」，所以退出球必须藏起来（见 syncExitOrb）。
 */
listen("blackboard-state", (event) => {
  const active = (event && event.payload) === true;
  if (active === blackboardActive) return;
  blackboardActive = active;
  if (active) {
    bbPrevBottomMode = bottomMode;
    if (!bottomMode) {
      bottomMode = true;
      applyDockBottom(); // 内部末尾会同步退出球
    }
  } else if (bottomMode !== bbPrevBottomMode) {
    bottomMode = bbPrevBottomMode;
    applyDockBottom();
  }
  // 黑板下「选择」的含义变了（不再是系统穿透，而是"操作贴图"），
  // 所以进黑板时重发一次工具语义，避免残留着进黑板前开的穿透态。
  // 同时立刻撤销挖洞（不等 syncHole 的 60ms 防抖）——否则进黑板的第一瞬间
  // 还会看到工具栏周围那一圈透明。
  if (active) {
    applyToolPenetration(current);
    invoke("clear_ink_hole").catch(() => {});
  } else {
    // 🔴 退出黑板要按**当前工具**重新下发穿透（A萌菌 11-14 issue #1）。
    //    进黑板那一下 applyToolPenetration() 把穿透强制关了，退出分支以前什么都不做
    //    ⇒ 明明工具栏还停在「选择」，批注层却收不到点击、悬浮球也一直是非穿透样式。
    //    这里刻意**不**调 applyToolPenetration()：它末尾的 render() 会多发一次
    //    fire-and-forget 的 fit_dock，与 applyDockBottom 的归位抢时序（实测工具栏
    //    会停在底部居中）。只做「下发 + 记账 + 广播 + 重挖洞」四件轻量事。
    //    ink 侧 exitBlackboard 也会 setThrough(bbPrevThrough)，两者正常路径同值；
    //    若用户在黑板里换过工具，以这里的「当前工具语义」为最终状态。
    const passThrough = current === "select";
    clickThrough = passThrough;
    orb.classList.toggle("through", clickThrough);
    invoke("set_click_through", { enable: passThrough }).catch(() => {});
    emit("click-through", passThrough).catch(() => {});
    syncHole();
  }

  // 🔴 刻意**不**自动切工具（2026-10-10 改）：
  // 早先这里会把「选择」强切成笔，理由是"怕用户进黑板写不上字"。
  // 但黑板下「选择」恰恰是**操作贴图**的形态（移动 / 拉伸），而插入图片之后
  // 第一件事通常就是摆位置 —— 自动切笔等于把用户刚要用的工具抢走。
  // 保持当前工具不动即可：原来停在「选择」就能立刻摆图，停在笔就能立刻写字。
  //
  // 🔴 这里**刻意不再补 render()**：applyDockBottom 内部已经 render + fitToContent，
  //    再补一次等于多发一个 fire-and-forget 的 fit_dock，与归位用的
  //    fitToContent(0, orbHome) 抢时序 —— 实测（2026-10-07）会让退出黑板后
  //    工具栏停在「底部居中」而不是回到原来的右下角悬浮位。PPT 分支也没补。
  syncExitOrb();
});

/** 本次放映是否启用了内置批注器（后端 PPT_ANNOTATOR 是唯一真源）。
 *  放映默认 false ⇒ 工具栏/悬浮球藏；点侧边栏按钮置 true ⇒ 球出来。 */
let pptAnnotOn = false;

/** PPT 放映时是否隐藏主工具栏（含悬浮球）。
 *  🔴 2026-11-25 改成跟随后端批注器总闸，不再看设置里的 pptHideToolbar：
 *  放映一律默认隐藏（窗口也被后端 hide），只有点了「内部批注器」才让 #dock 可见。
 *  否则会出现「后端 show 了窗口、CSS class 还藏着 #dock ⇒ 球出不来」的自相矛盾。 */
function applyPptBar() {
  const hide = pptActive && !pptAnnotOn;
  const changed = stack.classList.contains("ppt-hide-toolbar") !== hide;
  stack.classList.toggle("ppt-hide-toolbar", hide);
  // 「退出放映」按钮的显隐也收敛在这里 —— 与 ppt-hide-toolbar 同源，
  // 因为两者都是"仅放映态"的可见性，放一起就不会出现
  // 「工具栏藏了但退出按钮还杵着」这类自相矛盾的状态。
  // ⚠️ 反过来也要注意：ppt-hide-toolbar 生效时整个 #dock 被 display:none，
  // 所以这个按钮**也会跟着一起消失** —— 那正是「翻页小窗里还有一枚」的意义。
  pptExit.classList.toggle("on", pptActive);
  // 🔴 12-19 修「点内部批注器后没有显示工具栏」：
  //   进放映时 applyPptState 先调 fitToContent(0)（setTimeout 0），随后 applyPptBar
  //   同步加上 ppt-hide-toolbar ⇒ 定时器量到的 #stack 是 display:none 后的 0×0，
  //   fit_dock 按 60px 下限把 dock 窗口缩成 60×60 物理像素（300% 下 ≈ 20px 逻辑，
  //   等于看不见）。之后点「内部批注器」只摘 class、没人重新贴合窗口 ⇒ 窗口一直
  //   是 60×60，工具栏怎么都出不来。所以显隐一旦翻转就必须重新量内容贴合窗口。
  //   （隐藏分支的 fitToContent 会被自身守卫跳过，只保留窗口原尺寸。）
  if (changed) fitToContent(0);
}

// 后端在「进放映 / 退出放映 / 点内部批注器」三条路径都会广播，这里统一同步。
listen("ppt-annotator-changed", (event) => {
  const on = event && event.payload && typeof event.payload.on === "boolean"
    ? event.payload.on
    : false;
  if (on === pptAnnotOn) return;
  pptAnnotOn = on;
  applyPptBar();
});

/** PPT 放映时的置底策略（三态）：true=强制置底 false=强制悬浮 null=继承当前设置不干预 */
function pptBottomWish() {
  if (settings.pptDockBottom === "on") return true;
  if (settings.pptDockBottom === "off") return false;
  return null;
}

/**
 * 🔴🔴 **放映态去抖**（2026-10-25 修 B3「工具栏隐藏时隐时现」）。
 *
 * `ppt-state` **每 500ms 就发一次**（后端轮询，不是只在翻转时），
 * 而里面 `active` 会因单轮误判（COM 读失败一拍、M1 抓到我们自己的工具栏…）
 * 短暂翻 true 又 false。真假交替时：
 *   active=true  → 工具栏藏起来、dock 挪到左上角
 *   active=false → 工具栏又冒出来、dock 挪回右下角
 * ⇒ 用户看到的就是「工具栏时隐时现」，而且每次进出放映都来一遍。
 *
 * 后端已加**进出对称迟滞**（进入也要连续 2 轮），但前端这层去抖是**双保险**：
 * 它吸收的是「任何来源的单轮抖动」，不依赖后端判据有多准。
 *
 * 做法：收到 ppt-state 不立即应用，**延迟 250ms** 再应用；期间来的新状态会
 * **覆盖**掉待应用的那个（只应用最后一次）—— 抖动被抹平，真变化仍然只延迟 250ms。
 */
let pptStateTimer = null;

/**
 * 退出 PPT 放映 ⇒ **强制**回到「让路」态：穿透开 + 选择工具 + 墨迹隐藏。
 *
 * 🔴 为什么必须"强制"而不是"恢复放映前"（A萌菌 2026-12-02 报障，P0）：
 *   放映期间用户多半切到笔 / 橡皮写字（非穿透），退出放映后这层全屏批注层
 *   仍然是实心的 ⇒ 桌面上的每一次点击都被它吃掉，整台电脑像死机，
 *   必须在悬浮球上点一下才能恢复。退出放映 = 回到"正常用电脑"，
 *   所以这里统一收敛到「选择 = 穿透（让路）」这个语义。
 *
 * 🔴 为什么只靠后端补不行：退出边沿后端会把 ink 从隐藏 `show()` 出来，
 *   而 tao 的 `show()` 会按自己的 WindowFlags 整体重写 GWL_EXSTYLE、抹掉
 *   `WS_EX_TRANSPARENT`（详见 lib.rs 的 `INK_CLICK_THROUGH` 注释）。
 *   后端已按"期望态"补了一刀；这里再下发一次，既修正前端的本地记账
 *   （clickThrough / current），也保证「工具 / 球样式 / 穿透」三者一致。
 *
 * 复用现成的状态量，不另设真源：
 *   · `current = "select"` —— 「穿透开 = 选择」的不变式（见 applyToolPenetration）；
 *   · `clickThrough = true` —— 悬浮球的穿透样式；
 *   · `ink-visible = false` —— 让路时不显示批注（之后选笔会重新显出来）；
 *   · `panel = null` —— 让路态不该有上方面板杵着。
 * 先改本地状态再 render、最后才 invoke/emit：即便命令失败，界面也不会停在
 * 「笔亮着但点不动」这种自相矛盾的状态。
 */
function forcePassThroughAfterShow() {
  current = "select";
  panel = null;
  clickThrough = true;
  render();
  invoke("set_click_through", { enable: true }).catch((err) => {
    jsError(`退出放映恢复穿透失败：${err}`);
  });
  // ink 侧要跟着切：工具语义、穿透态、墨迹显隐三件事都广播一遍。
  emit("tool-change", "select").catch(() => {});
  emit("click-through", true).catch(() => {});
  emit("ink-visible", false).catch(() => {});
  // 形态 / 锚点变化后让批注层重新挖洞（见 syncHole 的说明）。
  syncHole();
}

listen("ppt-state", (event) => {
  const s = (event && event.payload) || {};
  const active = !!s.active;

  // 去抖：把这次状态挂起，250ms 内的后续状态会覆盖它
  if (pptStateTimer) clearTimeout(pptStateTimer);
  pptStateTimer = setTimeout(() => {
    pptStateTimer = null;
    applyPptState(active);
  }, 250);
});

/** 真正应用放映态（显隐 / 置底 / 挪位置）。原 ppt-state 处理的正文。 */
function applyPptState(active) {
  const wasActive = pptActive;

  // 先把放映态落到本地：这样后面 syncExitOrb 依据的是「最终态」，
  // 不会出现「按旧态下一道命令、再按新态下一道」的两条异步命令互相打架。
  pptActive = active;

  if (active && !wasActive) {
    // 进入放映：按三态策略决定是否置底，记录原状态以便退出还原
    pptPrevBottomMode = bottomMode;
    const wish = pptBottomWish();
    if (wish !== null && bottomMode !== wish) {
      bottomMode = wish;
      applyDockBottom(); // 内部末尾会调 syncExitOrb
    } else {
      // 🔴 换锚点必须**重新贴合**才生效（fit_dock 才会按新锚点重算坐标）。
      //   不调的话窗口还停在右下角，照样压在翻页小窗上（用户反馈的
      //   「翻页器 UI 不对」，真因是位置重叠，不是 CSS）。
      fitToContent(0);
    }
  } else if (!active && wasActive) {
    // 退出放映：还原置底状态，取消隐藏工具栏
    if (bottomMode !== pptPrevBottomMode) {
      bottomMode = pptPrevBottomMode;
      applyDockBottom();
    } else {
      // 同上：锚点从 topleft 换回右下角，要重新贴合一次
      fitToContent(0);
    }
    stack.classList.remove("ppt-hide-toolbar");
    // 🔴🔴 退出放映必须**自动**开回穿透（A萌菌 2026-12-02 报障，P0）。
    //    放映期间切到笔 / 橡皮后，批注层是全屏实心的；退出后若什么都不做，
    //    桌面上的点击全被它吃掉，用户必须点一下悬浮球才能用电脑。
    //    详见 forcePassThroughAfterShow 的完整说明。
    forcePassThroughAfterShow();
  }

  applyPptBar();

  // 特例：放映 + 置底时隐藏那个带关机图标的退出球（PPT 全屏里不该杵个退出球）。
  // 唯一决策点在这里，杜绝与 applyDockBottom 的异步竞态。
  syncExitOrb();
}
// 设置数据（settings）仍留在工具栏：主题色和明暗工具栏自己也要用。
// 但设置**界面**已经搬到独立窗口 settings.html，这里不再有任何设置 UI 的引用。
const swatches = document.getElementById("swatches");
const widths = document.getElementById("widths");

const COLORS = [
  "#E24B4A", "#2C2C2A", "#EF9F27", "#FAC775",
  "#185FA5", "#378ADD", "#3B6D11", "#97C459",
  "#D4537E", "#5DCAA5", "#888780", "#FFFFFF",
];
const WIDTHS = [2, 4, 9];

// 默认收起：启动时只留一颗球，需要时再展开。
// 收起态同时也是「让路」状态（隐藏墨迹 + 穿透），不占屏幕。
let collapsed = true;
// 默认工具设为「选择」。在这套设计里「选择 = 穿透（让路）」，
// 与启动默认穿透保持一致——否则会出现「默认穿透、但选择器停在笔上」的状态错乱。
let current = "select";
let clickThrough = false;
/**
 * 当前打开的上方面板，**同时只允许一个**。
 *
 * 以前「选色 / 橡皮 / 更多 / 草稿」各用一个布尔量，开一个不会关掉另一个，
 * 于是几块 popover 在 #stack 里纵向堆成一摞（叠叠乐）。
 * 收敛成单一枚举后，互斥是这个类型本身保证的，
 * 不需要在每个按钮的点击处理里逐个写 `xxxOpen = false`。
 *
 * 取值：null | "pen"（色板）| "eraser"（滑动清除）| "more" | "drafts" | "inkselect"（选择笔迹卡）
 */
let panel = null;
/** 当前是否处于冻结态（由批注层回传，仅用于按钮文案） */
let frozen = false;
/** 历史草稿清单，来自后端 list_drafts */
let drafts = [];
/** 设置项（与后端 settings.json 对齐）。开机自启状态不在这里——
 *  它的真身是注册表，由设置窗口每次打开时现查。 */
let settings = { ...DEFAULT_SETTINGS };

/**
 * 工具栏自动置底模式：开启后 dock 窗口钉在屏幕底部中央（类似希沃白板），
 * 而不是悬浮球右上角；同时隐藏「更多」按钮（底部模式不提供该入口）。
 * 由设置 dockBottom 驱动，启动时与 settings-changed 广播都会同步。
 */
let bottomMode = false;
// 进入底部模式前，悬浮球的「家」（dock 窗口的物理坐标）。
// 切回悬浮球模式时把球恢复到这里，而不是留在底部中央；
// 首次进入若用户没拖过，记下的就是默认右下角，作为兜底。
let orbHome = null;
/**
 * 进入底部模式前的「收起态」，退出时还原。
 * 底部模式 = 一条底部工具栏，**必须展开**；若进置底时 dock 还是收起的（只剩球），
 * 球又被 orb-hidden 藏了 → 屏幕上什么都不显示（实机反馈：「没提前展开就不显示工具栏」）。
 */
let bottomPrevCollapsed = null;

/**
 * 退出置底球（带关机图标的小球）的**唯一**显隐决策点。
 *
 * 期望：仅「置底模式 且 非放映 且 非黑板」时才显示 ——
 *   放映中要藏起来（PPT 全屏里不该杵个退出球）；
 *   黑板模式下右下角让位给「保存批注」，同样不显示（黑板自己的左下角有「退出」）。
 *
 * 【为什么必须收敛到一处】之前 applyDockBottom（进置底 → set_exit_orb(true)）与
 * ppt-state 处理器（放映+置底 → set_exit_orb(false)）各调一次，两个都是**异步
 * fire-and-forget**，谁后落地谁赢 → 实机上 `true` 常赢，球就赖着不走（P0）。
 * 现在各分支都只改状态（bottomMode / pptActive / blackboardActive），
 * 最后统一走这里算一次、下一道命令。
 */
function syncExitOrb() {
  const want = bottomMode && !pptActive && !blackboardActive;
  if (want === lastOrbVisible) return;
  lastOrbVisible = want;
  invoke("set_exit_orb", { visible: want }).catch(() => {});
}

async function applyDockBottom() {
  stack.classList.toggle("bottom-mode", bottomMode);
  // 切到置底模式时如果正开着「更多」弹窗，直接关掉——底部模式没有「更多」入口
  if (bottomMode && panel === "more") panel = null;
  if (bottomMode) {
    // 进底部模式：隐藏悬浮球（不粘工具栏），临时把它的比例压到 50%，
    // 并记录当前窗口位置作为「家」（默认即右下角）。球虽被隐藏，
    // 但状态（50% + 右下角锚点）已设好，切回时回到原位置而非右下角。
    // 🔴 只在**真正从悬浮态切进底部**的这一刻记录「家」。
    //    判据用 bottomPrevCollapsed === null（它在退出底部模式时会被清回 null）——
    //    若已经是底部模式又调一次，窗口坐标是"底部位"，记下来只会把家搬到屏幕底部。
    //
    //    旧版写的是 `if (!orbHome)`：**一辈子只记一次**。于是用户之后拖过球、
    //    或窗口尺寸变过，这个"家"就成了过期值；退出放映 / 退出黑板时按它归位，
    //    表现就是「悬浮球随机移动、甚至跑出屏幕」（10-09 问题 4）。
    if (bottomPrevCollapsed === null) {
      bottomPrevCollapsed = collapsed;
      try {
        const p = await getCurrentWindow().outerPosition();
        orbHome = { x: p.x, y: p.y };
      } catch (_) { /* 读不到就保持 null，切回时不强移 */ }
    }
    collapsed = false;
    stack.classList.add("orb-hidden");
    render();      // 展开横条（applyLayout + fitToContent 一起走）
    fitToContent(0);
  } else {
    // 切回悬浮球模式：恢复球 + 回到「家」的原位置 + 恢复进置底前的收起态
    stack.classList.remove("orb-hidden");
    if (bottomPrevCollapsed !== null) {
      collapsed = bottomPrevCollapsed;
      bottomPrevCollapsed = null;
    }
    // 形态**不走动画**直接落定：bar.hidden 同步生效后，fitToContent 量到的才是
    // 悬浮态尺寸。若走动画（bar.hidden 延迟 ANIM_MS 才生效），量到的仍是置底宽条
    // 尺寸，会把球按错误的尺寸/位置钉出去（实机：退出放映后球飞出屏幕）。
    lastCollapsed = collapsed;                 // 阻止 render 再触发一次带延迟的 applyLayout
    applyLayout(false);
    orb.classList.toggle("through", clickThrough);
    updateDockTint();
    // 先按悬浮尺寸改窗口，再精确钉回「家」——一步原子完成（见 fit_dock 的 ox/oy）
    fitToContent(0, orbHome);
  }
  // 退出球的显隐统一由 syncExitOrb 决定（见其说明，消除与 ppt-state 的调用竞态）
  syncExitOrb();
}

// ⑪ 工具栏跟随笔色：当前笔色。色板点击时本地直接更新（emit 回声真机不可靠，
// ink 窗口那头才真正依赖这个事件）。
let penColor = "#E24B4A";

/** 与 CSS 里 #stack 的 right / bottom 保持一致 */
const GUTTER = 14;
/** 与 CSS 里 #bar 的 transition 时长保持一致 */
const ANIM_MS = 200;

// ── 色板：颜色 ────────────────────────────────────────────────
COLORS.forEach((color, index) => {
  const cell = document.createElement("i");
  cell.style.background = color;
  if (color === "#FFFFFF") cell.style.borderColor = "rgba(0,0,0,0.18)";
  if (index === 0) cell.classList.add("on");
  cell.addEventListener("click", () => {
    swatches.querySelectorAll("i").forEach((el) => el.classList.remove("on"));
    cell.classList.add("on");
    // ⑪：本地立刻更新染色，不等事件回声（真机证明 emit 回声不可靠）
    penColor = color;
    updateDockTint();
    emit("pen-color", color).catch(() => {});
  });
  swatches.appendChild(cell);
});

// ── ⑪ 工具栏跟随笔色 ──────────────────────────────────────────
// 只有「笔」工具的选中块（.tool.on 实填）跟随当前笔色，一眼看出当前墨色。
// 「橡皮」选中块保持全局主题色（A萌菌 09-25：橡皮不跟笔色）。玻璃层保持中性。
function hexToRgb(hex) {
  const c = String(hex).replace("#", "");
  const full = c.length === 3 ? c.split("").map((x) => x + x).join("") : c;
  const n = parseInt(full, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
/** 感知亮度，0(黑)~1(白)。 */
function isLight(hex) {
  const [r, g, b] = hexToRgb(hex);
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
}
function updateDockTint() {
  const root = document.documentElement;
  // mix(A, B, t)：t 是 A 的占比。给 A(笔色)占比 ~0.9，得到「纯净笔色略加深」的选中块。
  root.style.setProperty("--tool-active", mix(penColor, "#000000", 0.9));
  root.style.setProperty("--tool-active-hover", mix(penColor, "#000000", 0.8));
  root.style.setProperty("--tool-active-press", mix(penColor, "#000000", 0.7));
  // 文字前景：浅色笔（接近白）用深色字，否则白字保证对比度
  root.style.setProperty("--tool-active-fg", isLight(penColor) > 0.7 ? "#1A1A1A" : "#FFFFFF");
  updateOrbStroke(); // 悬浮球边缘同步跟随笔色（仅笔模式下）
}
// 悬浮球(#orb)边缘描边：笔模式下跟随当前笔色，其余（橡皮 / 选择 / 穿透）回退全局主题色。
// 穿透态由 #orb.through 用 2px 主题色描边兜底，这里回退即可，不冲突。
function updateOrbStroke() {
  const root = document.documentElement;
  const orb = document.getElementById("orb");
  const through = orb && orb.classList.contains("through");
  if (current === "pen" && !through) {
    // 与笔选中块同源：纯净笔色略加深
    root.style.setProperty("--orb-stroke", mix(penColor, "#000000", 0.9));
    root.style.setProperty("--orb-stroke-strong", mix(penColor, "#000000", 0.72));
  } else {
    root.style.removeProperty("--orb-stroke");
    root.style.removeProperty("--orb-stroke-strong");
  }
}
// 笔色变化时兜底刷新（主路径是色板点击里的本地更新）
listen("pen-color", (event) => {
  penColor = String(event.payload);
  updateDockTint();
});

// ── 色板：笔锋粗细 ────────────────────────────────────────────
WIDTHS.forEach((width, index) => {
  const btn = document.createElement("button");
  const dot = document.createElement("i");
  dot.style.width = width + 3 + "px";
  dot.style.height = width + 3 + "px";
  btn.appendChild(dot);
  if (index === 0) btn.classList.add("on");
  btn.addEventListener("click", () => {
    widths.querySelectorAll("button").forEach((el) => el.classList.remove("on"));
    btn.classList.add("on");
    emit("pen-width", width).catch(() => {});
  });
  widths.appendChild(btn);
});

/**
 * 让窗口尺寸贴合内容。
 *
 * dock 窗口的透明区域在**命中测试上是实心的**，会吃掉那一片的鼠标事件，
 * 表现为「工具栏附近的墨迹擦不掉」。把窗口缩到刚好包住内容，空白区域就不存在了。
 *
 * 尺寸直接量 #stack（它在 CSS 里 right/bottom 各留了 GUTTER），
 * 所以「收起 / 展开 / 带弹窗」三种形态不必各自维护一套尺寸常量。
 * 用 offsetWidth 而不是 getBoundingClientRect：前者是布局尺寸，
 * 不会被 #bar 展开动画的 transform: scaleX 干扰。
 */
let sizeTimer = null;
/**
 * 让窗口尺寸贴合内容。
 * @param delay 去抖毫秒
 * @param pin   可选 `{x,y}`（物理坐标）：给了就「先按内容改尺寸、再钉到该点」，
 *              对应后端 fit_dock 的 ox/oy。用于从底部模式切回悬浮球时精确归位——
 *              若只调 set_dock_position，fit_dock 会拿旧的置底宽条尺寸做右下角锚点
 *              换算，把球推出屏幕右缘（实机：退出放映后球不见了，程序还在）。
 */
/**
 * 让批注层在工具栏所在矩形上「挖洞」，保证工具栏**永远可点**。
 *
 * 为什么非穿透态也必须调：批注层是全屏**实心**窗口（透明只走 DWM，命中测试仍是实心）。
 * 穿透态它不吃点击，工具栏本来就点得到；但**笔 / 橡皮（非穿透）态**它会整块盖住工具栏，
 * 于是「收起后限时再点悬浮球清屏」在笔/橡皮模式下失灵——第二下点击被 ink 吃掉了
 * （实机反馈：该功能「只有穿透模式才支持」，就是这个原因）。
 * 所以形态 / 尺寸一变就要重新挖一次洞。
 */
let holeTimer = null;
function syncHole() {
  clearTimeout(holeTimer);
  holeTimer = setTimeout(() => {
    // 🔴 黑板模式**不挖洞，改成撤销挖洞**（2026-10-10 修「工具栏周围有一圈透明」）：
    // ink 窗口此时承载着**不透明**的灰绿底色，挖掉 dock 那一块就会变成透明、直接
    // 露出桌面。而黑板期间根本不需要这个洞 —— dock 是 ink 的 owned window，
    // 机制上就永远浮在 ink 之上，不挖也能点到。
    // 判断放在这里（一处覆盖所有调用点），别散到各个调用方去。
    invoke(blackboardActive ? "clear_ink_hole" : "sync_ink_hole").catch(() => {});
  }, 60);
}

function fitToContent(delay = 20, pin = null) {
  clearTimeout(sizeTimer);
  sizeTimer = setTimeout(() => {
    // 🔴 12-19：PPT 隐藏工具栏期间不要量尺寸 —— #dock 是 display:none，#stack 量到 0×0，
    //     fit_dock 会按 60px 下限把 dock 窗口缩成 60×60（之后点内部批注器窗口再也回不来）。
    //     隐藏态保持原窗口尺寸即可，重新显示时 applyPptBar 会调 fitToContent 重新贴合。
    if (stack.classList.contains("ppt-hide-toolbar")) return;
    // 🔴 12-18 黑板模式真贴底：底部模式下 #stack 死贴窗口边（CSS bottom:0/right:0），
    //    窗口尺寸不再 + GUTTER，否则窗口底边在屏幕底、条底下仍悬 14px。
    const g = bottomMode ? 0 : GUTTER;
    const width = stack.offsetWidth + g;
    const height = stack.offsetHeight + g;
    invoke("fit_dock", {
      width,
      height,
      // 🔴 三种锚点，**互斥**（2026-10-11）：
      //   topleft      —— PPT 放映态。翻页小窗占着屏幕左下+右下两角，
      //                  而 dock 悬浮球默认也在右下角 ⇒ 直接压在上面，
      //                  实测截图里翻页器 UI 整个被盖住。放映时挪到左上角避开。
      //   bottomcenter —— 置底模式（底部居中）。
      //   默认          —— 右下角锚点。
      // 优先级：置底 > 放映，置底时本来就是横条居中，不存在与翻页器抢角。
      anchor: bottomMode ? "bottomcenter" : pptActive ? "topleft" : "bottomright",
      ox: pin ? pin.x : null,
      oy: pin ? pin.y : null,
    }).catch(() => {});
    // 尺寸/位置变了 → 让批注层重新挖洞（见 syncHole 说明）
    syncHole();
    // 贴底居中时把工具条占用的真实高度告诉批注层：那边据此把 toast 提示上移，
    // 避免提示气泡压在工具栏下面（两个窗口各自算会因缩放/显隐而对不上）。
    const bottomH = bottomMode ? (dockEl.offsetHeight || 0) : 0;
    emit("dock-bottom-metrics", { bottom: bottomMode, height: bottomH, scale: currentUiScale }).catch(() => {});
  }, delay);
}

/**
 * 展开 / 收起的过渡。
 *
 * 关键顺序是「动画和窗口缩放不同时进行」，否则内容会被窗口边缘裁掉，
 * 观感就是「卡一下、然后跳出来」：
 * - 展开：先把窗口撑大 → 再播生长动画
 * - 收起：先播淡出 → 动画结束后再缩窗口
 *
 * 另外 fit_dock 是按右下角对齐定位的（x+w、y+h 恒定），窗口尺寸怎么变，
 * 球在屏幕上的位置都不动 —— 这正是「球不动、横条从球左侧生长」的实现基础。
 */
function applyLayout(animate) {
  // 玻璃层（#dock::before）要跟着收起/展开切换形状：
  // 收起时收成圆形、与悬浮球完全重合，否则会露出一块圆角矩形玻璃的边，
  // 看起来就是「半透明圆叠在半透明矩形上」的重影。
  dockEl.classList.toggle("is-collapsed", collapsed);
  if (collapsed) {
    bar.classList.add("leaving");
    if (animate) {
      setTimeout(() => {
        bar.hidden = true;
        orb.classList.add("solo");
        fitToContent(0);
      }, ANIM_MS);
    } else {
      bar.hidden = true;
      orb.classList.add("solo");
      fitToContent(0);
    }
    return;
  }

  bar.hidden = false;
  orb.classList.remove("solo");
  bar.classList.add("leaving"); // 先摆回「未展开」的起点
  void bar.offsetWidth; // 强制 reflow，让浏览器把这个值记成过渡起点
  fitToContent(0);
  setTimeout(() => bar.classList.remove("leaving"), 60);
}

let lastCollapsed = null;

/**
 * 主界面整体缩放：只改 --ui-scale 一个变量，
 * 所有尺寸 token 都乘它（见 dock.html :root），fitToContent 量的是缩放后尺寸，
 * 窗口贴合自动跟上，不用这里算第二套尺寸。
 *
 * 🔴 2026-10-17 更正：上面最后一句原先是**没有兑现的承诺**——改完变量没人贴合窗口，
 * 而两个调用方之后也不再走 fitToContent，于是窗口尺寸与内容脱节。现在函数末尾
 * 显式 fitToContent(0)，承诺才成立。改这段时别把那次调用删掉。
 */
/** 当前工具栏缩放倍率（applyScale 写入）——随 dock-bottom-metrics 广播给 ink，
 *  让批注层里的截图浮条 / 更多菜单 / 退出卡片与 dock 用同一套 --ui-scale。 */
let currentUiScale = 1;

function applyScale(scale) {
  const s = Math.max(0.5, Math.min(2, (Number(scale) || 100) / 100));
  currentUiScale = s;
  document.documentElement.style.setProperty("--ui-scale", String(s));
  // 🔴 缩放改的是**所有尺寸 token** ⇒ 内容尺寸必然变，窗口必须重新贴合（2026-10-17 修）。
  //    旧代码这里什么都不做，只靠上面注释里那句「窗口贴合自动跟上」—— 实测那不成立：
  //    applyScale 的两个调用方（读设置 / 设置窗口改滑块）之后都不会再走 fitToContent，
  //    于是调小 ⇒ 多出来的窗口区域透明、**背后的内容透出来**（看着像"工具栏换行/歪了"），
  //    调大 ⇒ 内容超出窗口被裁掉。fitToContent 内部会顺带 syncHole()，一并把洞重挖。
  fitToContent(0);
}

function render() {
  document.querySelectorAll("[data-tool]").forEach((el) => {
    const name = el.dataset.tool;
    const selectable = name === "select" || name === "pen" || name === "eraser";
    el.classList.toggle("on", selectable && name === current);
  });
  // 一次只显示一块上方面板——互斥由 panel 这个单值本身保证，
  // 不需要在这里判断"别的面板是不是还开着"
  popColor.classList.toggle("show", panel === "pen");
  popClear.classList.toggle("show", panel === "eraser");
  popInkSelect.classList.toggle("show", panel === "inkselect");
  more.classList.toggle("show", panel === "more");
  draftList.classList.toggle("show", panel === "drafts");
  orb.classList.toggle("through", clickThrough);

  if (lastCollapsed !== collapsed) {
    const first = lastCollapsed === null;
    lastCollapsed = collapsed;
    applyLayout(!first); // 首次渲染直接到位，不播动画
  } else {
    fitToContent(); // 弹窗开合改了内容高度，重新贴合
  }
  // ⑪ 工具栏跟随笔色：工具切换 / 收起变化后同步玻璃染色
  updateDockTint();
}

/**
 * 「选择」这个工具的存在意义就是穿透：选中它代表"我要操作底下的东西"。
 * 切换工具始终通过点击工具栏完成，而工具栏永不穿透，所以不会出现
 * "开了穿透就切不回来"的死循环。
 */
async function applyToolPenetration(tool) {
  // 🔴 黑板模式下「选择」**不**开系统级穿透（2026-10-10）：
  // 黑板里这个工具的含义是"操作贴图"（移动 / 拉伸），不是"让路给底层窗口"。
  // 真开了穿透，批注层就收不到任何指针事件 —— 图片拖不动、字也写不了，
  // 现象就是「进了黑板点什么都没反应」。所以穿透开关要跟着这个新语义走。
  const passThrough = tool === "select" && !blackboardActive;
  try {
    await invoke("set_click_through", { enable: passThrough });
    clickThrough = passThrough;
    await emit("click-through", passThrough);
    // 🔴 进入绘制（笔 / 橡皮 = 非穿透）时必须把墨迹显出来。
    // 「墨迹显隐」原本只在悬浮球展开 / 收起时广播（见 orb 的 pointerup）；
    // 但底部模式下没有球可点，若这里不补一发 ink-visible，画布 opacity 会一直
    // 停在启动时广播的 0 → 表现为「点了笔、落了笔，却看不到墨迹」。
    // 语义也自洽：非穿透 = 可以书写 = 墨迹可见。
    if (!passThrough) {
      await emit("ink-visible", true);
    }
    // 切穿透会改变「批注层是否吃点击」，挖洞要跟着更新：
    // 非穿透态下不挖洞的话，全屏批注层会把工具栏整块盖住。
    syncHole();
  } catch (err) {
    console.error("工具联动穿透失败", err);
  }
  render();
}

// 批注层告知「用户已经在画布上动手了」⇒ 收掉上方面板。
// 触发源三个：落笔（beginStroke）、手掌/右键橡皮（enterPalmEraser / enterRightEraser）、
// 穿透开启（setThrough(true)，= 切到「选择」要去操作底层窗口）。
//
// 🔴 **只收面板，不动 `current` 工具**：用户正在用的工具不该被这次通知改变
// （比如正用橡皮，随手点一下画布想试试手感，收个面板就够，别把他切回笔）。
// `panel` 是单一枚举，置 null 即收起，互斥由类型本身保证。
listen("panels-collapse", () => {
  if (panel === null) return; // 本来就没开，别白跑一次布局
  // 🔴 正在拖清屏滑块时**不能收**：手指还按在滑块上，面板一没滑块跟着消失，
  // 这一笔清屏手势就废了（表现为"滑到一半面板突然没了"）。清屏不可逆，
  // 中途被取消比多留一会儿面板糟糕得多。
  if (sliding) return;
  panel = null;
  render();
});

// ── 「退出放映」按钮（仅放映态可见）───────────────────────────
// 🔴 `ppt-exit` 后端早实现了，但**此前前端一处都没发过它** —— 也就是说
//    改这一轮之前根本没有退出放映的入口（只能靠 PPT 自己的 Esc / 点黑屏）。
//    翻页小窗里另有一枚；这里是第二个入口，因为放映中 dock 可能被
//    「隐藏工具栏」设置藏掉，用户未必找得到小窗。
//
// 🔴 **一击即退，不做两步确认**（2026-10-18，A萌菌明确要求：
//    「退出放映按钮不用二次确认，包括工具栏和点页切换」）。
//    原先两步（首点武装、2.5s 内再点才生效）的理由是"误触代价大"，
//    但实测这个代价被高估了：退出放映只是结束放映，PPT 自己还在，
//    重新放映能从当前页继续；而两步让"想退出"这个明确意图多一次摩擦。
//    用户口径优先，故改回单击。
if (pptExit) {
  pptExit.addEventListener("click", () => {
    emit("ppt-exit").catch(() => {});
  });
}

// ── 工具按钮 ─────────────────────────────────────────────────
document.querySelectorAll("[data-tool]").forEach((el) => {
  el.addEventListener("click", () => {
    const name = el.dataset.tool;

    if (name === "undo") {
      // 长按撤销：若本次手势走了「松手清屏」，则抑制普通 click 的 undo，
      // 避免一次操作既清屏又撤销。
      if (undoDidLong) { undoDidLong = false; return; }
      emit("undo").catch(() => {});
      return;
    }
    if (name === "redo") {
      emit("redo").catch(() => {});
      return;
    }
    if (name === "more") {
      // --side 模式：这一个按钮已是「退出程序」，点了直接走完整退出（与托盘一致）。
      if (sideQuitMode) {
        invoke("quit_app").catch((err) => jsError(`退出失败：${err}`));
        return;
      }
      panel = panel === "more" ? null : "more";
      render();
      return;
    }

    // 「选择」：首次点选 = 切到选择（穿透 / 操作贴图）；已选中时再次点击
    // 不换工具，只开关「全选 / 套索」小卡片（12-19）。
    if (name === "select") {
      if (current === name) {
        panel = panel === "inkselect" ? null : "inkselect";
        render();
        return;
      }
      current = name;
      panel = null;
      render();
      emit("tool-change", current).catch(() => {});
      applyToolPenetration(current);
      return;
    }

    // 只有笔和橡皮带自己的弹窗。选到别的工具、或换工具时，
    // 上方面板一律收干净——这是「不叠叠乐」的关键一步。
    const hasPopover = name === "pen" || name === "eraser";
    if (current === name && hasPopover) {
      panel = panel === name ? null : name; // 二次点击：开关自己的弹窗
    } else {
      current = name;
      panel = null;
    }
    render();
    // 批注层必须知道现在是笔、橡皮还是选择，否则它只会一直画线
    emit("tool-change", current).catch(() => {});
    applyToolPenetration(current);
  });
});

// ── 选择笔迹卡：「全选 / 套索」是一次性动作 ──────────────────────
// 点按钮 → 收卡片 → 通知 ink 执行；工具仍停在「选择」，不是常驻子工具。
function fireInkSelectAction(action) {
  panel = null;
  render();
  emit("ink-select-action", action).catch((err) => jsError(`笔迹选择操作发送失败：${err}`));
}
const inkSelAllBtn = document.getElementById("inkSelAll");
const inkSelLassoBtn = document.getElementById("inkSelLasso");
if (inkSelAllBtn) inkSelAllBtn.addEventListener("click", () => fireInkSelectAction("all"));
if (inkSelLassoBtn) inkSelLassoBtn.addEventListener("click", () => fireInkSelectAction("lasso"));

// ── 长按「撤销」= 清屏（松开才触发，而非按住期间）──
// 按住 ≥ 450ms 进入「松手即清屏」态（按钮变红提示），松开 → emit clear-ink；
// 快速点按 → 仍走普通撤销（emit undo）。
// 注意：长按撤销清屏刻意不触发 autoResetAfterClear（与滑动清屏区分，保持用户原意）。
const undoBtn = document.querySelector('[data-tool="undo"]');
let undoPressTimer = null;
let undoArmed = false;     // 已越过长按阈值
let undoDidLong = false;   // 本次手势走了长按清屏，用于抑制随后 click 的普通撤销

undoBtn.addEventListener("pointerdown", (e) => {
  undoDidLong = false;
  undoArmed = false;
  try { undoBtn.setPointerCapture(e.pointerId); } catch (_) {}
  undoPressTimer = setTimeout(() => {
    undoArmed = true;
    undoBtn.classList.add("longPress");
  }, 450);
});
function undoRelease(longFired) {
  clearTimeout(undoPressTimer);
  undoBtn.classList.remove("longPress");
  if (longFired && undoArmed) {
    undoArmed = false;
    undoDidLong = true;
    emit("clear-ink").catch(() => {});
  }
}
undoBtn.addEventListener("pointerup", () => undoRelease(undoArmed));
undoBtn.addEventListener("pointercancel", () => undoRelease(false));

// ── 「更多」面板：保存 / 截图 / AI 面板 / 加载 / 设置 / 退出 ──────
// 冻结已从按钮改为面板顶部的开关横条（单独绑定）
const swFreeze = document.getElementById("swFreeze");
if (swFreeze) {
  swFreeze.addEventListener("click", () => {
    // 不关闭菜单：方便直接看到开关状态变化
    emit("toggle-freeze").catch(() => {});
  });
} else {
  // 容错：拿不到开关只是少一个控件，绝不能连累后面的绑定
  jsError("未找到 #swFreeze —— 页面 HTML 与脚本版本可能不一致");
}

document.querySelectorAll("#more [data-action]").forEach((btn) => {
  btn.addEventListener("click", () => handleMore(btn.dataset.action));
});

// ── 草稿列表：列出历史记录供「加载」选择 ─────────────────────────
/** Unix 秒 → 本地可读时间（后端给的是秒，乘 1000 交给 Date） */
function formatDraftTime(sec) {
  if (!sec) return "未知时间";
  const d = new Date(sec * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function renderDrafts() {
  draftItems.innerHTML = "";
  if (!drafts.length) {
    const empty = document.createElement("div");
    empty.className = "draftEmpty";
    empty.textContent = "还没有保存过草稿";
    draftItems.appendChild(empty);
    return;
  }
  drafts.forEach((d) => {
    // 行容器用 div（不是 button）：里面要塞「⋯」与弹出菜单，button 套 button 非法。
    const item = document.createElement("div");
    item.className = "draftItem";

    const left = document.createElement("div");
    left.className = "dMain";
    const title = document.createElement("div");
    title.className = "dTitle";
    // 有名字就显示名字；没起过名就退回时间（名字为空是常态，不是错误）
    const label = (d.title || "").trim();
    title.textContent = label || formatDraftTime(d.mtime);
    const meta = document.createElement("div");
    meta.className = "dMeta";
    // 🔴 坏草稿要**在列表里就说清楚**（2026-11-01）：不标的话用户点了才知道
    //   加载不出来，白等一场，还会以为是"功能坏了"。
    meta.textContent = d.usable === false
      ? `已损坏（${d.strokes} 笔 · ${(d.size / 1024).toFixed(1)} KB）`
      : `${d.strokes} 笔 · ${(d.size / 1024).toFixed(1)} KB`;
    if (d.usable === false) {
      meta.classList.add("bad");
      item.classList.add("bad");
    }
    // 起过名的行把原始时间挪到第二行，否则名字一改就再也认不出是哪天的
    if (label) {
      const when = document.createElement("div");
      when.className = "dMeta";
      when.textContent = formatDraftTime(d.mtime);
      left.appendChild(title);
      left.appendChild(when);
    } else {
      title.className = "dWhen";
      left.appendChild(title);
    }
    left.appendChild(meta);

    const more = document.createElement("button");
    more.className = "dMore";
    more.type = "button";
    more.textContent = "⋯";
    more.title = "重命名 / 删除";
    more.setAttribute("aria-label", `草稿 ${label || formatDraftTime(d.mtime)} 的更多操作`);

    const menu = document.createElement("div");
    menu.className = "dMenu";
    menu.hidden = true;
    const bRename = document.createElement("button");
    bRename.type = "button";
    bRename.textContent = "重命名";
    const bDel = document.createElement("button");
    bDel.type = "button";
    bDel.textContent = "删除";
    menu.appendChild(bRename);
    menu.appendChild(bDel);

    item.appendChild(left);
    item.appendChild(more);
    item.appendChild(menu);

    // ── 行内重命名（替代原生 prompt，理由同 AI 会话）──
    let editInput = null;
    function finishEdit() {
      item.classList.remove("editing");
      more.textContent = "⋯";
      more.classList.remove("confirm");
      editInput = null;
      // 还原标题：草稿对象在重命名成功后才更新，这里先用「起过名的退回时间、
      // 没起过的保持原样」的近似值，等 refreshDrafts() 回来再定稿
      const cur = (d.title || "").trim();
      title.textContent = cur || formatDraftTime(d.mtime);
      if (cur) title.className = "dTitle";
      else title.className = "dWhen";
    }
    function commitRename() {
      if (!item.classList.contains("editing")) return;
      const val = (editInput ? editInput.value : "").trim();
      finishEdit();
      if (val === (d.title || "").trim()) return; // 没改就不打扰后端
      invoke("rename_draft", { name: d.name, title: val })
        .then(() => {
          draftToast(val ? `已重命名为「${val}」` : "已取消命名", false);
          return refreshDrafts();
        })
        .catch((e) => {
          jsError(`重命名失败：${e}`);
          draftToast(`重命名失败：${e}`, true);
        });
    }
    function startEdit() {
      item.classList.add("editing");
      title.innerHTML = "";
      title.className = "dTitle";
      const input = document.createElement("input");
      input.className = "dEdit";
      input.type = "text";
      input.value = d.title || "";
      input.placeholder = "给这份笔迹起个名";
      title.appendChild(input);
      editInput = input;
      more.textContent = "✓";
      more.classList.add("confirm");
      input.focus();
      input.select();
      input.addEventListener("keydown", (ke) => {
        if (ke.key === "Enter") { ke.preventDefault(); commitRename(); }
        else if (ke.key === "Escape") { ke.preventDefault(); finishEdit(); }
      });
      input.addEventListener("blur", () => commitRename());
    }

    // 点主区域 = 加载这份草稿（编辑态下忽略，避免误触）
    item.addEventListener("click", (ev) => {
      if (item.classList.contains("editing")) return;
      if (ev.target === more || menu.contains(ev.target)) return;
      // 坏草稿直接拦下并说明原因，不去白跑一趟（后端也会拒，但那就晚了）
      if (d.usable === false) {
        draftToast("这份草稿已损坏，无法加载", true);
        return;
      }
      panel = null;
      render();
      // 加载的结果由 ink 回来告知（ink-load-done / ink-load-failed），
      // 这里先给一句"正在加载"——否则点击后毫无反馈，用户会以为没点上。
      draftToast("正在加载…", false);
      emit("request-load", { name: d.name }).catch(() => {});
    });
    // ⋯ = 弹菜单；编辑态下 = 确认重命名
    more.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (item.classList.contains("editing")) { commitRename(); return; }
      closeDraftMenu();
      menu.hidden = !menu.hidden;
      if (!menu.hidden) openDraftMenu = menu;
    });
    bRename.addEventListener("click", (ev) => {
      ev.stopPropagation();
      menu.hidden = true;
      openDraftMenu = null;
      startEdit();
    });

    // 删除：两步确认（同 AI 会话）。草稿删了就没了，所以首点只武装、不删。
    let delArmed = false;
    let delTimer = null;
    bDel.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (!delArmed) {
        delArmed = true;
        bDel.textContent = "确认删除？";
        bDel.style.color = "var(--danger, #A32D2D)";
        delTimer = setTimeout(() => {
          delArmed = false;
          bDel.textContent = "删除";
          bDel.style.color = "";
        }, 3000);
        return;
      }
      clearTimeout(delTimer);
      delArmed = false;
      bDel.textContent = "删除";
      bDel.style.color = "";
      menu.hidden = true;
      openDraftMenu = null;
      invoke("delete_draft", { name: d.name })
        .then(() => {
          draftToast("已删除该草稿", false);
          return refreshDrafts();
        })
        .catch((e) => {
          jsError(`删除失败：${e}`);
          draftToast(`删除失败：${e}`, true);
        });
    });

    draftItems.appendChild(item);
  });
}

/** 当前打开的草稿菜单（同一时刻只允许一个，与 AI 会话一致）。 */
let openDraftMenu = null;
function closeDraftMenu() {
  if (openDraftMenu) openDraftMenu.hidden = true;
  openDraftMenu = null;
}
// 点面板空白处收起菜单；点「⋯」本身不收（那是它的开关）。
document.addEventListener("pointerdown", (e) => {
  if (!openDraftMenu) return;
  if (openDraftMenu.contains(e.target)) return;
  if (e.target.classList && e.target.classList.contains("dMore")) return;
  closeDraftMenu();
});

/** 草稿操作的提示条。失败必须有 —— 只落日志等于让用户面对"按了没反应"。 */
const dToast = document.getElementById("dToast");
let dToastTimer = null;
function draftToast(msg, isErr) {
  if (!dToast) return;
  dToast.textContent = msg;
  dToast.classList.toggle("err", !!isErr);
  dToast.classList.add("show");
  if (dToastTimer) clearTimeout(dToastTimer);
  dToastTimer = setTimeout(() => dToast.classList.remove("show"), 2600);
}

// 加载草稿的结果回执（2026-11-01）。
// 🔴 **必须有回执**：加载是跨窗口的异步链（dock → ink → 读文件 → 解析 → 重绘），
//   链上任何一环出问题，用户看到的都是"点了加载，屏幕上什么都没发生"。
//   而墨迹画在**另一个窗口**（ink）上，dock 根本不知道成没成 ——
//   不回报就等于"加载功能坏了"。
listen("ink-load-done", (e) => {
  const n = (e && e.payload && e.payload.strokes) || 0;
  draftToast(`已加载 ${n} 笔笔迹`, false);
});
listen("ink-load-failed", (e) => {
  const why = (e && e.payload && e.payload.why) || "未知原因";
  draftToast(`加载失败：${why}`, true);
});

/** 重新拉清单并重绘（重命名 / 删除后调用）。 */
async function refreshDrafts() {
  try {
    drafts = (await invoke("list_drafts")) || [];
  } catch (err) {
    jsError(`获取草稿列表失败：${err}`);
    drafts = [];
  }
  renderDrafts();
  render(); // 内容高度变了 → 重新贴合窗口
}

/** 拉取草稿清单并展开列表面板 */
async function openDraftList() {
  // 【顺序很重要】先把面板打开、给用户立即反馈，再去拉列表。
  // 之前是先 await list_drafts 再开面板 —— invoke 一旦慢或者挂住，
  // 用户看到的就是"点了加载毫无反应"，而且连错误都没有。
  panel = "drafts";
  renderDrafts();
  render();
  try {
    drafts = (await invoke("list_drafts")) || [];
  } catch (err) {
    jsError(`获取草稿列表失败：${err}`);
    drafts = [];
  }
  renderDrafts();
  render(); // 列表内容变了 → 高度变了 → 重新贴合窗口
}

// ── 主题 ──────────────────────────────────────────────────────
// 主题色 / 明暗的应用逻辑在 src/theme.js，与设置窗口共用同一份——
// 两边各写一份的话，迟早有一天算出来的颜色对不上。

/**
 * 设置在独立窗口里被改动后同步过来。
 *
 * 落盘由设置窗口负责，工具栏只负责跟着变——
 * 主题是全局的，两个窗口必须一致，否则会出现"设置里是蓝色、工具栏还是绿色"。
 */
listen("settings-changed", async (event) => {
  const next = event.payload;
  if (!next) return;
  settings = { ...settings, ...next };
  applyTheme(settings);
  if (typeof next.toolbarScale === "number") applyScale(next.toolbarScale);
  // 自动置底：设置里开关一变，立即切换模式并重排窗口位置
  // （黑板模式 / 放映中且策略非「继承」时让路：这两者都在临时接管置底状态，
  //  此时跟着设置切会把黑板/放映的临时策略顶掉，退出后还原到错误的状态）
  if (
    typeof next.dockBottom === "boolean" &&
    !blackboardActive &&
    !(pptActive && pptBottomWish() !== null)
  ) {
    bottomMode = next.dockBottom;
    await applyDockBottom();
    render();
  }
  // PPT 隐藏工具栏：开关一变，立即按当前放映态重新应用显隐
  if (typeof next.pptHideToolbar === "boolean") {
    applyPptBar();
  }
  // PPT 置底策略：放映中切换策略立即生效（继承 = 还原进放映前的状态）
  if (typeof next.pptDockBottom === "string" && pptActive) {
    const wish = pptBottomWish();
    if (wish === null) {
      if (bottomMode !== pptPrevBottomMode) { bottomMode = pptPrevBottomMode; applyDockBottom(); render(); }
    } else if (bottomMode !== wish) {
      bottomMode = wish;
      applyDockBottom();
      render();
    }
  }
});

/** 启动时读设置并应用（读不到就用默认值，绝不让设置项挡住启动） */
async function loadSettings() {
  try {
    const raw = await invoke("get_settings");
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    settings = { ...settings, ...(parsed || {}) };
  } catch (err) {
    console.error("读取设置失败，用默认值", err);
  }
  applyTheme(settings);
  applyScale(settings.toolbarScale ?? settings.scale ?? 100);
  // 自动置底：读到的设置若含该开关，立即套用（启动即底部中央，避免先闪右下角）
  if (typeof settings.dockBottom === "boolean") {
    bottomMode = settings.dockBottom;
    await applyDockBottom();
  }
  // 延时向批注层索要一次真实冻结态，校正「更多」里冻结按钮的文案
  // （避免启动时序让 dock 错过初始广播，导致按钮显示和实际不符）。
  setTimeout(() => emit("request-freeze-state").catch(() => {}), 400);
}

/**
 * 打开设置——它是**独立窗口**，不再是叠在工具栏上的一块 popover。
 *
 * 工具栏因此回到"只有一层"的形态（不会再和弹窗堆在一起），
 * 设置这边也终于有地方放得下完整的一页，不用挤在 288px 宽的小面板里。
 */
function openSettings() {
  panel = null; // 顺手把工具栏上的面板收干净
  render();
  // 失败必须落进后端日志：`console.error` 在真机上看不到，
  // 上次「点了设置没反应」就是因为错误只进了 console，现场什么都查不到。
  invoke("open_settings_window").catch((err) =>
    jsError(`打开设置窗口失败：${err}`)
  );
}

async function handleMore(action) {
  switch (action) {
    case "save":
      panel = null;
      render();
      emit("request-save").catch(() => {});
      break;
    case "screenshot":
      panel = null;
      render();
      emit("request-screenshot").catch(() => {});
      break;
    case "load":
      // 不再盲加载「最近一份」——先把历史列出来让用户挑
      await openDraftList();
      break;
    // 🔴 11-14：「AI 面板」「退出」两张卡片已从 #more 移除，对应 case 一并删除。
    // 🔴 12-18：「设置」也移除（A萌菌口径：指 dock 工具栏的「更多」，不是黑板「更多」）。
    //    open_ai_window / quit_app / open_settings_window 命令保留（其它入口/探针仍可 invoke）；
    //    openSettings() 仍供 open-settings 事件（其它窗口/托盘）调用。
  }
}

// 草稿列表的「返回」：退回普通工具栏状态
const draftBack = draftList ? draftList.querySelector('[data-draft="back"]') : null;
if (draftBack) {
  draftBack.addEventListener("click", () => {
    panel = null;
    render();
  });
} else {
  jsError("未找到草稿列表的「返回」按钮");
}

// 设置项的交互（主题色 / 明暗 / 自动冻结 / 开机自启 / 桌面快捷方式）已整体迁到
// 独立设置窗口 settings.html + src/settings.js，工具栏不再关心这些控件。

// 批注层把冻结状态回传过来，用来切换按钮文案（冻结 / 解冻）
function applyFreezeState(b) {
  frozen = b === true;
  if (!swFreeze) return; // 没有开关时不报错，只是不同步显示
  swFreeze.classList.toggle("on", frozen);
  swFreeze.setAttribute("aria-checked", frozen ? "true" : "false");
}
listen("freeze-state", (event) => applyFreezeState(event.payload));

// ── 滑动清除笔迹 ─────────────────────────────────────────────
const slideTrack = popClear.querySelector(".slide");
const slideKnob = slideTrack.querySelector("i");
let sliding = false;
/** 终点与上限在 pointerdown 时一次性锁定（见下方注记）。 */
let slideMax = 0;
let slideGoal = 0;

function resetKnob() {
  sliding = false;
  slideTrack.classList.remove("dragging");
  slideKnob.style.transform = "";
}

/**
 * 量一次滑轨的有效行程。
 * 为什么在 pointerdown 时锁定、而不是每个 move 都现算：
 * `track.width` 会随窗口布局 / 缩放抖动，在 300% 缩放的教室机上尤其明显，
 * 会出现「还没拖到底就判定到位」的误触发——而清屏不可逆，判据必须稳定。
 */
function measureSlide() {
  const track = slideTrack.getBoundingClientRect();
  const knobW = slideKnob.offsetWidth;
  slideMax = Math.max(10, track.width - knobW - 10);
}

/** 指针位置 → 滑块位移（夹在 0..slideMax） */
function slideX(clientX) {
  const track = slideTrack.getBoundingClientRect();
  const knobW = slideKnob.offsetWidth;
  return Math.max(0, Math.min(slideMax, clientX - track.left - knobW / 2 - 5));
}

slideKnob.addEventListener("pointerdown", (e) => {
  sliding = true;
  slideTrack.classList.add("dragging");
  measureSlide();
  slideGoal = slideMax; // 一次手势内锁定终点，中途布局再变也不影响判据
  slideKnob.setPointerCapture?.(e.pointerId);
  e.preventDefault();
});

slideKnob.addEventListener("pointermove", (e) => {
  if (!sliding) return;
  // 吃合并事件：系统会把两帧之间的移动打包上报，只处理 e 本身会漏采样，
  // 表现为「手指在动、滑块跟不上」。
  const points = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
  const last = points.length ? points[points.length - 1] : e;
  const x = slideX(last.clientX);
  slideKnob.style.transform = `translateX(${x}px)`;
  if (x >= slideGoal - 2) {
    // 拖到底才算数——清屏不可逆，所以不做成点一下就能触发
    resetKnob();
    emit("clear-ink").catch(() => {});
    // 滑动清屏后：自动切回「穿透模式 + 选择工具」（select 即穿透），
    // 方便立即操作底层内容。注意：只在滑动清屏这里触发；
    // long-press 撤销引发的清屏不走此路，不受影响（保持用户原意）。
    autoResetAfterClear();
  }
});

// pointercancel 兜底之外再补 lostpointercapture：
// 触碰被系统抢走（多指手势、窗口失焦等）时它比 cancel 更可靠。
for (const name of ["pointerup", "pointercancel", "lostpointercapture"]) {
  slideKnob.addEventListener(name, resetKnob);
}

/**
 * 滑动清屏完成后：自动切回「穿透模式 + 选择工具」。
 * select 工具本身就代表穿透（applyToolPenetration 里 select→passThrough=true），
 * 直接复用工具栏的 select 按钮点击，走完整 tool-change + 穿透广播流程，
 * 避免手写一遍状态机。只由滑动清屏调用，撤销/其他清屏路径不调它。
 */
function autoResetAfterClear() {
  const sel = document.querySelector('[data-tool="select"]');
  if (sel) sel.click();
}

// ── 悬浮球：点击收起 / 拖动移动 ──────────────────────────────
let pointerDownAt = null;
let isDragging = false;
// 收起后的「1 秒清屏窗口」：收起瞬间球上笔图标变垃圾桶，1 秒内再点=清屏，否则变回笔、再点=展开。
let clearArmed = false;
let clearTimer = null;
function setOrbTrash(show) {
  orb.classList.toggle("trash-mode", show);
}

/** 手动拖动的基准（触屏专用）：窗口物理坐标 + 起点屏幕坐标。 */
let dragBase = null;
/** 触屏拖动中最近一次 pointermove 的屏幕坐标（dragBase 未就绪 / 抬起冲尾用）。 */
let dragLatest = null;
/** 本次触屏拖动的统计（一次手势一行 [dock-drag]，用来判断 IPC 往返是否拖后腿）。 */
let dragStats = null;
/** 每次按下自增：异步拿 outerPosition 的回调只在仍是同一次按下时生效。 */
let orbPressSeq = 0;

function newDragStats() {
  return { t0: performance.now(), moves: 0, frames: 0, sends: 0, baseLate: 0, rttN: 0, rttSum: 0, rttMax: 0 };
}

/**
 * 把窗口位置推给后端的**串行化**发送器。
 *
 * 🔴 为什么要串行（10-10 修「拖动时工具栏抖动抽搐」）：
 * `invoke` 是异步的，而 pointermove 一帧能来好几个 —— 直接 fire-and-forget
 * 会让多条 `set_dock_position` 同时在飞、**落地顺序不定**，窗口就在新旧值之间
 * 来回跳，看起来正是抖动 / 抽搐。
 * 这里保证同一时刻只有一条在途；途中来的新值只留最后一个（丢掉中间值无妨，
 * 手指停下时那一下才是最终位置）。
 * 12-22：调用方改为 rAF 合帧（见 requestDockPos），这里继续负责背压与统计。
 */
let dockPosBusy = false;
let dockPosNext = null;

async function pushDockPos(phys) {
  if (dockPosBusy) {
    dockPosNext = phys;
    return;
  }
  dockPosBusy = true;
  const stat = dragStats; // 这次在途归属发起时的统计（拖动结束后仍能把末次 RTT 记全）
  if (stat) stat.sends += 1;
  const t0 = performance.now();
  try {
    await invoke("set_dock_position", phys);
  } catch (_) { /* 窗口正在销毁之类，忽略 */ }
  const rtt = performance.now() - t0;
  if (stat) {
    stat.rttN += 1;
    stat.rttSum += rtt;
    if (rtt > stat.rttMax) stat.rttMax = rtt;
  }
  dockPosBusy = false;
  if (dockPosNext) {
    const n = dockPosNext;
    dockPosNext = null;
    pushDockPos(n);
  }
}

/**
 * 触屏拖动：pointermove 只记最新目标，用 rAF 合帧成「每帧最多发一次」。
 * 12-22 改：旧版每个 pointermove 都直接调 pushDockPos，高刷屏 / 合并事件下
 * 一帧能发 3~5 次 IPC，再被背压串行化，观感就是「旧位置 → 跳一下」。
 */
let dockPosRaf = 0;
let dockPosLatest = null;

function requestDockPos(phys) {
  dockPosLatest = phys;
  if (dockPosRaf) return;
  dockPosRaf = requestAnimationFrame(() => {
    dockPosRaf = 0;
    const p = dockPosLatest;
    dockPosLatest = null;
    if (!p) return;
    if (dragStats) dragStats.frames += 1;
    pushDockPos(p);
  });
}

/** 按当前基准把屏幕坐标换算成物理窗口位置（屏幕 CSS px × DPR = 物理 px）。 */
function dragPosOf(latest) {
  const sc = window.devicePixelRatio || 1;
  return {
    x: Math.round(dragBase.wx + (latest.screenX - dragBase.px) * sc),
    y: Math.round(dragBase.wy + (latest.screenY - dragBase.py) * sc),
  };
}

/** 抬起时把还没落到 rAF 的最后一帧位置立刻补发，避免窗口停在上一帧。 */
function flushDockPos() {
  if (dockPosRaf) {
    cancelAnimationFrame(dockPosRaf);
    dockPosRaf = 0;
  }
  if (!dragLatest || !dragBase) return;
  dockPosLatest = null;
  pushDockPos(dragPosOf(dragLatest));
}

/** 一次触屏拖动结束：120ms 后打一行统计（等最后在途的 RTT 也回来）。 */
function finishDragStats() {
  const s = dragStats;
  dragStats = null;
  if (!s) return;
  setTimeout(() => {
    const ms = Math.round(performance.now() - s.t0);
    const avg = s.rttN ? (s.rttSum / s.rttN).toFixed(1) : "-";
    invoke("js_log", {
      msg:
        `[dock-drag] 时长=${ms}ms moves=${s.moves} frames=${s.frames} sends=${s.sends} ` +
        `baseLate=${s.baseLate} rtt_avg=${avg}ms n=${s.rttN} rtt_max=${s.rttMax.toFixed(1)}ms`,
    }).catch(() => {});
  }, 120);
}

orb.addEventListener("pointerdown", (event) => {
  pointerDownAt = { x: event.screenX, y: event.screenY };
  isDragging = false;
  dragBase = null;
  dragLatest = null;
  dragStats = null;
  const seq = ++orbPressSeq;
  try { orb.setPointerCapture(event.pointerId); } catch (_) {}
  // 触屏走不了 startDragging（它依赖鼠标捕获，对触控指针无效），
  // 所以先备好窗口当前物理位置，作为「按指针增量手动定位窗口」的基准。
  // 12-22：outerPosition 是异步的 —— 若它还没回来手指就已经在拖，先记住最新
  // 指针位置（dragLatest），回来那一刻立刻补发，不再吞掉开头一段。
  if (event.pointerType === "touch") {
    getCurrentWindow()
      .outerPosition()
      .then((p) => {
        if (seq !== orbPressSeq || !pointerDownAt) return;
        dragBase = { wx: p.x, wy: p.y, px: pointerDownAt.x, py: pointerDownAt.y };
        if (isDragging && dragLatest) requestDockPos(dragPosOf(dragLatest));
      })
      .catch(() => {});
  }
});

orb.addEventListener("pointermove", async (event) => {
  if (!pointerDownAt) return;
  // 置底模式下工具栏已钉在屏幕底部中央，不允许再拖动（否则会离开底部中央）
  if (bottomMode) return;
  const dx = event.screenX - pointerDownAt.x;
  const dy = event.screenY - pointerDownAt.y;
  if (!isDragging) {
    if (Math.hypot(dx, dy) <= 5) return;
    isDragging = true;
    // 鼠标沿用系统拖动（手感与窗口管理器一致）；触屏继续走下面的手动定位。
    if (event.pointerType !== "touch") {
      try {
        await getCurrentWindow().startDragging();
      } catch (err) {
        console.error("startDragging failed", err);
      }
      return;
    }
    dragStats = newDragStats();
    // 🔴 不再 return：触屏「首个超过阈值的 move」也要应用（旧版吞掉这一帧）。
  }
  // 触屏：按指针增量手动移动窗口。
  // 🔴 screenX/Y 是 CSS 像素，而 set_dock_position 要**物理像素**——
  // 教室机 300% 缩放下必须乘 devicePixelRatio，否则球会以 1/3 速度爬行。
  if (event.pointerType !== "touch") return;
  if (dragStats) dragStats.moves += 1;
  dragLatest = { screenX: event.screenX, screenY: event.screenY };
  if (!dragBase) {
    if (dragStats) dragStats.baseLate += 1; // outerPosition 还没回来：已记住最新点，就绪即补发
    return;
  }
  requestDockPos(dragPosOf(dragLatest));
});

orb.addEventListener("pointerup", async (event) => {
  orbPressSeq += 1;
  if (pointerDownAt && !isDragging) {
    // 收起态下：1 秒内再次点击 = 清屏（垃圾桶态），不切换展开。
    if (collapsed && clearArmed) {
      clearTimeout(clearTimer);
      clearArmed = false;
      setOrbTrash(false);
      emit("clear-ink").catch(() => {});
      pointerDownAt = null;
      return;
    }
    collapsed = !collapsed;
    panel = null; // 收起 / 展开时一律把上方面板收掉

    // ── 收起行为分两种（先算，垃圾桶窗口要拿它判断）───────────────
    // 【特殊】笔 / 橡皮模式收起 = 只把横条让出去，**继续批注 / 擦除**：不收穿透、不改工具、墨迹不隐藏。
    //   否则就是最恼人的那种体验：正在写字 / 擦除 → 点球想腾点地方 → 一瞬间被切成「选择」模式、
    //   刚写的字还跟着淡出了。
    // 其余情况（选择）维持原语义：收起 = 让路（进穿透 + 隐藏墨迹）。
    // 展开时一律按「打开悬浮球切回穿透」设置决定。
    const keepWriting = collapsed && (current === "pen" || current === "eraser");

    if (collapsed && !keepWriting) {
      // 进入收起：开启 1 秒「垃圾桶」窗口——球上的笔图标临时变垃圾桶，
      // 这 1 秒内再点一下即清屏；超时则笔图标复原，之后点击=重新展开。
      // 🔴 笔 / 橡皮模式收起**不给**垃圾桶：那种收起是为了「继续书写」，
      //    再点球是想要重新展开，不该冒出「清屏」这个破坏性动作
      //    （实机反馈：笔/橡皮模式下收起仍给 trash，不符合预期）。
      setOrbTrash(true);
      clearArmed = true;
      clearTimer = setTimeout(() => {
        clearArmed = false;
        setOrbTrash(false);
      }, 1000);
    } else {
      // 展开 / 笔-橡皮模式收起：清掉可能残留的收起清屏窗口
      clearTimeout(clearTimer);
      clearArmed = false;
      setOrbTrash(false);
    }
    render();

    const wantThrough = collapsed ? !keepWriting : !!settings.autoThrough;
    clickThrough = wantThrough;
    // 让「选中工具」与「穿透状态」始终一致：穿透开 = 选择（让路），穿透关 = 笔/橡皮。
    // 笔 / 橡皮模式收起时跳过这一步——工具要保持「笔 / 橡皮」不变。
    if (!keepWriting) {
      // 让路（穿透）时归位到「选择」；不让路时尊重用户当前选择，绝不擅自跳到笔。
      // 原逻辑在 !wantThrough 时把 select 强改成 pen，导致「展开 / 启动莫名进笔模式」。
      current = wantThrough ? "select" : current;
    }
    render();
    try {
      await invoke("set_click_through", { enable: wantThrough });
      await emit("click-through", wantThrough);
      // 笔 / 橡皮模式收起时墨迹必须留着，否则"边写边收"会把刚写的字一起藏起来
      await emit("ink-visible", keepWriting ? true : !collapsed);
    } catch (err) {
      jsError(`收起联动失败：${err}`);
    }
  } else if (isDragging) {
    if (event && event.pointerType === "touch") {
      // 抬起点就是最终目标：先用它记「家」，再冲掉未落地的 rAF 位置。
      // 不再用 outerPosition 兜底覆盖 —— 它可能早于最后一条 set_dock_position 执行，读到旧位置。
      dragLatest = { screenX: event.screenX, screenY: event.screenY };
      if (dragBase) orbHome = dragPosOf(dragLatest);
      flushDockPos();
    } else {
      // 鼠标：OS 已把窗口移到新位置，记下新「家」，便于之后从底部模式切回时归位
      try {
        const p = await getCurrentWindow().outerPosition();
        orbHome = { x: p.x, y: p.y };
      } catch (_) {}
    }
    finishDragStats();
  }
  isDragging = false;
  dragBase = null;
  dragLatest = null;
  pointerDownAt = null;
});

/** 拖动被系统打断（多指手势 / 失焦 / 被抢走）：冲掉最后位置并清理会话。 */
function abortOrbDrag() {
  orbPressSeq += 1;
  if (isDragging && dragLatest && dragBase) flushDockPos();
  finishDragStats();
  isDragging = false;
  dragBase = null;
  dragLatest = null;
  pointerDownAt = null;
}
for (const name of ["pointercancel", "lostpointercapture"]) {
  orb.addEventListener(name, abortOrbDrag);
}

// 穿透的手动开关已经去掉：穿透现在完全由「选择」工具联动控制（见 applyToolPenetration）。
// 之前为 spike 阶段保留的调试按钮（穿透开关 / 样式诊断）已移除，
// 相关能力仍在 Rust 侧，需要时可通过命令直接调用。

// 鼠标一旦进入工具栏区域，就激活 dock（抬到最前 + 拿焦点）。
// 关键：要在「点击之前」就激活，否则首点会被 Chromium 拿去聚焦 WebView，
// 表现为「得先点一下工具栏才能操作」——即用户报告的焦点问题。
document.body.addEventListener("pointerenter", () => {
  invoke("activate_dock").catch(() => {});
});

window.addEventListener("focus", () => {
  invoke("raise_dock").catch(() => {});
  emit("request-freeze-state").catch(() => {});
});

// WebView2 自带的右键菜单对批注工具没有任何意义，直接禁掉
window.addEventListener("contextmenu", (e) => e.preventDefault());
document.addEventListener("dragstart", (e) => e.preventDefault());

// 托盘里的「设置」：直接把设置面板拉出来（和「更多」里的入口走同一条路）
listen("open-settings", () => openSettings());

// 🔴 12-18 跨窗口点击：工具栏窗口收到任何 pointerdown 时通知批注层，
// 让那边开着的「更多」flyout / 退出提示气泡自动收起（原生 pointerdown 只在本窗口，
// 点工具栏按钮时 ink 完全收不到，菜单会一直悬在屏幕上）。
document.addEventListener("pointerdown", () => {
  emit("other-window-pointerdown").catch(() => {});
}, true);

// 启动即「收起」状态。收起 = 让路，所以同步进入穿透 + 隐藏墨迹，
// 与手动点球收起的行为完全一致，避免「默认态」和「收起来的态」含义不同。
clickThrough = true;
render();
invoke("set_click_through", { enable: true }).catch(() => {});
emit("click-through", true).catch(() => {});
emit("ink-visible", false).catch(() => {});

// 启动时把初始状态广播出去，避免批注层不知道当前工具与样式
emit("tool-change", current).catch(() => {});
emit("pen-color", COLORS[0]).catch(() => {});
emit("pen-width", WIDTHS[0]).catch(() => {});

// 读设置并应用主题（放在最后：要等上面把初始状态广播完，
// 主题切换只是改 CSS 令牌，晚一点不影响任何行为）
loadSettings();

// ── 启动参数 --side（外部程序命令行拉起）────────────────────────
// 主动查询而非等后端 emit：脚本跑到末尾 WebView 已就绪，invoke 一定拿得到。
// 把「更多」按钮就地改造成「退出程序」——不新增/删除 DOM，避免碰 render 的
// [data-tool] 循环与底部模式的显示规则；只换图标、文案、data-tool 语义由
// sideQuitMode 变量接管（见 click handler）。
const moreBtnEl = document.querySelector('[data-tool="more"]');
invoke("get_launch_flags").then((flags) => {
  if (!flags || !flags.side) return;
  sideQuitMode = true;
  if (moreBtnEl) {
    moreBtnEl.title = "退出程序";
    moreBtnEl.setAttribute("aria-label", "退出程序");
    const span = moreBtnEl.querySelector("span");
    if (span) span.textContent = "退出";
    const svg = moreBtnEl.querySelector("svg");
    if (svg) {
      // 电源图标（ lucide power ），与「退出」语义相符，不用 emoji
      svg.innerHTML =
        '<path d="M12 2v10" />' +
        '<path d="M18.4 6.6a9 9 0 1 1-12.8 0" />';
    }
  }
  invoke("js_log", { msg: "[启动] --side：更多按钮已改为退出程序" }).catch(() => {});
}).catch((err) => jsError(`查询启动标志失败：${err}`));

// 终点标记：能走到这里，说明上面所有绑定都已注册完毕。
// 日志里若只有「开始执行」而没有这一条，就是中途抛异常了（错误同样在日志里）。
invoke("js_log", { msg: "dock 脚本初始化完成（所有绑定已注册）" }).catch(() => {});
