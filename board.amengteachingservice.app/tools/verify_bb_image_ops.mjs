/**
 * verify_bb_image_ops.mjs —— 黑板「多图片操作」M1 的静态结构探针（2026-11-14）。
 *
 * 覆盖 PLAN-无边黑板与多图片.md 的 M1.1 / M1.2 / M1.3 + 11-14 三个 issue：
 *   · 选中贴图浮条：删除 / 复制 / **手动**置于顶层（点中不自动抬层）
 *   · 删除两步确认（原地换按钮，不弹系统对话框）
 *   · bbImages 的 item 存 dataUrl，复制才有原始数据可用
 *   · 显隐跟「黑板态 + 选择形态 + 选中图」同步
 *   · 黑板底栏 + 浮条与 dock 工具栏同款浅色亚克力 / 四态画笔 / 44px 热区
 *   · #1 退出黑板按当前工具恢复穿透；#2 置顶改回手动；#3 截图抓电脑屏幕而非 ink 层
 *   · 11-15 黑板设置卡片抽屉：模式 tab / 背景色 / 无边开关 / 展台控制 / 作为截图插入
 *
 * ⚠️ 这是**静态/结构**探针：它证明代码骨架与联动关系，不替代真机点按验证。
 *    运行期手感（300% 缩放热区、抽屉会不会被 dock 跨窗口盖住）仍需真机复验。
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
const dock = fs.readFileSync(path.join(APP, "dock.html"), "utf8");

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
t("A5  🔴 置顶按钮保留（手动置顶；上一轮误删已恢复）", hasHtml(/data-act="front"/));
t("A6  确认删除 data-act=confirm-delete", hasHtml(/data-act="confirm-delete"/));
t("A7  取消删除 data-act=cancel-delete", hasHtml(/data-act="cancel-delete"/));
t("A8  12-18 折叠后：.bbTbBtn 留给浮条按钮，底栏菜单用 .bbMenuItem",
  hasHtml(/\.bbTbBtn\s*\{/) && hasHtml(/\.bbMenuItem\s*\{/));
t("A9  .bbTbBtn 共用焦点环", hasHtml(/\.bbTbBtn:focus-visible/));
t("A10 操作条 z-index=8（压住 #ink 才能直接收 click）",
  hasHtml(new RegExp('#bbToolbar\\s*\\{[\\s\\S]{0,300}?z-index:\\s*8')));
t("A11 触摸热区 44px，且与 dock 共用 --ctl-size 令牌",
  /\.bbTbBtn\s*\{[\s\S]{0,300}?min-width:\s*var\(--ctl-size\)[\s\S]{0,180}?min-height:\s*var\(--ctl-size\)/.test(html));
t("A12 确认态隐藏常规两按钮", hasHtml(/#bbToolbar\[data-confirm="1"\] \.bbTbRow \{ display: none; \}/));
t("A13 确认态显示确认行", hasHtml(/#bbToolbar\[data-confirm="1"\] \.bbTbConfirm \{ display: flex; \}/));
t("A14 图标是内联 SVG，不用 emoji（浮条 2 + 底栏 2）",
  (html.match(/<svg viewBox="0 0 24 24"/g) || []).length >= 4);
t("A15 层级注释记下折叠容器/分页 z=8 与 flyout/抽屉 z=9",
  hasHtml(/#bbToolbar\/#bbMoreWrap\/#bbPagerWrap\(8\)/) && hasHtml(/#bbMoreMenu\(9\)\/#bbPanel\(9\)/));
t("A16 摆位交给 #bbMoreWrap（absolute + display:none + z-index:8），按钮基类不写死 position",
  /#bbMoreWrap\s*\{[\s\S]{0,200}?position: absolute;[\s\S]{0,200}?z-index: 8;[\s\S]{0,120}?display: none;/.test(html)
  && !/#bbMoreBtn,\s*\.bbMenuItem\s*\{\s*position: absolute;/.test(html));

console.log("== A2. 底栏 UI：与 dock 工具栏同款风格（11-14 A萌菌口径）==");
t("A17 ink.html 有对齐 dock 的设计令牌块", hasHtml(/--accent:\s*#1D9E75;/));
t("A18 主题色与 dock.html 逐字一致",
  /--accent:\s*#1D9E75;/.test(html) && /--accent:\s*#1D9E75;/.test(dock));
const bbBase = (html.match(/\.bbTbBtn\s*\{[\s\S]*?\}/) || [""])[0];
t("A19 按钮基类用浅色亚克力 var(--surface)，不再是深灰方块",
  /background:\s*var\(--surface\)/.test(bbBase) && !/rgba\(28, 28, 30/.test(bbBase));
t("A20 44px 热区基准与 dock 的 --ctl-size 同源（两边都乘 --ui-scale）",
  hasHtml(/--ctl-size:\s*calc\(44px \* var\(--ui-scale\)\);/) && /--ctl-size:\s*calc\(44px \* var\(--ui-scale\)\)/.test(dock));
t("A21 焦点环用主题色（dock --focus-color 同源）",
  hasHtml(/outline:\s*2px solid var\(--accent\)/));
t("A22 #bbMoreBtn（左下角「更多」）用强调色实填 + 反白",
  /#bbMoreBtn\s*\{[\s\S]{0,600}?background:\s*var\(--accent\)[\s\S]{0,120}?color:\s*var\(--on-accent\)/.test(html));
t("A23 浮条容器也是浅色亚克力 + blur，不再是深色块",
  /#bbToolbar\s*\{[\s\S]{0,500}?background:\s*var\(--surface\)[\s\S]{0,200}?backdrop-filter:\s*blur/.test(html)
  && !/background:\s*rgba\(20, 20, 22/.test(html));
t("A24 底栏两按钮都有内联 SVG 图标",
  /<button id="bbExit"[\s\S]{0,220}?<svg/.test(html) && /<button id="bbSave"[\s\S]{0,220}?<svg/.test(html));

console.log("== B. ink.js：item 数据、删除 / 复制、显隐联动 ==");
t("B1  绑定 bbToolbar 元素", has(/const bbToolbar = document\.getElementById\("bbToolbar"\)/));
t("B2  addBbImage 支持自定义摆位（复制沿用原尺寸）",
  has(/function addBbImage\(dataUrl, layoutFn = layoutBbImage\)/));
t("B3  item 存下 dataUrl（11-21 起另存 wx/wy 世界坐标；12-18 起记所属页 page）",
  has(/const item = \{ el, dataUrl, wx: 0, wy: 0, page: blackboard \? bbPages\[bbPageIndex\] : null \}/));
t("B4  deleteBbImage 已定义", has(/function deleteBbImage\(item\)/));
t("B5  copyBbImage 已定义", has(/function copyBbImage\(item\)/));
t("B6  renderBbToolbar 已定义", has(/function renderBbToolbar\(\)/));
t("B7  resetBbConfirm 已定义", has(/function resetBbConfirm\(\)/));
t("B8  abortBbGestureFor 已定义（删图掐手势）", has(/function abortBbGestureFor\(el\)/));
t("B9  删除从 bbImages 数组摘除", has(/bbImages\.splice\(i, 1\)/));
t("B10 删除移除 DOM 节点", has(/item\.el\.remove\(\)/));
t("B11 复制读的是 item.dataUrl，不是 DOM", has(/addBbImage\(item\.dataUrl, \(el\) =>/));
t("B12 复制沿用原图当前宽高", has(/el\.style\.width = w \+ "px"/));
t("B13 复制向右下错开 28px（无边模式不夹屏）",
  /const nx = l \+ 28, ny = t \+ 28/.test(js)
  && /panEnabled\(\) \? nx : clamp\(nx, 0, Math\.max\(0, W - w\)\)/.test(js));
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
t("B24 浮条「置于顶层」有点击分支，且只作用于选中图",
  has(/act === "front"/) && has(/bringBbImageToFront\(bbSelected\)/));
t("B25 确认删除才真删", has(/deleteBbImage\(bbSelected\)/));
t("B26 🔴 startBbDrag 不再点中即自动置顶（issue #2）",
  !/function startBbDrag\(item, e\)[\s\S]{0,300}?bringBbImageToFront\(item\)/.test(js));
t("B27 底栏整条显隐走 setBbBarVisible（12-18 折叠后切 #bbMoreWrap 的 .on）",
  has(/setBbBarVisible\(true\)/) && has(/setBbBarVisible\(false\)/)
  && /bbMoreWrap\.classList\.toggle\("on", on\)/.test(js));
t("B28 没有残留 display=\"block\" 显隐", !has(/bb(Exit|Save)\.style\.display = "block"/));
t("B29 enterBlackboard 显示底栏、exitBlackboard 收起",
  /function enterBlackboard[\s\S]{0,1400}?setBbBarVisible\(true\)/.test(js)
  && /function exitBlackboard[\s\S]{0,1400}?setBbBarVisible\(false\)/.test(js));

console.log("== C. 12-18 底栏折叠：左下角「更多」+ flyout 菜单（原左右通栏被收起） ==");
const dockJs = fs.readFileSync(path.join(APP, "src/dock.js"), "utf8");
t("C1  折叠容器 #bbMoreWrap + 入口按钮 #bbMoreBtn + flyout #bbMoreMenu 存在",
  hasHtml(/<div id="bbMoreWrap">/) && hasHtml(/<button id="bbMoreBtn"/) && hasHtml(/<div id="bbMoreMenu"/));
// 用 DOM 顺序断言，避免被内联 SVG 的长度撑爆正则范围
t("C2  主菜单顺序：保存 → 打开黑板文件 → 添加新截图 → 作为截图插入 → 退出 → 黑板设置；保存子菜单为独立侧边浮层",
  html.indexOf('id="bbSave"') < html.indexOf('id="bbOpenFile"')
  && html.indexOf('id="bbOpenFile"') < html.indexOf('id="bbAddShot"')
  && html.indexOf('id="bbAddShot"') < html.indexOf('id="bbInsertStage"')
  && html.indexOf('id="bbInsertStage"') < html.indexOf('id="bbExit"')
  && html.indexOf('id="bbExit"') < html.indexOf('id="bbSettings"')
  && html.indexOf('id="bbSettings"') < html.indexOf('id="bbSaveSub"')
  && html.indexOf('id="bbSaveSub"') < html.indexOf('id="bbMoreBtn"')
  && html.indexOf('id="bbSettings"') < html.indexOf('id="bbPanel"')
  && /<div id="bbSaveSub" role="menu" aria-label="保存方式">[\s\S]{0,420}?data-save="ink-only">仅保存笔迹<[\s\S]{0,160}?data-save="screenshot">保存截图<[\s\S]{0,160}?data-save="bbfile">保存为黑板文件</.test(html));
t("C3  入口按钮 #bbMoreBtn 在菜单之后、#bbPanel 之前",
  html.indexOf('id="bbMoreMenu"') < html.indexOf('id="bbMoreBtn"')
  && html.indexOf('id="bbMoreBtn"') < html.indexOf('id="bbPanel"'));
t("C4  #bbMoreBtn 的 aria-haspopup / aria-controls / aria-expanded 指向菜单",
  hasHtml(/id="bbMoreBtn"[^>]*aria-haspopup="menu"[^>]*aria-controls="bbMoreMenu"[^>]*aria-expanded="false"/));
t("C5  保存方式两项在菜单里（data-save）",
  hasHtml(/data-save="ink-only"/) && hasHtml(/data-save="screenshot"/));
t("C6  保存菜单文案与用户口径一致（保存 > 三项）",
  hasHtml(/<span>保存<\/span>/) && hasHtml(/>仅保存笔迹</) && hasHtml(/>保存截图</)
  && hasHtml(/>保存为黑板文件</) && hasHtml(/>打开黑板文件</));
t("C7  12-18「更多」真贴边：wrapper left:0 bottom:0（无外边距）",
  hasHtml(/#bbMoreWrap\s*\{[\s\S]{0,160}?left: 0;[\s\S]{0,80}?bottom: 0;/));
t("C8  flyout 菜单向上弹、z=9（不压工具栏也不被入口盖住）",
  hasHtml(/#bbMoreMenu\s*\{[\s\S]{0,260}?bottom: calc\(100% \+ 8px\);[\s\S]{0,640}?max-height: calc\(100vh - 16px\);[\s\S]{0,200}?overflow-y: auto;[\s\S]{0,300}?z-index: 9;/));
t("C9  折叠后不再有 .bbTbBtn.bbBarBtn 胶囊；菜单条目改用 .bbMenuItem（≥7 项）",
  !/class="bbTbBtn bbBarBtn"/.test(html) && (html.match(/class="bbMenuItem/g) || []).length >= 7);
t("C10 菜单条目 / 更多按钮全是内联 SVG 图标，不用 emoji",
  /<button id="bbAddShot"[\s\S]{0,260}?<svg/.test(html)
  && /<button id="bbSettings"[\s\S]{0,300}?<svg/.test(html)
  && /<button id="bbMoreBtn"[\s\S]{0,260}?<svg/.test(html));
t("C11 dock「更多」面板已删「AI 面板」「退出」两张卡片",
  !/data-action="ai"/.test(dock) && !/data-action="quit"/.test(dock));
t("C12 dock.js 不再有这两个 case",
  !/case\s+"ai":/.test(dockJs) && !/case\s+"quit":/.test(dockJs));
t("C13 dock.html 注释写明「只删入口、命令保留」", /open_ai_window \/ quit_app/.test(dock));
const rust = fs.readFileSync(path.join(APP, "src-tauri/src/lib.rs"), "utf8");
t("C14 open_ai_window / quit_app 在 Rust 侧仍注册",
  /fn open_ai_window\(/.test(rust) && /fn quit_app\(/.test(rust));
t("C15 【添加新截图】接已有「框选→插入」链路（菜单委托）",
  /case "bbAddShot": closeBbMoreMenu\(\); beginCapture\("shot"\); break;/.test(js));
t("C16 【保存】主项点击展开子菜单三项（不关菜单）",
  /if \(btn\.id === "bbSave"\) \{[\s\S]{0,160}?setBbSaveSub\(!bbSaveSub\.classList\.contains\("on"\)\);[\s\S]{0,60}?return;/.test(js)
  && /function setBbSaveSub\(on\)[\s\S]{0,220}?aria-expanded/.test(js));
t("C17 三项保存方式 → 统一 requestBbSave（仅笔迹 / 截图 / 黑板文件）",
  /if \(btn\.dataset\.save\) \{\s*requestBbSave\(btn\.dataset\.save\);\s*return;\s*\}/.test(js)
  && /function runBbSaveAction\(action, indices\) \{[\s\S]{0,320}?ink-only[\s\S]{0,90}?screenshot[\s\S]{0,90}?bbfile/.test(js));
t("C18 【黑板设置】菜单项展开卡片抽屉（不再跳独立设置窗口）",
  /case "bbSettings": closeBbMoreMenu\(\); toggleBbPanel\(\); break;/.test(js)
  && /function toggleBbPanel[\s\S]{0,320}?closeBbMoreMenu\(\)/.test(js)
  && !/open_settings_window/.test(js));
t("C19 compositeBlackboardPage 支持 withImages 开关（按指定页合成）",
  has(/function compositeBlackboardPage\(page, withImages = true\)/)
  && /function compositeBlackboardPage[\s\S]{0,600}?if \(!withImages\) return;[\s\S]{0,200}?for \(const it of pg\.bbImages/.test(js));
t("C20 保存前按页选择：多页（>1）弹页面多选，单页直接保存",
  /function requestBbSave\(action\) \{[\s\S]{0,420}?if \(bbPages\.length <= 1\) \{\s*runBbSaveAction\(action, \[0\]\);\s*return;\s*\}[\s\S]{0,80}?openBbPagePicker\(action\);/.test(js));
t("C21 页面选择支持多选 + 全选（全选 indeterminate / 无选中禁用保存）",
  /bbPagePickSelected = new Set\(bbPages\.map\(\(_, i\) => i\)\)/.test(js)
  && /bbPagePickAll\.indeterminate = sel > 0 && sel < total;/.test(js)
  && /bbPagePickOk\.disabled = sel === 0;/.test(js)
  && /bbPagePickAll\.addEventListener\("change"[\s\S]{0,220}?bbPagePickSelected = new Set\(\);/.test(js)
  && /bbPagePickList\.addEventListener\("change"[\s\S]{0,260}?bbPagePickSelected\.add\(idx\)[\s\S]{0,80}?bbPagePickSelected\.delete\(idx\)/.test(js));
t("C22 保存截图/仅笔迹按所选页逐页合成落盘（不切当前页、不改全局视口）",
  /async function saveBlackboardPages\(indices, withImages\) \{[\s\S]{0,340}?saveCurrentBbPage\(\);[\s\S]{0,640}?compositeBlackboardPage\(page, withImages\)[\s\S]{0,300}?invoke\("save_screenshot"/.test(js)
  && /showToast\(`已保存 \$\{ok\} 页`\)/.test(js));
t("C23 框选抓帧前藏底栏、finishCapture 还原（按钮不入镜）",
  /function beginCapture[\s\S]{0,2000}?if \(blackboard\) setBbBarVisible\(false\)/.test(js)
  && /function finishCapture[\s\S]{0,800}?if \(blackboard\) setBbBarVisible\(true\)/.test(js));
t("C24 点外部 / Esc 收起 flyout 菜单（捕获阶段监听，跨窗口由 dock 事件兜底）",
  /window\.addEventListener\("pointerdown"[\s\S]{0,900}?!bbMoreWrap\.contains\(e\.target\)\) closeBbMoreMenu\(\)/.test(js)
  && /e\.key === "Escape"\) closeBbMoreMenu\(\)/.test(js)
  && /listen\("other-window-pointerdown"[\s\S]{0,320}?closeBbMoreMenu\(\)/.test(js));
t("C25 折叠后没有残留 .bbBarBtn 胶囊规则；.bbMenuItem / #bbMoreBtn 独立成一套",
  !/\.bbBarBtn/.test(html) && hasHtml(/\.bbMenuItem\s*\{/) && hasHtml(/#bbMoreBtn\s*\{/));

console.log("== E. 11-14 issue #1 / #2 / #3 ==");
t("E1  setThrough 同步记账 throughOn（在第一个 await 之前）",
  /async function setThrough\(on\) \{[\s\S]{0,900}?throughOn = on;[\s\S]{0,300}?await pushInkSelThrough\(on\)/.test(js)
  && /function pushInkSelThrough\(enable\) \{[\s\S]{0,300}?invoke\("set_click_through", \{ enable \}\)/.test(js));
t("E2  insertShot 先 await finishCapture 再发 screenshot-insert",
  /async function insertShot\(\)[\s\S]{0,1600}?await finishCapture\(\);[\s\S]{0,300}?emit\("screenshot-insert"/.test(js));
t("E3  取消 / 保存 / 抓屏失败三条还原链都 await finishCapture",
  /function cancelCapture[\s\S]{0,400}?await finishCapture\(\)/.test(js)
  && /function saveShotAndClose[\s\S]{0,2400}?await finishCapture\(\)/.test(js)
  && /function beginCapture[\s\S]{0,2400}?await finishCapture\(\)/.test(js));
t("E4  dock.js 退出黑板按当前工具重发穿透 + 广播",
  /listen\("blackboard-state"[\s\S]{0,3000}?const passThrough = current === "select"/.test(dockJs)
  && /listen\("blackboard-state"[\s\S]{0,3000}?emit\("click-through", passThrough\)/.test(dockJs));
t("E5  Rust capture_screen 支持 exclude_ink 且把 ink 窗口纳入排除",
  /fn capture_screen\(app: tauri::AppHandle, exclude_ink: Option<bool>\)/.test(rust)
  && /exclude_ink\.unwrap_or\(false\)/.test(rust)
  && /fn capture_screen[\s\S]{0,3000}?hwnd_of\("ink"\)/.test(rust));
t("E6  WDA / hide 两条排除路径都成对还原",
  /for \(label, hwnd, did_hide\) in hidden_fallback[\s\S]{0,700}?\.show\(\)[\s\S]{0,300}?win32::include_in_capture\(hwnd\)/.test(rust));
t("E7  黑板态框选同时做「透视 + excludeInk」，抓的是电脑屏幕",
  /const peek = blackboard && mode === "shot"/.test(js)
  && /if \(peek\) \{\s*setBbPeek\(true\)/.test(js)
  && /capShotUrl = await invoke\("capture_screen", \{ excludeInk: peek \}\)/.test(js));
t("E8  框选浮条「保存」在黑板态不叠批注层（笔迹不会错位焊到屏幕上）",
  /const url = await invoke\("capture_screen", \{ excludeInk: blackboard \}\)/.test(js)
  && /const dataUrl = blackboard \? url : await compositeScreenshot\(url\)/.test(js));
t("E9  冻结 / 自动冻结仍抓含 ink 的桌面合成帧（语义未被误改）",
  (js.match(/await invoke\("capture_screen"\)/g) || []).length === 2);
t("E10 ink.html 有 bbPeek 透视规则且用 visibility:hidden",
  /body\.bbPeek #bbBg/.test(html) && /body\.bbPeek #ink/.test(html)
  && /body\.bbPeek #freezeTag \{ visibility: hidden !important; \}/.test(html));
t("E11 setBbPeek 只切 body class，且 finishCapture 对称关闭",
  /function setBbPeek\(on\) \{\s*document\.body\.classList\.toggle\("bbPeek", on\);\s*\}/.test(js)
  && /async function finishCapture\(\)[\s\S]{0,400}?setBbPeek\(false\)/.test(js));

console.log("== F. 11-15 黑板设置卡片抽屉（浅层 UI + 状态） ==");
t("F1  #bbPanel 抽屉在右组内、锚在【黑板设置】上方",
  hasHtml(/<div id="bbPanel" aria-hidden="true">/)
  && html.indexOf('id="bbSettings"') < html.indexOf('id="bbPanel"')
  && html.indexOf('id="bbPanel"') < html.indexOf('id="hud"'));
t("F2  抽屉 z=9 且默认 display:none / .on 才 flex",
  /#bbPanel\s*\{[\s\S]{0,1200}?z-index:\s*9;/.test(html)
  && /#bbPanel\.on\s*\{\s*display:\s*flex;\s*\}/.test(html));
t("F3  顶部 [黑板模式][展台模式] 两个 tab",
  hasHtml(/data-mode="board"/) && hasHtml(/data-mode="stage"/));
t("F4  两张可折叠卡片（黑板设置 / 展台设置）",
  hasHtml(/data-card="board"/) && hasHtml(/data-card="stage"/)
  && (html.match(/data-card-toggle=/g) || []).length === 2
  && /\.bbCard\.collapsed \.bbCardBody \{ display: none; \}/.test(html));
t("F5  背景色两个色块（灰绿 / 黑）",
  hasHtml(/data-bg="#35544A"/) && hasHtml(/data-bg="#1A1A1A"/));
t("F6  多指手势开关外移到更多菜单（TorF 胶囊 + 状态文字，底层仍 borderless 键）",
  hasHtml(/id="bbGestureSwitch"[^>]*role="switch"/) && hasHtml(/id="bbGestureState">多人书写</)
  && /bbGestureSwitch\.classList\.toggle\("on", next\)/.test(js)
  && /bbGestureState\.textContent = next \? "操作黑板" : "多人书写"/.test(js)
  && !/data-toggle="borderless"/.test(html));
t("F7  展台设置：摄像头下拉 / 左右旋转 / 手动对焦 / 冻结开关",
  hasHtml(/<select id="bbStageCam"/) && hasHtml(/data-stage="rotL"/)
  && hasHtml(/data-stage="rotR"/) && hasHtml(/data-stage="focus"/)
  && hasHtml(/data-stage="freeze"/));
t("F8  摄像头只有一个「未接入」占位，不伪造设备名",
  /<select id="bbStageCam"[\s\S]{0,240}?<option value="">未接入 · com 后端待实现<\/option>[\s\S]{0,90}?<\/select>/.test(html)
  && !/Camera_seewo/.test(html));
t("F9  面板控件热区沿用 --ctl-size（300% 缩放不另造小按钮）",
  /\.bbSeg button \{[\s\S]{0,500}?min-height:\s*var\(--ctl-size\)/.test(html)
  && /\.bbPanelBtn \{[\s\S]{0,500}?min-height:\s*var\(--ctl-size\)/.test(html));
t("F10 【作为截图插入】紧跟【添加新截图】、同为菜单条目",
  html.indexOf('id="bbAddShot"') < html.indexOf('id="bbInsertStage"')
  && html.indexOf('id="bbInsertStage"') < html.indexOf('id="bbExit"')
  && /<button id="bbInsertStage" class="bbMenuItem"/.test(html));
t("F11 只有展台模式才显示该按钮",
  hasHtml(/#bbInsertStage \{ display: none; \}/)
  && hasHtml(/body\[data-bb-mode="stage"\] #bbInsertStage \{ display: flex; \}/));
t("F12 抓屏透视把折叠入口一起藏（不焊进选区底图）",
  hasHtml(/body\.bbPeek #bbMoreWrap,/)
  && /function setBbBarVisible[\s\S]{0,300}?closeBbPanel\(\)/.test(js));
t("F13 底色唯一来源 bbBgColor：屏幕与合成落盘都读它",
  !/const BB_BG =/.test(js) && /bbBg\.style\.background = bbBgColor/.test(js)
  && /tctx\.fillStyle = bbBgColor/.test(js));
t("F14 状态与函数齐备（模式 / 背景色 / 无边 / 展台 / 抓帧接缝）",
  /let bbBgColor = BB_BG_DEFAULT/.test(js) && /let bbMode = "board"/.test(js)
  && /let borderlessBlackboard = false/.test(js)
  && /function setBbMode\(/.test(js) && /function setBbBgColor\(/.test(js)
  && /function setBorderlessBlackboard\(/.test(js)
  && /function syncStageControls\(/.test(js) && /async function grabStageFrame\(/.test(js));
t("F15 setBbMode 写 body 属性 + 广播，启动时初始化为 board",
  /document\.body\.dataset\.bbMode = bbMode/.test(js)
  && /emit\("blackboard-mode", bbMode\)/.test(js)
  && /setBbMode\("board"\);/.test(js));
t("F16 设置走 save_settings 补丁；广播只认自己那两个键",
  /invoke\("save_settings", \{ json: JSON\.stringify\(patch\) \}\)/.test(js)
  && /typeof s\.bbBgColor === "string"[\s\S]{0,140}?setBbBgColor\(s\.bbBgColor\)/.test(js)
  && /typeof s\.borderlessBlackboard === "boolean"[\s\S]{0,180}?setBorderlessBlackboard\(s\.borderlessBlackboard, false\)/.test(js));
t("F17 flyout 菜单与抽屉互斥（三个方向都钉住）",
  /function toggleBbMoreMenu[\s\S]{0,240}?if \(on\) closeBbPanel\(\)/.test(js)
  && /function toggleBbPanel[\s\S]{0,240}?if \(on\) closeBbMoreMenu\(\)/.test(js)
  && /function setBbBarVisible[\s\S]{0,300}?closeBbPanel\(\)/.test(js));
t("F18 点外部 / Esc 收抽屉（Esc 仍先收 ^ 菜单）",
  /window\.addEventListener\("pointerdown"[\s\S]{0,600}?bbPanel\.contains\(e\.target\)[\s\S]{0,160}?closeBbPanel\(\)/.test(js)
  && /e\.key === "Escape" && !captureMode\) closeBbPanel\(\)/.test(js));
t("F19 grabStageFrame 本轮返回 null，点击只 toast、不造假帧",
  /async function grabStageFrame\(\) \{\s*return null;\s*\}/.test(js)
  && /bbInsertStage\.addEventListener\("click"[\s\S]{0,600}?if \(!dataUrl\)[\s\S]{0,260}?showToast\("展台后端未接入/.test(js)
  && /emit\("screenshot-insert", \{ dataUrl \}\)/.test(js));
t("F20 不接摄像头；未改 palmDetectMode 全局开关（手势互斥只限黑板/展台模式）",
  !/getUserMedia|enumerateDevices|<video/.test(js)
  && !/function setBorderlessBlackboard[\s\S]{0,500}?palmDetectMode\s*=/.test(js));

console.log("== G. 11-21 无边黑板 · 无限平移 MVP（11-23 升级为平移+缩放） ==");
t("G1  panX/panY 是唯一视口原点，世界 = 屏幕/scale + pan，且只在黑板+无边生效",
  /let panX = 0;[\s\S]{0,80}?let panY = 0;/.test(js)
  && /function panEnabled\(\) \{\s*return blackboard && borderlessBlackboard;\s*\}/.test(js)
  && /function toWorldX\(x\) \{ return x \/ viewScale \+ panX; \}/.test(js)
  && /function toWorldY\(y\) \{ return y \/ viewScale \+ panY; \}/.test(js));
t("G2  redraw 清屏在无变换下做、绘制时整层平移+缩放（无拖影）",
  /function redraw\(\)[\s\S]{0,400}?ctx\.setTransform\(dpr, 0, 0, dpr, 0, 0\);[\s\S]{0,260}?ctx\.clearRect\(0, 0, viewW, viewH\)[\s\S]{0,220}?ctx\.setTransform\(dpr \* viewScale/.test(js));
t("G3  视口剔除按 scale 换算可见世界范围（屏外笔画不画）",
  /function strokeVisible\(s\)[\s\S]{0,420}?viewW \/ viewScale[\s\S]{0,120}?viewH \/ viewScale/.test(js)
  && /if \(strokeVisible\(stroke\)\) paintStroke\(stroke\)/.test(js));
t("G4  所有落笔 / 采样 / 橡皮路径点都转世界坐标",
  (js.match(/toWorldX\(/g) || []).length >= 8
  && !/active\.points\.push\(\{ x: e\.clientX, y: e\.clientY \}\)/.test(js)
  && !/active\.points\.push\(\{ x: ce\.clientX, y: ce\.clientY \}\)/.test(js));
t("G5  setView 逐张重排贴图 DOM 屏幕坐标（乘 scale；不用容器 transform）",
  /function setView\(nx, ny, ns = viewScale\)[\s\S]{0,640}?\(\(it\.wx \|\| 0\) - panX\) \* viewScale/.test(js)
  && /function setPan\(nx, ny\) \{ setView\(nx, ny, viewScale\); \}/.test(js)
  && !/#bbLayer[\s\S]{0,200}?transform:\s*translate/.test(html));
t("G6  贴图世界坐标在初次布局 / 拖拽 / 缩放三处都回写",
  /const place = \(\) => \{ layoutFn\(el\); syncBbWorld\(item\); \}/.test(js)
  && (js.match(/syncBbWorld\(s\.item\)/g) || []).length === 2);
t("G7  无边模式放开夹屏（拖拽 / 缩放 / resize 护栏都认 panEnabled）",
  /function clampBbEl\(el\) \{\s*if \(panEnabled\(\)\) return;/.test(js)
  && /if \(!panEnabled\(\)\) \{\s*if \(l < 0\) l = 0;/.test(js)
  && (js.match(/panEnabled\(\) \? /g) || []).length >= 3);
t("G8  12-14 抓手按钮已删（并入选择工具）；12-18 胶囊高亮规则一并移除",
  !/id="bbPanBtn"/.test(html)
  && !/#bbPanBtn \{/.test(html)
  && !/\.bbTbBtn\.bbBarBtn\.on/.test(html));
t("G9  12-14 选择工具单指空白平移：singleSelectBlank + tapDeselect + 轻点取消",
  /const singleSelectBlank =[\s\S]{0,200}?n === 1 && tool === "select"/.test(js)
  && /tapDeselect: singleSelectBlank/.test(js)
  && /if \(panGesture\.tapDeselect\) \{[\s\S]{0,220}?moved < TAP_SLOP_PX\) selectBbImage\(null\)/.test(js));
t("G10 手势分流排在「选择 / 书写」之前，且手掌判定优先（bugfix 11-23）",
  js.indexOf("if (panEnabled() && !eraserGesture) {") < js.indexOf('blackboard && tool === "select"')
  && /if \(n >= 2 && isPalm\(\)\) [\s\S]{0,180}?enterPalmEraser\(\);/.test(js));
t("G11 2~3 指 / 选择空白进入手势并撤销正在写的这一笔（希沃口径）",
  /if \(singleSelectBlank \|\| n >= 2\) \{[\s\S]{0,220}?if \(clearActiveStrokes\(\)\) redraw\(\);[\s\S]{0,420}?panGesture = \{/.test(js));
t("G12 平移按触点中点位移反向移动视口原点，pan 不设上下限（12-11 变换移入 gesture-lock）",
  /panZoomNextView\(panGesture, \{ cx, cy, dist \}, viewScale\)/.test(js)
  && /from "\.\/gesture-lock\.js"/.test(js)
  && !/clamp\(.*panX/.test(js));
t("G13 抬指重设基准（3 指→2 指不跳，scale/dist 同步），抓手抬起即收",
  /panGesture\.scale = viewScale;/.test(js)
  && /panGesture\.dist = dist;/.test(js)
  && /\} else \{\s*panGesture = null;/.test(js));
t("G14 手势只在黑板+无边生效，不改设置页 / 全局手掌判定",
  /function panEnabled\(\) \{\s*return blackboard && borderlessBlackboard;/.test(js)
  && !/function setBorderlessBlackboard[\s\S]{0,500}?palmDetectMode\s*=/.test(js));
t("G15 关闭开关 bakePan 烘回屏幕系 + pan/scale 归零（12-14 抓手已删，无复位项）",
  /if \(borderlessBlackboard && !next\) \{[\s\S]{0,160}?bakePan\(\);[\s\S]{0,120}?panGesture = null;/.test(js)
  && /function bakePan\(\)[\s\S]{0,900}?setView\(0, 0, 1\);/.test(js));
t("G16 进 / 出黑板都把 pan/scale 归零（不跨会话保留）",
  /async function enterBlackboard\(\)[\s\S]{0,700}?setView\(0, 0, 1\);/.test(js)
  && /async function exitBlackboard\(\)[\s\S]{0,1800}?setView\(0, 0, 1\);/.test(js));
t("G17 按页内容包围盒合成：重放世界坐标笔迹到透明离屏画布（不挖底色）",
  /const bounds = pageContentBounds\(pg, withImages\)/.test(js)
  && /function pageContentBounds\(page, withImages\)[\s\S]{0,220}?if \(!panEnabled\(\)\) return null;/.test(js)
  && /const paintLayer = \(w, h, ox, oy\) => \{/.test(js)
  && /for \(const s of pg\.strokes \|\| \[\]\) paintStroke\(s, lctx\);/.test(js)
  && /tctx\.drawImage\(paintLayer\(tmp\.width, tmp\.height, ox, oy\), 0, 0\);/.test(js));
t("G18 包围盒超上限等比缩小、非无边按视口合成（重放笔迹 + 贴图，旧行为不回归）",
  /BB_SAVE_MAX \/ tmp\.width/.test(js)
  && /if \(!bounds\) \{[\s\S]{0,700}?tctx\.drawImage\(paintLayer\(tmp\.width, tmp\.height, 0, 0\), 0, 0\);/.test(js));
t("G19 「保存截图」按所选页合成（含贴图），不再抓电脑屏幕",
  /action === "screenshot"\) return saveBlackboardPages\(indices, true\)/.test(js)
  && !/function saveBlackboardScreenshot\(\)/.test(js));
t("G20 草稿 __view 带 pan+scale 快照（仍是纯数组、Rust 零改动），旧草稿按 pan=0/scale=1 兼容",
  /__view: \{ panX, panY, scale: viewScale \}/.test(js)
  && /view && typeof view\.scale === "number" \? view\.scale : 1/.test(js));
t("G21 底色铺视口不随内容走；缩放走 setTransform 而非 ctx.scale（无画布上限）",
  !/#bbBg\s*\{[\s\S]{0,240}?transform/.test(html)
  && !/ctx\.scale\(/.test(js)
  && !/BB_CANVAS_MAX/.test(js));
t("G22 仍不接摄像头；三项保存语义（仅笔迹/截图/黑板文件）各自接线",
  !/getUserMedia|enumerateDevices|<video/.test(js)
  && /action === "ink-only"\) return saveBlackboardPages\(indices, false\)/.test(js)
  && /action === "screenshot"\) return saveBlackboardPages\(indices, true\)/.test(js)
  && /action === "bbfile"\) return saveBlackboardFile\(indices\)/.test(js));

console.log("== H. 11-23 bugfix：大橡皮恢复 + 两指捏合缩放 ==");
t("H1  🔴 大橡皮根因：多指落下**先判手掌**，命中即进 enterPalmEraser 且不进平移",
  /if \(n >= 2 && isPalm\(\)\) \{[\s\S]{0,200}?panGesture = null;[\s\S]{0,120}?enterPalmEraser\(\);[\s\S]{0,80}?return;/.test(js));
t("H2  平移中途升级成手掌也能接管（不再被 panGesture 的 return 挡死）",
  js.indexOf("if (n >= 2 && isPalm())") < js.indexOf("if (panGesture) return;")
  && /if \(panEnabled\(\) && !eraserGesture\)/.test(js));
t("H3  已进入手掌/右键橡皮时跳过平移分流（原链路原样）",
  /if \(panEnabled\(\) && !eraserGesture\)/.test(js)
  && /if \(eraserGesture\) \{[\s\S]{0,180}?if \(eraserGesture === "palm"\) enterPalmEraser\(\);/.test(js));
t("H4  viewScale 状态 + 0.25x~4x 护栏 + DOM data-zoom 可观测",
  /let viewScale = 1;[\s\S]{0,140}?const VIEW_SCALE_MIN = 0\.25;[\s\S]{0,80}?const VIEW_SCALE_MAX = 4;/.test(js)
  && /viewScale = clamp\(ns, VIEW_SCALE_MIN, VIEW_SCALE_MAX\)/.test(js)
  && /document\.body\.dataset\.zoom = viewScale\.toFixed\(3\)/.test(js));
t("H5  两指捏合：锁定 zoom 后间距比算缩放、锚点=锁定中点（12-11 改由纯函数实现）",
  /decideGestureKind\(/.test(js)
  && /panZoomNextView\(panGesture, \{ cx, cy, dist \}, viewScale\)/.test(js)
  && /panGesture\.kind = kind;/.test(js)
  && !/const target = clamp\(panGesture\.scale \* \(dist \/ panGesture\.dist\)/.test(js));
t("H6  3 指 / 选择空白单指只平移不缩放（开局即锁 pan；12-14 去掉抓手字段）",
  /kind: initialGestureKind\(\{ count: pts\.length, dist \}\)/.test(js)
  && /panGesture\.kind === null && pts\.length !== 2\) panGesture\.kind = "pan"/.test(js));
t("H7  落笔宽度除 scale（缩放后视觉粗细与设定值/橡皮指示器一致）",
  /width: \(effectiveTool\(\) === "eraser" \? currentEraserWidth\(\) : penWidth\) \/ viewScale/.test(js));
t("H8  syncBbWorld 存世界固有尺寸 iw/ih，保存包围盒用 iw/ih 不用 offsetWidth（12-18 起按所属页视口、离屏退回 style 宽高）",
  /const w = item\.el\.offsetWidth \|\| parseFloat\(item\.el\.style\.width\) \|\| 0;/.test(js)
  && /item\.iw = w \/ sc;/.test(js)
  && (js.match(/it\.iw \|\|/g) || []).length >= 2);
t("H9  bakePan 把 pan+scale 一起烘回屏幕系（关无边逐像素回退）",
  /x: \(p\.x - panX\) \* viewScale/.test(js)
  && /it\.iw = \(it\.iw \|\| it\.el\.offsetWidth \|\| 0\) \* viewScale/.test(js));
t("H10 普通透明批注层完全不受影响（所有新逻辑都在 panEnabled 门控内）",
  !/function toWorldX\(x\) \{ return x \/ viewScale \+ panX; \}[\s\S]{0,60}?blackboard = false/.test(js)
  && /function panEnabled\(\) \{\s*return blackboard && borderlessBlackboard;\s*\}/.test(js));

console.log("== I. 11-25 大橡皮真凶：黑板模式屏蔽「点数判」 ==");
t("I1  🔴 黑板强制面积判（单点大框/散布代理可触发），普通层尊重用户设置",
  /function palmJudgeMode\(\) \{\s*return blackboard \? "area" : palmDetectMode;\s*\}/.test(js)
  && /const judgeMode = palmJudgeMode\(\);[\s\S]{0,180}?mode: judgeMode,/.test(js));
t("I2  诊断日志报真实判据（标定行 + 面积提示分支都用 judgeMode，不再说谎）",
  /if \(judgeMode === "area"\)/.test(js)
  && /掌擦标定 方式=\$\{palmJudgeMode\(\)\}/.test(js));
t("I3  作用域仅限黑板：全局 palmDetectMode / 设置页 contacts 未被偷改",
  !/function setBorderlessBlackboard[\s\S]{0,600}?palmDetectMode\s*=/.test(js)
  && /if \(s\.eraserDetect === "contacts" \|\| s\.eraserDetect === "area" \|\| s\.eraserDetect === "both"\)/.test(js));

console.log("== K. 12-31 保存三件套 / 页面选择 / 黑板文件 / 多指手势外移 ==");
{
  const cargo = fs.readFileSync(path.join(APP, "src-tauri/Cargo.toml"), "utf8");
  t("K1  保存主项点击展开子菜单（aria-expanded 同步），关闭菜单时收起",
    /<div id="bbSaveSub" role="menu" aria-label="保存方式">[\s\S]{0,420}?data-save="ink-only">仅保存笔迹<[\s\S]{0,160}?data-save="screenshot">保存截图<[\s\S]{0,160}?data-save="bbfile">保存为黑板文件</.test(html)
    && /function setBbSaveSub\(on\)[\s\S]{0,220}?bbSaveSub\.classList\.toggle\("on", !!on\)[\s\S]{0,160}?aria-expanded/.test(js)
    && /function closeBbMoreMenu\(\)[\s\S]{0,160}?setBbSaveSub\(false\)/.test(js));
  t("K2  多指手势开关在更多菜单里：TorF 胶囊 + 状态文字，设置抽屉已无该行",
    /class="bbMoreSwitchRow"[\s\S]{0,260}?bbGestureState">多人书写<[\s\S]{0,180}?id="bbGestureSwitch" class="bbSwitch" type="button" role="switch"/.test(html)
    && /if \(btn\.id === "bbGestureSwitch"\) \{[\s\S]{0,80}?setBorderlessBlackboard\(!borderlessBlackboard\);/.test(js)
    && !/data-toggle="borderless"/.test(html));
  t("K3  页面选择弹窗：多选列表 + 全选 + 取消/保存；外部点击 / Esc 关闭",
    /<div id="bbPagePick" role="dialog" aria-modal="true"[\s\S]{0,600}?id="bbPagePickAll"[\s\S]{0,300}?id="bbPagePickList"[\s\S]{0,300}?id="bbPagePickCancel"[\s\S]{0,160}?id="bbPagePickOk"/.test(html)
    && /bbPagePick\.addEventListener\("click", \(e\) => \{\s*if \(e\.target === bbPagePick\) closeBbPagePicker\(\);/.test(js)
    && /if \(bbPagePick && bbPagePick\.classList\.contains\("on"\)\) \{[\s\S]{0,100}?if \(e\.key === "Escape"\) closeBbPagePicker\(\)/.test(js));
  t("K4  保存为黑板文件：载荷自包含（format/pages/strokes/images/view/bg/borderless）+ 另存为对话框命令",
    /format: "amengboard\.blackboard",[\s\S]{0,160}?version: 1,[\s\S]{0,200}?bg: bbBgColor,[\s\S]{0,120}?borderless: borderlessBlackboard,[\s\S]{0,160}?pages: indices\.filter/.test(js)
    && /invoke\("save_blackboard_file", \{\s*data: JSON\.stringify\(payload\),\s*defaultName: bbFileDefaultName\(\),/.test(js)
    && /fn save_blackboard_file\(/.test(rust) && /GetSaveFileNameW/.test(rust)
    && /Win32_UI_Controls_Dialogs/.test(cargo)
    && /save_blackboard_file,\s*open_blackboard_file,/.test(rust));
  t("K5  打开黑板文件：格式校验 + validateStrokes 全页校验 + 整份替换（先收敛多指手势再挂新页）",
    /function parseBbFile\(text\)[\s\S]{0,420}?obj\.format !== "amengboard\.blackboard"[\s\S]{0,600}?validateStrokes\(strokes\)/.test(js)
    && /function applyBbFile\(data\)[\s\S]{0,1200}?setBorderlessBlackboard\(data\.borderless, false\)[\s\S]{0,900}?bbPages = pages;/.test(js)
    && /invoke\("open_blackboard_file"\)/.test(js)
    && /fn open_blackboard_file\(/.test(rust) && /GetOpenFileNameW/.test(rust));
  t("K6  黑板文件不写隐藏格式：扩展名 .amengbb + 默认目录 <数据根>/blackboards",
    /"amengbb"/.test(rust) && /join\("blackboards"\)/.test(rust)
    && /\.amengbb/.test(js));
  t("K7  保存子菜单改为向侧边展开的浮层（绝对定位、贴主菜单右侧、越界翻到左侧、点击委托独立挂）",
    /#bbSaveSub\s*\{[\s\S]{0,260}?position:\s*absolute;/.test(html)
    && /function positionBbSaveSub\(\)[\s\S]{0,900}?menu\.right \+ gap/.test(js)
    && /if \(x \+ w > window\.innerWidth - 4\) x = menu\.left - gap - w;/.test(js)
    && /bbSaveSub\.addEventListener\("click", onBbMoreClick\)/.test(js)
    && /function setBbSaveSub\(on\)[\s\S]{0,180}?if \(on\) positionBbSaveSub\(\)/.test(js));
}

console.log("== D. 语法 ==");
let syntaxOk = true, syntaxErr = "";
try {
  execFileSync(process.execPath, ["--check", path.join(APP, "src/ink.js")], { stdio: "pipe" });
  execFileSync(process.execPath, ["--check", path.join(APP, "src/dock.js")], { stdio: "pipe" });
} catch (e) {
  syntaxOk = false;
  syntaxErr = String(e.stderr || e.message).slice(0, 200);
}
t("D1  ink.js / dock.js 通过 node --check（ESM）", syntaxOk, syntaxErr);

console.log(`RESULT pass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);
