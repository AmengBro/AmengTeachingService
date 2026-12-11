/**
 * 无限平移 + 捏合缩放的**纯逻辑**探针（11-23）。
 *
 * 为什么不跑 CDP：本机 WebView2 11-19 自动升到 157.0.4341.60，
 * 默认 user-data-dir 下 --remote-debugging-port 被吞（历史探针同样失效）。
 * 这里把 ink.js 的变换/分流公式原样抽成纯函数验证，不碰产品代码、不需要真机。
 *
 * 注意：这是**数学与分支**验证，不替代 300% 缩放真机手感。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const js = readFileSync(path.join(APP, "src/ink.js"), "utf8");

let pass = 0, fail = 0;
function t(name, ok, extra = "") {
  if (ok) { pass++; console.log("  OK  ", name); }
  else { fail++; console.log("  FAIL", name, extra); }
}

// ── 产品公式的纯函数镜像（必须与 ink.js 逐字对应）──────────────
const MIN = 0.25, MAX = 4;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const toWorldX = (x, pan, s) => x / s + pan;
const toWorldY = (y, pan, s) => y / s + pan;
const toScreenX = (wx, pan, s) => (wx - pan) * s;
const toScreenY = (wy, pan, s) => (wy - pan) * s;

console.log("== A. 坐标往返 ==");
for (const [pan, s, x, y] of [[0, 1, 100, 200], [320, 2, 50, 900], [-77, 0.5, 1234, 88]]) {
  const wx = toWorldX(x, pan, s), wy = toWorldY(y, pan, s);
  t(`往返 pan=${pan} scale=${s} (${x},${y})`, Math.abs(toScreenX(wx, pan, s) - x) < 1e-9 && Math.abs(toScreenY(wy, pan, s) - y) < 1e-9);
}
{
  // 同一个世界点 W=100：在两个不同 view 下各自投到屏幕，反算回来必须还是 W。
  const W = 100;
  const s1 = toScreenX(W, 0, 1), s2 = toScreenX(W, 50, 2);
  t("世界坐标在缩放变化时保持不变（笔迹钉在画布上）",
    Math.abs(toWorldX(s1, 0, 1) - W) < 1e-9 && Math.abs(toWorldX(s2, 50, 2) - W) < 1e-9,
    `${s1}/${s2}`);
}

console.log("== B. 两指缩放锚点（中点屏幕位置不动）==");
// ink.js: midWx = pan0 + cx0/s0; newPan = midWx - cx1/target
function zoom(pan0, s0, cx0, cy0, dist0, cx1, cy1, dist1) {
  const target = clamp(s0 * (dist1 / dist0), MIN, MAX);
  const midWx = pan0 + cx0 / s0;
  const midWy = pan0 + cy0 / s0; // 同值简化：panX/panY 用同一数验证数学
  return { pan: midWx - cx1 / target, panY: midWy - cy1 / target, target };
}
{
  // 放大 2x：中点仍在 (500,300)，起点 pan=0、scale=1
  const r = zoom(0, 1, 500, 300, 200, 500, 300, 400);
  t("纯放大 2x 后中点仍钉在 (500,300)",
    Math.abs(r.target - 2) < 1e-9 && Math.abs(toScreenX(toWorldX(500, 0, 1), r.pan, r.target) - 500) < 1e-9);
  const r2 = zoom(0, 1, 500, 300, 200, 560, 300, 400);
  t("放大 + 中点右移 60px ⇒ 内容跟着右移",
    Math.abs(toScreenX(toWorldX(500, 0, 1), r2.pan, r2.target) - 560) < 1e-9, JSON.stringify(r2));
}
{
  const r = zoom(0, 1, 500, 300, 400, 500, 300, 100);
  t("缩小触底 0.25x（4x 下限）", Math.abs(r.target - MIN) < 1e-9, String(r.target));
  const r2 = zoom(0, 1, 500, 300, 100, 500, 300, 800);
  t("放大触顶 4x", Math.abs(r2.target - MAX) < 1e-9, String(r2.target));
}

console.log("== C. 分流决策表（1/2/3/5 指 + 手掌）==");
// 复刻 pointerdown 的判定顺序
function dispatch({ panEnabled, n, palm, panToolOn, eraserGesture, activePtCount }) {
  if (panEnabled && !eraserGesture) {
    if (n >= 2 && palm) return { branch: "palm", activeCleared: false };
    if (panToolOn || n >= 2) return { branch: "pan", activeCleared: activePtCount > 0 };
  }
  if (eraserGesture) return { branch: "eraser-continue", activeCleared: false };
  return { branch: "write", activeCleared: false };
}
t("1 指 ⇒ 书写", dispatch({ panEnabled: true, n: 1, palm: false, panToolOn: false, eraserGesture: null, activePtCount: 0 }).branch === "write");
t("2 指 ⇒ 平移/缩放（大橡皮回归前的误判路径已修）",
  dispatch({ panEnabled: true, n: 2, palm: false, panToolOn: false, eraserGesture: null, activePtCount: 0 }).branch === "pan");
t("3 指 ⇒ 平移（不缩放，交给 dist=0 分支）",
  dispatch({ panEnabled: true, n: 3, palm: false, panToolOn: false, eraserGesture: null, activePtCount: 0 }).branch === "pan");
t("5 指判为手掌 ⇒ 大橡皮（bug 1 的核心断言）",
  dispatch({ panEnabled: true, n: 5, palm: true, panToolOn: false, eraserGesture: null, activePtCount: 1 }).branch === "palm");
t("大面积单点手掌 ⇒ 走原 isPalm 链路（n=1 不抢平移）",
  dispatch({ panEnabled: true, n: 1, palm: true, panToolOn: false, eraserGesture: null, activePtCount: 0 }).branch === "write");
t("已在手掌橡皮态 ⇒ 不被平移抢走",
  dispatch({ panEnabled: true, n: 2, palm: false, panToolOn: false, eraserGesture: "palm", activePtCount: 0 }).branch === "eraser-continue");
t("普通批注层（panEnabled=false）⇒ 一切照旧",
  dispatch({ panEnabled: false, n: 5, palm: true, panToolOn: false, eraserGesture: null, activePtCount: 0 }).branch === "write");

console.log("== D. 源码与探针同步（防漂移）==");
t("ink.js 仍含手掌优先分支 + 手势互斥判定（12-11 起缩放走 gesture-lock 模块）",
  /if \(n >= 2 && isPalm\(\)\)/.test(js) && /decideGestureKind\(/.test(js));
t("ink.js 缩放范围常量与探针镜像一致",
  /const VIEW_SCALE_MIN = 0\.25;/.test(js) && /const VIEW_SCALE_MAX = 4;/.test(js) && MIN === 0.25 && MAX === 4);

console.log(`RESULT pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);
