/**
 * 启动参数 --side / --snapshot 探针（12-11）。
 *
 * 外部程序命令行拉起 AmengBoard 时：
 *   --side     ⇒ dock「更多」右侧新增「退出程序」按钮（默认隐藏，side-mode 显示），点击 invoke quit_app
 *   --snapshot ⇒ ink 启动打开框选截图，选完插入黑板（退出黑板一并退出程序）
 *
 * 本机 CDP 运行时探针全废（WebView2 157 吞调试端口），所以这里做
 * 「纯逻辑 + 源码接线」验证：启动标志解析用纯函数镜像测，
 * 接线用正则钉住，防「模块写了但没接上」。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { spawnSync } from "node:child_process";

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const lib = readFileSync(path.join(APP, "src-tauri/src/lib.rs"), "utf8");
const dock = readFileSync(path.join(APP, "src/dock.js"), "utf8");
const dockHtml = readFileSync(path.join(APP, "dock.html"), "utf8");
const ink = readFileSync(path.join(APP, "src/ink.js"), "utf8");

let pass = 0, fail = 0;
function t(name, ok, extra = "") {
  if (ok) { pass++; console.log("  OK  ", name); }
  else { fail++; console.log("  FAIL", name, extra); }
}

// 纯函数镜像：Rust launch_flags() 的参数解析（与 lib.rs 逐字对应）
function parseFlags(args) {
  const f = { side: false, snapshot: false };
  for (const a of args) {
    if (a === "--side") f.side = true;
    else if (a === "--snapshot") f.snapshot = true;
  }
  return f;
}

console.log("== A. 参数解析（纯逻辑镜像）==");
t("A1 无参数 ⇒ 两个都 false",
  JSON.stringify(parseFlags([])) === '{"side":false,"snapshot":false}');
t("A2 --side ⇒ side=true, snapshot=false",
  JSON.stringify(parseFlags(["--side"])) === '{"side":true,"snapshot":false}');
t("A3 --snapshot ⇒ snapshot=true, side=false",
  JSON.stringify(parseFlags(["--snapshot"])) === '{"side":false,"snapshot":true}');
t("A4 两个都带 ⇒ 都 true（互不排斥）",
  JSON.stringify(parseFlags(["--side", "--snapshot"])) === '{"side":true,"snapshot":true}');
t("A5 未知参数忽略",
  JSON.stringify(parseFlags(["--bogus", "foo"])) === '{"side":false,"snapshot":false}');
t("A6 重复参数幂等",
  JSON.stringify(parseFlags(["--side", "--side"])) === '{"side":true,"snapshot":false}');

console.log("== B. Rust 侧接线 ==");
t("B1 LaunchFlags 结构体带 side/snapshot 两字段",
  /struct LaunchFlags \{[\s\S]{0,300}?side: bool,[\s\S]{0,200}?snapshot: bool,/.test(lib));
t("B2 OnceLock 解析 std::env::args",
  /LAUNCH_FLAGS: std::sync::OnceLock<LaunchFlags>/.test(lib)
  && /std::env::args\(\)\.skip\(1\)/.test(lib));
t("B3 参数名 --side / --snapshot 精确匹配",
  /"--side" => f\.side = true/.test(lib) && /"--snapshot" => f\.snapshot = true/.test(lib));
t("B4 get_launch_flags 命令已注册到 invoke_handler",
  /fn get_launch_flags\(\)/.test(lib) && /,\s*get_launch_flags\s*\]\)/.test(lib));
t("B5 run() 启动时尽早解析（日志落地）", /let _ = launch_flags\(\);/.test(lib));
t("B6 --side 与 ?side= 的区分注释在", /`--side`[\s\S]{0,120}?`\?side=left\/right`/.test(lib));

console.log("== C. dock.js --side 追加退出按钮（不改「更多」）==");
t("C1 主动查询 get_launch_flags（不靠 emit）", /invoke\("get_launch_flags"\)/.test(dock));
t("C2 side=true 时给 #stack 加 side-mode 并重新贴合窗口",
  /if \(!flags \|\| !flags\.side\) return;[\s\S]{0,120}?stack\.classList\.add\("side-mode"\)[\s\S]{0,80}?fitToContent\(0\)/.test(dock));
t("C3 独立退出按钮 #sideQuit 点击直接 quit_app",
  /const sideQuit = document\.getElementById\("sideQuit"\)/.test(dock)
  && /sideQuit\.addEventListener\("click"[\s\S]{0,120}?invoke\("quit_app"\)/.test(dock));
t("C4 「更多」不再被改造成退出（sideQuitMode 已移除，仍走 panel 开合）",
  !/sideQuitMode/.test(dock)
  && /if \(name === "more"\) \{[\s\S]{0,80}?panel = panel === "more" \? null : "more";/.test(dock));
t("C5 dock.html：#sideQuit 位于「更多」之后、默认隐藏、仅 side-mode 显示",
  dockHtml.indexOf('id="sideQuit"') > dockHtml.indexOf('data-tool="more"')
  && /#sideQuit\s*\{\s*display:\s*none;\s*\}/.test(dockHtml)
  && /#stack\.side-mode #sideQuit\s*\{\s*display:\s*flex;\s*\}/.test(dockHtml));
t("C6 退出走与托盘一致的 quit_app（app.exit(0)）",
  /fn quit_app[\s\S]{0,160}?app\.exit\(0\)/.test(lib));

console.log("== D. ink.js --snapshot 链路 ==");
t("D1 主动查询 get_launch_flags", /invoke\("get_launch_flags"\)/.test(ink));
t("D2 snapshot 延迟等窗口就绪（避 WDA 未生效坑）",
  /!flags\.snapshot[\s\S]{0,250}?350/.test(ink));
t("D3 启动截图走框选覆盖层 beginCapture(\"shot\")（不再整屏直拍）",
  /flags\.snapshot[\s\S]{0,600}?beginCapture\("shot"\)/.test(ink)
  && !/flags\.snapshot[\s\S]{0,900}?capture_screen/.test(ink));
t("D4 选区插入走既有 screenshot-insert 链路（insertShot → emit）",
  /async function insertShot\(\)[\s\S]{0,1000}?emit\("screenshot-insert", \{ dataUrl \}\)/.test(ink));
t("D5 监听器存在：screenshot-insert ⇒ enterBlackboard + addBbImage",
  /listen\("screenshot-insert"[\s\S]{0,200}?await enterBlackboard\(\);[\s\S]{0,80}?addBbImage\(dataUrl\)/.test(ink));
t("D6 打开框选失败有兜底 toast，不静默", /--snapshot 打开框选失败[\s\S]{0,80}?showToast/.test(ink));
t("D7 进黑板前点亮 canvas（启动 ink-visible=false 会让笔迹层透明）",
  /flags\.snapshot[\s\S]{0,600}?canvas\.style\.opacity = "1"/.test(ink));
t("D8 --snapshot 记为一次性模式，退出黑板后一并 quit_app",
  /let snapshotLaunch = false;/.test(ink)
  && /if \(!flags \|\| !flags\.snapshot\) return;[\s\S]{0,80}?snapshotLaunch = true;/.test(ink)
  && /async function exitBlackboard\(\)[\s\S]{0,3200}?if \(snapshotLaunch\)[\s\S]{0,160}?setTimeout\(\(\) => invoke\("quit_app"\)/.test(ink));

console.log("== E. 语法 ==");
for (const f of ["src/dock.js", "src/ink.js"]) {
  const r = spawnSync(process.execPath, ["--check", path.join(APP, f)], { encoding: "utf8" });
  t(`node --check ${f}`, r.status === 0, r.stderr || "");
}

console.log(`RESULT ${pass}/${pass + fail}`);
process.exitCode = fail ? 1 : 0;
