/**
 * 笔迹全选 / 套索（12-19）纯函数探针。
 *
 * 直接 import 生产模块 src/ink-select.js —— 测的就是真实运行路径。
 * 不跑 CDP：本机 WebView2 吞调试端口（环境退化），静态段核对 ink.js / dock.js 接线。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  pointInPolygon,
  lassoSelectStrokes,
  selectionBounds,
  resizeSelectionBox,
  scaleAnchorOf,
  pointAfterScale,
  strokeScaleWidth,
  hitSelectionBox,
  selectionScreenRect,
} from "../src/ink-select.js";

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ink = readFileSync(path.join(APP, "src/ink.js"), "utf8");
const dock = readFileSync(path.join(APP, "src/dock.js"), "utf8");
const dockHtml = readFileSync(path.join(APP, "dock.html"), "utf8");
const inkHtml = readFileSync(path.join(APP, "ink.html"), "utf8");

let pass = 0, fail = 0;
function t(name, ok, extra = "") {
  if (ok) { pass++; console.log("  OK  ", name); }
  else { fail++; console.log("  FAIL", name, extra); }
}
const near = (a, b, eps = 1e-6) => Math.abs(a - b) < eps;

// ── A. 点在多边形（射线法 + 自动闭合）─────────────────────────
console.log("== A. pointInPolygon：射线法 + 末点自动连回起点 ==");
{
  const square = [{x:0,y:0},{x:10,y:0},{x:10,y:10},{x:0,y:10}];
  t("A1 中心点在内", pointInPolygon(5, 5, square) === true);
  t("A2 远点在外", pointInPolygon(20, 5, square) === false);
  t("A3 上方在外", pointInPolygon(5, -3, square) === false);
  t("A4 少于 3 点 ⇒ false", pointInPolygon(5, 5, [{x:0,y:0},{x:10,y:0}]) === false);
  t("A5 非数组 / 非数坐标 ⇒ false",
    pointInPolygon(5, 5, null) === false && pointInPolygon(NaN, 5, square) === false);
}
{
  // 自动闭合：最后一个点停在 (0,9)，没写回 (0,0)；(1,5) 仍在左边框内侧 ⇒ 在内。
  const openPoly = [{x:0,y:0},{x:10,y:0},{x:10,y:10},{x:0,y:9}];
  t("A6 末点未回到起点也闭合（端点偏差照样圈中）", pointInPolygon(1, 5, openPoly) === true);
  t("A7 闭合边 (0,9)→(0,0) 生效：左边框内侧命中", pointInPolygon(0.5, 5, openPoly) === true);
}

// ── B. 套索圈选 ────────────────────────────────────────────
console.log("== B. lassoSelectStrokes：点命中 + 线段穿过兜底 ==");
{
  const box = [{x:0,y:0},{x:100,y:0},{x:100,y:100},{x:0,y:100}];
  const inStroke = { points: [{x:50,y:50}] };
  const outStroke = { points: [{x:200,y:200}] };
  const edgeStroke = { points: [{x:-50,y:50},{x:150,y:50}] }; // 两端在外、线段横穿套索
  const got = lassoSelectStrokes([inStroke, outStroke, edgeStroke], box);
  t("B1 套索内笔迹被选中", got.includes(inStroke));
  t("B2 套索外笔迹不选中", !got.includes(outStroke));
  t("B3 长笔画横穿套索（端点都在外）仍选中", got.includes(edgeStroke));
  t("B4 保持原顺序", got.indexOf(inStroke) < got.indexOf(edgeStroke));
}
{
  const box = [{x:0,y:0},{x:50,y:0},{x:50,y:50},{x:0,y:50}];
  t("B5 路径 < 3 点 ⇒ 空", lassoSelectStrokes([{points:[{x:1,y:1}]}], [{x:0,y:0},{x:5,y:5}]).length === 0);
  t("B6 退化路径（零面积）⇒ 空",
    lassoSelectStrokes([{points:[{x:1,y:1}]}], [{x:0,y:0},{x:5,y:0},{x:10,y:0}]).length === 0);
  t("B7 只传 strokes（不作用于图片）：images 参数不存在也能跑",
    lassoSelectStrokes([{points:[{x:1,y:1}]}], box).length >= 0);
  t("B8 空笔迹 / 坏点被跳过",
    lassoSelectStrokes([{points:[]}, {points:[null]}, null], box).length === 0);
}

// ── C. 选区包围盒 ──────────────────────────────────────────
console.log("== C. selectionBounds：世界包围盒 + 笔宽外扩 ==");
{
  // width=4 ⇒ pad = 4/2+2 = 4 ⇒ minX=10-4=6, maxX=30+4=34, w=28
  const b = selectionBounds([{ type:"pen", width:4, points:[{x:10,y:20},{x:30,y:40}] }]);
  t("C1 pen 包围盒含 width/2+2 外扩",
    b && near(b.minX, 6) && near(b.minY, 16) && near(b.maxX, 34) && near(b.maxY, 44), JSON.stringify(b));
  t("C2 w/h 口径", b && near(b.w, 28) && near(b.h, 28));
}
{
  const b = selectionBounds([{ type:"eraser", width:44, points:[{x:0,y:0}] }]);
  // eraser pad = max(44, 44*70/44)/2 + 2 = 70/2+2 = 37
  t("C3 eraser 按长边(70)/2+2 外扩（包住矩形章）",
    b && near(b.minX, -37) && near(b.maxX, 37), JSON.stringify(b));
}
{
  t("C4 空集合 ⇒ null", selectionBounds([]) === null);
  t("C5 多笔取并集", (() => {
    const b = selectionBounds([
      {width:0, points:[{x:0,y:0}]},
      {width:0, points:[{x:100,y:80}]},
    ]);
    return b && b.minX <= 0 && b.maxX >= 100 && b.maxY >= 80;
  })());
}

// ── D. 8 向拉伸 ────────────────────────────────────────────
console.log("== D. resizeSelectionBox：对边固定 + 护栏 + 等比 ==");
{
  const box = {minX:0,minY:0,maxX:100,maxY:50,w:100,h:50};
  const e = resizeSelectionBox(box, "e", 20, 0);
  t("D1 右拉：左边钉住、右边 +20", near(e.minX,0) && near(e.maxX,120), JSON.stringify(e));
  const w = resizeSelectionBox(box, "w", 20, 0);
  t("D2 左拉：右边钉住、左边 +20", near(w.maxX,100) && near(w.minX,20), JSON.stringify(w));
  const n = resizeSelectionBox(box, "n", 0, 10);
  t("D3 上拉：下边钉住、上边 +10", near(n.maxY,50) && near(n.minY,10), JSON.stringify(n));
  const se = resizeSelectionBox(box, "se", 10, 5);
  t("D4 右下角：左上钉住", near(se.minX,0) && near(se.minY,0) && near(se.maxX,110) && near(se.maxY,55));
}
{
  const box = {minX:0,minY:0,maxX:100,maxY:50,w:100,h:50};
  const tiny = resizeSelectionBox(box, "se", -1000, -1000, {minW:12, minH:12});
  t("D5 缩到下限即停、不翻面", tiny.w >= 12 - 1e-6 && tiny.h >= 12 - 1e-6 && tiny.minX <= tiny.maxX);
  const nullBox = resizeSelectionBox(null, "e", 10, 0);
  t("D6 空 box 健壮（不抛错）", nullBox && nullBox.w === 0);
}
{
  const box = {minX:0,minY:0,maxX:100,maxY:50,w:100,h:50};
  const a = resizeSelectionBox(box, "se", 20, 0, {keepAspect:true, minW:12, minH:12});
  t("D7 keepAspect：角手柄维持 2:1", near(a.w / a.h, 2), JSON.stringify(a));
  const edge = resizeSelectionBox(box, "e", 20, 0, {keepAspect:true, minW:12, minH:12});
  t("D8 keepAspect 不影响边手柄（自由拉伸）", near(edge.w, 120) && near(edge.h, 50));
}

// ── E. 缩放锚点 / 笔宽 ─────────────────────────────────────
console.log("== E. 缩放变换：锚点 + 笔宽 ==");
{
  const box = {minX:0,minY:0,maxX:100,maxY:100,w:100,h:100};
  const a = scaleAnchorOf(box, "se");
  t("E1 se 缩放锚点 = 左上", near(a.x,0) && near(a.y,0));
  const a2 = scaleAnchorOf(box, "nw");
  t("E2 nw 缩放锚点 = 右下", near(a2.x,100) && near(a2.y,100));
  const p = pointAfterScale({x:50,y:50}, {x:0,y:0}, 2, 2);
  t("E3 点按锚点 2x", near(p.x,100) && near(p.y,100));
  t("E4 等比缩放笔宽 × 倍率", near(strokeScaleWidth(4, 2, 2), 8));
  t("E5 笔宽下限 0.5", strokeScaleWidth(0.5, 0.1, 0.1) >= 0.5);
}

// ── F. 选区命中（屏幕坐标）─────────────────────────────────
console.log("== F. hitSelectionBox：8 向手柄 / 内部 / 外部 ==");
{
  const rect = {x:100,y:100,w:200,h:100};
  t("F1 内部 ⇒ 空串（移动）", hitSelectionBox(rect, 200, 150) === "");
  t("F2 左上手柄", hitSelectionBox(rect, 100, 100) === "nw");
  t("F3 右边手柄", hitSelectionBox(rect, 300, 150) === "e");
  t("F4 下方手柄", hitSelectionBox(rect, 200, 200) === "s");
  t("F5 外部 ⇒ null", hitSelectionBox(rect, 400, 400) === null);
  t("F6 grab 外扩命中", hitSelectionBox(rect, 94, 94, 12) === "nw");
  t("F7 空 rect ⇒ null", hitSelectionBox(null, 5, 5) === null);
}

// ── G. 世界框 → 屏幕框 ─────────────────────────────────────
console.log("== G. selectionScreenRect：视口换算 + 最小尺寸 ==");
{
  const box = {minX:100,minY:100,maxX:200,maxY:150,w:100,h:50};
  const r = selectionScreenRect(box, 50, 50, 1);
  t("G1 pan 换算", near(r.x,50) && near(r.y,50) && near(r.w,100) && near(r.h,50), JSON.stringify(r));
  const r2 = selectionScreenRect(box, 50, 50, 2);
  t("G2 scale 换算", near(r2.x,100) && near(r2.w,200));
  const tiny = {minX:0,minY:0,maxX:2,maxY:2,w:2,h:2};
  const r3 = selectionScreenRect(tiny, 0, 0, 1, 36);
  t("G3 小笔迹撑到 minSize（中心不动）", near(r3.w,36) && near(r3.h,36) && near(r3.x,-17));
  t("G4 空 box ⇒ null", selectionScreenRect(null, 0, 0, 1) === null);
}

// ── H. 接线静态核对 ────────────────────────────────────────
console.log("== H. 生产接线静态核对 ==");
t("H1 ink.js import 纯模块", /from "\.\/ink-select\.js"/.test(ink));
t("H2 ink.js 监听 ink-select-action", /listen\("ink-select-action"/.test(ink));
t("H3 dock.js 发出 ink-select-action", /emit\("ink-select-action"/.test(dock));
t("H4 dock.js 选择二次点击弹卡", /name === "select"[\s\S]{0,220}?panel === "inkselect"/.test(dock));
t("H5 dock.html 有全选/套索两按钮",
  /id="inkSelAll"/.test(dockHtml) && /id="inkSelLasso"/.test(dockHtml));
t("H6 ink.html 有笔迹选区框", /id="inkSelBox"/.test(inkHtml));
t("H7 全选走 selectionBounds（setInkSelection 内）",
  /function setInkSelection[\s\S]{0,240}?selectionBounds\(picked\)/.test(ink));
t("H8 套索走 lassoSelectStrokes", /lassoSelectStrokes\(/.test(ink));
t("H9 选区渲染走 selectionScreenRect", /selectionScreenRect\(/.test(ink));

// ── J. 普通透明层穿透接管（12-19 报障：普通模式下无法正常全选/套索）──
console.log("== J. 普通模式穿透接管 ==");
t("J1  接管函数存在且临时关穿透 + 显墨迹",
  /function enterInkSelCapture\(\) \{[\s\S]{0,600}?pushInkSelThrough\(false\)/.test(ink)
  && /function enterInkSelCapture\(\) \{[\s\S]{0,600}?canvas\.style\.opacity = "1"/.test(ink));
t("J2  还原按工具+黑板态收敛回不变式",
  /function restoreInkSelThrough\(\) \{[\s\S]{0,400}?const want = tool === "select" && !blackboard/.test(ink)
  && /pushInkSelThrough\(want\)/.test(ink));
t("J3  穿透写入走串行链（setThrough 也并入）",
  /function pushInkSelThrough\(enable\) \{[\s\S]{0,300}?invoke\("set_click_through", \{ enable \}\)/.test(ink)
  && /async function setThrough\(on\) \{[\s\S]{0,900}?await pushInkSelThrough\(on\)/.test(ink));
t("J4  接管刻意的副作用：不广播 click-through（不触发自动冻结）",
  !/function enterInkSelCapture\(\) \{[\s\S]{0,700}?emit\("click-through"/.test(ink));
t("J5  ink-select-action 不再要求黑板",
  !/if \(!blackboard \|\| tool !== "select"\) return;/.test(ink)
  && /listen\("ink-select-action"[\s\S]{0,400}?if \(tool !== "select"\) return;/.test(ink));
t("J6  全选分支先接管", /if \(action === "all"\) \{[\s\S]{0,260}?enterInkSelCapture\(\)/.test(ink));
t("J7  套索分支接管并保持待命",
  /inkSelArmed = true;[\s\S]{0,200}?showToast\("拖动画出套索/.test(ink)
  && /enterInkSelCapture\(\);\s*\n\s*inkSelArmed = true;/.test(ink));
t("J8  pointerdown 拦截放宽到普通接管态",
  /tool === "select" && \(blackboard \|\| inkSelCapturing\)/.test(ink));
t("J9  选区框渲染不再限定黑板",
  !/if \(!blackboard \|\| !inkSelBox\)/.test(ink) && /if \(!inkSelBox\) \{ inkSelBoxEl\.classList\.remove/.test(ink));
t("J10 清选区/空命中/手掌抢占/进黑板都还原穿透",
  /function clearInkSelection\(\) \{[\s\S]{0,400}?restoreInkSelThrough\(\)/.test(ink)
  && /套索没圈到笔迹/.test(ink) && /restoreInkSelThrough\(\); \/\/ 一次性动作没成/.test(ink)
  && /function abortInkSelSession\(\) \{[\s\S]{0,600}?if \(!selectedStrokes\.length\) restoreInkSelThrough\(\)/.test(ink)
  && /async function enterBlackboard\(\) \{[\s\S]{0,300}?clearInkSelection\(\);[\s\S]{0,120}?bbPrevThrough = throughOn/.test(ink));
t("J11 Esc 可清选区", /e\.key === "Escape" && \(inkSelCapturing \|\| inkSelArmed \|\| inkSelBox\)/.test(ink));

console.log("== I. 语法 ==");
for (const f of ["src/ink-select.js", "src/ink.js", "src/dock.js", "tools/verify_ink_select.mjs"]) {
  const r = spawnSync(process.execPath, ["--check", path.join(APP, f)], { encoding: "utf8" });
  t(`node --check ${f}`, r.status === 0, r.stderr || "");
}

console.log(`RESULT ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
