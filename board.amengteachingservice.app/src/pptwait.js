import { listen, emit } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { invoke } from "@tauri-apps/api/core";

// 诊断：这个窗曾出现过"后端说已显示、前端却在窗口列表里找不到"的情况，
// 查了三轮都靠猜。这里把生命周期节点全记进日志，读一次日志就能判断
// 到底是"脚本没跑"、"事件没到"，还是"跑了但窗口被别的东西关了"。
const trace = (m) => invoke("js_log", { msg: `[pptWait] ${m}` }).catch(() => {});
trace("脚本已加载");

/**
 * 「正在连接演示软件…」等待小窗的脚本（屏幕左上角）。
 *
 * 【为什么要有这个窗】进 PPT 放映后，探测要走两步才出结果：
 *   ① M1 前台窗口探测（毫秒级）
 *   ② **PowerShell COM worker 冷启动（~1 秒，10-09 实测）**
 * 这一秒多里用户什么都看不到 —— 翻页器小窗还没建、页码还读不出来，
 * 现象就是「按了翻页没反应 / 页码一直 1/?」。这个窗把这段空白明说出来。
 *
 * 🔴 **不做百分比进度条**：这 1 秒里没有可分阶段的进度，画 0%→100% 是骗人。
 * 用「转圈 + 说明文字」表达"在忙、但不知道还剩多久"，这才是诚实的等待表达。
 *
 * 🔴 **不抢焦点**：Rust 侧给这个窗加了 WS_EX_NOACTIVATE，
 * 所以它出现/消失都不会把 PPT 的焦点抢走（抢了就会让正在放的幻灯片黑屏）。
 *
 * 【关闭的三种方式，缺一不可】
 *   1. 后端 emit `ppt-wait-done` —— 探测成功（翻页器已就位）
 *   2. 超时自关 —— COM 起不来时不能一直挂着，否则用户被一个"永远转圈"的
 *      小窗困住（而它又不该由用户手动关：它出现时用户正在看课件）
 *   3. 用户点「取消」—— 主动放弃
 */

const card = document.getElementById("card");
const titleEl = document.getElementById("title");
const subEl = document.getElementById("s");
const cancelBtn = document.getElementById("cancel");

/**
 * 🔴 **加载完主动问一次"我是不是该关了"**（2026-10-17 修 A2 真根因）。
 *
 * 现象：**第二次放映同一个 PPT 时必定提示"连接超时"，但翻页器页数完全正常**。
 * 这个矛盾曾让我三次归错因（换文件 COM 失效 / 管道耗尽 / 误判自己）。
 *
 * 真因：`ppt-wait-done` 是后端在翻页小窗就位后 `app.emit` 的**全局广播**，
 * 而这个窗口是**每次进放映都新建**的 —— 新建窗口的 WebView 要几十~几百毫秒
 * 才加载完 JS、才注册上 `listen("ppt-wait-done")`。于是：
 *   · **第一次**放映：worker 冷启动 ~1s，前端有充足时间注册监听 ⇒ 收到事件、正常关闭
 *   · **第二次**放映：worker 已热，事件**几十毫秒内就到**，而 JS 还没加载完
 *     ⇒ **事件被丢掉** ⇒ 前端等不到关闭信号 ⇒ 6 秒超时
 *   · 而 COM 线程和翻页小窗**完全不受影响** ⇒ "超时但页数正常"
 *
 * 这正是 MEMORY 里记的**首帧竞态**（同 `ppt-request-state` 那一类）：
 * "emit 早于 WebView 加载完脚本会被丢"。修法也一致 —— **给前端一个主动查询的兜底**。
 *
 * 为什么不用"后端延迟 emit"：那只是把窗口拉宽，治不了本（机器更慢时照样丢）；
 * 而主动查询是"加载完就问一次"，无论事件何时到都能自愈。
 */
listen("ppt-wait-done", () => {
  clearTimeout(timer);
  trace("收到 ppt-wait-done，关闭");
  closeWindow();
});

// 加载完立刻问一次：如果"翻页器已就位"（后端早就 emit 过、只是我们没收到），
// 后端会再补发一次 ppt-wait-done。
trace("脚本已加载，主动查询一次是否该关闭");
emit("ppt-request-wait-state").catch(() => {});


/** 兜底自关时限。取 6s：比 worker 冷启动(~1s)宽裕得多，
 *  留出的余量是给"机器更慢 / 首次装 COM 要注册"这些情况。
 *  超时后停转圈并改成失败文案，而不是继续骗人转下去。 */
const TIMEOUT_MS = 6000;

// 🔴 **调试模式（后端 emit `ppt-wait-debug`）下不要自动消失**：
//    真实路径是由 ppt.rs 在翻页小窗就位后 emit `ppt-wait-done` 关闭这个窗的，
//    而调试时那个事件根本不来 ⇒ 窗口会在超时后自己关掉，恰好在你最想看它时没了。
//    这个"帮助调试的功能"反而最没法调试，所以调试模式下只由「取消」关闭。
//
//    判据用**后端事件**而不是 URL 查询串：本项目从没在 `WebviewUrl::App` 上
//    写过 `?debug=1`（grep 无此先例），赌它被正确透传属于没验证的假设。
let debugMode = false;
listen("ppt-wait-debug", () => {
  applyDebugMode();
});

/**
 * 进入调试模式（不自关）。
 *
 * 🔴 **为什么必须"前端主动问"而不是只等后端 emit**：
 *   这个窗口是**先 emit、后加载完**的 —— emit 发生在 `win.show()` 那一刻，
 *   那时 WebView 还没加载本脚本、监听还没注册，事件直接丢了。
 *   （与项目里 `ppt-request-state` 那条首帧竞态是同一类问题，见 pptpager.js 头注。）
 *   所以这里除了 listen，还要在脚本加载后主动查一次，
 *   两条路谁先到都算数。
 */
async function applyDebugMode() {
  if (debugMode) return;
  debugMode = true;
  trace("进入调试模式");
  // 那个「失败 4 秒后自关」与「30 秒无条件自关」都是**事件之前**就排上的，
  // 这里用句柄撤掉它们。
  if (selfCloseTimer) {
    clearTimeout(selfCloseTimer);
    selfCloseTimer = 0;
  }
  if (errAutoTimer) {
    clearTimeout(errAutoTimer);
    errAutoTimer = 0;
  }
  card.classList.remove("err");
  card.classList.add("debug");
  cancelBtn.textContent = "调试模式 · 点此关闭";
}

/** 「失败 4 秒后自关」与「30 秒无条件自关」两个兜底句柄（调试模式要能撤销它们）。 */
let selfCloseTimer = 0;
let errAutoTimer = 0;
// 轮询兜底的句柄。声明放在这里（函数定义之前）是因为 closeWindow() 要清它 ——
// `let` 有 TDZ，声明在使用之后会直接 ReferenceError（踩过）。
let pollTimer = 0;

// 主动问后端："现在是调试模式吗？"（补上 emit 早于脚本加载那个缺口）
invoke("ppt_debug_mode")
  .then((d) => {
    trace(`后端答 debug=${d}`);
    if (d) applyDebugMode();
  })
  .catch((e) => trace("查询调试模式失败: " + e));

let closed = false;
function closeWindow() {
  if (closed) return;
  closed = true;
  trace("closeWindow() 被调用 debugMode=" + debugMode);
  clearTimeout(timer);
  // 轮询兜底也要停，否则关窗后每 500ms 还发一次 IPC（悬挂句柄）
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = 0;
  }
  // 三个兜底都要清，否则关了窗之后定时器仍会空转（虽不致命，但会留悬挂句柄）
  if (selfCloseTimer) clearTimeout(selfCloseTimer);
  if (errAutoTimer) clearTimeout(errAutoTimer);
  getCurrentWindow().close().catch(() => {});
}

function markTimeout() {
  if (closed) return;
  card.classList.add("err");
  titleEl.textContent = "连接演示软件超时";
  subEl.textContent = "翻页器可能不可用，仍可在演示软件里翻页";
  // 失败态不自动关：让用户看清"为什么没反应"再走。
  // 给一个明确的「关闭」出口。
  cancelBtn.textContent = "关闭";
}

const timer = setTimeout(() => {
  trace("6 秒超时触发");
  markTimeout();
  // 失败态只停转圈，不自动关；4 秒后再自动关。调试模式除外。
  // 调试模式除外 —— 那时用户就是冲着看它来的。
  if (!debugMode) {
    errAutoTimer = setTimeout(() => {
      if (card.classList.contains("err")) closeWindow();
    }, 4000);
  }
}, TIMEOUT_MS);

// 🔴 `ppt-wait-done` 的监听已挪到文件开头（加载完就注册 + 主动查询一次），
//    这里不再重复挂一份 —— 两个 listen 都触发会导致 closeWindow 被调两次
//    （有 closed 守卫不会炸，但属于没必要的重复）。

cancelBtn.addEventListener("click", () => {
  clearTimeout(timer);
  // 取消 = 我不想等了。关窗即可；翻页器仍会在探测成功后照常出现
  //（探测在后台线程里跑，取消只是不等提示，不是中止探测 —— 真要中止
  //  得走 PPT 自己那条路，用户想中止时按 Esc 就够了。）
  closeWindow();
});

// 兜底：如果这个窗因为任何原因没被后端关掉，**非调试模式**下 30 秒自我了断，
// 绝不留一个"永远转圈"的浮窗在用户的课件上。
// （调试模式不给这个兜底 —— 它本来就该一直留着给人看。）
if (!debugMode) {
  selfCloseTimer = setTimeout(() => closeWindow(), 30000);
}

// 🔴 **轮询兜底**（2026-10-18 修「重复进入同一 PPT 仍提示连接超时」）。
//
// 为什么"加载完问一次"不够：第二次进放映时后端**复用** pptWait 窗口
// （lib.rs 的 `if let Some(w) = app.get_webview_window("pptWait")`），
// 这条路径上 JS 不一定重新加载 ⇒ 那次一次性查询根本不发；
// 而 `ppt-wait-done` 又可能在监听注册前就发完 ⇒ 两边错开 ⇒ 等到 6s 超时。
// （用户实测：重复进入同个 PPT 必超时，但翻页器功能完全正常 ——
//   正是"事件错开"而非"真连不上"的指纹。）
//
// 轮询是把"问一次"变成"一直问到关闭为止"：无论事件何时到、窗口是否复用，
// 最多迟一个轮询周期（500ms）就能收到补发。成本可忽略（500ms 一次 IPC）。
//
// 🔴🔴 **`pollTimer` 的 `let` 声明必须在这段赋值之前**（踩过的 TDZ 坑）：
//   `let` 有暂时性死区，声明在赋值之后执行会直接 ReferenceError，
//   把**整段脚本**弄死（而且失败得很安静 —— 只有控制台一条红，真机看不到）。
//   所以声明统一放在文件顶部的句柄区，这里只赋值。
const POLL_MS = 500;
pollTimer = setInterval(() => {
  if (closed) {
    clearInterval(pollTimer);
    pollTimer = 0;
    return;
  }
  emit("ppt-request-wait-state").catch(() => {});
}, POLL_MS);
