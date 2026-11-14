/**
 * 橡皮几何：纯函数模块（无 DOM 依赖）。
 *
 * 从 ink.js 抽出来，目的只有一个——让「手掌拟合 + 尺寸换算」能被 Node 直接跑、
 * 脱离真机做单元测试（项目硬约束 C3：开发机没有触摸屏，必须有脱机验证手段）。
 * 这里面的每一个函数都与 ink.js 生产代码**逐字一致**，改这里 = 改生产逻辑，
 * 所以本模块的测试就是在测真实运行路径，不是副本。
 */

/** 长边 / 短边 的比例。取旧版的 70 / 44：观感不变，但长边只能是"短边 × 比例"。 */
export const ERASER_ASPECT = 70 / 44;
/** 短边防爆护栏：只拦退化解，不是手感上限（300% 缩放下手掌可能两百多 px）。 */
export const ERASER_MIN_SHORT = 40;
export const ERASER_MAX_SHORT = 320;
/**
 * 手掌判定基准面积(px²)。100% 就是这个数（60×60 见方的量级）。
 * 「手掌触发大小」是它的百分比，两种探测方式共用同一系数：
 *   multi 比「触点包围盒面积」，area 比「各触点接触面积之和」。
 */
export const PALM_AREA_BASE = 3600;

export function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

/** 由短边推长边——所有地方都必须走这里，别处不许再引入第二个尺寸轴。 */
export function eraserHeightOf(shortEdge) {
  return shortEdge * ERASER_ASPECT;
}

/** 手掌触发阈值(px²) = 基准面积 × 触发大小倍率。 */
export function palmThreshold(scale) {
  return PALM_AREA_BASE * scale;
}

/** 3×3 线性方程组：高斯消元 + 部分主元。退化（奇异）时返回 null。 */
function solve3(A, b) {
  const M = [
    [A[0][0], A[0][1], A[0][2], b[0]],
    [A[1][0], A[1][1], A[1][2], b[1]],
    [A[2][0], A[2][1], A[2][2], b[2]],
  ];
  for (let col = 0; col < 3; col++) {
    let piv = col;
    for (let r = col + 1; r < 3; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    }
    if (Math.abs(M[piv][col]) < 1e-12) return null;
    const tmp = M[col];
    M[col] = M[piv];
    M[piv] = tmp;
    for (let r = 0; r < 3; r++) {
      if (r === col) continue;
      const f = M[r][col] / M[col][col];
      for (let c = col; c < 4; c++) M[r][c] -= f * M[col][c];
    }
  }
  return [M[0][3] / M[0][0], M[1][3] / M[1][1], M[2][3] / M[2][2]];
}

/** 目标函数：各触点到**圆周**的距离之和（点到圆周距离 = |点到圆心距离 − 半径|）。 */
function circleCost(points, cx, cy, r) {
  let sum = 0;
  for (const p of points) sum += Math.abs(Math.hypot(p.x - cx, p.y - cy) - r);
  return sum;
}

/** 给定圆心时的 L1 最优半径 = 各距离的中位数（对离群触点免疫）。 */
function medianRadius(points, cx, cy) {
  const d = points.map((p) => Math.hypot(p.x - cx, p.y - cy)).sort((a, b) => a - b);
  const n = d.length;
  return n % 2 ? d[n >> 1] : (d[(n >> 1) - 1] + d[n >> 1]) / 2;
}

/**
 * 一轮 Gauss-Newton 精修（含 IRLS 权重）。
 * 用 |f| 的导数近似 f / max(|f|, ε)，即给每个点加权 w = 1/max(|f|, ε)：
 * 离群触点的残差大 → 权重小 → 拉不动整体，正是要的 L1 鲁棒性。
 */
function refineCircle(points, cx, cy, r, eps, iters) {
  let best = { cx, cy, r };
  let bestCost = circleCost(points, cx, cy, r);
  for (let it = 0; it < iters; it++) {
    const dist = points.map((p) => Math.hypot(p.x - cx, p.y - cy));
    const A = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    const g = [0, 0, 0];
    for (let i = 0; i < points.length; i++) {
      const p = points[i];
      const d = Math.max(1e-6, dist[i]);
      const f = dist[i] - r;
      const jac = [(cx - p.x) / d, (cy - p.y) / d, -1];
      const w = 1 / Math.max(Math.abs(f), eps);
      for (let a = 0; a < 3; a++) {
        g[a] += w * jac[a] * f;
        for (let b = 0; b < 3; b++) A[a][b] += w * jac[a] * jac[b];
      }
    }
    const delta = solve3(A, [-g[0], -g[1], -g[2]]);
    if (!delta) break;
    cx += delta[0];
    cy += delta[1];
    r += delta[2];
    if (!(r > 1e-3)) break;
    const cost = circleCost(points, cx, cy, r);
    if (cost < bestCost - 1e-9) {
      bestCost = cost;
      best = { cx, cy, r };
    }
    if (Math.max(Math.abs(delta[0]), Math.abs(delta[1]), Math.abs(delta[2])) < 0.005) break;
  }
  return { ...best, cost: bestCost };
}

/**
 * 把一组触点拟合成**一个正圆**：最小化「各触点到圆周的距离之和」。
 * 用 L1（绝对值之和）而非平方和 —— 多出来的手指 / 掌缘伪触点只贡献线性代价，拉不动整体。
 * 多起点（包围盒中心 + 质心）+ ε 延续（20 → 5 → 1）+ 全程保留最优解 + 退化保护。
 */
export function fitCircleToPoints(points) {
  const n = points.length;
  if (n < 3) return null;

  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  let sumX = 0, sumY = 0;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
    sumX += p.x;
    sumY += p.y;
  }
  const starts = [
    [(minX + maxX) / 2, (minY + maxY) / 2], // 包围盒中心：抗"某一侧多一个触点"
    [sumX / n, sumY / n],                   // 质心
  ];

  let best = null;
  let bestCost = Infinity;
  for (const [sx, sy] of starts) {
    let cx = sx;
    let cy = sy;
    let r = medianRadius(points, cx, cy);
    for (const eps of [20, 5, 1]) {
      const res = refineCircle(points, cx, cy, r, eps, 40);
      cx = res.cx;
      cy = res.cy;
      r = res.r;
    }
    const cost = circleCost(points, cx, cy, r);
    if (cost < bestCost) {
      bestCost = cost;
      best = { cx, cy, r, cost };
    }
  }
  if (!best) return null;
  const span = Math.max(maxX - minX, maxY - minY);
  if (!(best.r > 0) || best.r > span * 3) {
    const r = Math.max(span / 2, ERASER_MIN_SHORT / 2);
    return { cx: (minX + maxX) / 2, cy: (minY + maxY) / 2, r, cost: bestCost, degenerate: true };
  }
  return best;
}

/**
 * 手掌橡皮的几何：拟合圆 → 夹取后的**直径**。
 * 矩形**短边 = 拟合圆直径 × gain（二次放大倍数）**；长边由短边等比推出。
 * 中心 = 拟合圆圆心 + offset（橡皮相对圆心的偏移）。
 * gain 与 offset 由调用方（ink.js 的运行时状态）传入，保持本模块无状态、可测试。
 */
export function estimatePalmCircle(points, gain = 1, offset = { x: 0, y: 0 }) {
  const fit = fitCircleToPoints(points);

  // 🔴 **单点兜底**（2026-10-11 实机反馈）：红外一体机常常把整只手掌识别成
  // **一个大触点**，此时没有多点可拟合，`fitCircleToPoints` 必然返回 null。
  // 旧版到这就 `return null` ⇒ 判定虽然通过了、却**画不出橡皮**，
  // 现场观感就是"手掌按下去什么都没发生"。
  //
  // 那尺寸从哪来？就用这个触点自己上报的接触框 —— 它恰恰是唯一可信的尺寸来源。
  // 取 `√(w·h)` 作为"等效直径"：手掌合成框是长方形（比如 140×200），
  // 而橡皮必须是**正圆**（见尺寸铁律），取几何平均能让圆落在框内而不是撑满最长边。
  if (!fit) {
    if (!points || points.length !== 1) return null;
    const p = points[0];
    const w = Number(p.w) || 0;
    const h = Number(p.h) || 0;
    const equiv = Math.sqrt(Math.max(0, w) * Math.max(0, h));
    if (!(equiv > 1)) return null;
    const short = clamp(equiv * gain, ERASER_MIN_SHORT, ERASER_MAX_SHORT);
    return {
      cx: p.x + offset.x,
      cy: p.y + offset.y,
      short: Math.round(short),
      raw: {
        cx: p.x,
        cy: p.y,
        r: equiv / 2,
        cost: 0,
        degenerate: true,
        /** 单点无拟合可言：直径直接取自该触点上报的接触框（供日志显示） */
        fromContactBox: { w, h },
      },
    };
  }

  const short = clamp(
    fit.r * 2 * gain,
    ERASER_MIN_SHORT,
    ERASER_MAX_SHORT,
  );
  return {
    cx: fit.cx + offset.x,
    cy: fit.cy + offset.y,
    short: Math.round(short),
    raw: fit,
  };
}

// ─────────────────────────────────────────────────────────────
// 手掌判定（纯函数，2026-10-07 从 ink.js 抽出，为了能脱离真机单测）
// ─────────────────────────────────────────────────────────────

/**
 * 「接触面积」方式的基准面积(px²)。
 *
 * 🔴 不能与 PALM_AREA_BASE 共用：两者**量纲不同** ——
 *   · 几何模式比的是「各触点散布的**包围盒面积**」：手掌 5 指铺开约 140×140 ≈ 19600；
 *   · 面积模式比的是「各触点**接触面积之和**」：5 个触点各自 w×h 相加，小一个数量级。
 * 旧版共用 3600（那是按 60×60 的包围盒定的），结果面积模式在同样手感下永远差一大截
 * ⇒ 手掌橡皮根本不触发（2026-10-07 修的「接触面积模式下橡皮不显示」的成因之一）。
 *
 * 1200 按「红外屏单触点约 15~20px 边长 × 手掌 5 触点」估：手指（单点约 20×20=400）
 * 差 3 倍余量不会误触，手掌（5 点合计 ≈ 8000）轻松达标。真机以标定日志为准，
 * 现场用「手掌触发大小」滑块（10%~250%）微调。
 */
export const PALM_CONTACT_BASE = 1200;

/** 触点是否有效：屏幕真上报了几何（w/h > 1），且最大边达到「最小触点尺寸」。 */
export function touchValidOf(p, minTouchSize) {
  const w = Number(p.w) || 0;
  const h = Number(p.h) || 0;
  return w > 1 && h > 1 && Math.max(w, h) >= minTouchSize;
}

/** 包围盒（宽高 + 中心 + 面积）；空集返回 null。 */
export function bboxOf(points) {
  if (!points.length) return null;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  const w = maxX - minX;
  const h = maxY - minY;
  return { minX, maxX, minY, maxY, w, h, cx: (minX + maxX) / 2, cy: (minY + maxY) / 2, area: w * h };
}

/**
 * 去噪 + **兜底**地挑选参与判定的触点。
 *
 * 正常路径：只留通过 `touchValidOf` 的触点（抖动小点不计入点数、不进包围盒、不进接触面积，
 * 这是设置里「最小触点尺寸」的既定语义）。
 *
 * 🔴 兜底（2026-10-07 修的「接触面积模式下橡皮完全不显示」的成因之二）：
 * 若**一个都不剩**，那不是"屏幕上真没有触点"，而是「最小触点尺寸」被设得比实机触点还大
 * ——现场标定时很容易发生，用户恰恰是看着 HUD 的「触点尺寸」行去调那个滑块的。
 * 此时若坚持"全部过滤"，几何判定与面积判定会**同时恒为 false**（旧版就是这个形状），
 * 手掌橡皮永远不出现且屏幕上毫无提示。所以全滤空时退化为**忽略阈值**，并回报 fellBack。
 */
/**
 * 取一个触点**原始上报**的接触尺寸（不含估算值）。
 *
 * 🔴 为什么单独取一份（2026-10-11 加）：`ink.js` 的 `pointerInfoOf()` 在屏幕不报
 * 接触框时会用压力值**估算**尺寸填进 `w/h`，好让几何判据不至于因
 * `w>1 && h>1` 这道去噪门而被全滤空。但估算值一旦混进 `contactArea`，
 * 「接触面积」判据就会得到一个**看似有数、实则毫无意义**的信号 ——
 * 现场表现是"调阈值怎么都不触发"而且完全看不出为什么。
 * 所以判定内部保留 raw 值：判定用估算值（保证功能可用），
 * 而 `areaFellBackToGeom` 与诊断日志用原始值（能如实说"这台屏没这个信号"）。
 */
function rawSizeOf(p) {
  if (p.sizeEstimated) return { w: 0, h: 0 };
  return { w: Number(p.w) || 0, h: Number(p.h) || 0 };
}

/**
 * 「接触面积」判据在没有真实接触框时的**代理信号**：**平均最近邻距** ——
 * 触点之间挨得多近。
 *
 * 🔴 为什么要这条代理（2026-10-11 教室机实测逼出来的）：希沃红外一体机经 WebView2
 * 上报的 `PointerEvent.width/height` 恒为退化值 ⇒ 接触面积判据在这类屏上天生没有
 * 信号源。而"手掌"这个物理事实在这类屏上**仍能被观测到**，只是观测维度不同：
 * 它不是"每个触点接触面积多大"，而是"多个触点挨得多近"——
 * 手掌五指是**并排挤在一起**的，多根手指是**隔开一段**的。
 *
 * 🔴 试过另外两个指标，**都被实测否掉**（记在这免得再走一遍）：
 *   · 「包围盒面积 ÷ 点数」：手掌 3033 vs 两根手指 3200 —— 几乎重合，不可用。
 *   · 「每点面积 ≥ 2400」：把「手掌 6 点 40×40」（每点仅 1600）这种真实手掌
 *     形态一起挡掉了，单测直接 8 条变红。
 *
 * 「平均最近邻距」的实测分离度（**越小越像手掌**）：
 *     手掌 6 点 → 156（含同点抖动时更低）｜手指 4 点分散 → 241 ｜ 3 点 → 206 ｜ 2 点 → 321
 * 门槛 190：**触点比这个更挤才判手掌**。手掌侧余量 1.2 倍，
 * 手指侧最紧的 3 点（206）仍在门外。
 *
 * ⚠️ 方向别搞反：这里判的是「**上界**」（比 190 挤），不是「下界」。
 */
function spreadProxyOf(used) {
  if (used.length < 2) return 0;
  const n = used.length;
  let sumD = 0;
  let minD = Infinity;
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const d = Math.hypot(used[i].x - used[j].x, used[i].y - used[j].y);
      sumD += d;
      if (d < minD) minD = d;
    }
  }
  const avgD = sumD / (n * (n - 1) / 2);
  // minD < 8px 视为"挤成一团"（同一根手指的抖动/重复上报），代理信号归零。
  return minD < 8 ? 0 : avgD;
}

export function pickContacts(contacts, minTouchSize) {
  const all = [...contacts];
  const ok = all.filter((p) => touchValidOf(p, minTouchSize));
  if (ok.length || !all.length) {
    return { used: ok, fellBack: false };
  }
  const maxEdge = Math.max(...all.map((p) => Math.max(Number(p.w) || 0, Number(p.h) || 0)));
  return { used: all, fellBack: true, maxEdge };
}

/**
 * 手掌判定。三种监测方式都在这里，返回结论**与全部中间量**（便于写标定日志与单测）：
 *   contacts = 并发点数 + 包围盒几何（不去噪的并发点数判定会被伪触点骗过）；
 *   area     = 各触点上报的接触面积之和；
 *   both     = 两者组合，由 bothMode(and/or) 决定「同时满足 / 满足其一」。
 * 三种方式都要求触点数达到 palmMinContacts（手掌是一把手指，不是一根）。
 * 屏幕完全不上报面积时（接触面积恒 0），area 自动退回几何判定（`areaFellBackToGeom`）。
 */
export function judgePalm(contacts, opts = {}) {
  const {
    minTouchSize = 12,
    mode = "contacts",
    bothMode = "and",
    palmMinContacts = 5,
    palmSizeScale = 1,
  } = opts;

  const picked = pickContacts(contacts, minTouchSize);
  const used = picked.used;
  const bb = bboxOf(used);
  const bboxArea = bb ? bb.area : 0;
  // 触点**原始**上报的接触面积之和（不掺任何估算）：用来判断屏幕到底报没报接触框。
  const rawContactArea = used.reduce(
    (s, p) => s + (rawSizeOf(p).w) * (rawSizeOf(p).h),
    0,
  );
  // 实际参与判定的接触面积之和（估算过尺寸的也算进来）。
  const contactArea = used.reduce((s, p) => s + (Number(p.w) || 0) * (Number(p.h) || 0), 0);

  const geomThreshold = PALM_AREA_BASE * palmSizeScale;
  const areaThreshold = PALM_CONTACT_BASE * palmSizeScale;

  // 🔴 两条判据的「最少触点数」门槛**刻意不同**（2026-10-10 修正）：
  //
  //   · 几何判定：要求 `palmMinContacts`（设置里的「手掌触点阈值」，默认 5）。
  //     它的信号就是"触点散布得多开"，本来就必须先有一把手指，语义自洽。
  //
  //   · 面积判定：只要求 **≥ 2**。绝不能也要求 `palmMinContacts` ——
  //     10-07 我"顺手统一"过一次，结果是把「接触面积」模式从"不要求点数"
  //     抬成了"必须 5 个有效触点"：实机手掌只要有两三个触点被「最小触点尺寸」
  //     去噪层削掉，有效触点就凑不满 5 ⇒ **面积模式彻底触发不了、且毫无提示**
  //     （实机反馈："比之前的不显示更严重"）。这条是排查真凶，别再合回去。
  //     ≥2 只是排除"单根手指"这一种情形：一根手指不可能同时落两个触点，
  //     而单指面积完全可能超过基准（40×40 = 1600 > 1200）。
  const enoughForGeom = used.length >= palmMinContacts;
  // 🔴 面积判据的点数门槛：**1 个触点就够了**（2026-10-11 实机反馈改的）。
  //
  // 教室机实测：手掌按下去时**常常被识别成一个大触点**（而不是 5~6 个小点）——
  // 红外一体机的接触框是整片手掌的合成框。这种情形下：
  //   · 「并发点数」判定**必然失效**（要 5 个触点，而只有 1 个）
  //   · 旧版面积判据也失效（`used.length >= 2` 卡住）⇒ **两种模式都识别不了单点手掌**，
  //     这正是 10-09 反馈「无论怎么调都只有触点数量方式在起作用、且偏大」的根因。
  //
  // 至于"会不会把一根粗手指误判成手掌"：靠**面积阈值**区分，不靠点数。
  // 实测量级：单根手指 20×22≈440、30×35≈1050；手掌合成框 60×80≈4800 起。
  // 基准 PALM_CONTACT_BASE=1200 正好落在两者之间（见下方注释）。
  const enoughForArea = used.length >= 1;
  const geomOk = enoughForGeom && bboxArea >= geomThreshold;

  // 🔴 「接触面积」判据的信号源选择（2026-10-11）：
  //   屏幕**报了**接触框 ⇒ 用真实接触面积之和（原本的语义）。
  //   屏幕**没报**（原始面积恒 0，这台红外一体机的实测情形）⇒ 换用「触点散布代理」，
  //   否则这条判据在这类屏上永远是 0，用户怎么调阈值都不触发（10-09 反馈）。
  const hasRealArea = rawContactArea > 0;
  const spreadProxy = hasRealArea ? 0 : spreadProxyOf(used);
  // 代理信号的量纲是**距离**（像素），不是面积 —— 门槛 150 的依据见 spreadProxyOf 头注。
  const SPREAD_BASE = 190;
  const spreadThreshold = SPREAD_BASE * palmSizeScale;

  // 🔴 **单点必须够大才算手掌**（2026-10-11 实机反馈后的第三处修正）。
  //
  // 去掉 `used.length >= 2` 之后确实让单点手掌能触发了，但也带来误判：
  // 实测一根粗手指 45×50 = 2250 > 1200 ⇒ 会被误判成手掌大橡皮，
  // 表现为"随手一划就变成大橡皮"，比不触发更糟。
  //
  // 区分二者靠**绝对面积**，而不是点数：
  //   · 单根手指  20×22≈440 ~ 45×50≈2250（最粗的手指也就这个量级）
  //   · 手掌合成框 60×80≈4800 ~ 140×200≈28000（**整片手掌的框**）
  // 取 3600 作单点门槛：既挡住全部手指量级，又低于最小的手掌框 4800 一截。
  const SINGLE_TOUCH_BASE = 3600;
  const singleThreshold = SINGLE_TOUCH_BASE * palmSizeScale;
  const bigSingle = hasRealArea && used.length === 1 && contactArea >= singleThreshold;

  // 🔴 多触点时的第二道闸：**触点必须挨得够近**（2026-10-11）。
  //
  // 为什么不能只看面积：实测「面积之和」对多触点是**和**，而"和"天然分不清：
  //     手掌 6 点 40×40 = 9600   每点 1600   包围盒 18200   触点密度 = 3033
  //     手指 4 点 30×35 = 4200   每点 1050   包围盒 70300   触点密度 = 17575
  // 面积比只有 2.3 倍，而**密度差了 5.8 倍** —— 手掌的触点是**挤在一起**的
  // （从掌心到指尖就这么大范围），多根手指则是**摊开**在大屏上的。
  //
  // 🔴 我第一版试图用"每点面积 ≥ 2400"来区分，**实测失败**：它把
  //    「手掌 6 点 40×40」（每点仅 1600）这种真实手掌形态也挡住了 ——
  //    单测直接 8 条变红。这是本项目反复踩的同一个坑（见 MEMORY 里
  //    「两条判据的点数门槛刻意不同」那条）：**给判据加限制必须拿真实量级去验**，
  //    不能只看一条就收手。
  //
  // 密度门槛取 9000：手掌侧留 3 倍余量，手指侧最紧的 4 点分散（17575）仍在门外。
  // 同时保留"面积和 ≥ 面积基准"，让「手掌触发大小」滑块继续有效。
  const DENSITY_BASE = 9000;
  const densityThreshold = DENSITY_BASE * palmSizeScale;
  const density = used.length ? (bb ? bb.area : 0) / used.length : 0;
  const denseEnough = density <= densityThreshold;

  const areaOk = hasRealArea
    ? (used.length === 1
        ? bigSingle
        : enoughForArea && contactArea >= areaThreshold && denseEnough)
    // 上界判定：触点比阈值**更挤**才算手掌（手掌 = 并排，五指挨着）
    : used.length >= 2 && spreadProxy > 0 && spreadProxy <= spreadThreshold;

  let ok;
  if (mode === "area") {
    // 有真实接触框就用它；没有就用散布代理信号。
    // 🔴 2026-10-11：**不再退回几何判定** —— 退回等于把「接触面积」偷换成
    //    「并发点数」，用户会觉得"怎么调都没区别"（10-09 反馈的原话）。
    ok = areaOk;
  } else if (mode === "both") {
    ok = bothMode === "and" ? geomOk && areaOk : geomOk || areaOk;
  } else {
    ok = geomOk;
  }

  return {
    ok,
    geomOk,
    areaOk,
    areaFellBackToGeom: false, // 恒 false：不再退回几何判定（见上方注释），保留字段仅为兼容调用方
    contactArea,
    bboxArea,
    contactsUsed: used.length,
    geomThreshold,
    areaThreshold,
    fellBack: picked.fellBack,
    maxEdge: picked.maxEdge,
    /** 屏幕是否真的上报了触点接触框（false = 用的是散布代理信号）。 */
    hasRealArea,
    /** 散布代理值与其阈值（诊断日志用；没走代理时为 0）。 */
    spreadProxy,
    spreadThreshold,
    /** 有多少触点的尺寸是"估出来的"（ink.js 用 pressure 代填）。 */
    estimatedCount: used.filter((p) => p.sizeEstimated).length,
    /** 触点**原始**上报的尺寸最大值（不经过任何替代量），用于判断设备到底报没报。 */
    rawMaxEdge: used.reduce(
      (m, p) => Math.max(m, rawSizeOf(p).w, rawSizeOf(p).h),
      0,
    ),
  };
}
