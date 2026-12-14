/**
 * 无边黑板：多指手势互斥的**纯函数**模块（无 DOM 依赖，12-11）。
 *
 * 背景：原实现里两指落下后，pointermove 同时做「中点位移 ⇒ 平移」和
 * 「间距比 ⇒ 缩放」——用户一指画圈、两指距离略变时画面会又挪又缩，手感发飘。
 * 新规（用户 12-11）：**移动和缩放同时只能有一个**；开局最初的动作幅度
 * 判定为哪一种，本次手势另一种就永久失效，直到所有触点抬起。
 *
 * 这里只放数学与判定，ink.js 负责喂运行时状态。改这里 = 改生产逻辑，
 * 探针直接 import 本模块测的就是真实运行路径（不是副本）。
 */

/** 幅度低于此值视为抖动：不锁定、画面冻结，继续观察下一帧（CSS px）。 */
export const LOCK_MIN_PX = 12;
/** 主导判定的优势比：大者要 ≥ 小者 × 本值才算「明显是它」。 */
export const DOMINANCE = 1.35;
/** 两者都过了阈值但势均力敌时的兜底幅度：再不锁就一直冻结（CSS px）。 */
export const STALEMATE_PX = 28;

export const GESTURE_SCALE_MIN = 0.25;
export const GESTURE_SCALE_MAX = 4;

/** 中间量：中点位移像素 vs 间距变化像素（两者都是屏幕像素，可直接比大小）。 */
export function gestureDeltas(start, cur) {
  const move = Math.hypot(cur.cx - start.cx, cur.cy - start.cy);
  const zoom = Math.abs(cur.dist - start.dist);
  return { move, zoom };
}

/**
 * 本次手势该锁定哪一种。返回 null = 还没看出来，继续观察；"pan" / "zoom" = 锁定。
 *
 * 判定顺序（故意写成可测的分支表）：
 *   1. 两者都 < LOCK_MIN_PX ⇒ 抖动，不锁；
 *   2. 某一方 ≥ 阈值且比另一方大 DOMINANCE 倍 ⇒ 锁它；
 *   3. 势均力敌但大者已 ≥ STALEMATE_PX ⇒ 兜底锁大者（避免永远冻结）；
 *   4. 其余 ⇒ 再看一帧。
 */
export function decideGestureKind(start, cur, opts = {}) {
  const minPx = opts.lockMinPx ?? LOCK_MIN_PX;
  const dominance = opts.dominance ?? DOMINANCE;
  const stalemate = opts.stalematePx ?? STALEMATE_PX;
  const { move, zoom } = gestureDeltas(start, cur);
  const big = Math.max(move, zoom);
  if (big < minPx) return null;
  if (move >= minPx && move >= zoom * dominance) return "pan";
  if (zoom >= minPx && zoom >= move * dominance) return "zoom";
  if (big >= stalemate) return move >= zoom ? "pan" : "zoom";
  return null;
}

/**
 * 开局就能确定的类型：非两指 / 两指间距为 0 ⇒ 只能平移，直接锁 pan。
 * 真正的两指手势才留 null 交给 decideGestureKind 观察。
 *
 * 🔴 12-14：抓手合并进「选择」工具后不再有独立 panToolOn 开关；
 *    单指空白平移在 ink.js 里直接锁 pan，这里只服务多指会话（count>=2）。
 */
export function initialGestureKind({ count, dist }) {
  if (count !== 2 || !(dist > 0)) return "pan";
  return null;
}

/**
 * 图片双手缩放：按两指间距比缩放图片的**固有尺寸（世界单位）**，
 * 保持图片**中心世界坐标不变**（用户 12-14：双手在图上 = 以图中心缩放该图）。
 *
 * 等比 clamp：取最紧的限制条件，宽高比永远不变；不会缩成负尺寸或翻面。
 */
export function imageZoomRect(base, ratio, opts = {}) {
  const minW = opts.minW ?? 20;
  const minH = opts.minH ?? 20;
  const maxW = opts.maxW ?? 20000;
  const maxH = opts.maxH ?? 20000;
  const iw0 = base.iw > 0 ? base.iw : 1;
  const ih0 = base.ih > 0 ? base.ih : 1;
  const k = Math.max(
    minW / iw0,
    minH / ih0,
    Math.min(maxW / iw0, maxH / ih0, ratio)
  );
  const iw = iw0 * k;
  const ih = ih0 * k;
  return {
    iw,
    ih,
    wx: base.cx - iw / 2,
    wy: base.cy - ih / 2,
    k,
  };
}

/**
 * 按已锁定的类型算出下一帧视图。返回 null = 尚未锁定 ⇒ 本帧**不动画面**（冻结观察）。
 *
 * 🔴 zoom 分支把缩放锚点固定在「锁定那一刻的屏幕中点」(startCx/startCy)：
 *    这样即使两指中点之后继续移动，也只原地缩放，不会偷偷夹带平移。
 * pan 分支只按中点位移改 pan，scale 原封不动，即使间距变了也不缩放。
 */
export function panZoomNextView(gesture, cur, viewScale, opts = {}) {
  const lo = opts.min ?? GESTURE_SCALE_MIN;
  const hi = opts.max ?? GESTURE_SCALE_MAX;
  const s = viewScale > 0 ? viewScale : 1;

  if (gesture.kind === "pan") {
    return {
      panX: gesture.panX - (cur.cx - gesture.cx) / s,
      panY: gesture.panY - (cur.cy - gesture.cy) / s,
      scale: s,
    };
  }

  if (gesture.kind === "zoom") {
    const d0 = gesture.dist > 0 ? gesture.dist : 1;
    const target = Math.max(lo, Math.min(hi, gesture.scale * (cur.dist / d0)));
    // 基准中点对应的世界坐标：pan + cx/scale。用锁定瞬间的中点作为屏幕锚点，
    // 所以两指中点之后的位移不会翻译成平移 —— 「另一者无效」。
    const midWx = gesture.panX + gesture.cx / gesture.scale;
    const midWy = gesture.panY + gesture.cy / gesture.scale;
    return {
      panX: midWx - gesture.startCx / target,
      panY: midWy - gesture.startCy / target,
      scale: target,
    };
  }

  return null; // 还没锁定：画面冻结，只观察不变换
}
