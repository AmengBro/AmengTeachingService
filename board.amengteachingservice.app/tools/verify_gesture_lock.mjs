/**
 * 无边黑板「平移 / 缩放互斥」纯逻辑探针（12-11）。
 *
 * 直接 import 生产模块 src/gesture-lock.js —— 测的就是真实运行路径，不是镜像副本。
 * 不跑 CDP：本机 WebView2 157.0.4341.60 吞掉 --remote-debugging-port（环境退化）。
 * 静态段同时核对 ink.js 的接线，防止写成「模块对了但没接上」。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  LOCK_MIN_PX,
  DOMINANCE,
  STALEMATE_PX,
  decideGestureKind,
  initialGestureKind,
  panZoomNextView,
} from "../src/gesture-lock.js";

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ink = readFileSync(path.join(APP, "src/ink.js"), "utf8");

let pass = 0, fail = 0;
function t(name, ok, extra = "") {
  if (ok) { pass++; console.log("  OK  ", name); }
  else { fail++; console.log("  FAIL", name, extra); }
}
const START = { cx: 500, cy: 300, dist: 200 };
const K = (cur, opts) => decideGestureKind(START, cur, opts);
function gesture(kind, overrides = {}) {
  return {
    kind, cx: 500, cy: 300, panX: 0, panY: 0, scale: 1, dist: 200,
    startCx: 500, startCy: 300, ...overrides,
  };
}

console.log("== A. 开局就能判定的类型 ==");
t("A1 抓手单指 ⇒ 直接锁平移", initialGestureKind({ panToolOn: true, count: 1, dist: 0 }) === "pan");
t("A2 3 指 ⇒ 直接锁平移", initialGestureKind({ panToolOn: false, count: 3, dist: 0 }) === "pan");
t("A3 两指零间距 ⇒ 直接锁平移", initialGestureKind({ panToolOn: false, count: 2, dist: 0 }) === "pan");
t("A4 真两指有间距 ⇒ 观察中(null)", initialGestureKind({ panToolOn: false, count: 2, dist: 200 }) === null);
t("A5 抓手 + 两指 ⇒ 锁平移（缩放无效）", initialGestureKind({ panToolOn: true, count: 2, dist: 200 }) === "pan");

console.log("== B. 前几帧幅度判定 ==");
t("B1 纯平移：中点右移 48、间距不变 ⇒ pan", K({ cx: 548, cy: 300, dist: 200 }) === "pan");
t("B2 纯缩放：中点不动、间距 +80 ⇒ zoom", K({ cx: 500, cy: 300, dist: 280 }) === "zoom");
t("B3 两者都动但平移占优（48 vs 12）⇒ pan", K({ cx: 548, cy: 300, dist: 212 }) === "pan");
t("B4 两者都动但缩放占优（12 vs 80）⇒ zoom", K({ cx: 512, cy: 300, dist: 280 }) === "zoom");
t("B5 微小抖动（5 / 2px）⇒ 不锁定", K({ cx: 505, cy: 302, dist: 202 }) === null);
t("B6 幅度接近且都小（13 / 12px）⇒ 继续观察", K({ cx: 513, cy: 300, dist: 212 }) === null);
t("B7 势均力敌但够大（30 / 30px）⇒ 兜底锁 pan", K({ cx: 530, cy: 300, dist: 230 }) === "pan");
t("B8 势均力敌缩放略大（28 / 32px）⇒ 兜底锁 zoom", K({ cx: 528, cy: 300, dist: 232 }) === "zoom");
t("B9 斜向位移按欧氏距离（30,40 → 50px）⇒ pan", K({ cx: 530, cy: 340, dist: 200 }) === "pan");
t("B10 阈值常量自洽（12 / 1.35 / 28）", LOCK_MIN_PX === 12 && DOMINANCE === 1.35 && STALEMATE_PX === 28);

console.log("== C. 锁定后只执行一种变换 ==");
t("C1 未锁定 ⇒ 返回 null（判定期间冻结视口）",
  panZoomNextView(gesture(null), { cx: 560, cy: 300, dist: 260 }, 1) === null);
{
  const r = panZoomNextView(gesture("pan"), { cx: 560, cy: 340, dist: 400 }, 1);
  t("C2 锁 pan：中点右/下移 ⇒ 视口左/上移，scale 不变",
    Math.abs(r.panX + 60) < 1e-9 && Math.abs(r.panY + 40) < 1e-9 && r.scale === 1,
    JSON.stringify(r));
  t("C3 锁 pan：间距翻倍也绝不缩放（另一者失效）", r.scale === 1);
}
{
  // 锁定瞬间基准 cx=500 cy=300 pan=0 scale=1；target=400/200=2
  // midWorld=(500,300)；锚点固定在锁定中点 ⇒ newPan=(500-250, 300-150)
  const r = panZoomNextView(gesture("zoom"), { cx: 560, cy: 300, dist: 400 }, 2);
  t("C4 锁 zoom：间距翻倍 ⇒ 2x；中点右移 60 不产生平移（锚点固定）",
    Math.abs(r.scale - 2) < 1e-9 && Math.abs(r.panX - 250) < 1e-9 && Math.abs(r.panY - 150) < 1e-9,
    JSON.stringify(r));
  const anchorX = (500 - r.panX) * r.scale;
  const anchorY = (300 - r.panY) * r.scale;
  t("C5 缩放锚点仍在锁定时的屏幕位置 (500,300)",
    Math.abs(anchorX - 500) < 1e-9 && Math.abs(anchorY - 300) < 1e-9);
}
t("C6 缩放触顶 4x",
  Math.abs(panZoomNextView(gesture("zoom"), { cx: 500, cy: 300, dist: 2000 }, 8).scale - 4) < 1e-9);
t("C7 缩放触底 0.25x",
  Math.abs(panZoomNextView(gesture("zoom"), { cx: 500, cy: 300, dist: 20 }, 0.25).scale - 0.25) < 1e-9);
{
  const r = panZoomNextView(gesture("zoom", { scale: 2, dist: 200 }), { cx: 500, cy: 300, dist: 400 }, 2);
  t("C8 已在 2x 基础上再翻倍 ⇒ 4x（比例基准用锁定时的 scale/dist）", Math.abs(r.scale - 4) < 1e-9);
}

console.log("== D. ink.js 接线（防模块写了没接）==");
t("D1 import 了纯函数模块", /from "\.\/gesture-lock\.js"/.test(ink)
  && /decideGestureKind/.test(ink) && /panZoomNextView/.test(ink));
t("D2 pointerdown 记录开局判定基准 + 初始 kind",
  /startCx: cx, startCy: cy, startDist: dist/.test(ink) && /kind: initialGestureKind\(/.test(ink));
t("D3 pointermove 先判定后变换，冻结期不调 setView",
  /decideGestureKind\([\s\S]{0,900}?panZoomNextView\([\s\S]{0,150}?if \(next\) setView/.test(ink));
t("D4 旧「两指同时平移+缩放」内联公式已删",
  !/const target = clamp\(panGesture\.scale \* \(dist \/ panGesture\.dist\)/.test(ink));
t("D5 触点数变化 ⇒ 锁平移（缩放不可能了）",
  /panGesture\.kind === null && \(pts\.length !== 2 \|\| panToolOn\)\) panGesture\.kind = "pan"/.test(ink));
t("D6 endPointer 只在观察期重设判定基准，锁定后不重判",
  /if \(panGesture\.kind === null\) \{[\s\S]{0,160}?startCx = cx/.test(ink));
t("D7 普通透明层仍不受影响（手势只在 panEnabled 门控内）",
  /if \(panEnabled\(\) && !eraserGesture\) \{/.test(ink));

console.log("== E. 语法 ==");
for (const f of ["src/gesture-lock.js", "src/ink.js"]) {
  const r = spawnSync(process.execPath, ["--check", path.join(APP, f)], { encoding: "utf8" });
  t(`node --check ${f}`, r.status === 0, r.stderr || "");
}

console.log(`RESULT ${pass}/${pass + fail}`);
process.exitCode = fail ? 1 : 0;
