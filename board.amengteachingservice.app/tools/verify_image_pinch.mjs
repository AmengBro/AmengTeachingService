/**
 * 无边黑板「12-14 三条交互重构」纯逻辑探针：
 *   ① 多指缩放 / 移动互斥（沿用 gesture-lock，图片手势不会偷偷夹带平移）
 *   ② 抓手并入选择工具（删除独立按钮，单指空白平移 + 轻点取消选中）
 *   ③ 两指同图 = 以图片中心缩放该图（imageZoomRect 纯函数 + ink.js 接线）
 *
 * 直接 import 生产模块 src/gesture-lock.js —— 测的是真实运行路径。
 * 不跑 CDP：本机 WebView2 吞调试端口（环境退化），静态段核对 ink.js 接线。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  initialGestureKind,
  decideGestureKind,
  imageZoomRect,
} from "../src/gesture-lock.js";

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ink = readFileSync(path.join(APP, "src/ink.js"), "utf8");
const html = readFileSync(path.join(APP, "ink.html"), "utf8");

let pass = 0, fail = 0;
function t(name, ok, extra = "") {
  if (ok) { pass++; console.log("  OK  ", name); }
  else { fail++; console.log("  FAIL", name, extra); }
}

/** 图片基准：宽 400 高 200，中心在世界 (1000, 600)。 */
const BASE = { iw: 400, ih: 200, cx: 1000, cy: 600 };

console.log("== A. imageZoomRect 数学（纯函数）==");
{
  const r = imageZoomRect(BASE, 2);
  t("A1 间距翻倍 ⇒ 尺寸 2x（800×400）",
    Math.abs(r.iw - 800) < 1e-9 && Math.abs(r.ih - 400) < 1e-9, JSON.stringify(r));
  t("A2 中心世界坐标不变 (1000,600)",
    Math.abs(r.wx + r.iw / 2 - 1000) < 1e-9 && Math.abs(r.wy + r.ih / 2 - 600) < 1e-9);
  t("A3 左上角随缩放反向移动（钉中心）",
    Math.abs(r.wx - 600) < 1e-9 && Math.abs(r.wy - 400) < 1e-9);
  t("A4 宽高比恒定", Math.abs(r.iw / r.ih - 2) < 1e-9);
}
{
  const r = imageZoomRect(BASE, 0.5);
  t("A5 间距减半 ⇒ 尺寸 0.5x（200×100）",
    Math.abs(r.iw - 200) < 1e-9 && Math.abs(r.ih - 100) < 1e-9);
  t("A6 缩小后中心仍不变",
    Math.abs(r.wx + r.iw / 2 - 1000) < 1e-9 && Math.abs(r.wy + r.ih / 2 - 600) < 1e-9);
}
{
  const r = imageZoomRect(BASE, 1);
  t("A7 ratio=1 ⇒ 原地不动（回退到原始 wx/wy）",
    Math.abs(r.iw - 400) < 1e-9 && Math.abs(r.wx - 800) < 1e-9 && Math.abs(r.wy - 500) < 1e-9);
}
{
  const r = imageZoomRect(BASE, 100, { maxW: 4000, maxH: 4000 });
  t("A8 上限护栏：不超 maxW/maxH，等比",
    Math.abs(r.iw - 4000) < 1e-9 && Math.abs(r.ih - 2000) < 1e-9);
  const r2 = imageZoomRect(BASE, 0.001, { minW: 100, minH: 50 });
  t("A9 下限护栏：不小于 minW/minH，等比",
    Math.abs(r2.iw - 100) < 1e-9 && Math.abs(r2.ih - 50) < 1e-9);
  t("A10 极端 ratio 翻不了面（iw/ih 恒正）", r.iw > 0 && r.ih > 0 && r2.iw > 0 && r2.ih > 0);
}
{
  // 非对称图片（宽高比 3.2）+ 非对称下限：等比 clamp 应取最紧那条。
  const b = { iw: 32, ih: 10, cx: 0, cy: 0 };
  const r = imageZoomRect(b, 1, { minW: 40, minH: 30 });
  t("A11 非对称下限取最紧约束（minH 主导 ⇒ 3.2x，宽 102.4）",
    Math.abs(r.ih - 30) < 1e-9 && Math.abs(r.iw - 96) < 1e-9,
    JSON.stringify(r));
}

console.log("== B. 开局判定新签名（抓手已删）==");
t("B1 单指（选择空白平移）⇒ 直接锁 pan",
  initialGestureKind({ count: 1, dist: 0 }) === "pan");
t("B2 3 指 ⇒ 锁 pan", initialGestureKind({ count: 3, dist: 0 }) === "pan");
t("B3 两指零间距 ⇒ 锁 pan", initialGestureKind({ count: 2, dist: 0 }) === "pan");
t("B4 真两指 ⇒ 观察中(null)，交给幅度判定",
  initialGestureKind({ count: 2, dist: 200 }) === null);
t("B5 旧 panToolOn 字段被忽略（签名兼容，不会误锁 pan）",
  initialGestureKind({ count: 2, dist: 200, panToolOn: true }) === null);

console.log("== C. 互斥不受图片手势影响 ==");
t("C1 图片缩放分支有独立 return（早退，视图变换在它之后）",
  /if \(panGesture\.kind === "image-zoom"\) \{[\s\S]{0,1400}?renderBbToolbar\(\);\s*return;\s*\}/.test(ink)
  && /return;\s*\}[\s\S]{0,1200}?const next = panZoomNextView/.test(ink));
t("C2 图片缩放分支内不调 setView（不夹带平移）",
  /if \(panGesture\.kind === "image-zoom"\) \{[\s\S]{0,1400}?renderBbToolbar\(\);\s*return;/.test(ink)
  && !/if \(panGesture\.kind === "image-zoom"\) \{[\s\S]{0,1400}?setView\(/.test(ink));

console.log("== D. ink.js 三条接线（防模块对了没接上）==");
t("D1 import 了 imageZoomRect",
  /import \{[\s\S]{0,200}?imageZoomRect,[\s\S]{0,80}?\} from "\.\/gesture-lock\.js"/.test(ink)
  || /imageZoomRect,/.test(ink) && /from "\.\/gesture-lock\.js"/.test(ink));
t("D2 两指同图判定：imgA === imgB 才进 image-zoom",
  /const imgA = bbHitTest\(pts\[0\]\.x, pts\[0\]\.y\);/.test(ink)
  && /const imgB = bbHitTest\(pts\[1\]\.x, pts\[1\]\.y\);/.test(ink)
  && /if \(imgA && imgA === imgB\)/.test(ink));
t("D3 跨图 / 一图一空不进 image-zoom（落到下面的视图手势）",
  /if \(imgA && imgA === imgB\) \{[\s\S]{0,1200}?return;\s*\}\s*\}\s*\n[\s\S]{0,300}?const singleSelectBlank/.test(ink));
t("D4 image-zoom 会话锁定 + 记录图片中心与固有尺寸",
  /kind: "image-zoom"/.test(ink)
  && /imageBase: \{[\s\S]{0,160}?cx: imgA\.wx \+ imgA\.iw \/ 2,[\s\S]{0,60}?cy: imgA\.wy \+ imgA\.ih \/ 2/.test(ink));
t("D5 图片缩放改 iw/ih + wx/wy（中心锚点公式来自纯函数）",
  /imageZoomRect\(b, ratio, \{/.test(ink)
  && /it\.iw = rect\.iw; it\.ih = rect\.ih;/.test(ink)
  && /it\.wx = rect\.wx; it\.wy = rect\.wy;/.test(ink));
t("D6 只认开局两指 ID：第三指落下/抬起不干扰（防 dist=0 缩到最小）",
  /const ids = \[\.\.\.activePointers\.keys\(\)\];/.test(ink)
  && /imageIds: \[ids\[0\], ids\[1\]\]/.test(ink)
  && /const p0 = activePointers\.get\(panGesture\.imageIds\[0\]\);/.test(ink)
  && /const p1 = activePointers\.get\(panGesture\.imageIds\[1\]\);/.test(ink)
  && /if \(!p0 \|\| !p1\) return;/.test(ink));
t("D7 图片手势只有开局两指之一抬起才收会话",
  /if \(panGesture\.imageIds\.includes\(e\.pointerId\)\) panGesture = null;/.test(ink));

console.log("== E. 抓手并入选择 ==");
t("E1 独立抓手按钮 DOM 已删", !/id="bbPanBtn"/.test(html));
t("E2 独立抓手 CSS 显隐规则已删", !/#bbPanBtn \{ display: none; \}/.test(html));
t("E3 panToolOn 变量与监听已删（仅注释可提）",
  !/let panToolOn/.test(ink) && !/bbPanBtn\.addEventListener/.test(ink));
t("E4 选择工具单指空白平移：singleSelectBlank 判定（含命中排除）",
  /const singleSelectBlank =[\s\S]{0,140}?n === 1 && tool === "select"[\s\S]{0,180}?!bbHandleHit\([\s\S]{0,120}?!bbHitTest\(/.test(ink));
t("E5 会话带 tapDeselect 标记", /tapDeselect: singleSelectBlank/.test(ink));
t("E6 抬手轻点取消选中、拖过保留（阈值 TAP_SLOP_PX）",
  /const TAP_SLOP_PX = 8;/.test(ink)
  && /if \(panGesture\.tapDeselect\) \{[\s\S]{0,220}?moved < TAP_SLOP_PX\) selectBbImage\(null\)/.test(ink));
t("E7 两层命中测试互不打架：新增 abortBbSessions 中断拖图/resize",
  /function abortBbSessions\(\)/.test(ink)
  && /abortBbSessions\(\);/.test(ink));
t("E8 reset 点不再复位抓手",
  !/panToolOn = false/.test(ink));

console.log("== F. 空合并事件回退（codex 12-14 遗漏③）==");
t("F1 pan 会话空数组也回退外层事件更新触点表（12-22 统一成 liveSamples）",
  /const liveSamples = samples && samples\.length \? samples : \[e\];/.test(ink)
  && /if \(panGesture\) \{[\s\S]{0,200}?liveSamples\.forEach\(applyMove\);/.test(ink));

console.log("== G. 语法 ==");
for (const f of ["src/gesture-lock.js", "src/ink.js"]) {
  const r = spawnSync(process.execPath, ["--check", path.join(APP, f)], { encoding: "utf8" });
  t(`node --check ${f}`, r.status === 0, r.stderr || "");
}

console.log(`RESULT ${pass}/${pass + fail}`);
