//! ats_ipc.rs —— AmengAI 侧的跨进程协作（客户端半边）。
//!
//! ## 分工
//!
//! ```text
//! board（常驻）                      ai（被唤起）
//!   TcpListener 127.0.0.1:随机端口  ←  前端 WebSocket 连上来
//!   写 runtime/board.json  ────────→  本模块读它，交给前端
//! ```
//!
//! 🔴 **为什么 Rust 侧只有"读文件"一个函数**：
//!    真正的连接是**前端 WebSocket** 发起的（见 `src/ats-ipc.js`）—— WebView2 里
//!    没有裸 TCP，只能走 WS。所以 Rust 侧不需要 socket、不需要引任何新依赖，
//!    只需要把 board 写下的端点文件内容念给前端。
//!
//! 🔴 **为什么不做成"AI 起服务端、board 来连"**：
//!    board 是常驻方（托盘常驻、随时可能在），AI 是被唤起的那个。
//!    让被唤起方当服务端，board 每次都要重新发现端口；反过来则天然
//!    「AI 起来 → 读文件 → 连上」，且 board 重启后 AI 重连也只要重读文件。
//!
//! ## 端点文件
//!
//! `<ATS_HOME>/runtime/board.json`：
//! ```json
//! { "port": 51234, "token": "32位十六进制", "pid": 1234, "startedAt": 1690000000 }
//! ```
//! token 用于鉴权：同机其它进程即使猜到端口，没有 token 也连不上。

use std::path::PathBuf;

/// 推断 `ATS_HOME`。
///
/// 🔴 **必须与 board 侧的 `ats_ipc.rs` 用同一套逻辑**（2026-10-25 踩坑）：
///    最初两边都写成"ATS_HOME 未设就退回 exe 同级"，结果开发期 board 的 exe 在
///    `board.amengteachingservice.app/src-tauri/target/release/`、本程序的在
///    `ai.amengteachingservice.app/src-tauri/target/release/` —— **各退各的，
///    board 写的端点文件本程序永远找不到**，而且日志里一声不响。
///
///    现在：优先环境变量；未设则从 exe 路径**上溯到"工作空间根"**
///    （同级含 `board.amengteachingservice.app` 与 `ai.amengteachingservice.app`
///    的那一级）—— 开发期自动命中；上溯不到才退回 exe 同级（安装后相邻，也对）。
pub fn ats_home() -> std::path::PathBuf {
    if let Ok(v) = std::env::var("ATS_HOME") {
        if !v.trim().is_empty() {
            return std::path::PathBuf::from(v);
        }
    }
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
        .unwrap_or_else(|| std::path::PathBuf::from("."));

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
    exe_dir
}

/// 读 board 写下的端点文件。拿不到 / 解析不了 / 缺字段一律返回 `None`
/// （前端据此走"未连接"分支，而不是报错刷屏）。
pub fn read_board_endpoint() -> Option<String> {
    let p = ats_home().join("runtime").join("board.json");
    let text = std::fs::read_to_string(&p).ok()?;
    let v: serde_json::Value = serde_json::from_str(&text).ok()?;
    // 字段不全就当没有 —— 宁可让前端走"未连接"，也不要拿半个端点去连。
    if v.get("port").and_then(|x| x.as_u64()).is_none() {
        return None;
    }
    if v.get("token").and_then(|x| x.as_str()).is_none() {
        return None;
    }
    Some(text)
}

/// 端点文件路径（日志/排障用）。
pub fn endpoint_path() -> PathBuf {
    ats_home().join("runtime").join("board.json")
}
