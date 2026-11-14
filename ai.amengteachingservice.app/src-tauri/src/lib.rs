//! lib.rs —— AmengAI 独立程序的装配层（2026-10-25 从 board 拆出）。
//!
//! 拆分前，AI 面板是 board（`amengboard`）里的一个窗口，AI 相关代码散在
//! board 那个 4759 行的 lib.rs 里，与 ink / dock / PPT / win32 窗口管理混在一起。
//! 拆成独立程序后：
//!
//! ```text
//! ai.amengteachingservice.app/
//! ├─ src/
//! │  ├─ ai.rs       ← AI 能力（对话/流式/工具/会话/配置）  跨平台，零平台代码
//! │  ├─ speech.rs   ← 语音识别                            Windows-only，用 cfg 隔离
//! │  └─ ats_ipc.rs  ← 与 board 的最小跨进程协作            Windows-only（board 才在 Windows）
//! └─ src-tauri/tauri.conf.json  ← 普通窗口 + 系统标题栏
//! ```
//!
//! 🔴 **为什么 AI 窗口改成「普通窗口 + 系统标题栏」**（2026-10-25 定案）：
//!    原先它是「无边框透明卡片 + 自绘顶栏」，为此付出了：
//!      · 一套 win32 标题栏守卫（拦 WM_NCPAINT + WM_NCACTIVATE 后补擦）；
//!      · 前端手写顶栏拖动（触屏与鼠标两条分支 + 串行化位置发送器）。
//!    而**有真标题栏就没有 GDI 渐变栏那一回事**（NCCALCSIZE 正常让出 NC 区），
//!    于是这整套 win32 依赖连带前端拖动特例一起消失 ⇒ 本程序主体零平台相关代码。
//!
//! 🔴 **仍保留 alwaysOnTop**：AI 面板要在 board 的全屏批注层（ink）之上显示。
//!    它是独立进程，靠 TOPMOST 窗口层级压在 ink 之上（普通 topmost 排名高于 toolwindow）。

// 🔴 三个模块都必须是 `pub mod`，不能是私有 `mod`：
//    `#[tauri::command]` 宏展开后会生成一个**私有宏** `__cmd__<fn>`，
//    而 `generate_handler!` 在 lib.rs 里要通过 `ai::<fn>` 引用它。
//    模块私有 ⇒ 那个宏也私有 ⇒ 报 `E0603 macro import __cmd__xxx is private`。
//    （2026-10-25 拆分时踩到，私有模块下每个 AI 命令都报一遍。）
pub mod ai;
pub mod ats_ipc;
/// 单实例（2026-11-01）：保证屏幕上只有一个 AI 窗口。
pub mod single;
#[cfg(windows)]
pub mod speech;

use tauri::Manager;

// speech.rs 用 `crate::data_dir()` / `crate::get_settings()` / `crate::save_settings()`
// 这三个路径（它在 board 里就是这么写的，原样搬过来）。它们在 ai 模块里，
// 这里重新导出到 crate root，**不改 speech.rs 一行代码**。
pub use ai::{data_dir, get_settings, save_settings};

/// 跨进程协作端点（供前端 `ats-ipc.js` 读取）。
///
/// board 侧把 `{port, token}` 写进 `<ATS_HOME>/runtime/board.json`；
/// 这里只负责把文件内容念给前端。**没有 board 就不返回**（前端据此走"未连接"分支）。
///
/// 🔴 为什么 Rust 侧只读文件、不起 socket：真正的连接是**前端 WebSocket** 发起的
///    （`ats-ipc.js`），WebView2 里没有裸 TCP，只能走 WS。Rust 侧不需要 socket，
///    也就不需要为此引任何依赖。
#[tauri::command]
fn ats_read_board_endpoint() -> Option<String> {
    ats_ipc::read_board_endpoint()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 日志：**必须同时写文件**（2026-10-25 拆分时补上）。
    // release 构建带 `windows_subsystem = "windows"`，没有控制台 ⇒ 只配 Stdout 的话
    // 什么都看不到。实测踩到：AI 起来后立刻退出、日志一片空白，完全没法排查。
    // 配置与 board 一致（Folder target，文件名 amengai）。
    let log_dir = ai::data_dir().join("logs");
    let _ = std::fs::create_dir_all(&log_dir);

    tauri::Builder::default()
        .plugin(
            tauri_plugin_log::Builder::default()
                .level(log::LevelFilter::Info)
                .targets([
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Stdout),
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Folder {
                        path: log_dir,
                        file_name: Some("amengai".to_string()),
                    }),
                ])
                .build(),
        )
        .setup(|app| {
            // 首次运行：生成 AI 配置模板（config.toml / auth.json，已存在则一字不改）。
            // 结构与原 board 的 `.amengboard/ai/` 保持一致 —— 这是拆分定案里
            // 「AI 分离后使用独立配置文件，结构与 amengboard 内相同」的落点。
            let report = ai::ensure_ai_files();
            log::info!("[AI] 配置就绪：{report}");

            // 🔴 **单实例**（2026-11-01）：自绘关闭按钮删掉后，关闭 = 退出进程，
            //   而 board 的「AI 面板」按钮是**无条件 spawn** 的 ⇒ AI 已开着时
            //   再点一次就会多出一个窗口。
            //   这里抢"唯一实例"：抢不到就说明已有实例（且已被通知显示），
            //   本进程**直接退出** —— 屏幕上永远只有一个 AI 窗口。
            let handle = app.handle().clone();
            match single::claim_or_notify(move || {
                // 已有实例被唤起 ⇒ 把窗口叫到前面（show + 置前）。
                if let Some(w) = handle.get_webview_window("main") {
                    let _ = w.show();
                    let _ = w.unminimize();
                    let _ = w.set_focus();
                }
            }) {
                single::Boot::Existing => {
                    log::info!("[AI] 已有实例在运行 → 本进程退出");
                    std::process::exit(0);
                }
                single::Boot::Primary { port } => {
                    log::info!("[AI] 单实例已就绪（端口 {port}）");
                }
                single::Boot::Fallback => {
                    log::warn!("[AI] 单实例机制不可用，可能出现多个 AI 窗口");
                }
            }

            // 语音模型预热（Windows-only）：首次搬运 + 加载，进度走 speech-progress 事件。
            #[cfg(windows)]
            {
                let h = app.handle().clone();
                std::thread::spawn(move || {
                    let _ = speech::ensure_model_copied(&h);
                });
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            // 🔴🔴 **系统标题栏的 X = 退出进程**（2026-10-25）。
            //
            //   自绘关闭按钮删掉后，唯一关闭方式就是系统 X，语义随之定为
            //   「普通窗口的关闭」= 退出本进程（不再是旧 board 里那个
            //   「隐藏窗口、进程留着」——那是板内浮层的语义，独立程序不适用）。
            //
            //   退出前**必须停录音**：采音线程（WASAPI）还在跑的话，
            //   麦克风设备会被占住不释放 ⇒ 下次打开 AI 会「打不开」或
            //   别的程序抢不到麦。进程退出时 Rust 不保证线程干净收尾，
            //   所以这里显式调 `speech_stop()`（它只置停止标志，
            //   采集线程下一轮就退出并释放设备）。
            if let tauri::WindowEvent::CloseRequested { .. } = event {
                #[cfg(windows)]
                {
                    if let Err(e) = speech::speech_stop() {
                        log::warn!("[AI] 退出前停录音失败：{e}");
                    } else {
                        log::info!("[AI] 退出前已停录音（释放麦克风）");
                    }
                }
                log::info!("[AI] 窗口关闭 → 退出进程");
                // 清掉单实例端点文件（只删自己 pid 那个）
                single::cleanup();
            }
            let _ = window;
        })
        .invoke_handler(tauri::generate_handler![
            // ── AI 能力（src/ai.rs）──
            ai::get_ai_providers,
            ai::get_ai_admin,
            ai::save_websearch,
            ai::save_ai_provider,
            ai::add_ai_provider,
            ai::open_data_dir,
            ai::get_settings,
            ai::save_settings,
            ai::js_log,
            ai::ai_chat,
            ai::ai_polish,
            ai::list_ai_sessions,
            ai::save_ai_session,
            ai::load_ai_session,
            ai::rename_ai_session,
            ai::delete_ai_session,
            // ── 语音（Windows-only；非 Windows 上 AI 面板照常可用）──
            #[cfg(windows)]
            speech::speech_ensure_model,
            #[cfg(windows)]
            speech::speech_setup_install,
            #[cfg(windows)]
            speech::speech_status,
            #[cfg(windows)]
            speech::speech_open_model_dir,
            #[cfg(windows)]
            speech::speech_open_external_dir,
            #[cfg(windows)]
            speech::speech_set_model_path,
            #[cfg(windows)]
            speech::speech_prepare,
            #[cfg(windows)]
            speech::speech_start,
            #[cfg(windows)]
            speech::speech_stop,
            #[cfg(windows)]
            speech::speech_selftest,
            // ── 跨进程协作 ──
            ats_read_board_endpoint,
        ])
        .run(tauri::generate_context!())
        .expect("启动 AmengAI 失败");
}
