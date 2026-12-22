/**
 * 橡皮尺寸隔离探针（12-22，codex #3）：
 * 手掌拟合的临时大橡皮（palmEraserWidth）不得写回普通橡皮的用户尺寸（eraserWidth）。
 * 否则触点数模式误触发一次大橡皮后，手势结束也不恢复，普通橡皮永久被污染。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { spawnSync } from "node:child_process";

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ink = readFileSync(path.join(APP, "src/ink.js"), "utf8");

let pass = 0, fail = 0;
function t(name, ok, extra = "") {
  if (ok) { pass++; console.log("  OK  ", name); }
  else { fail++; console.log("  FAIL", name, extra); }
}

console.log("== A. 普通橡皮尺寸与手掌临时尺寸分离 ==");
t("A1 eraserWidth 只作为用户设定（注释声明），新增 palmEraserWidth",
  /let eraserWidth = 44;/.test(ink) && /let palmEraserWidth = 0;/.test(ink));
t("A2 currentEraserWidth：仅 palm 手势且临时值 >0 才用临时值，否则回落用户值",
  /function currentEraserWidth\(\) \{\s*\n\s*return eraserGesture === "palm" && palmEraserWidth > 0 \? palmEraserWidth : eraserWidth;/.test(ink));
t("A3 全文件不存在把手掌拟合写回 eraserWidth（旧泄漏路径）",
  !/eraserWidth\s*=\s*circle\.short/.test(ink) && !/eraserWidth\s*=\s*circle\.short/.test(ink));
t("A4 手掌进入/更新把拟合短边写到 palmEraserWidth",
  /palmEraserWidth = circle \? circle\.short : 0;/.test(ink)
  && /palmEraserWidth = circle\.short;/.test(ink));
t("A5 手掌笔画宽度用临时值并同步到活动手势笔画",
  /if \(g\) g\.width = palmEraserWidth \/ viewScale;/.test(ink)
  && /showEraserCursor\(palmCentroid\.x, palmCentroid\.y, palmEraserWidth\);/.test(ink));
t("A6 新建笔画宽度走 currentEraserWidth（普通橡皮仍取用户值）",
  /width: \(effectiveTool\(\) === "eraser" \? currentEraserWidth\(\) : penWidth\) \/ viewScale/.test(ink));
t("A7 橡皮指示器手掌态走 currentEraserWidth；右键/普通态仍用 eraserWidth",
  /if \(eraserGesture === "palm"\) \{\s*\n\s*showEraserCursor\(palmCentroid\.x, palmCentroid\.y, currentEraserWidth\(\)\);/.test(ink)
  && /if \(eraserGesture === "right"\) \{\s*\n\s*showEraserCursor\(x, y, eraserWidth\);/.test(ink)
  && /showEraserCursor\(x, y, eraserWidth\);\s*\n\s*\} else \{/.test(ink));
t("A8 手势结束清 palmEraserWidth + 只提交手势笔画",
  /function endEraserGesture\(\) \{[\s\S]{0,420}?palmEraserWidth = 0;[\s\S]{0,200}?eraserGesture = null;/.test(ink)
  && /const g = gestureStroke\(\);[\s\S]{0,200}?activeStrokes\.delete\(GESTURE_KEY\);/.test(ink));
t("A9 加载 / 切页 / 退出黑板 / 清屏 / 进手掌回滚 都复位临时尺寸或活动笔画",
  /activeStrokes\.clear\(\);\s*\n\s*palmEraserWidth = 0;/.test(ink)
  && /function clearActiveStrokes\(\)/.test(ink));
t("A10 合成手掌演示（demoPalmAt）不再改 eraserWidth，演示笔画自带宽 circle.short",
  /const demoStroke = \{ type: "eraser", color: penColor, width: circle\.short, points: \[\] \};/.test(ink)
  && !/demoStroke[\s\S]{0,40}eraserWidth/.test(ink));
t("A11 普通橡皮默认尺寸常量/初值仍在（用户尺寸基准不丢）",
  /const ERASER_DEFAULT_SHORT = 44;/.test(ink) && /let eraserWidth = 44;/.test(ink));

console.log("== B. 语法 ==");
{
  const r = spawnSync(process.execPath, ["--check", path.join(APP, "src/ink.js")], { encoding: "utf8" });
  t("B1 node --check src/ink.js", r.status === 0, r.stderr || "");
}

console.log(`RESULT ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
