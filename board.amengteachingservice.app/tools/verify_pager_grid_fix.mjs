/**
 * verify_pager_grid_fix.mjs —— 12-19 翻页器三项修复静态探针：
 *   A. 缩略图上下被挤压：网格容器固定高度 + auto 行压缩 ⇒ grid-auto-rows: max-content
 *   B. 翻页器透明度提高（pill + grid 背景 alpha 降低，仍保留主题色淡染与 blur）
 *   C. 「启用内部批注器」不显示工具栏：PPT 隐藏工具栏时 fitToContent 不量 0×0，
 *      显隐翻转时 applyPptBar 重新 fitToContent（窗口不再被缩成 60×60）
 *   D. Rust show 路径补 visible 日志（真机可核对）
 *
 * 用法：node tools/verify_pager_grid_fix.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const html = fs.readFileSync(path.join(APP, "pptpager.html"), "utf8");
const dockJs = fs.readFileSync(path.join(APP, "src/dock.js"), "utf8");
const lib = fs.readFileSync(path.join(APP, "src-tauri/src/lib.rs"), "utf8");

let pass = 0, fail = 0;
const t = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  OK   ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
};
const block = (src, marker, len = 1200) => {
  const i = src.indexOf(marker);
  return i < 0 ? "" : src.slice(i, i + len);
};

console.log("== A. 缩略图网格不再纵向挤压 ==");
const gBody = block(html, "#gBody {", 1200);
t("A1  #gBody 显式 grid-auto-rows: max-content（行高按 16:9 内容排，不压缩凑容器高度）",
  /grid-auto-rows:\s*max-content;/.test(gBody));
t("A2  #gBody 仍保留 overflow-y:auto + align-content:start（超出交给滚动）",
  /overflow-y:\s*auto;/.test(gBody) && /align-content:\s*start;/.test(gBody));
t("A3  .cell 仍是 16:9 比例 + grid 列宽 auto-fill",
  /\.cell \{[\s\S]{0,200}?aspect-ratio:\s*16 \/ 9;/.test(html)
  && /grid-template-columns:\s*repeat\(auto-fill, minmax\(104px, 1fr\)\);/.test(gBody));

console.log("== B. 翻页器透明度 ==");
const pillCss = block(html, "#pill {", 900);
const gridCss = block(html, "#grid {", 700);
t("B1  #pill 背景从 88% 降到 58% 且走透明叠色（不再近实心）",
  /color-mix\(in srgb, #ffffff 86%, var\(--accent\) 14%\) 58%, transparent\)/.test(pillCss)
  && !/#ffffff 88%/.test(pillCss));
t("B2  #grid 背景从 94% 降到 72% 且走透明叠色",
  /color-mix\(in srgb, #F3F3F3 94%, var\(--accent\) 6%\) 72%, transparent\)/.test(gridCss)
  && !/#F3F3F3 94%, var\(--accent\) 6%\);\n/.test(gridCss));
t("B3  玻璃模糊/边框/文字颜色未动（可读性兜底还在）",
  /backdrop-filter: blur\(18px\) saturate\(1\.6\)/.test(pillCss)
  && /backdrop-filter: blur\(20px\) saturate\(1\.5\)/.test(gridCss));

console.log("== C. 内部批注器点击后工具栏窗口重新贴合 ==");
const fitFn = block(dockJs, "function fitToContent", 1800);
t("C1  fitToContent 定时器开头守卫：ppt-hide-toolbar 隐藏态直接 return（不量 0×0）",
  /sizeTimer = setTimeout\(\(\) => \{[\s\S]{0,220}?if \(stack\.classList\.contains\("ppt-hide-toolbar"\)\) return;/.test(fitFn));
t("C2  applyPptBar 检测 class 翻转并重新 fitToContent(0)",
  /function applyPptBar\(\) \{[\s\S]{0,260}?const hide = pptActive && !pptAnnotOn;[\s\S]{0,160}?const changed = stack\.classList\.contains\("ppt-hide-toolbar"\) !== hide;/.test(dockJs)
  && /function applyPptBar\(\) \{[\s\S]{0,1200}?if \(changed\) fitToContent\(0\);/.test(dockJs));
t("C3  仍保留 ppt-annotator-changed → pptAnnotOn → applyPptBar 链路",
  /listen\("ppt-annotator-changed"[\s\S]{0,280}?pptAnnotOn = on;[\s\S]{0,80}?applyPptBar\(\);/.test(dockJs));

console.log("== D. 后端显示窗口诊断日志 ==");
t("D1  apply_annotator_visibility 的 show 循环记录 visible",
  /for label in \["ink", "dock"\] \{[\s\S]{0,260}?let _ = w\.show\(\);[\s\S]{0,220}?\[PPT\] 显示窗口 \{label\}：visible=/.test(lib));

console.log(`RESULT ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
