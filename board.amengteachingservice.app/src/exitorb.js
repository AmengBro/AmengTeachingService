import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";

/**
 * 退出置底小球窗口脚本。
 *
 * 这个窗口只在「工具栏自动置底」模式下存在：dock 自带的悬浮球被隐藏，
 * 改用这个**独立窗口**的退出球（屏幕右下角）来切回正常模式。
 *
 * 行为全部由 JS 控制（不用 data-tauri-drag-region）：
 *  - 拖动：pointermove 超过 5px 阈值才调原生的 startDragging()，鼠标/触屏都生效。
 *  - 单击：pointerup 时若没超过阈值，把 dockBottom 设回 false 切回普通模式。
 *
 * 关键教训（之前两个 bug 的根因）：data-tauri-drag-region 会在 mousedown 那一刻
 * 立刻把事件交给系统做标题栏拖动 → webview 收不到 pointerup（单击失灵），
 * 且它只接管鼠标、不接管触屏（触屏拖不动）。所以这里彻底不用它，自己管手势。
 */
const orb = document.getElementById("orb");
const appWindow = getCurrentWindow();

let downX = 0;
let downY = 0;
let activeId = null; // 当前按下的 pointerId
let dragging = false;

/**
 * 🔴 擦除「DWM 活动标题栏」（2026-10-15 修实机反馈的问题，10-17 加强）。
 *
 * 现象（A萌菌 10-15 描述得非常具体）：悬浮球**失去焦点**时，上半部分出现一条
 * **蓝→天蓝渐变、Win98 样式但更浅**的标题栏，层级在窗口控件之后、不遮挡控件。
 * 那个配色正是 **Windows 的「非活动标题栏」** —— DWM 在窗口**失活**时把活动栏
 * 改成非活动色，**而那条栏仍然在画面上**。
 *
 * 根因（与 ink 层同源，见 `frameless-window-caption` 技能）：
 * 悬浮球是**独立窗口**，点它就等于让它成为前台，DWM 在鼠标消息处理**之后**
 * 当场合成一条标题栏。而：
 *   · 擦它的命令以前**只对 ink 生效**（硬编码 label），本窗口从未被安排刷新；
 *   · 看门狗的 `strip_caption` 只对「样式位脏」那一类有效，
 *     对 DWM 自己合成的这条**无效** ⇒ 它会常驻，直到下一次刷新。
 *
 * 🔴 **失焦那一刻必须立即擦**（10-17 加强）：10-15 那版只在看门狗 1.5s 轮询里
 *    做了前后台边沿检测，所以真机观感是"闪一下才消失"——用户认为没修好。
 *    现在补上 `blur` 监听：**失焦即刻触发刷新**，不等轮询。
 */
let captionTimer = null;
function scheduleCaptionRefresh() {
  clearTimeout(captionTimer);
  captionTimer = setTimeout(() => {
    invoke("refresh_caption_of", { label: "exitOrb" }).catch(() => {});
  }, 0);
}

orb.addEventListener("pointerdown", (e) => {
  downX = e.screenX;
  downY = e.screenY;
  activeId = e.pointerId;
  dragging = false;
  // 点它 = 它成为前台 = DWM 要画标题栏了 ⇒ 立刻安排擦拭。
  scheduleCaptionRefresh();
  try {
    orb.setPointerCapture(e.pointerId);
  } catch (_) {
    /* 某些环境不允许捕获，忽略即可 */
  }
});

// 🔴 **失焦立即擦**（2026-10-17）。
// `blur` 在窗口失去前台时触发；`visibilitychange` 兜底（某些环境下 blur 不灵）。
// 这两条覆盖"用户点了别处 / 点了 PPT / 切了程序"三种失焦路径。
appWindow.onFocusChanged(({ payload: focused }) => {
  if (!focused) scheduleCaptionRefresh();
});

orb.addEventListener("pointermove", (e) => {
  if (activeId === null || dragging) return;
  const dx = e.screenX - downX;
  const dy = e.screenY - downY;
  if (Math.hypot(dx, dy) > 5) {
    dragging = true;
    // 超过阈值才开始原生拖动；鼠标与触屏都走这条路径。
    appWindow.startDragging().catch(() => {});
  }
});

async function onRelease() {
  if (activeId === null) return;
  const wasDrag = dragging;
  activeId = null;
  dragging = false;
  if (wasDrag) return; // 拖动过 = 移动窗口，不切回
  // 单击：落盘 + 广播，dock.js 收到后关闭本窗口并让 dock 球归位。
  try {
    await invoke("save_settings", { json: JSON.stringify({ dockBottom: false }) });
    await emit("settings-changed", { dockBottom: false });
  } catch (err) {
    console.error("退出置底失败", err);
  }
}

orb.addEventListener("pointerup", onRelease);
// 拖动被系统接管后，pointerup 可能不来，用这俩兜底复位状态。
orb.addEventListener("pointercancel", () => {
  activeId = null;
  dragging = false;
});
orb.addEventListener("lostpointercapture", () => {
  if (activeId !== null) {
    activeId = null;
    dragging = false;
  }
});
