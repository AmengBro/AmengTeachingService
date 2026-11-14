/**
 * 验证「AI 模块拆分」的端到端效果（2026-10-25）。
 *
 * 拆了什么：
 *   · `ai.amengteachingservice.app` 成为独立程序（amengai.exe）
 *   · AI 前端从 board 搬走；board 的 `open_ai_window` 改为「拉起外部 exe」
 *   · 最小 IPC（board 起 127.0.0.1 HTTP+SSE，端点写 runtime/board.json）
 *   · AI 窗口改成普通系统标题栏 ⇒ 不需要 win32
 *
 * 判据（全部可自动验）：
 *   A. board 启动后写出 runtime/board.json（含 port/token）
 *   B. 点 dock 的 AI 按钮 → **amengai.exe 进程真的起来了**
 *   C. AI 起来后连上 board（日志出现「SSE 客户端接入」）
 *   D. AI 发 capture → board 日志出现「收到 capture 请求 → 转给 ink」
 *   E. board 原有探针不回归（标题栏守卫 / 翻页器贴底 / AI 拖动相关不再适用）
 *   F. board 里已无 ai 窗口相关代码（静态检查）
 *
 * 用法：node tools/verify_ai_split.mjs
 */
import { spawn, execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const WS = "I:/Data-数据区/应用/自制/AmengTeachingService";
const BOARD_EXE = `${WS}/board.amengteachingservice.app/src-tauri/target/release/amengboard.exe`;
const AI_EXE = `${WS}/ai.amengteachingservice.app/src-tauri/target/release/amengai.exe`;
const LOG = `${WS}/board.amengteachingservice.app/src-tauri/target/release/.amengboard/logs/amengboard.log`;
const ENDPOINT = `${WS}/runtime/board.json`;   // ats_home() 上溯到工作空间根
const PORT = 9300;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ⚠️ Node 的 execSync 走 cmd.exe，**不认 `MSYS_NO_PATHCONV=1` 这个 bash 前缀**
//    （会报"不是内部或外部命令"）。加 `shell: "cmd.exe"` 让 taskkill 正常跑。
function killAll() {
  for (const p of ["amengboard", "amengai", "msedgewebview2"]) {
    try { execSync(`taskkill /F /IM ${p}.exe`, { stdio: "ignore", shell: "cmd.exe" }); } catch (_) {}
  }
}

let logStart = 0;
try { logStart = fs.statSync(LOG).size; } catch (_) {}
function readFresh() {
  try { return fs.readFileSync(LOG).slice(logStart).toString("utf8"); } catch (_) { return ""; }
}
function aiProcAlive() {
  try {
    const out = execSync('tasklist /FI "IMAGENAME eq amengai.exe" /NH', { encoding: "utf8", shell: "cmd.exe" });
    return /amengai\.exe/i.test(out);
  } catch (_) { return false; }
}

function mk(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 0;
  const pend = new Map();
  const ready = new Promise((r) => ws.addEventListener("open", r));
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m.result); pend.delete(m.id); }
  });
  return {
    ready,
    send: (method, params = {}) => new Promise((res) => {
      const i = ++id; pend.set(i, res);
      ws.send(JSON.stringify({ id: i, method, params }));
    }),
    close: () => ws.close(),
  };
}
async function findPage(re, ms = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const l = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      const t = l.find((x) => x.type === "page" && re.test(x.url || ""));
      if (t) return t;
    } catch (_) {}
    await sleep(400);
  }
  return null;
}

let pass = 0, fail = 0;
const t = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  OK   ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
};

killAll();
await sleep(1000);

// 🔴 清掉 AI 的**单实例端点文件**（2026-11-01 新增单实例机制后必需）：
//   `runtime/ai.json` 记录着"唯一 AI 实例"的端口/token。
//   探针 killAll 之后它会残留 —— 而 AI 启动时会读它：
//     · 端口还在监听 ⇒ 误判"已有实例" ⇒ AI 直接退出 ⇒ 探针误报"进程没起来"；
//     · 端口已死 ⇒ 正确地当残留覆盖 ⇒ 没问题。
//   所以**每次跑探针前都删掉**，保证从干净状态开始。
try { fs.rmSync(`${WS}/runtime/ai.json`, { force: true }); } catch (_) {}

// 前置：两个 exe 都必须已构建
t("board.exe 存在", fs.existsSync(BOARD_EXE));
t("amengai.exe 存在（AI 已是独立程序）", fs.existsSync(AI_EXE));
if (!fs.existsSync(AI_EXE)) {
  console.log("\n🔴 amengai.exe 不存在，先在 ai.amengteachingservice.app 里 cargo build");
  process.exit(1);
}

const app = spawn(BOARD_EXE, [], {
  env: {
    ...process.env,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT} --disable-gpu --no-sandbox`,
  },
  stdio: "ignore",
});

try {
  const dock = await findPage(/dock\.html/, 20000);
  await sleep(5000); // 等 setup 跑完 + 看门狗几轮
  const fresh = readFresh();

  // ── A. 端点文件 ──
  console.log("【A】IPC 端点文件");
  let ep = null;
  try { ep = JSON.parse(fs.readFileSync(ENDPOINT, "utf8")); } catch (_) {}
  t("runtime/board.json 已生成", !!ep, ep ? "" : "（没有这个文件）");
  if (ep) {
    console.log(`  port=${ep.port} token=${String(ep.token).slice(0, 8)}… pid=${ep.pid}`);
    t("含 port 与 token", !!ep.port && !!ep.token);
    t("日志出现「ATS IPC 服务已启动」", /ATS IPC\] 服务已启动/.test(fresh));
  }

  // ── B. 点 AI 按钮 → amengai.exe 起来 ──
  console.log("\n【B】点 AI 按钮唤起外部 exe");
  t("点击前 amengai 未运行", !aiProcAlive(), "（已有实例，先杀再跑）");
  if (dock) {
    const c = mk(dock.webSocketDebuggerUrl);
    await c.ready;
    // 等 dock 页面加载完（__TAURI_INTERNALS__ 注入）
    let ok = "NO_INTERNALS";
    for (let i = 0; i < 20; i++) {
      const r = await c.send("Runtime.evaluate", {
        expression: `(async () => {
          const t = window.__TAURI_INTERNALS__;
          if (!t) return "NO_INTERNALS";
          try { await t.invoke("open_ai_window", {}); return "ok"; }
          catch (e) { return "err:" + e; }
        })()`,
        returnByValue: true, awaitPromise: true,
      });
      ok = r.result.value;
      if (ok === "ok") break;
      await sleep(500);
    }
    console.log(`  invoke("open_ai_window") → ${ok}`);
    t("open_ai_window 调用成功", ok === "ok", ok);

    // 等 AI 进程起来 + 连上
    let alive = false;
    for (let i = 0; i < 30; i++) {
      await sleep(500);
      if (aiProcAlive()) { alive = true; break; }
    }
    t("🔴 amengai.exe 进程真的起来了", alive, alive ? "" : "（30 秒内没出现）");

    // ── C. AI 连上 board ──
    console.log("\n【C】AI 连上 board（SSE）");
    // 🔴 **要等 SSE 真的接上，不能只看"进程起来了"**（2026-11-01 修）：
    //   AI 进程出现 ≠ 前端已跑起来。SSE 连接发生在**前端模块**里
    //   （src/ats-ipc.js 的 EventSource），要等 WebView2 加载完 dist 才发生，
    //   实测比进程出现晚 1~2 秒。原来在这里立刻读日志 ⇒ 稳定误报失败。
    //   正确做法：**轮询等「SSE 客户端接入」出现**（最多 20 秒）。
    let joined = 0;
    for (let i = 0; i < 40; i++) {
      await sleep(500);
      joined = [...readFresh().matchAll(/SSE 客户端接入/g)].length;
      if (joined >= 1) break;
    }
    t("board 日志出现「SSE 客户端接入」", joined >= 1, `实际=${joined} 次`);

    // ── D. 截图往返（AI → board → ink）──
    console.log("\n【D】截图往返（AI -> board -> ink）");
    // AI 是独立进程且**不继承调试端口**（产品已 env_remove），CDP 列表里看不到它的页面。
    // 所以这里从 board 侧直接模拟"AI 发来一条 capture 消息"：
    // 用 Node 的 http 客户端按同样的协议 POST 一次，看 board 是否转给 ink。
    if (ep) {
      const http = await import("node:http");
      const body = JSON.stringify({ t: "capture" });
      const res = await new Promise((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port: ep.port,
            path: "/msg",
            method: "POST",
            headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), "x-ats-token": ep.token },
          },
          (r) => { let d = ""; r.on("data", (c) => (d += c)); r.on("end", () => resolve({ code: r.statusCode, body: d })); },
        );
        req.on("error", reject);
        req.end(body);
      });
      console.log(`  POST /msg → ${res.code} ${res.body}`);
      t("board 接受 capture 消息（HTTP 200）", res.code === 200, `code=${res.code}`);
      await sleep(1200);
      const fresh3 = readFresh();
      t("board 日志出现「收到 capture 请求 → 转给 ink」",
        /收到 capture 请求/.test(fresh3), fresh3.includes("capture") ? "" : "（日志无 capture 相关）");
      // 鉴权：不带 token 应被拒
      const bad = await new Promise((resolve) => {
        const req = http.request(
          { host: "127.0.0.1", port: ep.port, path: "/msg", method: "POST", headers: { "content-length": 2 } },
          (r) => resolve(r.statusCode),
        );
        req.on("error", () => resolve(0));
        req.end("{}");
      });
      t("无 token 被拒（401）", bad === 401, `code=${bad}`);
    } else {
      t("端点可用（才能测 D）", false, "（board.json 没生成）");
    }

    // ── D2. AI 自己启动成功（看它自己的文件日志）──
    console.log("\n【D2】AI 自身启动（文件日志）");
    const aiLog = `${WS}/ai.amengteachingservice.app/src-tauri/target/release/.amengai/logs/amengai.log`;
    let aiText = "";
    try { aiText = fs.readFileSync(aiLog, "utf8"); } catch (_) {}
    t("AI 文件日志存在（release 无控制台，必须落盘）", !!aiText, "（没有日志文件）");
    t("AI 日志有「配置就绪」", /配置就绪/.test(aiText));
    t("AI 日志无 WebView2 建窗失败", !/failed to create webview/.test(aiText),
      /failed to create webview/.test(aiText) ? "（建窗失败：端口冲突/完整性级别？）" : "");

    c.close();
  } else {
    t("dock 页面可达", false, "（没找到）");
  }

  // ── E. board 侧已无 ai 窗口代码（静态）──
  console.log("\n【E】board 侧清理（静态检查）");
  const lib = fs.readFileSync(`${WS}/board.amengteachingservice.app/src-tauri/src/lib.rs`, "utf8");
  const cap = fs.readFileSync(`${WS}/board.amengteachingservice.app/src-tauri/capabilities/default.json`, "utf8");
  t("board 已无 build_ai_window / show_ai_window", !/fn build_ai_window|fn show_ai_window/.test(lib));
  // ⚠️ 别用 `Command::new(&exe).spawn()` 这种连续匹配：中间插了
  //    `.env_remove("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS")`（修端口冲突），
  //    正则就对不上了。查两个关键片段各自存在即可。
  t("open_ai_window 改为唤起外部 exe",
    /Command::new\(&exe\)/.test(lib) && /\.spawn\(\)/.test(lib) && /env_remove\("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"\)/.test(lib));
  t("PURE_OVERLAYS / LAYERS 已不含 ai", !/"ai"/.test(lib.slice(lib.indexOf("PURE_OVERLAYS"), lib.indexOf("PURE_OVERLAYS") + 400)));
  t("capabilities 已不含 ai 窗口", !/"ai"/.test(cap));
  t("board 的 ai.html / src/ai.js 已删除",
    !fs.existsSync(`${WS}/board.amengteachingservice.app/ai.html`) &&
    !fs.existsSync(`${WS}/board.amengteachingservice.app/src/ai.js`));

  // ── F. AI 侧是跨平台形态（静态）──
  console.log("\n【F】AI 侧跨平台形态（静态检查）");
  const aiConf = JSON.parse(fs.readFileSync(`${WS}/ai.amengteachingservice.app/src-tauri/tauri.conf.json`, "utf8"));
  t("AI 窗口用系统标题栏（decorations=true）", aiConf.app.windows[0].decorations === true);
  t("AI 窗口不透明（transparent=false）", aiConf.app.windows[0].transparent === false);
  const aiLib = fs.readFileSync(`${WS}/ai.amengteachingservice.app/src-tauri/src/lib.rs`, "utf8");
  // ⚠️ 只查**代码**（mod 声明 / use），别整篇文本搜 "win32"——
  //    lib.rs 的注释里为了说明"为什么不需要 win32"必然提到这个词，会误报。
  t("AI 侧不引用 win32", !/^\s*(pub )?mod win32;|use .*win32/m.test(aiLib));
  const aiAiRs = fs.readFileSync(`${WS}/ai.amengteachingservice.app/src-tauri/src/ai.rs`, "utf8");
  t("ai.rs 不含 windows crate 直接调用", !/windows::Win32/.test(aiAiRs));
  t("speech 用 cfg(windows) 隔离", /#\[cfg\(windows\)\]\npub mod speech/.test(aiLib) || /#\[cfg\(windows\)\]\s*\npub mod speech/.test(aiLib));

  // ── G. 自绘关闭按钮已删 + 单实例（2026-11-01）──
  console.log("\n【G】关闭按钮与单实例");
  const aiHtml = fs.readFileSync(`${WS}/ai.amengteachingservice.app/index.html`, "utf8");
  const aiJs = fs.readFileSync(`${WS}/ai.amengteachingservice.app/src/ai.js`, "utf8");
  t("AI 界面无自绘关闭按钮（index.html）", !/id="btnClose"/.test(aiHtml));
  t("AI 脚本无 btnClose 引用", !/btnClose/.test(aiJs));
  t("AI 有单实例模块 single.rs", fs.existsSync(`${WS}/ai.amengteachingservice.app/src-tauri/src/single.rs`));
  t("AI 侧注册了单实例模块", /pub mod single;/.test(aiLib));
  t("X 关闭时停录音（CloseRequested → speech_stop）",
    /CloseRequested/.test(aiLib) && /speech::speech_stop/.test(aiLib));

  // 单实例的**动态**验证：再起一个 AI，它应当自己退出
  const second = spawn(AI_EXE, [], {
    env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "" },
    stdio: "ignore",
  });
  let secondExited = false;
  for (let i = 0; i < 30; i++) {
    await sleep(500);
    if (second.exitCode !== null) { secondExited = true; break; }
  }
  try { second.kill(); } catch (_) {}
  t("第二个 AI 实例自己退出（单实例生效）", secondExited, secondExited ? "" : "（30 秒还在跑）");
  // 第一个实例应当还活着（说明是"通知已有实例"而不是"两个都退")
  t("已有 AI 实例仍在运行", aiProcAlive());
  const aiLog = `${WS}/ai.amengteachingservice.app/src-tauri/target/release/.amengai/logs/amengai.log`;
  let aiText2 = "";
  try { aiText2 = fs.readFileSync(aiLog, "utf8"); } catch (_) {}
  t("AI 日志出现「已有实例在跑」", /已有实例在跑/.test(aiText2));
  t("AI 日志出现「收到 activate」", /收到 activate/.test(aiText2));

  console.log(`\n${"─".repeat(52)}`);
  console.log(fail === 0 ? `OK   全部 ${pass} 条通过` : `FAIL ${fail} 条失败（共 ${pass + fail}）`);
  console.log(
    "\n真机验收要点：\n" +
    "  ① 点 dock 的 AI 按钮 → AmengAI 窗口以**普通标题栏**出现，能拖动/缩放\n" +
    "  ② AI 面板里点「截图」→ 批注层出框选 → 选完图片回到 AI 面板\n" +
    "  ③ 关掉 AI 窗口再点按钮，应重新出现（独立进程）\n" +
    "  ④ board 原有功能（批注/工具栏/翻页器）不受影响"
  );
  process.exit(fail === 0 ? 0 : 1);
} catch (e) {
  console.log("ERR", e.message);
  process.exit(1);
} finally {
  killAll();
  try { app.kill(); } catch (_) {}
}