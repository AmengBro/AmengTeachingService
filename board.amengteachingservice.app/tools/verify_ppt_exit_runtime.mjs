/**
 * 退出 PPT 放映「穿透自动恢复」的**运行时**探针（2026-12-02，ISSUE-003）。
 *
 * ⚠️ 前置条件（重要）：
 *   生产构建**不带** WebView2 远程调试端口，所以本脚本第一次跑会连不上 CDP。
 *   要跑它，需要临时给 `src-tauri/tauri.conf.json` 的 **ink + dock** 两个窗口加：
 *
 *     "additionalBrowserArgs": "--remote-debugging-port=9337 --remote-debugging-address=127.0.0.1 --disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection"
 *
 *   然后 `cargo build --release` 出一版**临时测试构建**，跑完本脚本后**必须**
 *   把配置删掉、重新 `cargo build --release` 出正式构建（否则正式包会带调试端口）。
 *   之所以要临时改：wry 总是自己设置 `AdditionalBrowserArguments`，
 *   `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` 环境变量会被覆盖；且默认
 *   WebView2 user data folder 与正在使用的实例共享，browser 进程只在创建时
 *   读一次启动参数，端口加不上去。本脚本用 `WEBVIEW2_USER_DATA_FOLDER`
 *   给测试实例一个独立 profile，避免影响用户实例。
 *
 * ⚠️ 这个脚本会**额外启动一个 AmengBoard 实例**（用 target/release 里的构建），
 *    通过 WebView2 远程调试（CDP）在它的 dock 页面里模拟放映边沿：
 *      ① 后端 `ppt_set_annotator(false)` —— 等价于「进放映，藏起 ink+dock」；
 *      ② 直接投递 `ppt-state {active:true}` 到 dock 的真实监听器；
 *      ③ 后端 `ppt_set_annotator(true)` —— 等价于「退出放映，把 ink+dock show 回来」；
 *      ④ 投递 `ppt-state {active:false}` —— 触发 applyPptState 的退出边沿。
 *    它**不**需要真的打开 PPT，也**不**会影响正在运行的另一个实例
 *    （只 kill 自己 spawn 的 PID；启动后立刻把本实例的窗口藏起来）。
 *
 * 为什么需要它：`show()` 抹掉穿透位这一步只有真跑起来才能验证；静态探针
 * （verify_ppt_exit_clickthrough.mjs）只能证明代码在位。本脚本用日志里
 * `ex_style` 的读回值做判据：
 *   · 后端补刀：`[穿透] 窗口重新显示后补回，enable=…`
 *   · 前端让路：`[穿透] enable=true → ex_style=0x…`（0x20 = TRANSPARENT，
 *     0x80000 = LAYERED；两位都在才算真穿透）
 *
 * 用法：
 *   node tools/verify_ppt_exit_runtime.mjs --yes
 *   （--yes 是防误触：不加只打印说明，不启动任何东西）
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import net from "node:net";

const ROOT = process.cwd();
const EXE = path.join(ROOT, "src-tauri", "target", "release", "amengboard.exe");
const LOG = path.join(ROOT, "src-tauri", "target", "release", ".amengboard", "logs", "amengboard.log");
const PORT = 9337; // 固定端口：先探测占用，冲突就退出（不抢别的调试端口）
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0, fail = 0;
const t = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  OK   ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
};

if (!process.argv.includes("--yes")) {
  console.log("本探针会额外启动一个 AmengBoard 实例（target/release），并短暂显示它的窗口。");
  console.log("确认可以后加 --yes 运行：node tools/verify_ppt_exit_runtime.mjs --yes");
  process.exit(0);
}
if (!fs.existsSync(EXE)) {
  console.error(`找不到 ${EXE}，先 cargo build --release`);
  process.exit(2);
}

function portBusy(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: "127.0.0.1", port }, () => {
      s.destroy();
      resolve(true);
    });
    s.on("error", () => resolve(false));
    s.setTimeout(800, () => { s.destroy(); resolve(false); });
  });
}

async function fetchJson(url, timeoutMs = 1000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: ctl.signal });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    };
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || JSON.stringify(res.exceptionDetails));
    }
    return res.result.value;
  }
}

/** 读本次启动后的日志。启动前已把旧内容清空（纯开发日志，用户实例的日志在安装目录）。 */
function readLog() {
  if (!fs.existsSync(LOG)) return "";
  return fs.readFileSync(LOG, "utf8");
}

function killTree(pid) {
  if (!pid) return;
  try {
    spawnSync("taskkill", ["/PID", String(pid), "/F", "/T"], { stdio: "ignore" });
  } catch {}
}

const main = async () => {
  if (await portBusy(PORT)) {
    console.error(`端口 ${PORT} 已被占用，换一个端口再试（改脚本里的 PORT）`);
    process.exit(2);
  }

  // 清空开发日志，只让本次实例的日志参与断言（用户正在用的安装版日志在
  // D:\Program Files\AmengBoard\.amengboard，不受影响）。
  fs.mkdirSync(path.dirname(LOG), { recursive: true });
  fs.writeFileSync(LOG, "");

  // 🔴 WebView2 的 user data folder 默认与用户正在跑的实例共享：同一个
  //    browser 进程已经存在时，`--remote-debugging-port` 不会生效（browser
  //    进程只在创建时读一次启动参数）。所以给测试实例一个独立的 profile。
  const webviewData = path.join(process.env.TEMP || process.env.TMP || ".", "amengboard-verify-webview");
  fs.rmSync(webviewData, { recursive: true, force: true });
  console.log(`启动测试实例：${EXE}`);
  const child = spawn(EXE, [], {
    cwd: path.dirname(EXE),
    env: {
      ...process.env,
      // 独立 profile：避免和用户正在跑的实例共用 WebView2 browser 进程
      WEBVIEW2_USER_DATA_FOLDER: webviewData,
    },
    stdio: "ignore",
  });
  child.unref();
  const pid = child.pid;
  console.log(`PID = ${pid}（只清理这个 PID，不影响正在使用的实例）`);

  let cdp = null;
  try {
    // ── 等 CDP 端点就绪（WebView2 启动 + 两个页面加载）──
    let target = null;
    const t0 = Date.now();
    while (Date.now() - t0 < 40000) {
      if (child.exitCode !== null) throw new Error(`实例提前退出，exitCode=${child.exitCode}`);
      try {
        const list = await fetchJson(`http://127.0.0.1:${PORT}/json/list`, 800);
        target = list.find((x) => x.type === "page" && /dock\.html/.test(x.url));
        if (target) break;
      } catch {}
      await sleep(300);
    }
    if (!target) {
      throw new Error(
        "等不到 dock 页面的 CDP target（40s）。生产构建不带 --remote-debugging-port，"
        + "请先按文件头的「前置条件」改 tauri.conf.json 并重新 cargo build --release 出临时测试构建。",
      );
    }
    console.log("已连上 dock 页面，开始模拟进出放映 …\n");

    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = (e) => reject(new Error(`WebSocket 连接失败: ${e.message || e.type}`));
      setTimeout(() => reject(new Error("WebSocket 连接超时")), 5000);
    });
    cdp = new CDP(ws);
    await cdp.send("Runtime.enable");

    // 先等页面真正导航完成并注入 Tauri（刚开始连上时 target 可能还是 about:blank）。
    let pageInfo = null;
    for (let i = 0; i < 100; i++) {
      try {
        pageInfo = await cdp.eval(`({
          href: location.href,
          title: document.title,
          ready: document.readyState,
          tauri: typeof window.__TAURI_INTERNALS__,
          internals: Object.getOwnPropertyNames(window).filter((k) => k.startsWith("__")).slice(0, 12),
          body: ((document.body && document.body.innerText) || "").trim().slice(0, 160)
        })`);
        if (pageInfo.tauri === "object" && /dock\.html/.test(pageInfo.href)) break;
      } catch {
        // 导航瞬间 execution context 会被销毁，重试即可
      }
      await sleep(200);
    }
    console.log("dock 页面：", JSON.stringify(pageInfo));
    if (!pageInfo || pageInfo.tauri !== "object" || !/dock\.html/.test(pageInfo.href)) {
      throw new Error("dock 页面没有完成加载 / 没有 Tauri 注入");
    }

    // ── 在 dock 页面里跑完整状态机 ──
    const result = await Promise.race([
      cdp.eval(`
      (async () => {
        const inv = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        // ⚠️ 这两个全局是 Object.defineProperty 定义的（默认不可枚举），
        //    必须用 getOwnPropertyNames，Object.keys 看不到。
        let names = Object.getOwnPropertyNames(window);
        let lisKey = names.find((k) => k.includes("listeners_object_id"));
        let fnKey = names.find((k) => k.includes("listeners_function_id"));
        // dock.js 是 module 脚本，listen 的注册是异步的；对象/监听器都可能晚到。
        // 注意：监听器 id 也是 defineProperty 写进去的（不可枚举），
        // 所以这里只能用 getOwnPropertyNames 取 id 列表。
        let ids = [];
        let list = null;
        for (let i = 0; i < 100; i++) {
          names = Object.getOwnPropertyNames(window);
          lisKey = lisKey || names.find((k) => k.includes("listeners_object_id"));
          fnKey = fnKey || names.find((k) => k.includes("listeners_function_id"));
          list = lisKey && window[lisKey] && window[lisKey]["ppt-state"];
          ids = list ? Object.getOwnPropertyNames(list) : [];
          if (ids.length && fnKey) break;
          await sleep(100);
        }
        if (!ids.length || !fnKey) throw new Error("dock 没有注册 ppt-state 监听器");
        const emitPpt = (payload) => window[fnKey]({ event: "ppt-state", payload }, ids);
        const stack = document.getElementById("stack");
        const has = (sel, cls) => {
          const el = document.querySelector(sel);
          return !!(el && el.classList.contains(cls));
        };
        const snap = () => ({
          hidden: stack.classList.contains("ppt-hide-toolbar"),
          orbThrough: document.getElementById("orb").classList.contains("through"),
          selectOn: has('[data-tool="select"]', "on"),
          penOn: has('[data-tool="pen"]', "on"),
        });
        const waitFor = async (pred, ms = 6000) => {
          const t = Date.now();
          while (Date.now() - t < ms) {
            if (pred()) return true;
            await sleep(80);
          }
          return false;
        };

        // 启动后先藏起本实例的 ink+dock，尽量不干扰用户正在用的那个实例。
        await inv("ppt_set_annotator", { enable: false });
        await sleep(1200);

        // ── 第 1 轮：默认「选择」态（期望态 = 穿透）──
        emitPpt({ active: true });
        const enterOk = await waitFor(() => snap().hidden);
        const enter = snap();
        // 退出边沿：先后端 show 回来，再投递 active=false
        await inv("ppt_set_annotator", { enable: true });
        emitPpt({ active: false });
        const exitOk = await waitFor(() => snap().orbThrough);
        await sleep(700);
        const exit1 = snap();

        // ── 第 2 轮：笔模式（期望态 = 非穿透）──
        await inv("ppt_set_annotator", { enable: false });
        await sleep(800);
        emitPpt({ active: true });
        await waitFor(() => snap().hidden);
        document.querySelector('[data-tool="pen"]').click();
        await sleep(900);
        const pen = snap();
        await inv("ppt_set_annotator", { enable: true });
        emitPpt({ active: false });
        await waitFor(() => snap().orbThrough);
        await sleep(700);
        const exit2 = snap();

        return {
          ids: ids.length,
          enterOk, enter, exitOk, exit1, pen, exit2,
        };
      })()
    `),
      new Promise((_, reject) => setTimeout(() => reject(new Error("dock 状态机执行超时（45s）")), 45000)),
    ]);

    console.log("状态机结果：", JSON.stringify(result));
    t("dock 注册了 ppt-state 监听器", result.ids > 0);
    t("进入放映：工具栏隐藏（ppt-hide-toolbar）", result.enterOk && result.enter.hidden);
    t("默认选择态退出：球回到穿透样式", result.exitOk && result.exit1.orbThrough);
    t("退出后工具收敛为「选择」", result.exit1.selectOn && !result.exit1.penOn);
    t("笔模式退出：球也回到穿透样式（强制让路）", result.exit2.orbThrough);
    t("笔模式退出后工具收敛为「选择」", result.exit2.selectOn && !result.exit2.penOn);

    await sleep(600);
    const lines = readLog().split(/\r?\n/).filter(Boolean);
    const hasLine = (re) => lines.some((l) => re.test(l));
    const lastIndexOf = (re) => {
      for (let i = lines.length - 1; i >= 0; i--) if (re.test(lines[i])) return i;
      return -1;
    };
    const lastStyleOf = (re) => {
      const i = lastIndexOf(re);
      const m = i >= 0 && lines[i].match(/ex_style=0x([0-9A-Fa-f]{8})/);
      return m ? parseInt(m[1], 16) : null;
    };

    console.log("\n本次实例日志（节选）：");
    for (const l of lines.filter((x) => /穿透|批注器|工具 →/.test(x)).slice(-16)) {
      console.log("  " + l.replace(/^\[[^\]]*\]\[[^\]]*\]/, ""));
    }
    console.log("");

    t("日志：进放映边沿 set(false)", hasLine(/本次放映使用内置批注器 = false/));
    t("日志：退出放映边沿 set(true)", hasLine(/本次放映使用内置批注器 = true/));
    t("日志：后端在 show 之后补了一刀",
      hasLine(/\[穿透\] 窗口重新显示后补回，enable=/));
    const exitAnnotIdx = lastIndexOf(/本次放映使用内置批注器 = true/);
    const throughIdx = lastIndexOf(/\[穿透\] enable=true → ex_style=/);
    const finalStyle = lastStyleOf(/\[穿透\] enable=true → ex_style=/);
    t("日志：退出后前端**再次**下发 enable=true（不是启动那条）",
      throughIdx > exitAnnotIdx && exitAnnotIdx >= 0,
      `through@${throughIdx} annot@${exitAnnotIdx}`);
    t("最终 ex_style 同时含 WS_EX_TRANSPARENT(0x20) 与 WS_EX_LAYERED(0x80000)",
      finalStyle !== null && (finalStyle & 0x20) !== 0 && (finalStyle & 0x80000) !== 0,
      finalStyle === null ? "" : `0x${finalStyle.toString(16).toUpperCase()}`);
    t("日志：ink 工具被广播为 select",
      hasLine(/\[ink\] 工具 → select/));
  } finally {
    try { cdp?.ws?.close(); } catch {}
    console.log(`\n清理测试实例 PID=${pid} …`);
    killTree(pid);
    await sleep(800);
    const still = spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8" });
    console.log(String(still.stdout || "").trim().includes(String(pid))
      ? "⚠️ 测试实例可能未退出，请检查"
      : "测试实例已退出");
    // 清理本次专用的 WebView2 profile（不影响用户实例；失败也不影响结果）
    try { fs.rmSync(webviewData, { recursive: true, force: true }); } catch {}
  }

  console.log("\n────────────────────────────────────────────────────");
  console.log(`RESULT: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
};

main().catch((err) => {
  console.error("探针失败：", err);
  process.exit(1);
});
