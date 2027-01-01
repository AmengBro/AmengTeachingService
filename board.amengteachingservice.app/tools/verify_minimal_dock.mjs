/**
 * verify_minimal_dock.mjs —— 12-18 布局大改的静态结构探针：
 *   ① dock 工具栏极简：纯图标（删掉图标下文字）、选中态不再整块实填而改「底部短色条」，
 *      色条颜色沿用色块规则（笔 = --tool-active 笔色，其余 = 主题色 --accent）。
 *   ② 黑板模式工具栏真贴底：bottom-mode 时 #stack 归零 + fitToContent 不再 +14 GUTTER。
 *   ③ 黑板底栏折叠：全部收进左下角真贴边、强调色实填的「☰ 更多」按钮；
 *      点开向上弹 Flyout 菜单（保存笔迹 / 仅笔迹 / 截图保存 / 添加新截图 /
 *      作为截图插入(展台) / 退出 / 黑板设置）；设置抽屉锚到「更多」上方。
 *
 * ⚠️ 静态/结构探针，不替代真机手感（触摸热区、跨窗口遮挡、300% 缩放）。
 * 用法：node tools/verify_minimal_dock.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dock = fs.readFileSync(path.join(APP, "dock.html"), "utf8");
const dockJs = fs.readFileSync(path.join(APP, "src/dock.js"), "utf8");
const html = fs.readFileSync(path.join(APP, "ink.html"), "utf8");
const js = fs.readFileSync(path.join(APP, "src/ink.js"), "utf8");

let pass = 0, fail = 0;
const t = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  OK   ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
};

console.log("== A. dock 工具栏：极简纯图标 + 底部短色条 ==");
{
  const bar = dock.slice(dock.indexOf('<div id="bar">'), dock.indexOf('<button id="orb"'));
  t("A1  #bar 内所有工具按钮都不再带 <span> 文字", !/<span/.test(bar), bar.includes("<span") ? "仍有 span" : "");
  t("A2  每个工具按钮都补了 title + aria-label（图标无字后仍可识别）",
    ["select", "pen", "eraser", "undo", "redo", "more"].every((k) =>
      new RegExp(`data-tool="${k}"[^>]*title="[^"]+"[^>]*aria-label="[^"]+"`).test(bar)));
  t("A3  pptExit / more 按钮也带 title/aria-label",
    /id="pptExit"[^>]*title="[^"]+"[^>]*aria-label="[^"]+"/.test(bar)
    && /data-tool="more"[^>]*title="[^"]+"[^>]*aria-label="[^"]+"/.test(bar));
  t("A4  .tool 去掉 column/gap（不再为文字留纵向排版）",
    /\.tool \{[\s\S]{0,400}?display: flex;[\s\S]{0,120}?align-items: center;/.test(dock)
    && !/\.tool \{[\s\S]{0,300}?flex-direction: column/.test(dock));
  t("A5  .tool span 字号规则已删（文字没了）", !/\.tool span\s*\{/.test(dock));
  t("A6  选中态不再实填大色块：.tool.on 背景回 --fill-rest",
    /\.tool\.on \{ background: var\(--fill-rest\); color: var\(--fg\); \}/.test(dock)
    && !/\.tool\.on \{[\s\S]{0,120}?background: var\(--fill-selected\)/.test(dock));
  t("A7  .tool.on::after 底部短色条（16×3，主题色默认）",
    /\.tool\.on::after \{[\s\S]{0,260}?left: 50%;[\s\S]{0,120}?bottom: calc\(6px \* var\(--ui-scale\)\);[\s\S]{0,160}?width: calc\(16px \* var\(--ui-scale\)\);[\s\S]{0,100}?height: calc\(3px \* var\(--ui-scale\)\);[\s\S]{0,220}?background: var\(--accent\);/.test(dock));
  t("A8  色块规则保留：笔的色条跟 --tool-active（当前笔色）",
    /\.tool\.on\[data-tool="pen"\]::after \{ background: var\(--tool-active\); \}/.test(dock));
  t("A9  dock.js 仍按笔色写 --tool-active（色条规则的数据源）",
    /root\.style\.setProperty\("--tool-active", mix\(penColor, "#000000", 0\.9\)\)/.test(dockJs));
}

console.log("== B. 黑板模式工具栏真贴底 ==");
t("B1  bottom-mode： #stack 归零（right:0; bottom:0）",
  /#stack\.bottom-mode \{ right: 0; bottom: 0; \}/.test(dock));
t("B2  bottom-mode：悬浮球隐藏后 #bar 右端不再留球位（padding-right: 4px）",
  /#stack\.bottom-mode #bar \{ padding-right: 4px; \}/.test(dock));
t("B3  fitToContent：bottomMode 时不再 + GUTTER（窗口高 = 内容高）",
  /const g = bottomMode \? 0 : GUTTER;[\s\S]{0,80}?const width = stack\.offsetWidth \+ g;[\s\S]{0,80}?const height = stack\.offsetHeight \+ g;/.test(dockJs));
t("B4  普通（悬浮）模式仍保留 14px GUTTER 原行为",
  /const GUTTER = 14;/.test(dockJs) && /const g = bottomMode \? 0 : GUTTER;/.test(dockJs));

console.log("== C. 黑板底栏折叠：左下角「更多」+ Flyout ==");
t("C1  旧左右通栏 DOM 已删",
  !/id="bbBarLeft"/.test(html) && !/id="bbBarRight"/.test(html)
  && !/id="bbSaveGroup"/.test(html) && !/id="bbSaveMore"/.test(html) && !/id="bbSaveMenu"/.test(html));
t("C2  新结构：#bbMoreWrap > #bbMoreMenu + #bbMoreBtn + #bbPanel",
  /<div id="bbMoreWrap">[\s\S]{0,600}?<div id="bbMoreMenu"/.test(html)
  && /<button id="bbMoreBtn"/.test(html) && /<div id="bbPanel" aria-hidden="true">/.test(html));
t("C3  「更多」按钮：真贴边（wrapper left:0 bottom:0）+ 强调色实填圆角矩形白字",
  /#bbMoreWrap \{[\s\S]{0,120}?left: 0;[\s\S]{0,60}?bottom: 0;/.test(html)
  && /#bbMoreBtn \{[\s\S]{0,500}?border-radius: 8px;[\s\S]{0,160}?background: var\(--accent\);[\s\S]{0,80}?color: var\(--on-accent\);/.test(html));
t("C4  「更多」按钮内容是汉堡图标（三横线 path）+ 文案「更多」",
  /id="bbMoreBtn"[\s\S]{0,400}?<path d="M4 6h16M4 12h16M4 18h16"\/>[\s\S]{0,80}?<span>更多<\/span>/.test(html));
t("C5  Flyout 向上弹（bottom: calc(100% + 8px)）+ z=9 + .on 才 flex",
  /#bbMoreMenu \{[\s\S]{0,200}?bottom: calc\(100% \+ 8px\);[\s\S]{0,640}?max-height: calc\(100vh - 16px\);[\s\S]{0,360}?z-index: 9;/.test(html)
  && /#bbMoreMenu\.on \{ display: flex; \}/.test(html));
t("C6  菜单条目 9 项齐全（保存 + 三项保存方式 + 打开黑板文件 + 添加新截图 + 作为截图插入 + 退出 + 黑板设置）",
  (html.match(/class="bbMenuItem/g) || []).length === 9
  && /id="bbSave" class="bbMenuItem"/.test(html)
  && /data-save="ink-only"/.test(html) && /data-save="screenshot"/.test(html)
  && /data-save="bbfile"/.test(html)
  && /id="bbOpenFile" class="bbMenuItem"/.test(html)
  && /id="bbAddShot" class="bbMenuItem"/.test(html)
  && /id="bbInsertStage" class="bbMenuItem"/.test(html)
  && /id="bbExit" class="bbMenuItem"/.test(html)
  && /id="bbSettings" class="bbMenuItem"/.test(html)
  && /id="bbGestureSwitch" class="bbSwitch"/.test(html));
t("C7  设置抽屉改锚「更多」上方（left:0 + bottom: calc(100% + 8px)）",
  /#bbPanel \{[\s\S]{0,120}?left: 0;[\s\S]{0,80}?bottom: calc\(100% \+ 8px\);/.test(html)
  && !/#bbPanel \{[\s\S]{0,120}?right: 0;/.test(html));
t("C8  展台模式才显示「作为截图插入」（#bbInsertStage none → stage flex）",
  /#bbInsertStage \{ display: none; \}/.test(html)
  && /body\[data-bb-mode="stage"\] #bbInsertStage \{ display: flex; \}/.test(html));
t("C9  bbPeek 透视也藏折叠入口（#bbMoreWrap）",
  /body\.bbPeek #bbMoreWrap,/.test(html));
t("C10 旧胶囊 CSS 已清除（无 .bbBarBtn 残留）",
  !/\.bbBarBtn/.test(html));
t("C11 不再有 back 的 bbBarLeft/bbBarRight/bbSaveMenu/bbSaveMore/bbSaveGroup 引用（html+js）",
  !/bbBarLeft|bbBarRight|bbSaveMore|bbSaveMenu|bbSaveGroup/.test(html)
  && !/bbBarLeft|bbBarRight|bbSaveMore|bbSaveMenu|bbSaveGroup|closeBbSaveMenu|toggleBbSaveMenu/.test(js));

console.log("== D. ink.js 折叠交互接线 ==");
t("D1  新引用 bbMoreWrap / bbMoreBtn / bbMoreMenu",
  /const bbMoreWrap = document\.getElementById\("bbMoreWrap"\)/.test(js)
  && /const bbMoreBtn = document\.getElementById\("bbMoreBtn"\)/.test(js)
  && /const bbMoreMenu = document\.getElementById\("bbMoreMenu"\)/.test(js));
t("D2  setBbBarVisible 切 #bbMoreWrap.on，收起时关菜单与抽屉",
  /function setBbBarVisible\(on\) \{[\s\S]{0,160}?bbMoreWrap\.classList\.toggle\("on", on\);[\s\S]{0,160}?closeBbMoreMenu\(\);[\s\S]{0,80}?closeBbPanel\(\);/.test(js));
t("D3  close/toggleBbMoreMenu 定义齐全",
  /function closeBbMoreMenu\(\)[\s\S]{0,200}?bbMoreMenu\.classList\.remove\("on"\);[\s\S]{0,140}?aria-expanded", "false"/.test(js)
  && /function toggleBbMoreMenu\(\)[\s\S]{0,240}?if \(on\) closeBbPanel\(\);/.test(js));
t("D4  点击「更多」→ toggleBbMoreMenu", /bbMoreBtn\.addEventListener\("click"[\s\S]{0,160}?toggleBbMoreMenu\(\);/.test(js));
t("D5  菜单委托：保存展开三项 / requestBbSave / 打开黑板文件 / 添加截图 / 黑板设置 / 退出（12-18 有内容先弹确认）",
  /if \(btn\.id === "bbSave"\) \{[\s\S]{0,180}?setBbSaveSub\(!bbSaveSub\.classList\.contains\("on"\)\)/.test(js)
  && /if \(btn\.dataset\.save\) \{\s*requestBbSave\(btn\.dataset\.save\);\s*return;\s*\}/.test(js)
  && /case "bbOpenFile": closeBbMoreMenu\(\); openBlackboardFile\(\); break;/.test(js)
  && /case "bbAddShot": closeBbMoreMenu\(\); beginCapture\("shot"\); break;/.test(js)
  && /case "bbSettings": closeBbMoreMenu\(\); toggleBbPanel\(\); break;/.test(js)
  && /case "bbExit":[\s\S]{0,700}?blackboardHasChanges\(\)[\s\S]{0,200}?showBbExitTip\(\)/.test(js));
t("D6  点外部收 flyout（捕获阶段监听）；点 bbMoreWrap 内不误收",
  /window\.addEventListener\("pointerdown"[\s\S]{0,900}?!bbMoreWrap\.contains\(e\.target\)\) closeBbMoreMenu\(\)/.test(js)
  && /window\.addEventListener\("pointerdown"[\s\S]{0,1200}?\}, true\);/.test(js));
t("D7  Esc 收 flyout 菜单", /e\.key === "Escape"\) closeBbMoreMenu\(\);/.test(js));
t("D8  抽屉与菜单互斥：toggleBbPanel 开时关菜单；toggleBbMoreMenu 开时关抽屉",
  /function toggleBbPanel[\s\S]{0,200}?if \(on\) closeBbMoreMenu\(\);/.test(js)
  && /function toggleBbMoreMenu[\s\S]{0,220}?if \(on\) closeBbPanel\(\);/.test(js));

console.log("== F. 12-22 工具栏间距（重做 ↔ 更多） ==");
t("F1  redo 与 more 之间的 .sep 左右留白收紧到 1px（原 4px）",
  /\.sep \{ width: 0\.5px; height: var\(--sep-h\); background: var\(--stroke-control\); margin: 0 1px; \}/.test(dock)
  && !/\.sep \{[^}]*margin: 0 4px/.test(dock));

console.log("== E. 语法 ==");
for (const f of ["src/ink.js", "src/dock.js"]) {
  let ok = true, err = "";
  try { execFileSync(process.execPath, ["--check", path.join(APP, f)], { stdio: "pipe" }); }
  catch (e) { ok = false; err = String(e.stderr || e.message).slice(0, 200); }
  t(`node --check ${f}`, ok, err);
}

console.log(`RESULT ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
