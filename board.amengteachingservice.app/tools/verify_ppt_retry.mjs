/**
 * PPT 页面读取失败自动超时重试 + 翻页器 ?/? 占位（12-19）。
 *
 * 解决：切换新 PPT 后 10 秒内开始放映时，软件能启动但 COM 未就绪/卡死，
 * 页码一直读不出来（worker 一直回 0|0|0，或 request 阻塞在 read_line 永不返回）。
 *
 * 方案：
 *   A. PptWorker 的 stdout 改为读线程 + mpsc，请求带 3s recv_timeout；
 *      超时即杀掉旧 worker 返回 None（不再永久阻塞 COM 轮询线程）。
 *   B. 主循环在放映态下读不到页时开启 15s 自动重试窗口：
 *      每 2.5s 重拉 worker 重试，成功记录恢复耗时；15s 后才放弃并走键盘兜底。
 *   C. worker 脚本 Get-Show 失败时丢掉 $app，下条命令重新从 ROT 解析。
 *   D. 翻页器所有硬编码 1/9 改为 ?/?（HTML 初始值 + JS 未知态兜底）。
 *
 * 用法：node tools/verify_ppt_retry.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rs = fs.readFileSync(path.join(APP, "src-tauri/src/ppt.rs"), "utf8");
const html = fs.readFileSync(path.join(APP, "pptpager.html"), "utf8");
const js = fs.readFileSync(path.join(APP, "src/pptpager.js"), "utf8");

let pass = 0, fail = 0;
const t = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  OK   ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
};

console.log("== A. worker 请求超时（不再永久阻塞） ==");
t("A1 PptWorker 用 mpsc::Receiver 代替阻塞 stdout BufReader",
  /struct PptWorker \{[\s\S]{0,300}?rx: std::sync::mpsc::Receiver<String>,/.test(rs)
  && !/stdout: std::io::BufReader<std::process::ChildStdout>/.test(rs));
t("A2 spawn_worker 起读线程把 stdout 逐行送进通道",
  /let \(line_tx, line_rx\) = channel::<String>\(\);[\s\S]{0,420}?read_line\(&mut line\)[\s\S]{0,260}?line_tx\.send\(line\)/.test(rs)
  && /rx: line_rx,/.test(rs));
t("A3 单次请求超时 3 秒（WORKER_REPLY_TIMEOUT_MS = 3000）",
  /const WORKER_REPLY_TIMEOUT_MS: u64 = 3000;/.test(rs)
  && /fn request\(&mut self, cmd: &str\) -> Option<\(bool, i32, i32, i32, i32\)> \{[\s\S]{0,160}?request_with_timeout\(cmd, Duration::from_millis\(WORKER_REPLY_TIMEOUT_MS\)\)/.test(rs));
t("A4 请求用 recv_timeout；超时分支 terminate（kill+wait）并返回 None",
  /self\.rx\.recv_timeout\(timeout\)/.test(rs)
  && /RecvTimeoutError::Timeout[\s\S]{0,420}?self\.terminate\(\);[\s\S]{0,80}?None/.test(rs)
  && /fn terminate\(&mut self\)[\s\S]{0,160}?self\.child\.kill\(\);[\s\S]{0,80}?self\.child\.wait\(\);/.test(rs));
t("A5 写 stdin/flush 失败也 terminate 回收子进程",
  /写 worker stdin 失败[\s\S]{0,120}?self\.terminate\(\);/.test(rs)
  && /flush worker stdin 失败[\s\S]{0,120}?self\.terminate\(\);/.test(rs));

console.log("== B. 主循环自动超时重试 ==");
t("B1 重试窗口 15 秒、每 2.5 秒重拉一次 worker",
  /COM_READ_RETRY_TIMEOUT: Duration = Duration::from_secs\(15\)/.test(rs)
  && /COM_READ_RETRY_RESTART_EVERY: Duration = Duration::from_millis\(2500\)/.test(rs));
t("B2 判据：在放映（M1 非自身或兜底）且 !(com_active && total>0) 视为读取失败",
  /let expecting_show = \(m1\.active && !m1_is_self\) \|\| fb_was_active;/.test(rs)
  && /let page_read_ok = com_active && total > 0;/.test(rs));
t("B3 首次失败记录起始时刻并打「开始自动超时重试」日志",
  /com_retry_since\.is_none\(\)[\s\S]{0,360}?com_retry_since = Some\(now\);[\s\S]{0,500}?开始自动超时重试/.test(rs));
t("B4 到期前每 2.5s：kill_worker + 重置退避 + 计数 +1 + 日志",
  /com_retry_last_restart\.elapsed\(\) >= COM_READ_RETRY_RESTART_EVERY[\s\S]{0,220}?kill_worker\(&mut worker\);[\s\S]{0,220}?spawn_failures = 0;[\s\S]{0,120}?worker_gave_up = false;[\s\S]{0,160}?com_retry_restarts \+= 1;/.test(rs));
t("B5 恢复时结束重试并记「自动重试 N 次成功，耗时」",
  /else if page_read_ok \{[\s\S]{0,320}?com_retry_since\.take\(\)[\s\S]{0,280}?自动重试 \{\} 次成功，耗时/.test(rs));
t("B6 超过 15 秒才放弃（只打一次日志），不再强拉 worker",
  /elapsed >= COM_READ_RETRY_TIMEOUT[\s\S]{0,240}?if !com_retry_gave_up \{[\s\S]{0,120}?com_retry_gave_up = true;[\s\S]{0,300}?自动重试超时/.test(rs));
t("B7 不在放映时清空重试状态（下一场重新计时）",
  /if !expecting_show \{[\s\S]{0,200}?com_retry_since = None;[\s\S]{0,120}?com_retry_restarts = 0;/.test(rs));

console.log("== C. worker 脚本：Get-Show 失败丢弃缓存 $app ==");
const ps = (/const PPT_WORKER_PS: &str = r#"\n([\s\S]*?)\n"#;/.exec(rs) || ["", ""])[1];
t("C1 Get-Show 失败分支把 $app 置空，下条命令重新 Resolve-App",
  /\$w=\$null[\s\S]{0,120}?if\(\$app\)\{ \$w=Get-Show \$app \}[\s\S]{0,80}?if\(\$w\)\{[\s\S]{0,1800}?\} else \{[\s\S]{0,320}?\$app=\$null[\s\S]{0,120}?\[Console\]::Out\.WriteLine\('0\|0\|0'\)/.test(ps));
t("C2 worker 脚本写盘仍带 UTF-8 BOM（含中文注释时 PowerShell 5.1 按 UTF-8 读）",
  /let mut body = String::with_capacity\(PPT_WORKER_PS\.len\(\) \+ 3\);[\s\S]{0,160}?body\.push\('\\u\{FEFF\}'\);[\s\S]{0,80}?body\.push_str\(PPT_WORKER_PS\);/.test(rs));

console.log("== D. 翻页器占位页码统一为 ?/? ==");
t("D1 pptpager.html 初始页码按钮为 ?/?",
  /<button id="count"[^>]*>\?\/\?<\/button>/.test(html));
t("D2 pptpager.js 未知态兜底返回 ?/?",
  /: current > 0[\s\S]{0,60}?: "\?\/\?";/.test(js));
t("D3 放映器相关生产代码中不再残留硬编码 1/9",
  !/1\/9/.test(html) && !/1\/9/.test(js) && !/1\/9/.test(rs));

console.log(`RESULT ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
