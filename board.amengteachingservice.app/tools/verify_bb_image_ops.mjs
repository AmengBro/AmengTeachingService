/**
 * verify_bb_image_ops.mjs —— 黑板「多图片操作」M1 的静态结构探针（2026-11-14）。
 *
 * 覆盖 PLAN-无边黑板与多图片.md 的 M1.1 / M1.2 / M1.3：
 *   · 选中贴图浮条：删除 / 复制 / 置顶，按钮复用黑板底栏那套视觉基类
 *   · 删除两步确认（原地换按钮，不弹系统对话框）
 *   · bbImages 的 item 存 dataUrl，复制才有原始数据可用
 *   · 显隐跟「黑板态 + 选择形态 + 选中图」同步
 *
 * ⚠️ 这是**静态/结构**探针：它证明代码骨架与联动关系，不替代真机点按验证。
 *    运行期手感（300% 缩放热区、贴图上方的浮条会不会压住手柄）仍需真机复验。
 *
 * 用法：node tools/verify_bb_image_ops.mjs
 * 输出只用 ASCII OK/FAIL/RESULT（GBK 控制台下勾叉会乱码）。
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const APP = path.resolve(here, "..");
const html = fs.readFileSync(path.join(APP, "ink.html"), "utf8");
const js = fs.readFileSync(path.join(APP, "src/ink.js"), "utf8");

let pass = 0, fail = 0;
const t = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  OK   ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
};
const has = (re) => re.test(js);
const hasHtml = (re) => re.test(html);

console.log("== A. ink.html：操作条 DOM 与视觉基类 ==");
t("A1  #bbToolbar 容器存在", hasHtml(/<div id="bbToolbar"/));
t("A2  初始 data-confirm=0", hasHtml(/<div id="bbToolbar" data-confirm="0">/));
t("A3  删除按钮 data-act=delete", hasHtml(/data-act="delete"/));
t("A4  复制按钮 data-act=copy", hasHtml(/data-act="copy"/));
t("A5  置顶按钮 data-act=front", hasHtml(/data-act="front"/));
t("A6  确认删除 data-act=confirm-delete", hasHtml(/data-act="confirm-delete"/));
t("A7  取消删除 data-act=cancel-delete", hasHtml(/data-act="cancel-delete"/));
t("A8  .bbTbBtn 与 #bbExit/#bbSave 共用同一视觉基类",
  hasHtml(/#bbExit,\s*#bbSave,\s*\.bbTbBtn\s*\{/));
t("A9  .bbTbBtn 共用焦点环", hasHtml(/\.bbTbBtn:focus-visible/));
t("A10 操作条 z-index=8（压住 #ink 才能直接收 click）",
  hasHtml(new RegExp('#bbToolbar\\s*\\{[\\s\\S]{0,300}?z-index:\\s*8')));
t("A11 触摸热区有 min-width/min-height",
  /\.bbTbBtn\s*\{[\s\S]{0,220}?min-width:\s*\d+px[\s\S]{0,120}?min-height:\s*\d+px/.test(html));
t("A12 确认态隐藏常规三按钮", hasHtml(/#bbToolbar\[data-confirm="1"\] \.bbTbRow \{ display: none; \}/));
t("A13 确认态显示确认行", hasHtml(/#bbToolbar\[data-confirm="1"\] \.bbTbConfirm \{ display: flex; \}/));
t("A14 图标是内联 SVG，不用 emoji", (html.match(/<svg viewBox="0 0 24 24"/g) || []).length >= 3);
t("A15 层级注释已把 bbToolbar 记进 z=8", hasHtml(/#bbToolbar\/#bbExit\/#bbSave\(8\)/));
t("A16 position:absolute 只给底栏两按钮，不落进基类",
  /#bbExit,\s*#bbSave\s*\{\s*position: absolute;\s*display: none;\s*z-index: 8;\s*\}/.test(html));

console.log("== B. ink.js：item 数据、删除 / 复制、显隐联动 ==");
t("B1  绑定 bbToolbar 元素", has(/const bbToolbar = document\.getElementById\("bbToolbar"\)/));
t("B2  addBbImage 支持自定义摆位（复制沿用原尺寸）",
  has(/function addBbImage\(dataUrl, layoutFn = layoutBbImage\)/));
t("B3  item 存下 dataUrl", has(/const item = \{ el, dataUrl \}/));
t("B4  deleteBbImage 已定义", has(/function deleteBbImage\(item\)/));
t("B5  copyBbImage 已定义", has(/function copyBbImage\(item\)/));
t("B6  renderBbToolbar 已定义", has(/function renderBbToolbar\(\)/));
t("B7  resetBbConfirm 已定义", has(/function resetBbConfirm\(\)/));
t("B8  abortBbGestureFor 已定义（删图掐手势）", has(/function abortBbGestureFor\(el\)/));
t("B9  删除从 bbImages 数组摘除", has(/bbImages\.splice\(i, 1\)/));
t("B10 删除移除 DOM 节点", has(/item\.el\.remove\(\)/));
t("B11 复制读的是 item.dataUrl，不是 DOM", has(/addBbImage\(item\.dataUrl, \(el\) =>/));
t("B12 复制沿用原图当前宽高", has(/el\.style\.width = w \+ "px"/));
t("B13 复制向右下错开", has(/clamp\(l \+ 28, 0, Math\.max\(0, W - w\)\)/));
t("B14 复制后选中新图", has(/selectBbImage\(copy\)/));
t("B15 renderBbHandles 收起分支也刷新浮条",
  /if \(!blackboard \|\| !el\) \{\s*bbHandles\.classList\.remove\("on"\);\s*renderBbToolbar\(\);/.test(js));
const rb = js.match(/function renderBbHandles\(\)[\s\S]*?\n\}/);
t("B16 renderBbHandles 显示分支也刷新浮条",
  !!rb && /classList\.add\("on"\)[\s\S]*?renderBbToolbar\(\)/.test(rb[0]));
t("B17 显隐条件含 tool === select", has(/tool !== "select"/));
t("B18 上方放不下翻到下方", has(/if \(y < 8\) y = t \+ h \+ 12/));
t("B19 换选时重置删除确认", /function selectBbImage[\s\S]{0,260}?resetBbConfirm\(\)/.test(js));
t("B20 工具切换时收起浮条", /listen\("tool-change"[\s\S]{0,420}?renderBbToolbar\(\)/.test(js));
t("B21 退出黑板时收起浮条并重置确认",
  /function exitBlackboard[\s\S]{0,900}?bbToolbar\.classList\.remove\("on"\)[\s\S]{0,120}?resetBbConfirm\(\)/.test(js));
t("B22 abort 同时清拖拽与缩放会话", /bbDrag = null;[\s\S]{0,400}?bbResize = null;/.test(js));
t("B23 点击处理用 closest 找按钮（SVG 图标也能命中）",
  has(/e\.target\.closest\("button\[data-act\]"\)/));
t("B24 置顶复用已有 bringBbImageToFront", has(/bringBbImageToFront\(bbSelected\)/));
t("B25 确认删除才真删", has(/deleteBbImage\(bbSelected\)/));

console.log("== C. 语法 ==");
let syntaxOk = true, syntaxErr = "";
try {
  execFileSync(process.execPath, ["--check", path.join(APP, "src/ink.js")], { stdio: "pipe" });
} catch (e) {
  syntaxOk = false;
  syntaxErr = String(e.stderr || e.message).slice(0, 200);
}
t("C1  ink.js 通过 node --check（ESM）", syntaxOk, syntaxErr);

console.log(`RESULT pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);
