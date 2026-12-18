/**
 * 验证 2026-11-25 PPT 放映态两个决策（A萌菌）：
 *   ① 放映一律默认隐藏工具栏（连悬浮球），只留翻页器侧边栏；
 *   ② 「内部批注器」改成单向按钮：点了显示悬浮球 + 按钮自身消失，本次放映不切回外部。
 *
 * 判据（静态源码断言，开发机无 PPT / 无触摸屏）：
 *   A. 后端总闸：ppt_set_annotator 是唯一显隐决策点，开=ink+dock 都 show，关=都 hide。
 *   B. 放映进出边沿重置：进⇒set(false)，出⇒set(true)。
 *   C. 后端广播 ppt-annotator-changed（含左右两窗同步）。
 *   D. 前端翻页器：单向点击（只 enable:true）、annotOn 默认 false、.gone 隐藏按钮、监听事件。
 *   E. dock 前端：class 逻辑跟随后端状态（pptAnnotOn），绕过旧 pptHideToolbar 设置。
 *   F. HTML：按钮固定文案「内部批注器」+ .gone 样式。
 *
 * 用法：node tools/verify_ppt_annotator_oneway.mjs
 */
import fs from "node:fs";

const ROOT = process.cwd();
let pass = 0, fail = 0;
const t = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  OK   ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
};

const lib = fs.readFileSync(`${ROOT}/src-tauri/src/lib.rs`, "utf8");
const ppt = fs.readFileSync(`${ROOT}/src-tauri/src/ppt.rs`, "utf8");
const pagerJs = fs.readFileSync(`${ROOT}/src/pptpager.js`, "utf8");
const dockJs = fs.readFileSync(`${ROOT}/src/dock.js`, "utf8");
const pagerHtml = fs.readFileSync(`${ROOT}/pptpager.html`, "utf8");

console.log("【A】后端总闸：ppt_set_annotator 唯一决策 ink+dock 显隐");
t("A1  command 拆出 pub(crate) 普通函数（避开 #[tauri::command]+可见性的 E0255 宏冲突）",
  /fn ppt_set_annotator\(app: tauri::AppHandle[\s\S]{0,200}?set_annotator_for_show\(&app, enable\)/.test(lib)
  && /pub\(crate\) fn set_annotator_for_show/.test(lib));
t("A2  apply_annotator_visibility 遍历 ink+dock 两个窗口",
  /for label in \["ink", "dock"\]/.test(lib)
  && /let Some\(w\) = app\.get_webview_window\(label\)/.test(lib));
// 2026-12-02：apply_annotator_visibility 改成「关闭分支直接 hide；开启分支把
// show + 补穿透一起丢进 run_on_main_thread」（见 ISSUE-003）。判据不再要求
// 字面的 if/else，而是两个分支各自仍覆盖 ink + dock，且开关仍是同一个总闸。
const visFn = (lib.match(/fn apply_annotator_visibility[\s\S]*?\n\}/) || [""])[0];
t("A3  开=show、关=hide（同一个总闸，不再有「dock 交给前端」的例外）",
  /if !enable \{[\s\S]{0,400}?w\.hide\(\)/.test(visFn)
  && /run_on_main_thread\(move \|\| \{[\s\S]{0,600}?for label in \["ink", "dock"\][\s\S]{0,300}?let _ = w\.show\(\);/.test(visFn)
  && /reapply_ink_click_through\(&handle\)/.test(visFn),
  `visFn=${visFn.length}B`);
t("A4  旧的「dock 显隐交给 ppt-hide-toolbar」例外分支已删",
  !/dock 的显隐仍交给/.test(lib));

console.log("【B】放映进出边沿重置（本次放映语义）");
t("B1  进入放映边沿 set(false) —— 默认外部批注器（工具栏全藏）",
  /if state\.active && !was_active \{[\s\S]{0,700}?crate::set_annotator_for_show\(&app, false\)/.test(ppt));
t("B2  退出放映边沿 set(true) —— 恢复批注层与悬浮球",
  /else if !state\.active && was_active \{[\s\S]{0,300}?crate::set_annotator_for_show\(&app, true\)/.test(ppt));

console.log("【C】后端广播（左右两窗同步）");
t("C1  set_annotator_for_show 里 emit ppt-annotator-changed（command 与边沿共用）",
  /pub\(crate\) fn set_annotator_for_show[\s\S]{0,400}?app\.emit\("ppt-annotator-changed"/.test(lib));

console.log("【D】前端翻页器：单向按钮");
t("D1  annotOn 默认 false（放映默认外部批注器）",
  /let annotOn = false;/.test(pagerJs));
t("D2  点击只 enable:true，没有取反 / 没有切回外部",
  /gAnnotRow\.addEventListener\("click"[\s\S]{0,400}?ppt_set_annotator", \{ enable: true \}\)/.test(pagerJs)
  && !/const next = !annotOn/.test(pagerJs));
t("D3  点击后自己直接 renderAnnot 让按钮消失（不等另一侧）",
  /annotOn = \(await invoke\("ppt_set_annotator", \{ enable: true \}\)\) !== false;[\s\S]{0,120}?renderAnnot\(\);/.test(pagerJs));
t("D4  renderAnnot 用 .gone 隐藏按钮（不再来回改「内置/外部」文案）",
  /gAnnotRow\.classList\.toggle\("gone", annotOn\)/.test(pagerJs)
  && !/innerHTML = annotOn \? "内置/.test(pagerJs));
t("D5  监听后端 ppt-annotator-changed 同步状态",
  /listen\("ppt-annotator-changed"/.test(pagerJs));

console.log("【E】dock 前端：class 跟随后端状态，绕过旧设置项");
t("E1  本地 pptAnnotOn 默认 false",
  /let pptAnnotOn = false/.test(dockJs));
t("E2  applyPptBar 用 pptActive && !pptAnnotOn（不再读 settings.pptHideToolbar）",
  /const hide = pptActive && !pptAnnotOn;[\s\S]{0,160}?stack\.classList\.toggle\("ppt-hide-toolbar", hide\)/.test(dockJs)
  && !/ppt-hide-toolbar", pptActive && settings\.pptHideToolbar/.test(dockJs));
t("E3  dock 也监听 ppt-annotator-changed 并回调 applyPptBar",
  /listen\("ppt-annotator-changed"[\s\S]{0,300}?pptAnnotOn = on;[\s\S]{0,80}?applyPptBar\(\);/.test(dockJs));

console.log("【F】HTML 固定文案 + .gone 样式");
t("F1  .gone 样式存在（display:none）",
  /#gAnnotRow\.gone \{ display: none; \}/.test(pagerHtml));
t("F2  按钮文案固定「内部批注器」",
  /<span id="gAnnotLbl">内部<br \/>批注器<\/span>/.test(pagerHtml));

console.log("────────────────────────────────────────────────────");
console.log(`RESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
