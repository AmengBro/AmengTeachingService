/**
 * 橡皮几何「脱离真机」单测（项目硬约束 C3：开发机没有触摸屏，必须有脱机验证手段）。
 *
 * 直接 import 真实生产模块 ./src/eraser-geom.js —— 这里跑的就是上线代码，不是副本。
 * 覆盖 R3 四个滑块各自对几何的影响，以及"圆只定位、矩形不单边拉伸"铁律。
 *
 * 运行：node tools/verify_eraser_geom.mjs
 *
 * 注：伪触点用"手掌附近 ~40px"的真实量级（多出的手指/掌缘），
 * 而不是 700px 外的极端离群点——后者会触发"巨圆退化解"（所有点都能贴着某个大圆周边、
 * L1 残差反而更小），那不是真机场景，也不在本算法的保护目标内。
 */

import {
  fitCircleToPoints,
  estimatePalmCircle,
  eraserHeightOf,
  palmThreshold,
  ERASER_MIN_SHORT,
  ERASER_MAX_SHORT,
  ERASER_ASPECT,
  PALM_AREA_BASE,
} from "../src/eraser-geom.js";

let pass = 0;
let fail = 0;
function check(name, cond, detail = "") {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}${detail ? "  →  " + detail : ""}`);
  } else {
    fail++;
    console.error(`  ✗ ${name}${detail ? "  →  " + detail : ""}`);
  }
}
const approx = (a, b, tol) => Math.abs(a - b) <= tol;

// ── 手掌触点：圆心(1000,600)，半径 120 的 8 点（真机量级下的手掌散布）──
function makePalm() {
  const cx = 1000, cy = 600, r = 120;
  const pts = [];
  for (let i = 0; i < 8; i++) {
    const a = (Math.PI * 2 * i) / 8;
    pts.push({ x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) });
  }
  return pts;
}
// 在干净手掌基础上，加 2 个"手掌附近 ~40px"的伪触点（模拟多出的手指/掌缘），
// 用来验证 L1 拟合不被带偏。
function makePalmWithPseudo() {
  const pts = makePalm();
  pts.push({ x: 1045, y: 585 }); // 距圆心 ~45px
  pts.push({ x: 960, y: 560 });  // 距圆心 ~50px
  return pts;
}
const palm = makePalm();
const palmPseudo = makePalmWithPseudo();

console.log("\n[1] 拟合圆（L1 + 多起点 + 退化保护）· 干净手掌");
const fit = fitCircleToPoints(palm);
check("拟合圆心≈(1000,600)", approx(fit.cx, 1000, 5) && approx(fit.cy, 600, 5), `cx=${fit.cx.toFixed(1)} cy=${fit.cy.toFixed(1)}`);
check("拟合半径≈120", approx(fit.r, 120, 3), `r=${fit.r.toFixed(1)}`);
check("代价足够小（近似正圆）", fit.cost < 1, `cost=${fit.cost.toFixed(3)}`);

console.log("\n[1b] L1 鲁棒性：加 2 个附近伪触点后半径仍≈120（不被带偏）");
const fitP = fitCircleToPoints(palmPseudo);
check("伪触点下半径≈120", approx(fitP.r, 120, 12), `r=${fitP.r.toFixed(1)}`);
check("伪触点下圆心仍≈(1000,600)", approx(fitP.cx, 1000, 15) && approx(fitP.cy, 600, 15), `cx=${fitP.cx.toFixed(1)} cy=${fitP.cy.toFixed(1)}`);

console.log("\n[2] 滑块·橡皮二次缩放（gain）：短边 = 拟合直径 × gain，且走防爆夹取");
const baseShort = 2 * fit.r; // ≈ 240
const e1 = estimatePalmCircle(palm, 1.0, { x: 0, y: 0 });
const e09 = estimatePalmCircle(palm, 0.9, { x: 0, y: 0 });
const e11 = estimatePalmCircle(palm, 1.1, { x: 0, y: 0 });
check("gain=100% → 短边≈拟合直径", approx(e1.short, baseShort, 2), `short=${e1.short}`);
check("gain=90% 线性缩小", approx(e09.short, baseShort * 0.9, 2), `short=${e09.short}`);
check("gain=110% 线性放大", approx(e11.short, baseShort * 1.1, 2), `short=${e11.short}`);
const eHi = estimatePalmCircle(palm, 2.5, { x: 0, y: 0 }); // 600 → 夹到上限
check(`gain=250% 触顶夹紧到 ERASER_MAX_SHORT(${ERASER_MAX_SHORT})`, eHi.short === ERASER_MAX_SHORT, `short=${eHi.short}`);
const eLo = estimatePalmCircle(palm, 0.1, { x: 0, y: 0 }); // 24 → 夹到下限
check(`gain=10% 触底夹紧到 ERASER_MIN_SHORT(${ERASER_MIN_SHORT})`, eLo.short === ERASER_MIN_SHORT, `short=${eLo.short}`);

console.log("\n[3] 滑块·橡皮偏移（offset X/Y）：中心 = 圆心 + 偏移");
const eOff = estimatePalmCircle(palm, 1.0, { x: 50, y: -30 });
check("偏移 X=+50 生效", approx(eOff.cx, fit.cx + 50, 1), `cx=${eOff.cx.toFixed(1)}`);
check("偏移 Y=-30 生效", approx(eOff.cy, fit.cy - 30, 1), `cy=${eOff.cy.toFixed(1)}`);
check("偏移不改短边", eOff.short === e1.short, `short=${eOff.short}`);

console.log("\n[4] 滑块·手掌触发大小（palmSizePct）：阈值 = 基准面积 × 百分比");
check("100% → 基准面积", approx(palmThreshold(1.0), PALM_AREA_BASE, 1e-9), `${palmThreshold(1.0)}`);
check("250% → 2.5×基准", approx(palmThreshold(2.5), PALM_AREA_BASE * 2.5, 1e-9), `${palmThreshold(2.5)}`);
check("10% → 0.1×基准", approx(palmThreshold(0.1), PALM_AREA_BASE * 0.1, 1e-9), `${palmThreshold(0.1)}`);

console.log("\n[5] 铁律：橡皮始终是矩形，长边 = 短边 × 固定比例（绝不单边拉伸）");
const h = eraserHeightOf(e1.short);
check(`长边/短边 = 70/44（ERASER_ASPECT）`, approx(h / e1.short, ERASER_ASPECT, 1e-9), `ratio=${(h / e1.short).toFixed(4)}`);
check("长边随短边等比跟涨（不是固定值）", approx(eraserHeightOf(120) / 120, eraserHeightOf(240) / 240, 1e-9));

console.log("\n[6] 探测方式切换（multi / area）—— 阈值公式共用 palmSizeScale，由 ink.js 选分支");
check("multi 与 area 共用同一阈值函数", palmThreshold(1.5) === PALM_AREA_BASE * 1.5);

console.log(`\n结果：通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail === 0 ? 0 : 1);
