/**
 * verify_bb_pages.mjs —— 12-18 黑板分页 + dock「更多」清理的静态/纯逻辑探针。
 *
 * 本轮需求（A萌菌口径）：
 *   ① 黑板模式多页支持：右下角真贴边 [<] [n/N] [> 或 +]（布局参考希沃白板）。
 *      · 仅黑板模式显示，无边 / 普通黑板都显示；普通透明批注层不显示。
 *      · 每页独立：笔迹 + 撤销/重做/清屏栈 + 贴图 + 视口（pan/scale）。
 *      · 末页时右按钮变「+」（新建页），非末页是「>」（下一页）；首页「<」禁用。
 *      · 退出黑板仍按旧约定清空全部页。
 *   ② dock 工具栏「更多」面板删掉「设置」（「退出」11-14 已删）⇒ 只剩 保存 / 截图 / 加载。
 *      ⚠️ 指 dock 工具栏的「更多」，不是黑板左下角的「更多」（后者保留退出与黑板设置）。
 *
 * 覆盖：纯函数（page-nav.js 直接 import）+ 源码接线/结构断言。
 * ⚠️ 静态/纯逻辑探针，不替代真机触屏手感与 300% 缩放验收。
 * 用法：node tools/verify_bb_pages.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  clampPageIndex,
  pageLabel,
  isLastPage,
  nextButtonAction,
  nextPageTarget,
} from "../src/page-nav.js";

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const html = fs.readFileSync(path.join(APP, "ink.html"), "utf8");
const js = fs.readFileSync(path.join(APP, "src/ink.js"), "utf8");
const dock = fs.readFileSync(path.join(APP, "dock.html"), "utf8");
const dockJs = fs.readFileSync(path.join(APP, "src/dock.js"), "utf8");

let pass = 0, fail = 0;
const t = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  OK   ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
};

console.log("== A. 分页纯逻辑 page-nav.js ==");
t("A1  页码文案 1/1", pageLabel(0, 1) === "1/1");
t("A2  页码文案 2/3", pageLabel(1, 3) === "2/3");
t("A3  越界索引夹回合法范围", clampPageIndex(-5, 3) === 0 && clampPageIndex(99, 3) === 2);
t("A4  总页数至少按 1 处理", pageLabel(0, 0) === "1/1" && clampPageIndex(4, 0) === 0);
t("A5  首页不是末页（多页）", isLastPage(0, 3) === false && nextButtonAction(0, 3) === "next");
t("A6  末页右按钮变 +（多页）", isLastPage(2, 3) === true && nextButtonAction(2, 3) === "add");
t("A7  只有 1 页时也是末页 ⇒ 直接显示 +", nextButtonAction(0, 1) === "add" && isLastPage(0, 1) === true);
t("A8  非末页右按钮去向 = 下一页索引", nextPageTarget(0, 3) === 1 && nextPageTarget(1, 3) === 2);
t("A9  末页右按钮去向 = add（新建页）", nextPageTarget(2, 3) === "add" && nextPageTarget(0, 1) === "add");
t("A10 非法索引不抛错且被夹回", nextPageTarget(99, 3) === "add" && nextPageTarget(-2, 3) === 1);

console.log("== B. 右下角分页控件 DOM / CSS（ink.html） ==");
{
  const pick = (id, len = 520) => {
    const i = html.indexOf(`id="${id}"`);
    return i < 0 ? "" : html.slice(i, i + len);
  };
  const pagerWrap = html.slice(html.indexOf('id="bbPagerWrap"'), html.indexOf('id="bbPagerWrap"') + 1500);
  t("B1  #bbPagerWrap 容器存在，含 上一页/页码/下一页 三件套",
    html.includes('id="bbPagerWrap"') && pick("bbPagePrev", 260).includes("bbPageBtn")
    && html.includes('id="bbPageNum"') && pick("bbPageNext", 300).includes("bbPageBtn"));
  t("B2  页码初始文案 1/1", /<span id="bbPageNum"[^>]*>1\/1<\/span>/.test(html));
  t("B3  图标是内联 SVG（上一页 1 个 + 右按钮 > 与 + 两个 = 3 个）",
    (pick("bbPagePrev", 300).match(/<svg/g) || []).length === 1
    && pick("bbPageNext", 420).includes('class="ico-next"') && pick("bbPageNext", 420).includes('class="ico-add"')
    && (pagerWrap.match(/<svg/g) || []).length === 3);
  t("B4  右按钮双图标：默认只显示 >，.is-add 时切到 +",
    /#bbPageNext \.ico-add \{ display: none; \}/.test(html)
    && /#bbPageNext\.is-add \.ico-next \{ display: none; \}/.test(html)
    && /#bbPageNext\.is-add \.ico-add \{ display: block; \}/.test(html));
  t("B5  贴右下角真贴边：right:0 + bottom:0 + z-index:8，默认隐藏 .on 显示",
    /#bbPagerWrap \{[\s\S]{0,260}?position: absolute;[\s\S]{0,140}?right: 0;[\s\S]{0,80}?bottom: 0;[\s\S]{0,80}?z-index: 8;[\s\S]{0,80}?display: none;/.test(html)
    && /#bbPagerWrap\.on \{ display: flex; \}/.test(html));
  t("B6  按钮热区 ≥44px（--ctl-size）+ 触摸允许点击",
    /\.bbPageBtn \{[\s\S]{0,320}?min-width: var\(--ctl-size\);[\s\S]{0,120}?min-height: var\(--ctl-size\);/.test(html)
    && /touch-action: manipulation;/.test(html.slice(html.indexOf(".bbPageBtn {"), html.indexOf(".bbPageBtn {") + 700)));
  t("B7  禁用态有视觉区分（disabled opacity）",
    /\.bbPageBtn:disabled \{[^}]*opacity:/.test(html));
  t("B8  抓屏透视（bbPeek）也藏分页控件",
    /body\.bbPeek #bbPagerWrap,/.test(html));
  t("B9  层级注释同步记录 #bbPagerWrap(8)",
    /#bbToolbar\/#bbMoreWrap\/#bbPagerWrap\(8\)/.test(html));
}

console.log("== C. 黑板分页状态机（src/ink.js） ==");
{
  t("C1  按页建立独立状态容器：strokes/redoStack/clearStack/bbImages/bbSeq/view",
    /function newBbPage\(\) \{[\s\S]{0,260}?strokes: \[\],[\s\S]{0,80}?redoStack: \[\],[\s\S]{0,80}?clearStack: \[\],[\s\S]{0,80}?bbImages: \[\],[\s\S]{0,80}?bbSeq: 0,[\s\S]{0,120}?view: \{ panX: 0, panY: 0, scale: 1 \}/.test(js));
  t("C2  当前页全局状态回写：strokes/redo/clear/bbImages/bbSeq/view 全量保存",
    /function saveCurrentBbPage\(\) \{[\s\S]{0,420}?page\.strokes = strokes;[\s\S]{0,80}?page\.redoStack = redoStack;[\s\S]{0,80}?page\.clearStack = clearStack;[\s\S]{0,80}?page\.bbImages = bbImages;[\s\S]{0,80}?page\.bbSeq = bbSeq;[\s\S]{0,100}?page\.view = \{ panX, panY, scale: viewScale \}/.test(js));
  t("C3  切页：先存当前页 → 摘当前页图片 DOM → 换入目标页全局 → 挂回目标页图片 → 恢复视口",
    /function gotoBbPage\(index\) \{[\s\S]{0,1300}?saveCurrentBbPage\(\);[\s\S]{0,520}?bbPageIndex = next;[\s\S]{0,320}?strokes = page\.strokes;[\s\S]{0,760}?bbLayer\.appendChild\(it\.el\);[\s\S]{0,200}?setView\(page\.view\.panX, page\.view\.panY, page\.view\.scale\);/.test(js));
  t("C4  切页前取消进行中的交互（半截笔画/手势/拖图/缩放/选中）",
    /function cancelBbPageInteractions\(\) \{[\s\S]{0,320}?panGesture = null;[\s\S]{0,80}?eraserGesture = null;[\s\S]{0,60}?activeStrokes\.clear\(\);[\s\S]{0,60}?palmEraserWidth = 0;[\s\S]{0,200}?abortBbSessions\(\);[\s\S]{0,80}?selectBbImage\(null\);/.test(js));
  t("C5  新建页：保存当前页后在当前页之后插入空页并切过去",
    /function addBbPage\(\) \{[\s\S]{0,260}?saveCurrentBbPage\(\);[\s\S]{0,140}?bbPages\.splice\(insertAt, 0, newBbPage\(\)\);[\s\S]{0,120}?gotoBbPage\(insertAt\);/.test(js));
  t("C6  进入黑板重置为单张空页（多页不跨会话保留）",
    /async function enterBlackboard\(\) \{[\s\S]{0,520}?resetBlackboardPages\(\);/.test(js));
  t("C7  退出黑板清空所有页的贴图 DOM 并收回到第 1 张空页",
    /async function exitBlackboard\(\) \{[\s\S]{0,360}?for \(const page of bbPages\) \{[\s\S]{0,220}?it\.el\.remove\(\);[\s\S]{0,2200}?resetBlackboardPages\(\);/.test(js));
  t("C8  分页控件显隐与左下「更多」同链（setBbBarVisible）",
    /function setBbBarVisible\(on\) \{[\s\S]{0,260}?bbMoreWrap\.classList\.toggle\("on", on\);[\s\S]{0,120}?bbPagerWrap\.classList\.toggle\("on", on\);/.test(js));
  t("C9  普通批注层不显示：控件只由 setBbBarVisible 控制，enter/exit 黑板才开合",
    /setBbBarVisible\(true\)/.test(js.slice(js.indexOf("async function enterBlackboard")))
    && !/bbPagerWrap\.classList\.add\("on"\)/.test(js)
    && /if \(blackboard\) setBbBarVisible\(true\);/.test(js)
    && /if \(blackboard\) setBbBarVisible\(false\);/.test(js));
  t("C10 保存按指定页合成（每页独立笔迹/贴图），不切当前页",
    /function compositeBlackboardPage\(page, withImages = true\)/.test(js)
    && /saveBlackboardPages\(indices, withImages\) \{[\s\S]{0,200}?saveCurrentBbPage\(\);[\s\S]{0,500}?compositeBlackboardPage\(page, withImages\)/.test(js));
}

console.log("== D. 分页控件接线 ==");
{
  t("D1  renderBbPager 同步页码、上一页禁用、末页 + 图标 class",
    /function renderBbPager\(\) \{[\s\S]{0,620}?bbPageNum\.textContent = pageLabel\(bbPageIndex, total\);[\s\S]{0,160}?bbPagePrev\.disabled = bbPageIndex <= 0;[\s\S]{0,260}?const add = nextButtonAction\(bbPageIndex, total\) === "add";[\s\S]{0,200}?bbPageNext\.classList\.toggle\("is-add", add\);/.test(js));
  t("D2  上一页点击 → gotoBbPage(index - 1)（首页不发）",
    /bbPagePrev\.addEventListener\("click"[\s\S]{0,180}?if \(bbPageIndex > 0\) gotoBbPage\(bbPageIndex - 1\);/.test(js));
  t("D3  右按钮点击 → nextPageTarget：add=新建页 / 数字=切下一页",
    /bbPageNext\.addEventListener\("click"[\s\S]{0,240}?const target = nextPageTarget\(bbPageIndex, bbPages\.length\);[\s\S]{0,120}?if \(target === "add"\) addBbPage\(\);[\s\S]{0,100}?else gotoBbPage\(target\);/.test(js));
  t("D4  切页日志带页码 + 笔迹/贴图数（真机可查）",
    /黑板翻页 → 第 \$\{bbPageIndex \+ 1\}\/\$\{bbPages\.length\} 页（笔画 \$\{strokes\.length\} \/ 贴图 \$\{bbImages\.length\}）/.test(js));
  t("D5  新页有 toast 提示第几页", /showToast\(`已新建第 \$\{insertAt \+ 1\} 页`\)/.test(js));
}

console.log("== E. 每页独立性与视觉效果联动 ==");
{
  t("E1  关无边时把**所有页**烘回屏幕系（不只当前页）",
    /if \(borderlessBlackboard && !next\) \{[\s\S]{0,220}?if \(blackboard\) bakeAllBlackboardPages\(\);/.test(js)
    && /function bakeBbPage\(page\) \{[\s\S]{0,1500}?page\.view = \{ panX: 0, panY: 0, scale: 1 \};/.test(js));
  t("E2  烘页覆盖 strokes + redoStack + clearStack + 贴图 wx/wy/iw/ih",
    /for \(const st of page\.strokes\) bakeStroke\(st\);[\s\S]{0,80}?for \(const st of page\.redoStack\) bakeStroke\(st\);[\s\S]{0,160}?for \(const snap of page\.clearStack\)[\s\S]{0,100}?bakeStroke\(st\);[\s\S]{0,260}?it\.wx = \(\(it\.wx \|\| 0\) - px\) \* s;[\s\S]{0,260}?it\.iw = \(it\.iw \|\| 0\) \* s;/.test(js));
  t("E3  图片 item 记录所属页；未激活页图片按那一页视口换算世界坐标",
    /page: blackboard \? bbPages\[bbPageIndex\] : null/.test(js)
    && /item\.page && item\.page !== bbPages\[bbPageIndex\][\s\S]{0,200}?item\.page\.view/.test(js));
  t("E4  切页时用目标页自己的 view 恢复 pan/scale（setView）",
    /setView\(page\.view\.panX, page\.view\.panY, page\.view\.scale\);/.test(js));
  t("E5  旧的保存/草稿/贴图/落笔代码不改：仍对当前页全局状态生效（未引入 pages 参数）",
    !/function addBbImage\([^)]*page/.test(js) && !/function compositeBlackboard\([^)]*page/.test(js));
}

console.log("== F. dock 工具栏「更多」面板清理（不是黑板「更多」） ==");
{
  const moreStart = dock.indexOf('<div class="popover" id="more">');
  const moreEnd = dock.indexOf('<div class="popover" id="draftList">');
  const morePanel = dock.slice(moreStart, moreEnd);
  const actions = [...morePanel.matchAll(/data-action="([^"]+)"/g)].map((m) => m[1]);
  t("F1  dock「更多」面板只剩 保存 / 截图 / 加载 三项",
    actions.length === 3 && actions.includes("save") && actions.includes("screenshot") && actions.includes("load"));
  t("F2  「设置」入口已从 dock「更多」DOM 删除", !morePanel.includes('data-action="settings"') && !morePanel.includes(">设置<"));
  t("F3  「退出 / AI」入口不在 dock「更多」面板（11-14 旧决策仍成立）",
    !morePanel.includes('data-action="quit"') && !morePanel.includes('data-action="ai"')
    && !/>退出<|>AI 面板</.test(morePanel));
  const handleMoreBody = dockJs.slice(dockJs.indexOf("async function handleMore"), dockJs.indexOf("// 草稿列表的「返回」"));
  t("F4  dock.js 的 handleMore 已删除 settings 分支（不再调用 openSettings）",
    !/case "settings":/.test(dockJs) && !/openSettings\(\);/.test(handleMoreBody));
  t("F5  openSettings 仍保留给 open-settings 事件（其它入口可用）",
    /function openSettings\(\)/.test(dockJs) && /listen\("open-settings", \(\) => openSettings\(\)\)/.test(dockJs));
  t("F6  黑板「更多」菜单没被误删：仍有 退出 + 黑板设置 + 保存笔迹",
    /id="bbMoreMenu"[\s\S]{0,2600}?id="bbExit"[\s\S]{0,400}?id="bbSettings"/.test(html)
    && /case "bbSettings": closeBbMoreMenu\(\); toggleBbPanel\(\); break;/.test(js));
}

console.log("== G. 语法 ==");
{
  let ok = true, msg = "";
  for (const f of ["src/ink.js", "src/dock.js", "src/page-nav.js"]) {
    try { execFileSync(process.execPath, ["--check", path.join(APP, f)], { stdio: "pipe" }); }
    catch (e) { ok = false; msg += `\n${f}: ${e.stderr?.toString().slice(0, 300)}`; }
  }
  t("G1  ink.js / dock.js / page-nav.js 语法通过", ok, msg);
}

console.log(`\nRESULT ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
