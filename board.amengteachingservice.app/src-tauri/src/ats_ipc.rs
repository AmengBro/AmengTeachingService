//! ats_ipc.rs —— board 侧的最小跨进程协作服务端（2026-10-25 拆分新增）。
//!
//! ## 为什么需要它
//!
//! AI 面板拆成独立程序（`ai.amengteachingservice.app`）后，它与 board 之间
//! **再也不能用进程内 Tauri 事件**（`emit`/`listen` 到不了另一个进程）。
//! 目前只有一类真实需求：**AI 请求 board 帮忙截图** —— 区域框选 UI 与
//! `capture_screen` 都在 board 的 ink 层，且要排除 dock 工具栏。
//!
//! ## 为什么是 HTTP + SSE 而不是 WebSocket / 裸 TCP
//!
//! | 方案 | 结论 |
//! | -- | -- |
//! 裸 TCP + 自定义协议 | ❌ 前端（WebView2）没有裸 TCP，连不上 |
//! WebSocket | ⚠️ 要手写 SHA1 握手 + 帧编解码，且不能引 `sha1` crate（离线构建） |
//! **HTTP + SSE** | ✅ **选中**：极简 HTTP（请求行 + 头 + body）+ 长连接推送，零新依赖 |
//!
//! SSE 是服务端→客户端单向，客户端→服务端用一个 `POST /msg` 补上，两条通路够了。
//!
//! ## 桥接方式（关键设计）
//!
//! **ink.js 一行都不用改**：Rust 在中间做「进程内事件 ↔ socket」的转换 ——
//!   收到 `{"t":"capture"}`  → `app.emit("ai-capture-request")` → ink 照旧进框选
//!   ink `emit("ai-capture-result", …)` → 监听它 → 广播给所有 SSE 连接
//! 这样框选逻辑、取消逻辑、`cropCapture` 全部原样复用，不碰已验证过的代码。
//!
//! ## 端点文件
//!
//! `<ATS_HOME>/runtime/board.json`：
//! ```json
//! { "port": 51234, "token": "…", "pid": 1234, "startedAt": 1690000000 }
//! ```
//! token 用于鉴权：同机其它进程即使猜到端口，没有 token 也连不上。

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::Sender;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
// `app.emit(...)` 来自 Emitter trait，`app.listen(...)` 来自 **Listener** trait
// （两个是不同 trait，都要 use，否则各报一次 "no method named …"）。
use tauri::{Emitter, Listener};

/// 同一时刻只允许一个 board 实例起服务（重复起会端口冲突 + 端点文件打架）。
static STARTED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();

/// 已连接的 SSE 客户端（每个一条出站通道）。
type Clients = Mutex<Vec<Sender<String>>>;

/// 生成随机 token（32 位十六进制）。用时间 + 计数 + 地址熵拼一下，
/// 不引 `rand` —— 目的是防同机其它进程误连，不需要密码学强度。
fn gen_token() -> String {
    static N: AtomicU64 = AtomicU64::new(0);
    let a = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let b = N.fetch_add(1, Ordering::SeqCst);
    let c = &STACK_SENTINEL as *const u8 as u64;
    format!("{:016x}{:08x}{:08x}", a, b, (c >> 8) as u32)
}
static STACK_SENTINEL: u8 = 0;

/// 推断 `ATS_HOME`。
///
/// 🔴 **必须与 ai 侧的 `ats_ipc.rs` 用同一套逻辑**（2026-10-25 踩坑）：
///    最初两边都写成"ATS_HOME 未设就退回 exe 同级"，结果开发期 board 的 exe 在
///    `board.amengteachingservice.app/src-tauri/target/release/`、AI 的在
///    `ai.amengteachingservice.app/src-tauri/target/release/` —— **各退各的，
///    board 写的端点文件 AI 永远找不到**，而且日志里一声不响（只是没有 SSE 接入）。
///
///    现在：优先环境变量；未设则从 exe 路径**上溯到"工作空间根"**
///    （同级含 `board.amengteachingservice.app` 与 `ai.amengteachingservice.app`
///    的那一级）—— 开发期自动命中；上溯不到才退回 exe 同级（安装后两者相邻，也对）。
///
/// 🔴 返回值一律经 `crate::real_path`：解开 junction / symlink 并去掉 `\\?\`。
///    端点文件 `runtime/board.json` 会被其他进程（含 Node.js 系）按这个路径读取，
///    不能把链接路径或 verbatim 路径塞给它们。
fn ats_home() -> std::path::PathBuf {
    if let Ok(v) = std::env::var("ATS_HOME") {
        let trimmed = v.trim();
        if !trimmed.is_empty() {
            return crate::real_path(std::path::Path::new(trimmed));
        }
    }
    let exe_dir = crate::real_path(
        &std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|d| d.to_path_buf()))
            .unwrap_or_else(|| std::path::PathBuf::from(".")),
    );

    // 从 exe 目录逐级上溯，找到同时含两个子项目目录的那一级
    let mut cur = exe_dir.as_path();
    for _ in 0..8 {
        if cur.join("board.amengteachingservice.app").is_dir()
            && cur.join("ai.amengteachingservice.app").is_dir()
        {
            return cur.to_path_buf();
        }
        cur = match cur.parent() {
            Some(p) => p,
            None => break,
        };
    }
    // 兜底：exe 同级（安装后 board.exe 与 amengai.exe 相邻，端点文件能对上）
    exe_dir
}

/// 起服务 + 桥接事件。**幂等**（重复调用直接返回）。
pub fn start(app: tauri::AppHandle) {
    if *STARTED.get_or_init(|| false) {
        return;
    }
    let _ = STARTED.set(true);

    let listener = match TcpListener::bind("127.0.0.1:0") {
        Ok(l) => l,
        Err(e) => {
            log::error!("[ATS IPC] 绑定 127.0.0.1 失败：{e}");
            return;
        }
    };
    let port = match listener.local_addr() {
        Ok(a) => a.port(),
        Err(_) => {
            log::error!("[ATS IPC] 取不到本地端口");
            return;
        }
    };
    let token = gen_token();

    // 端点文件：AI 起来后读它连上来
    let dir = ats_home().join("runtime");
    let _ = std::fs::create_dir_all(&dir);
    let ep = dir.join("board.json");
    let payload = serde_json::json!({
        "port": port,
        "token": token,
        "pid": std::process::id(),
        "startedAt": SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0),
    });
    if let Err(e) = std::fs::write(&ep, payload.to_string()) {
        log::error!("[ATS IPC] 写端点文件失败 {}：{e}", ep.display());
    } else {
        log::info!("[ATS IPC] 服务已启动 127.0.0.1:{port}，端点 → {}", ep.display());
    }

    let clients: &'static Clients = Box::leak(Box::new(Mutex::new(Vec::new())));

    // ── 桥接 ①：ink 的截图结果 → 广播给所有 SSE 客户端 ──
    //    ink.js 完全不用改：它照旧 emit("ai-capture-result")，这里监听并转发。
    {
        let clients = clients;
        app.listen("ai-capture-result", move |ev| {
            let line = format!(
                "data: {}\n\n",
                serde_json::json!({ "t": "capture-result", "payload": ev.payload() }).to_string()
            );
            let mut dead = Vec::new();
            if let Ok(gs) = clients.lock() {
                for (i, tx) in gs.iter().enumerate() {
                    if tx.send(line.clone()).is_err() {
                        dead.push(i);
                    }
                }
            }
            if !dead.is_empty() {
                if let Ok(mut gs) = clients.lock() {
                    for i in dead.into_iter().rev() {
                        gs.remove(i);
                    }
                }
            }
        });
    }

    // ── 接受连接 ──
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            match stream {
                Ok(s) => {
                    let app = app.clone();
                    let token = token.clone();
                    let clients = clients;
                    std::thread::spawn(move || handle(s, &app, &token, clients));
                }
                Err(e) => log::warn!("[ATS IPC] accept 失败：{e}"),
            }
        }
    });
}

/// 处理一条连接：按请求路径分派（SSE 长连接 / POST 消息）。
fn handle(stream: TcpStream, app: &tauri::AppHandle, token: &str, clients: &'static Clients) {
    let _ = stream.set_nodelay(true);
    let mut stream = stream;
    // 读请求头（以空行为界）。body 交给具体路由按 Content-Length 读。
    let mut buf = Vec::with_capacity(2048);
    let mut chunk = [0u8; 1024];
    let header_end;
    loop {
        match stream.read(&mut chunk) {
            Ok(0) => return,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if let Some(p) = find_subseq(&buf, b"\r\n\r\n") {
                    header_end = p + 4;
                    break;
                }
                if buf.len() > 16 * 1024 {
                    return; // 头太大，放弃
                }
            }
            Err(_) => return,
        }
    }
    let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
    let first = head.lines().next().unwrap_or("").to_string();
    let mut parts = first.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let target = parts.next().unwrap_or("/").to_string();
    let headers = parse_headers(&head);

    // 鉴权：query 里的 token 或 `x-ats-token` 头
    let given = query_param(&target, "token")
        .or_else(|| headers.get("x-ats-token").cloned())
        .unwrap_or_default();
    if given != token {
        let _ = write(
            &mut stream,
            "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        );
        return;
    }

    let path = target.split('?').next().unwrap_or("/").to_string();

    if method == "GET" && path == "/events" {
        serve_sse(&mut stream, clients);
        return;
    }
    if method == "POST" && (path == "/msg" || path == "/") {
        let body = read_body(&mut stream, &buf, header_end, &headers);
        handle_msg(app, &body);
        let _ = write(
            &mut stream,
            "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
        );
        return;
    }

    let _ = write(
        &mut stream,
        "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
    );
}

/// SSE 长连接：注册出站通道，然后阻塞读（客户端断开即退出）。
///
/// 🔴 断开时不主动清理客户端列表：靠**广播时 `send()` 失败**自然淘汰
///    （见 `start()` 里的 dead 清理）。这样这里只需写消息 + 探测断开，
///    不必在闭包里拿着自己的 `tx` 找自己，逻辑简单得多。
fn serve_sse(stream: &mut TcpStream, clients: &'static Clients) {
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    if let Ok(mut gs) = clients.lock() {
        gs.push(tx);
    }
    let n = clients.lock().map(|g| g.len()).unwrap_or(0);
    log::info!("[ATS IPC] SSE 客户端接入（当前 {n} 个）");
    let hello = "retry: 1000\n\ndata: {\"t\":\"welcome\"}\n\n".to_string();
    if write(
        stream,
        &format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: keep-alive\r\n\r\n{hello}"
        ),
    )
    .is_err()
    {
        return;
    }
    loop {
        match rx.recv_timeout(std::time::Duration::from_millis(500)) {
            Ok(line) => {
                if line.is_empty() {
                    continue; // 内部信号，不写
                }
                if write(stream, &line).is_err() {
                    break; // 客户端断开
                }
            }
            // 心跳：既是保活，也是断线探测（写失败即断开）
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                if write(stream, ": ping\n\n").is_err() {
                    break;
                }
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    log::info!("[ATS IPC] SSE 客户端断开");
}

/// 处理客户端来的消息。
fn handle_msg(app: &tauri::AppHandle, body: &str) {
    let v: serde_json::Value = match serde_json::from_str(body) {
        Ok(v) => v,
        Err(e) => {
            log::warn!("[ATS IPC] 消息不是合法 JSON：{e}");
            return;
        }
    };
    match v.get("t").and_then(|x| x.as_str()) {
        Some("capture") => {
            log::info!("[ATS IPC] 收到 capture 请求 → 转给 ink 层框选");
            let _ = app.emit("ai-capture-request", serde_json::json!({}));
        }
        Some("hello") => log::info!("[ATS IPC] 客户端问好"),
        other => log::warn!("[ATS IPC] 未知消息类型：{other:?}"),
    }
}

// ── 小工具 ─────────────────────────────────────────────────

fn write(s: &mut TcpStream, text: &str) -> std::io::Result<()> {
    s.write_all(text.as_bytes())?;
    s.flush()
}

fn find_subseq(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

fn parse_headers(head: &str) -> HashMap<String, String> {
    let mut m = HashMap::new();
    for line in head.lines().skip(1) {
        if let Some((k, v)) = line.split_once(':') {
            m.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    m
}

fn query_param(target: &str, key: &str) -> Option<String> {
    let q = target.split('?').nth(1)?;
    for kv in q.split('&') {
        let mut it = kv.splitn(2, '=');
        if it.next()? == key {
            return it.next().map(|s| s.to_string());
        }
    }
    None
}

/// 按 Content-Length 读 body（没有则视为空）。
fn read_body(
    stream: &mut TcpStream,
    buf: &[u8],
    header_end: usize,
    headers: &HashMap<String, String>,
) -> String {
    let len: usize = headers
        .get("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    if len == 0 {
        return String::new();
    }
    let mut body = buf[header_end..].to_vec();
    while body.len() < len {
        let mut chunk = [0u8; 4096];
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => body.extend_from_slice(&chunk[..n]),
            Err(_) => break,
        }
    }
    String::from_utf8_lossy(&body[..len.min(body.len())]).to_string()
}
