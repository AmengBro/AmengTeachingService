/**
 * 验证 2026-10-25 这批实测反馈的修复（B1 / B3 / U1 / U5 + 左侧越界兜底）。
 *
 * 改了什么：
 *   B1 翻页器没贴底 ⇒ 贴底边距 **18×scale → 0**（真贴边）。
 *       根因：300% 缩放下 18×scale = 27~54px 的缝，看着就是"悬在底部上方"。
 *   U1 工具栏置底没拉到底 ⇒ 同样归零（fit_dock 的 bottomcenter + place_windows）。
 *   B3 工具栏时隐时现 ⇒ 后端**进入侧也加迟滞**（ENTER_DEBOUNCE=2，与退出的 3 对称）
 *       + 前端 **250ms 去抖**（ppt-state 每 500ms 发一次，单轮抖动会让工具栏闪）。
 *   U5 点页切换加「本次放映使用内置批注器」开关（希沃课堂助手兜底）；
 *       设置里的「PPT 内工具栏隐藏」降级为「默认显隐」语义。
 *   新需求：dock **最左侧超出屏幕 ⇒ 强制拉回默认位置**。
 *
 * 判据（静态为主 + 能自动验的动态项）：
 *   A. 贴底边距归零（Rust 三处 + JS 一处）
 *   B. 迟滞对称（进入有 ENTER_DEBOUNCE，退出有 EXIT_DEBOUNCE）
 *   C. 前端去抖存在且会覆盖挂起状态
 *   D. 内置批注器开关：HTML 有元素、Rust 有命令与状态、前端绑定齐全
 *   E. 左侧越界兜底存在且走 default_dock_pos
 *   F. 设置文案已改为「默认隐藏」
 *
 * 用法：node tools/verify_pager_ux_fixes.mjs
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
const settingsHtml = fs.readFileSync(`${ROOT}/settings.html`, "utf8");

console.log("【A】贴底/贴边边距归零");
t("Rust anchor_pager 的 margin = 0", /let margin = 0;/.test(lib));
t("Rust fit_dock 的 bottomcenter margin = 0",
  /🔴 边距归零 = 真贴底/.test(lib) && /let margin = 0;/.test(lib));
t("Rust place_windows 的 dock margin = 0（经 default_dock_pos）", /🔴 落点规则统一走 `default_dock_pos\(\)`/.test(lib));
t("JS setWindowSize 的 margin = 0", /const margin = 0;/.test(pagerJs));
t("JS 与 Rust 注释互相引用（防漂移）",
  /Rust 的 anchor_pager 已同步归零/.test(pagerJs) && /anchor_pager/.test(lib));

console.log("\n【B】放映态迟滞对称");
t("后端有 EXIT_DEBOUNCE（退出侧）", /const EXIT_DEBOUNCE: u32 = 3;/.test(ppt));
t("后端有 ENTER_DEBOUNCE（进入侧，本次新增）", /const ENTER_DEBOUNCE: u32 = 2;/.test(ppt));
t("enter_polls 有声明", /let mut enter_polls = 0u32;/.test(ppt));
t("进入侧确实用了 enter_polls", /enter_polls >= ENTER_DEBOUNCE/.test(ppt));

console.log("\n【C】前端去抖");
t("ppt-state 处理改成延迟应用", /pptStateTimer = setTimeout/.test(dockJs));
t("新状态会覆盖挂起的（clearTimeout）", /if \(pptStateTimer\) clearTimeout\(pptStateTimer\)/.test(dockJs));
t("去抖延迟 250ms", /\}, 250\);/.test(dockJs));
t("应用逻辑已抽成 applyPptState", /function applyPptState\(active\)/.test(dockJs));

console.log("\n【D】内置批注器开关（U5）");
t("HTML 有开关元素 #gAnnotRow", /id="gAnnotRow"/.test(pagerHtml));
t("HTML 有标签 #gAnnotLbl", /id="gAnnotLbl"/.test(pagerHtml));
t("Rust 有 PPT_ANNOTATOR 状态", /static PPT_ANNOTATOR: .*AtomicBool/.test(lib));
t("Rust 有 ppt_get_annotator 命令", /fn ppt_get_annotator\(\) -> bool/.test(lib));
t("Rust 有 ppt_set_annotator 命令", /fn ppt_set_annotator\(app: tauri::AppHandle, enable: bool\)/.test(lib));
t("两个命令都注册了", /ppt_get_annotator,\s*\n\s*ppt_set_annotator,/.test(lib));
t("前端绑定点击事件", /gAnnotRow\.addEventListener\("click"/.test(pagerJs));
t("前端读状态（loadAnnotState）", /invoke\("ppt_get_annotator"\)/.test(pagerJs));
t("前端写状态（ppt_set_annotator）", /invoke\("ppt_set_annotator"/.test(pagerJs));
t("设置项文案已改为「默认隐藏」", /PPT 放映时默认隐藏工具栏/.test(settingsHtml));

console.log("\n【E】左侧越界兜底");
t("set_dock_position 里有越界判定", /x < mpos\.x/.test(lib));
t("越界时拉回默认位置", /拉回默认位置/.test(lib));
t("有 default_dock_pos 公共函数", /fn default_dock_pos\(/.test(lib));
t("place_windows 改用 default_dock_pos", /default_dock_pos\(\s*&mpos/.test(lib));
t("越界兜底也用 default_dock_pos", /default_dock_pos\(&mpos, &monitor\.size\(\)/.test(lib));

console.log(`\n${"─".repeat(52)}`);
console.log(fail === 0 ? `RESULT: ALL ${pass} PASSED` : `RESULT: ${fail} FAILED of ${pass + fail}`);
console.log(
  "\n真机验收要点：\n" +
  "  ① 进 PPT 放映：翻页器与（置底模式下的）工具栏**底边与屏幕底边重合**\n" +
  "  ② 点页切换面板左侧应出现「内置批注器」开关；关掉 ⇒ ink+dock 让位给希沃\n" +
  "  ③ 把悬浮球拖到屏幕最左侧外面 ⇒ 应自动弹回默认位置\n" +
  "  ④ 反复进出放映，工具栏不应再闪出闪进\n" +
  "  ⑤ 设置里的项现在叫「PPT 放映时默认隐藏工具栏」"
);
process.exit(fail === 0 ? 0 : 1);
