//! single.rs —— AmengAI 的**单实例**机制（2026-11-01 新增）。
//!
//! ## 为什么需要它
//!
//! 自绘关闭按钮删掉后（本程序改用系统标题栏），关闭 = **退出进程**。
//! 于是出现一个新问题：board 的「AI 面板」按钮是**无条件 spawn** 的
//! —— AI 已经开着时再点一次，就会多出一个 AI 窗口。
//!
//! 旧 board 时代的做法是"进程内查一下窗口在不在"，拆成独立程序后
//! 进程之间查不了 ⇒ 需要一个跨进程的"我是不是第一个"判据。
//!
//! ## 方案：端点文件 + 极简 TCP
//!
//! 与 board 侧的 `ats_ipc.rs` 同构，零新依赖：
//!
//! ```text
//! 第一个实例                        第二个实例
//!   bind 127.0.0.1:0  ──┐
//!   写 runtime/ai.json  │         读 runtime/ai.json
//!   （port/token/pid）  │           connect 那个 port
//!   监听 "activate"    ┘           连上 ⇒ 发 activate ⇒ 自己退出
//! ```
//!
//! 第二个实例发完 `activate` 就退出 ⇒ 屏幕上**永远只有一个 AI 窗口**，
//! 而用户"再点一次 AI 按钮"的意图（把已有的 AI 叫到前面）也达成了。
//!
//! ## 为什么不用 tauri-plugin-single-instance
//!
//! 那个插件要额外引依赖（`tauri-plugin-single-instance` + 平台实现），
//! 而本项目**离线构建**、依赖树要尽量瘦。它做的事说到底就是
//! "保证只有一个实例 + 把第二次启动转达给第一次"，
//! 用标准库的 TCP + 一个 JSON 文件就够了（~120 行）。
//!
//! ## 残留文件怎么办
//!
//! 进程被强杀（任务管理器/断电）时 `ai.json` 会留下。
//! 下一个实例启动时 **connect 会失败**（没人监听那个端口了）⇒
//! 判定"没有别的实例"⇒ 覆盖旧文件继续当第一个。
//! 所以**不需要**额外做 pid 存活检查（那是 TOCTOU，判据还不准）。

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

/// 单实例端点文件：`<ATS_HOME>/runtime/ai.json`。
pub fn endpoint_path() -> PathBuf {
    crate::ats_ipc::ats_home().join("runtime").join("ai.json")
}

/// 生成随机 token（同机其它进程防误连用，不需要密码学强度）。
fn gen_token() -> String {
    static N: AtomicU64 = AtomicU64::new(0);
    let a = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let b = N.fetch_add(1, Ordering::SeqCst);
    let c = &SENTINEL as *const u8 as u64;
    format!("{:016x}{:08x}{:08x}", a, b, (c >> 8) as u32)
}
static SENTINEL: u8 = 0;

/// 启动结果：**我是第一个**（要继续起窗口）还是**已有实例**（已被通知，该退出了）。
pub enum Boot {
    /// 第一个实例：返回自己的端点信息（供日志用）。
    Primary { port: u16 },
    /// 已有实例在跑：已把「activate」发给它，本进程应当立刻退出。
    Existing,
    /// 出错（端口绑定失败之类）：**照常启动**，只是失去单实例保护。
    Fallback,
}

/// 尝试成为唯一实例。
///
/// 流程：
/// 1. 读端点文件 → 若能连上那个端口 ⇒ 已有实例 ⇒ 发 `activate` ⇒ 返回 `Existing`；
/// 2. 否则 bind 一个随机端口、写端点文件、起监听线程 ⇒ 返回 `Primary`。
///
/// `activate` 的处理在调用方（要拿到窗口句柄才能 show/focus），
/// 所以这里只负责**把指令转达给回调**。
pub fn claim_or_notify<F>(on_activate: F) -> Boot
where
    F: Fn() + Send + Sync + 'static,
{
    // ── ① 已有实例？──
    if let Some((port, token)) = read_endpoint() {
        if let Ok(mut s) = TcpStream::connect(("127.0.0.1", port)) {
            let _ = s.set_read_timeout(Some(std::time::Duration::from_millis(500)));
            let msg = format!("activate {token}\n");
            if s.write_all(msg.as_bytes()).is_ok() {
                let _ = s.flush();
                log::info!("[单实例] 已有实例在跑（port={port}）→ 已通知它显示，自己退出");
                return Boot::Existing;
            }
        }
        // 连不上 ⇒ 端点文件是残留的（上一个进程被强杀），覆盖它。
        log::info!("[单实例] 端点文件是残留的（连不上 {port}），覆盖并当第一个实例");
    }

    // ── ② 我是第一个 ──
    let listener = match TcpListener::bind("127.0.0.1:0") {
        Ok(l) => l,
        Err(e) => {
            log::warn!("[单实例] 绑定端口失败：{e}（失去单实例保护，照常启动）");
            return Boot::Fallback;
        }
    };
    let port = match listener.local_addr() {
        Ok(a) => a.port(),
        Err(_) => return Boot::Fallback,
    };
    let token = gen_token();

    let dir = endpoint_path().parent().map(|p| p.to_path_buf());
    if let Some(d) = dir {
        let _ = std::fs::create_dir_all(&d);
    }
    let payload = serde_json::json!({
        "port": port,
        "token": token,
        "pid": std::process::id(),
        "startedAt": SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0),
    });
    if let Err(e) = std::fs::write(endpoint_path(), payload.to_string()) {
        log::warn!("[单实例] 写端点文件失败：{e}");
    } else {
        log::info!("[单实例] 本进程是唯一实例，端口 127.0.0.1:{port}");
    }

    // 监听线程：收到 "activate <token>" 就回调（让窗口 show + 置前）。
    // 🔴 回调必须 `'static`（要移到监听线程里去）⇒ 外面用 Arc 包一层，
    //    进来再 clone 一份给每个连接线程。
    let on_activate = std::sync::Arc::new(on_activate);
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let mut s = match stream {
                Ok(s) => s,
                Err(_) => continue,
            };
            let expected = token.clone();
            let cb = on_activate.clone();
            std::thread::spawn(move || {
                let mut buf = [0u8; 256];
                let n = match s.read(&mut buf) {
                    Ok(n) => n,
                    Err(_) => return,
                };
                let text = String::from_utf8_lossy(&buf[..n]).trim().to_string();
                if text == format!("activate {expected}") {
                    log::info!("[单实例] 收到 activate → 把窗口叫到前面");
                    cb();
                }
                let _ = s.write_all(b"ok\n");
                let _ = s.flush();
            });
        }
    });

    Boot::Primary { port }
}

/// 读端点文件，拿到 (port, token)。
fn read_endpoint() -> Option<(u16, String)> {
    let text = std::fs::read_to_string(endpoint_path()).ok()?;
    let v: serde_json::Value = serde_json::from_str(&text).ok()?;
    let port = v.get("port")?.as_u64()? as u16;
    let token = v.get("token")?.as_str()?.to_string();
    if port == 0 || token.is_empty() {
        return None;
    }
    Some((port, token))
}

/// 进程退出时清掉端点文件（避免下次启动误判）。
pub fn cleanup() {
    let p = endpoint_path();
    if let Ok(text) = std::fs::read_to_string(&p) {
        // 只删**自己的**那份（pid 对得上），别把别人的删了
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) {
            if v.get("pid").and_then(|x| x.as_u64()) == Some(std::process::id() as u64) {
                let _ = std::fs::remove_file(&p);
            }
        }
    }
}
