/**
 * verify_ui_polish.mjs —— 12-18 第二轮 UI 打磨静态探针：
 *   A. 贴底居中时色板 / 清屏弹窗不再把工具栏顶偏 + 弹窗随 --ui-scale 缩放
 *   B. 截图浮条三按钮 WinUI 化（令牌 / 深浅色 / 图标在文字左侧）
 *   C. 框选提示条移到底部居中；「取消」为 WinUI 下划线可点击链接
 *   D. 所有气泡提示统一为圆角矩形；工具栏贴底居中时特判上移
 *   E. 黑板模式添加新截图：临时隐藏 dock 工具栏窗口，结束恢复
 *   F. 黑板退出确认气泡（有更改先提示、点空白关闭、再点退出才真退）
 *   G. 黑板「更多」flyout 点任意其他地方自动收起（含跨窗口点工具栏）
 *
 * ⚠️ 静态/结构探针，不替代 300% 缩放 + 红外屏真机确认。
 * 用法：node tools/verify_ui_polish.mjs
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
const rust = fs.readFileSync(path.join(APP, "src-tauri/src/lib.rs"), "utf8");

let pass = 0, fail = 0;
const t = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  OK   ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
};
const block = (src, marker, len = 900) => {
  const i = src.indexOf(marker);
  return i < 0 ? "" : src.slice(i, i + len);
};

console.log("== A. 贴底居中弹窗不顶偏 ==");
t("A1  #stack.bottom-mode 子项水平居中（工具条压在窗口中线）",
  /#stack\.bottom-mode \{ align-items: center; \}/.test(dock));
t("A2  底部模式窗口锚点仍归零（不破坏 B1 贴底）",
  /#stack\.bottom-mode \{ right: 0; bottom: 0; \}/.test(dock));
t("A3  色板 / 清屏滑块弹窗宽度随 --ui-scale 缩放",
  /#popColor \{ width: calc\(322px \* var\(--ui-scale\)\); \}/.test(dock)
  && /#popClear \{ width: calc\(260px \* var\(--ui-scale\)\); \}/.test(dock));
t("A4  「更多」/ 草稿列表宽度与弹窗内边距同样跟随缩放",
  /#more \{ width: calc\(230px \* var\(--ui-scale\)\); \}/.test(dock)
  && /#draftList \{ width: calc\(268px \* var\(--ui-scale\)\); \}/.test(dock)
  && /\.popover \{[\s\S]{0,200}?padding: calc\(12px \* var\(--ui-scale\)\);/.test(dock));

console.log("== B. 截图浮条 WinUI 化 ==");
const capToolsCss = block(html, "#capTools {", 3200);
t("B1  #capTools 用令牌亚克力面 + 8px 圆角（无硬编码深灰）",
  /background: var\(--surface-strong\)/.test(capToolsCss)
  && /border-radius: 8px/.test(capToolsCss)
  && /backdrop-filter: blur/.test(capToolsCss)
  && !/rgba\(28, 28, 30/.test(capToolsCss));
t("B2  按钮热区随 --ctl-size、间距/内边距/图标随 --ui-scale + 图标在文字左侧",
  /#capTools button \{[\s\S]{0,420}?display: inline-flex;[\s\S]{0,220}?gap: calc\(6px \* var\(--ui-scale\)\);[\s\S]{0,260}?min-height: var\(--ctl-size\);[\s\S]{0,300}?padding: 0 calc\(12px \* var\(--ui-scale\)\);[\s\S]{0,700}?#capTools button svg \{[\s\S]{0,160}?width: var\(--bar-icon\)/.test(capToolsCss));
t("B3  主按钮走主题色令牌（hover/press 同步，深浅色随主题）",
  /#capTools button\.primary \{ background: var\(--accent\); color: var\(--on-accent\); \}/.test(capToolsCss)
  && /#capTools button\.primary:hover \{ background: var\(--accent-hover\); \}/.test(capToolsCss)
  && /#capTools button\.primary:active \{ background: var\(--accent-press\); \}/.test(capToolsCss));
const capBtnDom = (id) => {
  const i = html.indexOf(`id="${id}"`);
  return i < 0 ? "" : html.slice(i, i + 420);
};
t("B4  保存 / 取消 / 插入三按钮都是 图标(SVG) 在 span 文字之前",
  ["capBtnSave", "capBtnCancel", "capBtnInsert"].every((id) => {
    const s = capBtnDom(id);
    return s.includes("<svg") && s.includes("<span>") && s.indexOf("<svg") < s.indexOf("<span>");
  }));
t("B5  三个按钮文案仍是 保存 / 取消 / 插入（行为不变）",
  /id="capBtnSave"[\s\S]{0,300}?<span>保存<\/span>/.test(html)
  && /id="capBtnCancel"[\s\S]{0,300}?<span>取消<\/span>/.test(html)
  && /id="capBtnInsert"[\s\S]{0,300}?<span>插入<\/span>/.test(html));
t("B6  ink 有独立深色令牌块（与 dock 同值）",
  /\[data-theme="dark"\] \{[\s\S]{0,500}?--surface-strong: rgba\(44, 44, 44, 0\.82\);/.test(html)
  && /\[data-theme="dark"\] \{[\s\S]{0,700}?--fg: #F3F3F3;/.test(html));
t("B7  ink.js 引入 theme.js 并跟随 settings-changed 的 theme/accent",
  /import \{ applyTheme, DEFAULT_SETTINGS \} from "\.\/theme\.js";/.test(js)
  && /function applyInkTheme\(cfg\)[\s\S]{0,400}?applyTheme\(\{ theme: inkTheme, accent: inkAccent \}\)/.test(js)
  && /typeof s\.theme === "string" \|\| typeof s\.accent === "string"\) applyInkTheme\(s\)/.test(js));
t("B8  ink 尺寸令牌乘 --ui-scale；dock 经 dock-bottom-metrics 同步缩放倍率（跨窗同源）",
  /applyScale\(scale\)[\s\S]{0,240}?currentUiScale = s;/.test(dockJs)
  && /emit\("dock-bottom-metrics", \{ bottom: bottomMode, height: bottomH, scale: currentUiScale \}\)/.test(dockJs)
  && /if \(payload && payload\.scale != null\) applyInkUiScale\(payload\.scale\);/.test(js)
  && /function applyInkUiScale\(scale\)[\s\S]{0,260}?setProperty\("--ui-scale"/.test(js)
  && /typeof s\.toolbarScale === "number"\) applyInkUiScale\(s\.toolbarScale \/ 100\)/.test(js)
  && /--ui-scale: 1;[\s\S]{0,140}?--ctl-size: calc\(44px \* var\(--ui-scale\)\);[\s\S]{0,80}?--bar-icon: calc\(17px \* var\(--ui-scale\)\);/.test(html));

console.log("== C. 截图提示条：下侧居中 + 可点击「取消」链接 ==");
const capTagCss = block(html, "#capTag {", 1800);
t("C1  #capTag 移到屏幕下侧居中（bottom: 24px，不再 top: 14px）",
  /#capTag \{[\s\S]{0,140}?left: 50%;[\s\S]{0,80}?bottom: 24px;[\s\S]{0,80}?transform: translateX\(-50%\);/.test(capTagCss)
  && !/#capTag \{[\s\S]{0,220}?top: 14px;/.test(capTagCss));
t("C2  #capTag 是圆角矩形气泡（8px + 令牌面 + 细描边），不再是 999px 胶囊",
  /border-radius: 8px/.test(capTagCss)
  && !/border-radius: 999px/.test(capTagCss)
  && /background: var\(--surface-strong\)/.test(capTagCss));
t("C3  容器不吃指针事件，仅「取消」链接可点（不挡框选）",
  /#capTag \{[\s\S]{0,800}?pointer-events: none;/.test(capTagCss)
  && /\.capCancelLink \{[\s\S]{0,700}?pointer-events: auto;/.test(capTagCss));
t("C4  「取消」链接带 WinUI 下划线 + 主题色 + hover/focus 态",
  /text-decoration: underline;[\s\S]{0,80}?text-underline-offset: 3px;/.test(capTagCss)
  && /color: var\(--accent\);/.test(capTagCss)
  && /\.capCancelLink:focus-visible/.test(capTagCss));
t("C5  DOM 文案是「拖拽框选区域 · 按 ESC 取消」，取消是 button.capCancelLink",
  /<div id="capTag">拖拽框选区域 · 按 ESC <button id="capCancelLink" class="capCancelLink" type="button">取消<\/button><\/div>/.test(html));
t("C6  beginCapture 不再用 textContent 覆盖提示条（保住链接 DOM）",
  !/capTag\.textContent\s*=/.test(js));
t("C7  点「取消」链接调用 cancelCapture；captureOverlay 不抢它的 pointerdown",
  /capCancelLink\.addEventListener\("click"[\s\S]{0,160}?cancelCapture\(\)/.test(js)
  && /if \(capTag\.contains\(e\.target\)\) return;/.test(js));

console.log("== D. 气泡提醒统一圆角矩形 + 底部居中时上移 ==");
t("D1  #pptToast 圆角矩形 + 令牌色（去掉硬编码白底）",
  /#pptToast \{[\s\S]{0,700}?background: var\(--surface-strong\);[\s\S]{0,160}?border-radius: 8px;/.test(html)
  && !/#pptToast \{[\s\S]{0,700}?rgba\(255, 255, 255, 0\.95\)/.test(html));
t("D2  #pptToast 默认底中；工具栏贴底居中时按 --dock-bottom-h 上移",
  /#pptToast \{[\s\S]{0,180}?left: 50%;[\s\S]{0,80}?bottom: 24px;/.test(html)
  && /body\.dock-bottom #pptToast \{ bottom: calc\(var\(--dock-bottom-h, 52px\) \+ 28px\); \}/.test(html));
t("D3  #freezeTag 改圆角矩形令牌气泡（不再是绿色胶囊）",
  /#freezeTag \{[\s\S]{0,500}?border-radius: 8px;/.test(html)
  && !/#freezeTag \{[\s\S]{0,500}?border-radius: 999px;/.test(html)
  && /#freezeTag \{[\s\S]{0,500}?background: var\(--surface-strong\);/.test(html));
t("D4  #capTag 也享受底中工具栏上移特判",
  /body\.dock-bottom #capTag \{ bottom: calc\(var\(--dock-bottom-h, 52px\) \+ 24px\); \}/.test(html));
t("D5  dock #dToast 改8px 圆角矩形 + 令牌色（失败态仍红）",
  /#dToast \{[\s\S]{0,520}?border-radius: 8px;[\s\S]{0,320}?background: var\(--surface-strong\);[\s\S]{0,160}?color: var\(--fg\);/.test(dock)
  && /#dToast\.err \{ background: var\(--danger, #A32D2D\); color: #fff;/.test(dock));
t("D6  dock 广播停靠高度；ink 监听并切 body.dock-bottom + --dock-bottom-h",
  /emit\("dock-bottom-metrics", \{ bottom: bottomMode, height: bottomH, scale: currentUiScale \}\)/ .test(dockJs)
  && /listen\("dock-bottom-metrics",[\s\S]{0,120}?applyDockBottomMetrics/.test(js)
  && /document\.body\.classList\.toggle\("dock-bottom", bottom\)/.test(js)
  && /setProperty\("--dock-bottom-h"/.test(js));
t("D7  ink 启动按设置里的 dockBottom 兜底，不依赖广播抢时序",
  /typeof cfg\.dockBottom === "boolean"[\s\S]{0,220}?applyDockBottomMetrics\(\{ bottom: cfg\.dockBottom, height: cfg\.dockBottom \? 52 : 0 \}\)/.test(js));

console.log("== E. 黑板添加新截图：临时隐藏 dock 工具栏窗口 ==");
t("E1  Rust 新增 set_dock_capture_hidden（hide/show + 重新抬高）",
  /#\[tauri::command\]\s*fn set_dock_capture_hidden\(app: tauri::AppHandle, hidden: bool\)/.test(rust)
  && /fn set_dock_capture_hidden[\s\S]{0,700}?dock\.hide\(\)/.test(rust)
  && /fn set_dock_capture_hidden[\s\S]{0,900}?dock\.show\(\)[\s\S]{0,260}?raise_to_top/.test(rust));
t("E2  命令已注册到 invoke_handler", /set_dock_capture_hidden,/.test(rust));
t("E3  beginCapture 黑板 peek 时隐藏 dock（capDockHidden 记账）",
  /if \(peek\) \{[\s\S]{0,500}?await invoke\("set_dock_capture_hidden", \{ hidden: true \}\)[\s\S]{0,140}?capDockHidden = true;/.test(js));
t("E4  finishCapture 任何退出路径都对称恢复 dock",
  /async function finishCapture\(\)[\s\S]{0,900}?if \(capDockHidden\) \{[\s\S]{0,160}?capDockHidden = false;[\s\S]{0,200}?invoke\("set_dock_capture_hidden", \{ hidden: false \}\)/.test(js));

console.log("== F. 黑板退出确认卡片（独立圆角矩形：提示 + 退出按钮）==");
t("F1  #bbExitTip 位于 #bbMoreWrap 内：提示文案 + #bbExitConfirm「退出」圆角矩形按钮",
  /<div id="bbExitTip" role="alertdialog" aria-label="退出确认">\s*<span>现在退出可能会丢失所有笔迹<\/span>\s*<button id="bbExitConfirm" type="button">退出<\/button>\s*<\/div>/.test(html)
  && html.indexOf('id="bbMoreBtn"') < html.indexOf('id="bbExitTip"')
  && html.indexOf('id="bbExitTip"') < html.indexOf('id="bbPanel"'));
t("F2  #bbExitTip 锚在菜单位置（更多按钮上方）、独立圆角矩形；#bbExitConfirm 8px 圆角危险色按钮",
  /#bbExitTip \{[\s\S]{0,260}?left: 0;[\s\S]{0,120}?bottom: calc\(100% \+ 8px\);[\s\S]{0,800}?border-radius: 12px;[\s\S]{0,500}?background: var\(--surface-strong\);/.test(html)
  && /#bbExitTip\.on \{ display: flex; \}/.test(html)
  && /#bbExitConfirm \{[\s\S]{0,520}?border-radius: 8px;[\s\S]{0,220}?background: var\(--danger\);/.test(html));
t("F3  blackboardHasChanges 覆盖当前页与其它页的笔迹/贴图",
  /function blackboardHasChanges\(\)[\s\S]{0,260}?strokes\.length \|\| bbImages\.length[\s\S]{0,240}?bbPages\.some/.test(js));
t("F4  点退出：先收起更多菜单，有内容再弹确认卡片（不再保留菜单/二次点退出）",
  /case "bbExit":[\s\S]{0,180}?closeBbMoreMenu\(\);[\s\S]{0,200}?if \(blackboardHasChanges\(\)\) \{[\s\S]{0,140}?showBbExitTip\(\);[\s\S]{0,180}?else \{[\s\S]{0,140}?exitBlackboard\(\);/.test(js)
  && !/bbExitTip\.classList\.contains\("on"\)[\s\S]{0,120}?exitBlackboard\(\);/.test(js));
t("F5  点 #bbExitConfirm 才关卡片 + 收菜单 + exitBlackboard",
  /bbExitConfirm\.addEventListener\("click"[\s\S]{0,240}?closeBbExitTip\(\);[\s\S]{0,140}?closeBbMoreMenu\(\);[\s\S]{0,140}?exitBlackboard\(\);/.test(js));
t("F6  点卡片外空白只关卡片并吞掉这次点击（不误画）",
  /if \(bbExitTip && bbExitTip\.classList\.contains\("on"\)\) \{[\s\S]{0,360}?bbExitTip\.contains\(e\.target\) \|\| bbMoreBtn\.contains\(e\.target\)[\s\S]{0,240}?closeBbExitTip\(\);[\s\S]{0,140}?closeBbMoreMenu\(\);[\s\S]{0,140}?e\.stopPropagation\(\);[\s\S]{0,120}?e\.preventDefault\(\);/.test(js));
t("F7  closeBbMoreMenu / toggleBbMoreMenu / exitBlackboard 都会收起卡片（不残留）",
  /function closeBbMoreMenu\(\)[\s\S]{0,200}?closeBbExitTip\(\);/.test(js)
  && /function toggleBbMoreMenu\(\)[\s\S]{0,220}?closeBbExitTip\(\);/.test(js)
  && /function exitBlackboard\(\)[\s\S]{0,2400}?closeBbExitTip\(\);/.test(js));

console.log("== G. 更多菜单点其它地方自动收起 ==");
t("G1  ink 用捕获阶段 window pointerdown 监听，点 bbMoreWrap 外即 closeBbMoreMenu",
  /window\.addEventListener\("pointerdown", \(e\) => \{[\s\S]{0,1400}?!bbMoreWrap\.contains\(e\.target\)\) closeBbMoreMenu\(\);[\s\S]{0,900}?\}, true\);/.test(js));
t("G2  dock 窗口任何 pointerdown 都 emit other-window-pointerdown",
  /document\.addEventListener\("pointerdown", \(\) => \{\s*emit\("other-window-pointerdown"\)\.catch\(\(\) => \{\}\);\s*\}, true\);/.test(dockJs));
t("G3  ink 收到跨窗口点击会收起 flyout / 抽屉 / 退出气泡",
  /listen\("other-window-pointerdown",[\s\S]{0,380}?closeBbMoreMenu\(\)[\s\S]{0,160}?closeBbPanel\(\)[\s\S]{0,160}?closeBbExitTip\(\);/.test(js));

console.log("== H. 语法 ==");
for (const f of ["src/ink.js", "src/dock.js"]) {
  let ok = true, err = "";
  try { execFileSync(process.execPath, ["--check", path.join(APP, f)], { stdio: "pipe" }); }
  catch (e) { ok = false; err = String(e.stderr || e.message).slice(0, 200); }
  t(`node --check ${f}`, ok, err);
}

console.log(`RESULT ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
