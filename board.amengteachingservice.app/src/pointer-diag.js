/**
 * 指针事件诊断（12-22，codex #2 悬浮球附近串线定位）。
 *
 * 现象：靠近悬浮球时笔迹串线。12-11 的 ownerId 过滤只作用于 **ink 窗口内** 的
 * pointermove 样本；悬浮球是 dock 窗口自己的元素，还带 setPointerCapture。跨窗口
 * 事件路由 / 指针捕获 / ID 复用都可能让 ink 收到异常坐标，光看过滤代码无法定性。
 *
 * 所以这里只做「取证」：ink 与 dock 两侧都记录 pointerdown/move/up/cancel 的
 * pointerId / pointerType / 窗口名 / clientX,clientY / 时间戳，落进 amengboard.log：
 *   · 异常坐标以**不同 ID** 到 ink  ⇒ 跨触点归属 / 路由问题；
 *   · **同一个 ID** 从画布跳到工具栏附近 ⇒ 跨窗口路由 / 单指异常跳点 / ID 复用。
 *
 * 体量控制：
 *   · 未开调试窗时只在「同 ID 短时间大跳变」时把环形缓冲（最近 N 条）一起吐出来；
 *   · 开了调试窗（设置里「显示调试窗」，或 window.__AT_PTR_DIAG = true）记录全部，
 *     move 按每指节流（默认 120ms），down/up/cancel 全量。
 * 纯逻辑函数可 Node 单测；record 用的 e 只需 pointerId/pointerType/clientX/clientY。
 */

/**
 * 同 ID 两次事件间隔 ≤ 该值才算「短时间」（ms）。
 * 12-22 收紧：旧值 200ms 太松，正常快划（400px/s）就能超过 80px 误报跳变。
 * 40ms 约 2~5 帧，只有真正的丢帧/异常跳点才会落进来。
 */
export const JUMP_MAX_DT_MS = 40;
/**
 * 同 ID 位移 ≥ 该值判为可疑跳变（CSS px）。
 * 300px / 40ms = 7500px/s，正常书写与快划（约 1000~3000px/s）到不了。
 */
export const JUMP_MIN_DIST_PX = 300;
/** 默认 move 节流（ms/指）。 */
export const MOVE_MIN_MS = 120;

/** 格式化一行诊断日志（纯函数，便于断言字段齐全）。 */
export function fmtPointerLine(rec, extra = "", jump = null) {
  const parts = [
    `[ptr-diag] win=${rec.win}`,
    `phase=${rec.phase}`,
    `id=${rec.id}`,
    `type=${rec.type || "?"}`,
    `x=${Math.round(rec.x)}`,
    `y=${Math.round(rec.y)}`,
  ];
  if (rec.t !== undefined) parts.push(`t=${rec.t}`);
  if (rec.buttons !== undefined) parts.push(`buttons=${rec.buttons}`);
  if (jump) parts.push(`JUMP dx=${Math.round(jump.dx)} dy=${Math.round(jump.dy)} dt=${jump.dt}`);
  if (extra) parts.push(extra);
  return parts.join(" ");
}

/**
 * 同 ID 短时间大跳变判定。
 * prev / cur: { id, x, y, t }；不同 ID 或间隔超过阈值一律 false（慢速长距离不是跳变）。
 */
export function isPointerJump(prev, cur, opts = {}) {
  if (!prev || !cur) return null;
  if (prev.id !== cur.id) return null;
  const maxDtMs = opts.maxDtMs ?? JUMP_MAX_DT_MS;
  const minDistPx = opts.minDistPx ?? JUMP_MIN_DIST_PX;
  const dt = cur.t - prev.t;
  if (dt < 0 || dt > maxDtMs) return null;
  const dx = cur.x - prev.x;
  const dy = cur.y - prev.y;
  if (Math.hypot(dx, dy) < minDistPx) return null;
  return { dx, dy, dt };
}

/**
 * 创建一侧窗口的诊断记录器。
 * @param {string} win  "ink" | "dock"
 * @param {object} opts
 *   isEnabled: () => boolean        调试全量记录开关
 *   log: (line: string) => void     落到 js_log
 *   now: () => number               时间源（ms，默认 Date.now；跨窗口可比较）
 *   minMoveMs / ringSize / jumpMaxDtMs / jumpMinDistPx 可覆盖常量
 */
export function createPointerDiag(win, opts = {}) {
  const isEnabled = opts.isEnabled || (() => false);
  const log = opts.log || (() => {});
  const now = opts.now || (() => Date.now());
  const minMoveMs = opts.minMoveMs ?? MOVE_MIN_MS;
  const ringSize = opts.ringSize ?? 12;
  const jumpOpts = {
    maxDtMs: opts.jumpMaxDtMs ?? JUMP_MAX_DT_MS,
    minDistPx: opts.jumpMinDistPx ?? JUMP_MIN_DIST_PX,
  };
  const lastMoveAt = new Map();
  const lastPos = new Map();
  const ring = [];

  function pushRing(line) {
    ring.push(line);
    if (ring.length > ringSize) ring.shift();
  }

  /**
   * 配对记录一次事件。返回写入的日志行（未写则 null），方便探针/调试。
   * @param {string} phase  pointerdown | pointermove | pointerup | pointercancel
   * @param {object} e      至少含 pointerId / pointerType / clientX / clientY
   * @param {string} extra  额外上下文（如 target=orb）
   */
  function record(phase, e, extra = "") {
    if (!e || typeof e.pointerId !== "number") return null;
    const t = now();
    const cur = {
      win, phase,
      id: e.pointerId,
      type: e.pointerType || "?",
      x: Number(e.clientX) || 0,
      y: Number(e.clientY) || 0,
      buttons: typeof e.buttons === "number" ? e.buttons : undefined,
      t,
    };
    const prev = lastPos.get(cur.id) || null;
    const jump = isPointerJump(prev, cur, jumpOpts);
    if (phase === "pointerdown" || phase === "pointermove") lastPos.set(cur.id, cur);
    else if (phase === "pointerup" || phase === "pointercancel") lastPos.delete(cur.id);

    const line = fmtPointerLine(cur, extra, jump);
    pushRing(line);

    const enabled = !!isEnabled();
    if (jump && !enabled) {
      // 平时不记全量，只在发现可疑跳变时吐出上下文环，供真机日志回溯
      log(`[ptr-diag] JUMP 上下文（未开调试窗，仅异常时吐环）\n${ring.join("\n")}`);
      return line;
    }
    if (!enabled) return null;
    if (phase === "pointermove") {
      const lm = lastMoveAt.get(cur.id) || 0;
      if (!jump && t - lm < minMoveMs) return null;
      lastMoveAt.set(cur.id, t);
    } else if (phase === "pointerdown" || phase === "pointerup" || phase === "pointercancel") {
      lastMoveAt.delete(cur.id);
    }
    log(line);
    return line;
  }

  /** 在 window 捕获阶段挂四类指针事件（不拦截、不影响主逻辑）。 */
  function attach(target, getExtra) {
    for (const phase of ["pointerdown", "pointermove", "pointerup", "pointercancel"]) {
      target.addEventListener(
        phase,
        (e) => {
          let extra = "";
          try { extra = getExtra ? getExtra(e) || "" : ""; } catch (_) { extra = ""; }
          record(phase, e, extra);
        },
        true
      );
    }
  }

  return { record, attach, ring: () => ring.slice() };
}
