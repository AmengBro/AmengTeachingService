/**
 * ats-ipc.js —— AmengTeachingService 最小跨进程协作客户端（AI 侧）。
 *
 * 🔴 为什么需要它（2026-10-25 拆分）：
 *    拆分前 AI 面板是 board 里的一个窗口，与 ink / dock 之间靠**进程内 Tauri 事件**
 *    （`emit` / `listen`）通信，零成本。拆成独立 exe 后事件到不了，必须有一条真的通路。
 *
 * 🔴 为什么做得这么小（而不是一上来 WebSocket + 正式协议）：
 *    当前**只有一类真实需求** ——「AI 请求 board 帮忙截图」（因为区域框选 UI 与
 *    `capture_screen` 都在 board 的 ink 层，且要排除 dock 工具栏）。
 *    为 3 个消息类型搭服务器框架是过度设计。等 ppt 拆分时消息类型变多，再升级。
 *    **先用真需求把协议喂大，而不是预设计。**
 *
 * ## 传输：HTTP + SSE（不是 WebSocket）
 *
 *   | 方向 | 通道 |
 *   | -- | -- |
 *   | board → ai | `GET /events?token=…`（SSE 长连接，服务端推） |
 *   | ai → board | `POST /msg`（带 `x-ats-token` 头，body 是一行 JSON） |
 *
 *   WebView2 里**没有裸 TCP**，只能走 HTTP/WS；而 WS 需要服务端手写 SHA1 握手 +
 *   帧编解码（还不能引 `sha1` crate，因为离线构建）。SSE 只要极简 HTTP，
 *   `EventSource` + `fetch` 都是浏览器原生，**零依赖、零协议细节**。
 *
 * ## 端点
 *
 *   board 启动后把 `{port, token}` 写进 `<ATS_HOME>/runtime/board.json`，
 *   本模块经 `invoke("ats_read_board_endpoint")` 读它。
 *
 * ⚠️ 无重连风暴：断线只记日志并关掉 EventSource，不无限重连
 *   （board 没起来就是没起来；由用户在 board 里点 AI 按钮正常唤起即可）。
 */

// 🔴🔴 **`invoke` 必须显式 import** —— 2026-10-25 拆分的第 4 个坑（同类第 4 次）：
//     重写本文件（WebSocket → SSE）时把这行丢了，页面报
//     `invoke is not defined`，而 release 无控制台 ⇒ 只表现为"连不上 board"，
//     排查绕了好几轮。本项目已在同一处栽过 3 次（读 window 轮询变量、
//     页面里直接写 invoke、emit 取不到），**每次都是"看着像网络/权限问题，
//     实际是少一行 import"**。
import { invoke } from "@tauri-apps/api/core";

const RECONNECT_DELAY = 2000;

/**
 * 诊断日志：**release 构建没有控制台**，连接问题全靠它落盘才能看见。
 * （2026-10-25 加：SSE 连不上时日志一片空白，完全没法排查。）
 */
function dbg(msg) {
  try {
    invoke("js_log", { msg: `[ats-ipc] ${msg}` }).catch(() => {});
  } catch (_) {}
  console.log(`[ats-ipc] ${msg}`);
}

let es = null;          // EventSource（board → ai）
let endpoint = null;    // {port, token}
let connecting = false;
const handlers = new Map(); // type → Set<fn>

/** 读 board 写下的端点文件。拿不到就返回 null（board 没启动）。 */
async function readEndpoint() {
  try {
    const raw = await invoke("ats_read_board_endpoint");
    if (!raw) {
      dbg("invoke 返回空（端点文件不存在或字段不全）");
      return null;
    }
    const v = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!v || !v.port || !v.token) {
      dbg("端点内容缺 port/token: " + String(raw).slice(0, 120));
      return null;
    }
    return v;
  } catch (err) {
    // 🔴 必须把错误原因打出来：`catch(_) { return null }` 会把真因吞掉，
    //    排查时只看到"拿不到端点"而不知道是命令不存在、还是 Tauri 未就绪、还是别的。
    dbg("invoke 抛错：" + (err && err.message ? err.message : String(err)).slice(0, 200));
    return null;
  }
}

/** 建立连接（幂等：已连就直接返回 true）。 */
export async function ipcConnect() {
  if (es && es.readyState === EventSource.OPEN) return true;
  if (connecting) return false;
  connecting = true;
  try {
    endpoint = await readEndpoint();
    if (!endpoint) {
      // 🔴 必须落日志：release 无控制台，只 console.warn 等于什么都没记
      //    （2026-10-25 就因为这里只 warn，排查时日志一片空白）。
      dbg("拿不到 board 端点（board 未启动 / 端点文件缺失）");
      return false;
    }
    dbg(`读到端点 port=${endpoint.port}，开始连接 SSE`);
    const url = `http://127.0.0.1:${endpoint.port}/events?token=${encodeURIComponent(endpoint.token)}`;
    const src = new EventSource(url);
    src.onopen = () => dbg("已连上 board（SSE open）");
    src.onerror = () => dbg("与 board 的连接异常（EventSource 将自动重试）");
    src.onmessage = (e) => {
      let m;
      try {
        m = JSON.parse(e.data);
      } catch (_) {
        return;
      }
      if (m && m.t === "welcome") {
        dbg("收到 board 的 welcome");
        return;
      }
      const set = handlers.get(m && m.t);
      if (set) for (const fn of set) fn(m);
    };
    es = src;
    return true;
  } finally {
    connecting = false;
  }
}

/** 发一条消息给 board。未连接时会尝试先连。 */
export async function ipcSend(msg) {
  if (!es || es.readyState !== EventSource.OPEN) {
    const ok = await ipcConnect();
    if (!ok) throw new Error("未连接到 board");
  }
  dbg(`发送 ${msg.t} → board`);
  const r = await fetch(`http://127.0.0.1:${endpoint.port}/msg`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-ats-token": endpoint.token,
    },
    body: JSON.stringify(msg),
  });
  if (!r.ok) throw new Error(`board 返回 ${r.status}`);
}

/** 订阅某类回包。返回取消订阅函数。 */
export function onIpc(type, fn) {
  if (!handlers.has(type)) handlers.set(type, new Set());
  handlers.get(type).add(fn);
  return () => handlers.get(type).delete(fn);
}

/** 页面加载即试连（board 可能已经在跑）。 */
ipcConnect();
