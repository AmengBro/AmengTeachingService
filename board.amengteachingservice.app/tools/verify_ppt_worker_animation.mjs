/**
 * 验证 worker 脚本里「next 先走动画」这段逻辑（2026-10-18 紧急修复）。
 *
 * 病根回顾：`SlideShowView.Next()` 的官方语义是
 *   "Displays the slide immediately following the slide that's currently displayed"
 *   —— **跳过动画直接换页**。所以原先每次翻页都把当前页剩余动画跳过；
 *   末页更糟：配合 Rust 侧 `cur>=tot 即 exit` 的判定，直接退出放映。
 *
 * 修法：
 *   ① worker 的 `next` 分支：本页还有点没播（click < clickN）时走
 *      `GotoClick(click+1)`（官方语义 "Plays an animation associated with a
 *      specified mouse click and any animations that follow"），播完了才 `Next()`
 *   ② `Read-State` 多报两段 `GetClickIndex|GetClickCount`
 *   ③ Rust 末页判定加条件：`cur>=tot && click>=clickN && clickN>0` 才 exit
 *
 * 本探针做两件事：
 *   A. 从 ppt.rs 里抽出 PPT_WORKER_PS，**静态检查**三个修复点都在
 *   B. 用 PowerShell 的 AST 解析验证脚本**语法有效**（改坏了花括号/引号会立刻发现）
 *
 * 用法：node tools/verify_ppt_worker_animation.mjs
 */
import { execSync } from "node:child_process";
import fs from "node:fs";

const ROOT = process.cwd();
const PS = `${ROOT}/src-tauri/src/ppt.rs`;
const src = fs.readFileSync(PS, "utf8");

let pass = 0;
let fail = 0;
const t = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  ✅ ${name}`); }
  else { fail++; console.log(`  ❌ ${name} ${extra}`); }
};

// ── A. 静态检查三个修复点 ──
console.log("【A】静态检查修复点");

// 抽出 PPT_WORKER_PS 常量内容（r#"..."# 原始字符串）
const m = /const PPT_WORKER_PS: &str = r#"\n([\s\S]*?)\n"#;/.exec(src);
if (!m) {
  console.log("❌ 抽不出 PPT_WORKER_PS 常量");
  process.exit(1);
}
const worker = m[1];
console.log(`  (worker 脚本 ${worker.split("\n").length} 行)`);

t("Read-State 报 5 段（含动画进度）", /return "1\|\$c\|\$t\|\$click\|\$clickN"/.test(worker));
t("Read-State 读 GetClickIndex", /GetClickIndex/.test(worker));
t("Read-State 读 GetClickCount", /GetClickCount/.test(worker));
t("next 分支有点动画判断", /if\(\$cn -gt 0 -and \$ci -lt \$cn\)/.test(worker));
t("动画没播完走 GotoClick", /GotoClick\(\$ci\+1\)/.test(worker));
t("GotoClick 失败兜底 Next", /GotoClick\(\$ci\+1\) \}catch\{ try\{ \$w\.View\.Next\(\)/.test(worker));
t("不在放映也返回 5 段", /return '0\|0\|0\|0\|0'/.test(worker));

// Rust 侧末页判定
t("Rust 末页判定带动画条件",
  /tot > 0 && cur >= tot && last_click >= last_click_n && last_click_n > 0/.test(src));
t("parse_state 返回 5 元组", /fn parse_state\(s: &str\) -> \(bool, i32, i32, i32, i32\)/.test(src));
t("request 签名是 5 元组", /fn request\(&mut self, cmd: &str\) -> Option<\(bool, i32, i32, i32, i32\)>/.test(src));

// ── B. PowerShell 语法有效性 ──
console.log("\n【B】PowerShell 语法有效性（PSParser AST）");
try {
  const tmp = `${ROOT}/.ameng_worker_check.ps1`;
  // 🔴 **必须带 UTF-8 BOM**，与 Rust 侧 `worker_script_path()` 的写盘行为一致。
  //    无 BOM 时 Windows PowerShell 5.1 按系统 ANSI(GBK) 解码，中文/多字节注释
  //    会吃掉行尾 ⇒ 报一堆假语法错（我因此看到 8 个 "switch 语句缺少闭合大括号"，
  //    而同一份内容带 BOM 后是 PARSE_OK）。这与 ppt.rs 里那条硬约束是同一个坑。
  fs.writeFileSync(tmp, "\uFEFF" + worker, "utf8");
  // 语法检查独立成 .ps1（tools/ps_syntax_check.ps1），避免内联 -Command 的引号地狱。
  // 这一步堵的是历史上最贵的坑：worker 脚本花括号失衡 ⇒ parse error ⇒ 进程秒退
  // ⇒ COM 全死，而日志只有一句"启动失败"（见 ppt.rs 里 THUMB_EXPORT 的注释）。
  const out = execSync(
    `powershell -NoProfile -ExecutionPolicy Bypass -File "${ROOT}/tools/ps_syntax_check.ps1" -File "${tmp}"`,
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  );
  console.log("  " + out.trim().split("\n").map((l) => l.trim()).join("\n  "));
  t("脚本语法有效（PSParser 零错误）", /PARSE_OK/.test(out), out.trim());
  fs.unlinkSync(tmp);
} catch (e) {
  const msg = String(e.stdout || e.stderr || e.message || "");
  console.log("  " + msg.trim().split("\n").slice(0, 6).join("\n  "));
  t("脚本语法有效（PSParser 零错误）", false, "（PSParser 报错或不可用，见上方输出）");
  try { fs.unlinkSync(`${ROOT}/.ameng_worker_check.ps1`); } catch (_) {}
}

// ── C. 逻辑真值表（纯计算，不依赖 PowerShell）──
console.log("\n【C】末页退出判据真值表");
// 复刻 Rust 侧判据：tot>0 && cur>=tot && click>=clickN && clickN>0
const shouldExit = (tot, cur, click, clickN) =>
  tot > 0 && cur >= tot && click >= clickN && clickN > 0;
const cases = [
  // [tot, cur, click, clickN, 期望退出, 说明]
  [13, 5, 0, 0, false, "中间页无动画 ⇒ 不该退（正常翻页）"],
  [13, 13, 0, 0, false, "末页无动画信息 ⇒ 保守不主动退，交给 PowerPoint"],
  [13, 13, 3, 3, true, "末页动画播完 ⇒ 该退"],
  [13, 13, 1, 3, false, "🔴 末页还有点没播 ⇒ 绝不退（本 bug 的核心场景）"],
  [13, 13, 0, 3, false, "🔴 末页动画一步没播 ⇒ 绝不退"],
  [13, 12, 2, 2, false, "倒数第二页动画播完 ⇒ 不该退（还能翻页）"],
  [0, 0, 0, 0, false, "页数未知 ⇒ 不做判定"],
];
for (const [tot, cur, click, clickN, want, why] of cases) {
  const got = shouldExit(tot, cur, click, clickN);
  t(`${why}（tot=${tot} cur=${cur} click=${click}/${clickN}）`, got === want, `实际=${got}`);
}

console.log(`\n${"─".repeat(52)}`);
console.log(fail === 0 ? `✅ 全部 ${pass} 条通过` : `❌ ${fail} 条失败（共 ${pass + fail}）`);
process.exit(fail === 0 ? 0 : 1);