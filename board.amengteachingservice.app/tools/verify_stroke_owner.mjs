/**
 * 笔画归属（防两指串笔 / 飞线）纯逻辑探针（12-11，codex 分析落地）。
 *
 * 直接 import 生产模块 src/stroke-owner.js —— 测的是真实过滤/提交逻辑。
 * 场景还原：A 指起笔 → B 指落下抖动 → B 指先抬 → A 指继续写并抬。
 * 旧实现里 B 的坐标会进 A 的 points、B 抬起会提前提交；修后两条都不该发生。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { ownsStroke, strokeSamplesFor, shouldCommitStroke } from "../src/stroke-owner.js";

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ink = readFileSync(path.join(APP, "src/ink.js"), "utf8");

let pass = 0, fail = 0;
function t(name, ok, extra = "") {
  if (ok) { pass++; console.log("  OK  ", name); }
  else { fail++; console.log("  FAIL", name, extra); }
}
const ev = (id, x) => ({ pointerId: id, clientX: x, clientY: 0 });

console.log("== A. 归属判定 ==");
t("A1 owner=1 认 1 指", ownsStroke(1, 1) === true);
t("A2 owner=1 拒 2 指", ownsStroke(1, 2) === false);
t("A3 owner=null（手掌/右键/合成）不拦截", ownsStroke(null, 2) === true);
t("A4 owner=undefined（老合成笔画缺字段）不拦截", ownsStroke(undefined, 9) === true);

console.log("== B. 合并样本逐条过滤 ==");
t("B1 混合样本只留归属者的",
  strokeSamplesFor([ev(1, 10), ev(2, 999), ev(1, 20)], ev(1, 30), 1).map((s) => s.clientX).join(",") === "10,20");
t("B2 合并样本全是别人 ⇒ 空（绝不回退外层）",
  strokeSamplesFor([ev(2, 999), ev(3, 888)], ev(1, 30), 1).length === 0);
t("B3 无合并样本 ⇒ 回退外层且验 ID",
  strokeSamplesFor(null, ev(1, 30), 1).length === 1);
t("B4 无合并样本但外层是别人 ⇒ 空",
  strokeSamplesFor(null, ev(2, 30), 1).length === 0);
t("B5 空合并数组 ⇒ 回退外层且验 ID",
  strokeSamplesFor([], ev(1, 30), 1).length === 1);
t("B6 特殊笔画（owner=null）全放行",
  strokeSamplesFor([ev(1, 10), ev(2, 20)], ev(9, 30), null).length === 2);

console.log("== C. 抬指提交判定 ==");
t("C1 起笔指 up ⇒ 提交", shouldCommitStroke(1, 1) === true);
t("C2 第二指先 up ⇒ 不提交（不提前结束 A 的笔画）", shouldCommitStroke(2, 1) === false);
t("C3 第二指 pointercancel ⇒ 同样不提交", shouldCommitStroke(2, 1) === false);
t("C4 特殊笔画任意指可收尾", shouldCommitStroke(5, null) === true);

console.log("== D. 端到端：飞线是否还会画出来 ==");
{
  // 起笔 A(1) @100
  const pts = [{ x: 100 }];
  const ownerId = 1;
  // B(2) 落下的第一帧 move：合并样本里混入 B 的抖动点
  pts.push(...strokeSamplesFor([ev(1, 110), ev(2, 900)], ev(1, 110), ownerId).map((s) => ({ x: s.clientX })));
  // B 先抬起 —— 旧实现会在这一刻提交并把 active 清空
  const bCommitted = shouldCommitStroke(2, ownerId);
  // A 继续写
  if (!bCommitted) pts.push(...strokeSamplesFor([ev(1, 120)], ev(1, 120), ownerId).map((s) => ({ x: s.clientX })));
  // A 抬起提交
  const aCommitted = shouldCommitStroke(1, ownerId);
  t("D1 笔画里没有 B 的坐标（900 不在序列）", pts.every((p) => p.x < 500), JSON.stringify(pts));
  t("D2 A 的样本连续（100 → 110 → 120）", pts.map((p) => p.x).join(",") === "100,110,120");
  t("D3 B 先抬不提交、A 后抬才提交", bCommitted === false && aCommitted === true);
}

console.log("== E. ink.js 接线（防模块写了没接）==");
t("E1 import 了 stroke-owner 模块", /from "\.\/stroke-owner\.js"/.test(ink)
  && /strokeSamplesFor/.test(ink) && /shouldCommitStroke/.test(ink));
t("E2 beginStroke 接收并写入 ownerId", /function beginStroke\(ownerId = null\)/.test(ink)
  && /ownerId,\s*\n\s*type:/.test(ink));
t("E3 普通书写起笔传 e.pointerId", /beginStroke\(e\.pointerId\)/.test(ink));
t("E4 普通书写采样按本指笔画 + ownerId 逐样本过滤",
  /const st = activeStrokeOf\(e\.pointerId\);[\s\S]{0,260}?const owned = strokeSamplesFor\(samples, e, st\.ownerId\)/.test(ink)
  && /for \(const ce of owned\)/.test(ink) && /st\.points\.push/.test(ink));
t("E5 抬指提交验本指笔画 + ownerId（pointerup/cancel 同源）",
  /const st = activeStrokeOf\(e\.pointerId\);[\s\S]{0,200}?shouldCommitStroke\(e\.pointerId, st\.ownerId\)/.test(ink));
t("E6 手掌/右键仍用无主笔画（GESTURE_KEY，不与手指笔画混）",
  /beginStroke\(ownerId = null\)/.test(ink) && /const g = beginStroke\(\);/.test(ink)
  && /const palmStroke = beginStroke\(\);/.test(ink) && /GESTURE_KEY/.test(ink));
t("E7 无边多指分流优先级未动（手掌判定仍先于手势）",
  /if \(n >= 2 && isPalm\(\)\)/.test(ink) && /if \(panEnabled\(\) && !eraserGesture\)/.test(ink));
t("E8 12-22 多指同时书写：每根触点在 pointerdown 各自建笔（不再 !active 单笔）",
  /const activeStrokes = new Map\(\)/.test(ink)
  && /if \(!activeStrokeOf\(e\.pointerId\)\) \{[\s\S]{0,220}?const st = beginStroke\(e\.pointerId\)/.test(ink)
  && !/if \(!active\) \{\s*\n\s*\/\/ 绑定起笔手指/.test(ink));
t("E9 redraw / bake / 退出手势都遍历所有活动笔画",
  /for \(const st of activeStrokes\.values\(\)\) paintStroke\(st\)/.test(ink)
  && /for \(const st of activeStrokes\.values\(\)\) st\.points = st\.points\.map\(toScreen\)/.test(ink)
  && /function clearActiveStrokes\(\)/.test(ink));
t("E10 手掌抢占回滚全部 pending 笔画；切页/退出/加载清空并复位临时手掌尺寸",
  /\/\/ 从出墨态切入[\s\S]{0,200}?clearActiveStrokes\(\);/.test(ink)
  && /activeStrokes\.clear\(\);\s*\n\s*palmEraserWidth = 0;/.test(ink)
  && /activeStrokes\.clear\(\);[\s\S]{0,80}?resetBlackboardPages\(\);/.test(ink));

t("E11 橡皮/手掌/平移统一空合并事件回退：liveSamples 非空才用 samples，不再 if (samples) 当 [] 真值",
  /const liveSamples = samples && samples\.length \? samples : \[e\];/.test(ink)
  && /if \(eraserGesture === "right"\) \{\s*\n\s*liveSamples\.forEach\(applyMove\);/.test(ink)
  && /if \(eraserGesture === "palm"\) \{\s*\n\s*liveSamples\.forEach\(applyMove\);/.test(ink)
  && !/if \(samples\) samples\.forEach/.test(ink));

console.log("== F. 语法 ==");
for (const f of ["src/stroke-owner.js", "src/ink.js"]) {
  const r = spawnSync(process.execPath, ["--check", path.join(APP, f)], { encoding: "utf8" });
  t(`node --check ${f}`, r.status === 0, r.stderr || "");
}

console.log(`RESULT ${pass}/${pass + fail}`);
process.exitCode = fail ? 1 : 0;
