/**
 * 验证 2026-12-02 P0「退出 PPT 放映后整台电脑点不动」的修复。
 *
 * 现象（A萌菌真机）：退出放映后批注层仍是全屏实心，桌面上的点击全被吃掉，
 * 必须在悬浮球上点一下才恢复正常。根因有**两层**，本次两层都修：
 *
 *   ① 后端：tao 的 `show()` 会按它自己的 WindowFlags 整体重写 `GWL_EXSTYLE`
 *      （tao-0.35.3 window_state.rs 的 `apply_diff`），把手工加的
 *      `WS_EX_TRANSPARENT | WS_EX_LAYERED` 一起抹掉。退出放映恰好走
 *      `set_annotator_for_show(true)` → `w.show()` ⇒ 穿透位当场丢失。
 *      修法：Rust 侧记账「穿透期望态」`INK_CLICK_THROUGH`，任何把 ink
 *      重新 show 出来的路径都按期望态补回一刀；另有 1.5s 看门狗兜底。
 *
 *   ② 前端：放映期间用户切到笔 / 橡皮（非穿透），退出后前端什么都不做，
 *      即使窗口位没被抹，期望态本身就是「不穿透」。修法：退出边沿强制
 *      回到「选择 = 穿透（让路）」并把墨迹隐藏。
 *
 * 判据（静态源码断言；开发机此刻有用户在跑同一份程序，不能真放 PPT 验）：
 *   A. Rust 记账 + 补刀函数 + 两条补刀路径（退出放映 / 截图兜底）
 *   B. 穿透位看门狗（比对期望态，不一致就补）
 *   C. dock.js 退出边沿强制让路（且**只在**退出边沿，不能误伤进放映）
 *
 * 用法：node tools/verify_ppt_exit_clickthrough.mjs
 */
import fs from "node:fs";

const ROOT = process.cwd();
let pass = 0, fail = 0;
const t = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  OK   ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
};

const lib = fs.readFileSync(`${ROOT}/src-tauri/src/lib.rs`, "utf8");
const win32 = fs.readFileSync(`${ROOT}/src-tauri/src/win32.rs`, "utf8");
const dockJs = fs.readFileSync(`${ROOT}/src/dock.js`, "utf8");

console.log("【A】Rust：穿透期望态记账 + 重新显示后补刀");
t("A1  声明 INK_CLICK_THROUGH（默认 true，宁可穿透也不挡电脑）",
  /static INK_CLICK_THROUGH: std::sync::atomic::AtomicBool =\s*std::sync::atomic::AtomicBool::new\(true\);/.test(lib));
t("A2  set_click_through 命令先记账、再下发",
  /fn set_click_through\(app: tauri::AppHandle, enable: bool\)[\s\S]{0,400}?INK_CLICK_THROUGH\.store\(enable/.test(lib)
  && /INK_CLICK_THROUGH\.store\(enable[\s\S]{0,200}?apply_click_through_to_ink\(/.test(lib));
t("A3  补刀函数三件套齐全（穿透 / 不抢焦点 / 剥标题栏）",
  /fn apply_click_through_to_ink\([\s\S]{0,1200}?win32::set_click_through\(hwnd, enable\);[\s\S]{0,400}?win32::set_no_activate\(hwnd\);[\s\S]{0,400}?win32::strip_caption\(hwnd\);/.test(lib));
t("A4  退出放映（show 分支）把「显示 + 补穿透」打包进主线程顺序执行",
  /fn apply_annotator_visibility\(app: &tauri::AppHandle, enable: bool\)[\s\S]{0,1800}?run_on_main_thread\(move \|\| \{[\s\S]{0,600}?let _ = w\.show\(\);[\s\S]{0,400}?reapply_ink_click_through\(&handle\);/.test(lib));
t("A4b 关闭分支仍然把 ink + dock 都 hide（未被包装逻辑吞掉）",
  /if !enable \{[\s\S]{0,400}?for label in \["ink", "dock"\][\s\S]{0,200}?let _ = w\.hide\(\);/.test(lib));
t("A5  截图 hide→show 兜底路径也给 ink 补回",
  /if label == "ink" \{\s*reapply_ink_click_through\(&app\);\s*\}/.test(lib));
t("A6  reapply_ink_click_through 读期望态再补刀",
  /fn reapply_ink_click_through\(app: &tauri::AppHandle\)[\s\S]{0,500}?INK_CLICK_THROUGH\.load\([\s\S]{0,300}?apply_click_through_to_ink\(app, enable,/.test(lib));

console.log("\n【B】穿透位看门狗（最终一致兜底）");
t("B1  只看 ink，跳过启动期自检，且只管可见窗口",
  /if label == "ink"\s*&& boot_ticks >= 16\s*&& w\.is_visible\(\)\.unwrap_or\(false\)\s*\{/.test(lib));
t("B2  读期望态并与窗口实际位比对",
  /INK_CLICK_THROUGH\s*\.load\(std::sync::atomic::Ordering::SeqCst\);[\s\S]{0,400}?win32::is_click_through\(h\.0 as isize\) != want/.test(lib));
t("B3  不一致就按期望态补回",
  /\[穿透看门狗\][\s\S]{0,200}?reapply_ink_click_through\(&handle\)/.test(lib));
t("B4  win32 提供只读判据，且要求 TRANSPARENT + LAYERED 两位都在",
  /pub fn is_click_through\(raw: isize\) -> bool \{[\s\S]{0,400}?WS_EX_TRANSPARENT\.0 != 0 && style & WS_EX_LAYERED\.0 != 0/.test(win32));

console.log("\n【C】dock.js：退出放映边沿强制让路");
const exitBranch = dockJs.match(/else if \(!active && wasActive\) \{[\s\S]*?\n  \}/);
t("C1  存在退出放映分支", !!exitBranch);
t("C2  退出分支里调用 forcePassThroughAfterShow()",
  !!exitBranch && /forcePassThroughAfterShow\(\);/.test(exitBranch[0]));
t("C3  调用在「取消隐藏工具栏」之后（状态先落定再切穿透）",
  !!exitBranch
  && exitBranch[0].indexOf('stack.classList.remove("ppt-hide-toolbar")')
     < exitBranch[0].indexOf("forcePassThroughAfterShow();"));
const enterBranch = dockJs.match(/if \(active && !wasActive\) \{[\s\S]*?\n  \} else if/);
t("C4  进放映分支**不**调用（不能把刚进放映的批注也强制让路）",
  !!enterBranch && !/forcePassThroughAfterShow/.test(enterBranch[0]));

const helper = dockJs.match(/function forcePassThroughAfterShow\(\) \{[\s\S]*?\n\}/);
t("C5  让路三件事：选择工具 / 穿透记账 / 隐藏墨迹",
  !!helper
  && /current = "select";/.test(helper[0])
  && /clickThrough = true;/.test(helper[0])
  && /emit\("ink-visible", false\)/.test(helper[0]));
t("C6  下发 set_click_through(true)（撤掉实心窗口）",
  !!helper && /invoke\("set_click_through", \{ enable: true \}\)/.test(helper[0]));
t("C7  广播 tool-change / click-through，让 ink 侧同步",
  !!helper
  && /emit\("tool-change", "select"\)/.test(helper[0])
  && /emit\("click-through", true\)/.test(helper[0]));
t("C8  注释里交叉引用 INK_CLICK_THROUGH（防两侧说明漂移）",
  /INK_CLICK_THROUGH/.test(dockJs));

console.log("────────────────────────────────────────────────────");
console.log(`RESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
