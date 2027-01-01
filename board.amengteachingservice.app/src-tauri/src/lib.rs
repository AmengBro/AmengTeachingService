use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{Emitter, Manager, PhysicalPosition, PhysicalSize};
// 流式 SSE 解析：`reqwest::Response::bytes_stream()` 返回 `impl Stream`，
// 需要 `StreamExt::next()` 才能逐块取字节。纯 Rust、无系统依赖，编译分发都省事。
use futures::StreamExt;

use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;

#[cfg(windows)]
mod win32;

/// 跨进程协作服务端（2026-10-25 拆分 AI 后新增）。
/// AI 面板独立成 `ai.amengteachingservice.app`，进程内事件到不了它，
/// 这里起一个 127.0.0.1 上的极简 HTTP+SSE 服务，并把「截图请求/结果」
/// 在 socket 与进程内事件之间桥接。详见该文件顶部。
mod ats_ipc;

/// 离线语音识别（Vosk + WASAPI）。仅 Windows：动态加载 libvosk.dll，采音走 WASAPI。
/// 详见该文件顶部关于「为什么不用 vosk crate / cpal」的说明。
#[cfg(windows)]
mod speech;

/// PPT / WPS 放映态探测（PPT 联动 M1）。仅 Windows：读前台窗口的类名/进程/标题。
/// 只判断「是不是在放 PPT」，页码相关（COM）留到 M2。
/// 计划见工作区 `PPT-LINK-PLAN.md`。
#[cfg(windows)]
mod ppt;

/// 切换穿透。
///
/// **刻意不使用 Tauri 的 `set_ignore_cursor_events`** —— 启动自检证实它是个空操作：
/// 调用返回成功，但扩展样式一个 bit 都不变。更糟的是调用它的 `false` 分支
/// 还会顺手抹掉我们手动加的 `WS_EX_NOACTIVATE` 与 `WS_EX_TOOLWINDOW`，
/// 把「批注层不抢焦点」这个特性一起毁掉。
///
/// 所以这里直接在 Win32 层实现：`WS_EX_TRANSPARENT` + `WS_EX_LAYERED`
/// 擦掉批注层上那条「DWM 给前台窗口画的活动标题栏」。
///
/// 前端在**点画布之后**延迟一小段时间调用 —— 此刻批注层刚被点成前台，
/// DWM 恰好会在这一刻画出那条标题栏。为什么要延迟：那条栏是 DWM 在消息处理
/// **之后**才合成上去的，重绘得太早会赶在它前面、白做一次。
///
/// 这是主路径（约 100ms 内擦掉）；后端看门狗里另有一道边沿检测兜底。
/// 机制、失败过的方案与代价对比见 `win32::refresh_caption` 的文档注释。
#[tauri::command]
fn refresh_ink_caption(app: tauri::AppHandle) -> Result<(), String> {
    refresh_caption_of(app, "ink".to_string())
}

/// 擦除**指定窗口**上那条「DWM 活动标题栏」。
///
/// 🔴 为什么要按 label 参数化（2026-10-15）：以前这个命令硬编码只作用于 `ink`，
/// 于是**同一个家族里的其他覆盖层窗口从来没被擦过** —— 实机反馈
/// 「工具栏悬浮球（exitOrb）失去焦点时经常冒出标题栏」正是这么来的：
/// 悬浮球被点一下就成了前台，DWM 当场合成标题栏，而它既没有 `refresh` 调用、
/// 看门狗的 `strip_caption` 又只对「样式位脏」那一类有效（见
/// `frameless-window-caption` 技能的 A/B 分类）⇒ 那条栏会一直赖着。
///
/// 机制、失败过的方案与代价对比见 `win32::refresh_caption` 的文档注释；
/// 调用时机（必须排在鼠标消息之后）见前端各窗口的 `scheduleCaptionRefresh`。
#[tauri::command]
fn refresh_caption_of(app: tauri::AppHandle, label: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        let win = app
            .get_webview_window(&label)
            .ok_or_else(|| format!("找不到窗口 {label}"))?;
        let hwnd = win.hwnd().map_err(|e| e.to_string())?.0 as isize;
        // 🔴 不能只重绘一次：那条栏是 DWM 在鼠标消息处理**之后**才合成上去的，
        // 单次重绘很容易赶在它前面、白做一次（实测：第一次常常落空，要等下一轮才生效，
        // 表现就是「按下后仍然闪了 60~130ms」）。
        // 所以在 200ms 的短窗口内**连续重绘多次**，稳稳覆盖 DWM 的合成时机 ——
        // 实测能把闪现压到一帧量级。单次 RedrawWindow 约 2ms，8 次共 ~16ms，代价可忽略；
        // 线程 detached，命令立即返回，不阻塞前端。
        std::thread::spawn(move || {
            for i in 0..8 {
                win32::refresh_caption(hwnd);
                if i < 7 {
                    std::thread::sleep(std::time::Duration::from_millis(25));
                }
            }
        });
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = (app, label);
        Err("该方式仅支持 Windows".to_string())
    }
}

/// ink 的**穿透期望态**：前端最后一次下发的值（后端记账）。
///
/// 🔴 为什么后端也必须记账（2026-12-02「退出 PPT 放映后整台电脑点不动」的根因）：
/// tao 的窗口标志一旦变化，`WindowState::apply_diff()` 会用**它自己那份
/// `WindowFlags`** 重新算一遍 `GWL_STYLE / GWL_EXSTYLE` 并**整体写回**
/// （tao-0.35.3 `platform_impl/windows/window_state.rs` 的 `to_window_styles()`
/// 与 `apply_diff()`）。我们手工加的 `WS_EX_TRANSPARENT | WS_EX_LAYERED`
/// 不在它的 flag 集里 ⇒ 被一并抹掉。而 `show()` 必然改变 `VISIBLE` 位
/// ⇒ 必然触发这次重写。于是：
///   · 进放映 `hide()`：穿透位被抹掉，但窗口看不见，无影响；
///   · 退出放映 `show()`：穿透位被抹掉，而窗口**立即可见** ⇒ 全屏批注层
///     变成实心，桌面上的点击全被它吃掉（用户报的就是「必须点一下悬浮球
///     才能正常使用电脑」）。
/// 所以：**任何把 ink 重新 show 出来的路径，都要按这个期望态补回一次**。
/// 默认 true 与前端启动态一致（dock.js 启动即下发穿透）——万一前端还没跑起来，
/// 宁可让批注层穿透，也不能让它把整台电脑挡住。
#[cfg(windows)]
static INK_CLICK_THROUGH: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);

/// 把「穿透期望态」真正落到 ink 窗口上（命令 / 窗口重新显示后的补刀共用）。
///
/// `reason` 只进日志：普通命令传空串，保持既有日志格式 `[穿透] enable=...`；
/// 补刀路径传一句说明，方便与用户操作区分。
///
/// 除了 `WS_EX_TRANSPARENT`，每次都要补 `set_no_activate` 与 `strip_caption`：
/// tao 重写扩展样式时也会丢掉手工加的 `WS_EX_TOOLWINDOW`（不进任务栏 / Alt-Tab），
/// 并把 `WS_CAPTION` 写回来（见 `win32::strip_caption` 的文档）——这两件事
/// 与穿透位是**同一次重写**造成的，必须一起修，否则会变成
/// 「穿透回来了、标题栏又冒出来」。
#[cfg(windows)]
fn apply_click_through_to_ink(
    app: &tauri::AppHandle,
    enable: bool,
    reason: &str,
) -> Result<(), String> {
    let ink = app
        .get_webview_window("ink")
        .ok_or_else(|| "找不到 ink 窗口".to_string())?;
    let hwnd = ink.hwnd().map_err(|e| e.to_string())?.0 as isize;
    win32::set_click_through(hwnd, enable);
    // 切换后重新确认「不抢焦点」没有被破坏
    win32::set_no_activate(hwnd);
    // 每次切穿透都强制再剥一次标题栏：切穿透内部会带 SWP_FRAMECHANGED 让系统
    // 重算框架，运行期可能把标题栏又画出来（「批注模式顶部冒出 AmengBoard Ink
    // 标题栏」）。进入批注模式恰好就是切穿透，所以这里是最合适的兜底点。
    win32::strip_caption(hwnd);
    // 切穿透是本项目里**最常动批注层窗口**的路径（冻结 / 解冻 / 让路都走它），
    // 历史上这里出过 P0：批注层被顺带抬到工具栏之上，工具栏点不到。
    // 所以每次切完都重新确立一次层级——代价是一次 SetWindowPos，可忽略。
    let layer = enforce_dock_layer(app).unwrap_or_else(|| "（无窗口，跳过）".to_string());
    log::info!(
        "[穿透] {reason}enable={enable} → ex_style=0x{:08X}；层级已校正：{layer}",
        win32::ex_style_of(hwnd)
    );
    Ok(())
}

/// ink 被重新显示后，按期望态把穿透补回去（`show()` 会抹掉它，见 `INK_CLICK_THROUGH`）。
#[cfg(windows)]
fn reapply_ink_click_through(app: &tauri::AppHandle) {
    let enable = INK_CLICK_THROUGH.load(std::sync::atomic::Ordering::SeqCst);
    if let Err(err) = apply_click_through_to_ink(app, enable, "窗口重新显示后补回，") {
        log::warn!("[穿透] 重新显示后补回失败：{err}");
    }
}

/// 两条必须一起加，单独设 TRANSPARENT 系统会忽略。
#[tauri::command]
fn set_click_through(app: tauri::AppHandle, enable: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        INK_CLICK_THROUGH.store(enable, std::sync::atomic::Ordering::SeqCst);
        apply_click_through_to_ink(&app, enable, "")
    }
    #[cfg(not(windows))]
    {
        let _ = (app, enable);
        Err("该方式仅支持 Windows".to_string())
    }
}

/// 方式 B：直接在 Rust 侧改 WS_EX_TRANSPARENT，绕开 Tauri 的实现。
/// `with_layered` 可选是否同时补 WS_EX_LAYERED（默认不加）。
#[tauri::command]
fn set_click_through_raw(
    app: tauri::AppHandle,
    enable: bool,
    with_layered: Option<bool>,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        let ink = app
            .get_webview_window("ink")
            .ok_or_else(|| "找不到 ink 窗口".to_string())?;
        let hwnd = ink.hwnd().map_err(|e| e.to_string())?;
        win32::set_click_through_ex(hwnd.0 as isize, enable, with_layered.unwrap_or(false));
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = (app, enable, with_layered);
        Err("该方式仅支持 Windows".to_string())
    }
}

/// 穿透自检：不依赖任何鼠标操作，把三种实现逐个试一遍并读回扩展样式。
///
/// 之所以做成自动的：一旦工具栏被批注层压住，用户连诊断按钮都点不到，
/// 也就没法提供现场信息。这个自检在启动后自动跑，结果直接进终端日志。
#[tauri::command]
fn selftest_click_through(app: tauri::AppHandle) -> Result<String, String> {
    #[cfg(windows)]
    {
        let ink = app
            .get_webview_window("ink")
            .ok_or_else(|| "找不到 ink 窗口".to_string())?;
        let hwnd = ink.hwnd().map_err(|e| e.to_string())?.0 as isize;
        let mut out: Vec<String> = Vec::new();

        // 先存一份"启动时的原始扩展样式"快照：自检过程中会反复折腾样式位，
        // 结尾必须**整体写回**这个快照，否则会留下副作用。
        let original = win32::ex_style_of(hwnd);
        out.push(format!("初始      ex_style = 0x{original:08X}"));

        match ink.set_ignore_cursor_events(true) {
            Ok(()) => out.push(format!(
                "① Tauri API 调用成功 → 0x{:08X}（若与初始值相同即为空操作）",
                win32::ex_style_of(hwnd)
            )),
            Err(err) => out.push(format!("① Tauri API 调用失败：{err}")),
        }
        let _ = ink.set_ignore_cursor_events(false);
        // Tauri 的 false 分支会抹掉 NOACTIVATE / TOOLWINDOW，这里补回来，
        // 否则后续几项的起点就不干净了
        win32::set_no_activate(hwnd);

        win32::set_click_through_ex(hwnd, true, false);
        out.push(format!(
            "② 纯 WS_EX_TRANSPARENT         → 0x{:08X}",
            win32::ex_style_of(hwnd)
        ));
        win32::set_click_through_ex(hwnd, false, false);

        win32::set_click_through_ex(hwnd, true, true);
        out.push(format!(
            "③ WS_EX_TRANSPARENT + LAYERED  → 0x{:08X}",
            win32::ex_style_of(hwnd)
        ));
        win32::set_click_through_ex(hwnd, false, true);

        // 【关键】整体还原成启动时的快照。
        // 早期版本这里只调了 `set_no_activate`（按位"或"），补不回被
        // `set_ignore_cursor_events(false)` 抹掉的 WS_EX_TOOLWINDOW；
        // 结果每次启动 1.5 秒后批注层都会永久丢掉「不激活 + 不进任务栏」，
        // 表现就是用户报的「焦点问题复现」。必须精确写回快照。
        win32::restore_ex_style(hwnd, original);
        // 🔴 自检本身会把 WS_CAPTION 写回去（`set_ignore_cursor_events` → tao `set_window_flags`
        // 按自己的 flag 集整体重建样式）。这一步在真机上是「标题栏」的触发源：DWM 一旦据此
        // 画出框架，光剥 WS_CAPTION 是收不回来的（必须连 WS_SYSMENU 一起剥，见 win32::strip_caption）。
        // 自检完立刻补一刀，把启动期的脏状态就地清掉，不必等看门狗那一轮。
        if win32::strip_caption(hwnd) {
            out.push("已就地剥除自检过程中被套回的标题栏".to_string());
        }
        out.push(format!("恢复后    ex_style = 0x{:08X}", win32::ex_style_of(hwnd)));
        out.push("（WS_EX_TRANSPARENT = 0x20，WS_EX_LAYERED = 0x80000）".to_string());
        out.push(format!(
            "[层级] dock.owner = {:#x}",
            app.get_webview_window("dock")
                .and_then(|w| w.hwnd().ok())
                .map(|h| win32::owner_of(h.0 as isize))
                .unwrap_or(0)
        ));
        Ok(out.join("\n"))
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        Err("该方式仅支持 Windows".to_string())
    }
}

/// 把工具栏窗口强行抬到最上层。
///
/// 背景：批注层是全屏实心的（Tauri 的透明走 DWM，命中测试仍然是实心），
/// 两个窗口又都带 WS_EX_TOPMOST，同层内谁在上面只看 Z 序。
/// 一旦批注层压住工具栏，工具栏就再也点不到——必须靠这个命令抢回来。
/// dock 在鼠标移入时调用它，保证任何情况下都能重新拿到操作入口。
#[tauri::command]
fn raise_dock(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(windows)]
    {
        let dock = app
            .get_webview_window("dock")
            .ok_or_else(|| "找不到 dock 窗口".to_string())?;
        let hwnd = dock.hwnd().map_err(|e| e.to_string())?;
        win32::raise_to_top(hwnd.0 as isize);
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        Err("该方式仅支持 Windows".to_string())
    }
}

/// 黑板模式「添加新截图」框选期间临时隐藏 / 恢复 dock 工具栏窗口（12-18）。
///
/// 为什么必须藏**窗口**而不是只切 CSS：dock 是独立置顶窗口，即使画面透明仍会
/// 吃掉其区域内的点击；而且它贴在底部亮着，用户会误以为已经退出黑板模式。
/// 必须在 Rust 侧 hide/show，才能同时解决命中测试与视觉误导。
#[tauri::command]
fn set_dock_capture_hidden(app: tauri::AppHandle, hidden: bool) -> Result<(), String> {
    let Some(dock) = app.get_webview_window("dock") else {
        return Ok(());
    };
    if hidden {
        dock.hide().map_err(|e| e.to_string())?;
        log::info!("[截图] 黑板框选：临时隐藏 dock 工具栏");
    } else {
        dock.show().map_err(|e| e.to_string())?;
        #[cfg(windows)]
        if let Ok(hwnd) = dock.hwnd() {
            // show() 之后重新抬到置顶组最前，避免又落到全屏 ink 之下
            win32::raise_to_top(hwnd.0 as isize);
        }
        log::info!("[截图] 黑板框选结束：恢复 dock 工具栏");
    }
    Ok(())
}

/// 重新确立「工具栏在批注层之上」这个层级，返回一句可写日志的说明。
///
/// 两道保险一起上：
///   1. `set_owner(dock, ink)` —— 附属窗口永远显示在 owner 之上，机制级保证；
///   2. `raise_to_top(dock)`   —— 把 dock 直接抬到置顶组最前，防 owner 关系被别的
///      Z 序操作压过（2026-09-24 的 P0 就是这么发生的）。
/// 为什么非有不可：批注层是全屏**实心**窗口（Tauri 的透明走 DWM，命中测试仍是实心），
/// 一旦压在工具栏上，工具栏既看不见也点不到，而它是唯一的操作入口 → 整个程序失去控制。
fn enforce_dock_layer(app: &tauri::AppHandle) -> Option<String> {
    #[cfg(windows)]
    {
        let dock = app.get_webview_window("dock")?;
        let ink = app.get_webview_window("ink")?;
        let dock_hwnd = dock.hwnd().ok()?.0 as isize;
        let ink_hwnd = ink.hwnd().ok()?.0 as isize;
        win32::set_owner(dock_hwnd, ink_hwnd);
        win32::raise_to_top(dock_hwnd);
        Some(format!(
            "dock={dock_hwnd:#x} owner={:#x}（期望 {ink_hwnd:#x}）",
            win32::owner_of(dock_hwnd)
        ))
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        None
    }
}

/// 让工具栏窗口在用户交互前就激活并拿到输入焦点。
///
/// dock 在批注后常处于「未激活」状态：点它时 Windows 要先激活窗口，
/// 这次点击会被 Chromium 拿去「聚焦 WebView」，导致首点被吞、得点两下。
/// 鼠标移入工具栏时（pointer-enter，早于 click）就激活 dock，首点即可直接命中按钮。
/// 注意：此激活只针对 dock，不动 ink 的 `WS_EX_NOACTIVATE`（不抢底层焦点）。
#[tauri::command]
fn activate_dock(app: tauri::AppHandle) -> Result<(), String> {
    let dock = app
        .get_webview_window("dock")
        .ok_or_else(|| "找不到 dock 窗口".to_string())?;
    #[cfg(windows)]
    if let Ok(hwnd) = dock.hwnd() {
        // 真正置前台（SetForegroundWindow），而不是只 raise Z 序或只设键盘焦点。
        // 这才能解决「首点被吞、得点两下」的焦点问题。
        win32::activate_window(hwnd.0 as isize);
    }
    #[cfg(not(windows))]
    {
        let _ = dock.set_focus();
    }
    Ok(())
}

/// 在批注层身上挖掉工具栏所占的矩形。
///
/// 为什么必须这么做：批注层是**全屏实心窗口**（Tauri 用 DWM 做视觉透明，
/// 命中测试仍然是实心），而且和工具栏同为 TOPMOST，谁在上面只看 Z 序。
/// 一旦批注层压住工具栏，「点穿透按钮让批注层让路」这个动作本身就被挡住了——
/// 形成死锁。
///
/// 挖洞之后，工具栏所占的那块区域**不再归批注层管**，鼠标事件会直接落到
/// 工具栏窗口上，从此与 Z 序彻底解耦。
#[tauri::command]
fn sync_ink_hole(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(windows)]
    {
        let ink = app
            .get_webview_window("ink")
            .ok_or_else(|| "找不到 ink 窗口".to_string())?;
        let dock = app
            .get_webview_window("dock")
            .ok_or_else(|| "找不到 dock 窗口".to_string())?;

        let ink_hwnd = ink.hwnd().map_err(|e| e.to_string())?;
        let ink_pos = ink.outer_position().map_err(|e| e.to_string())?;
        let dock_pos = dock.outer_position().map_err(|e| e.to_string())?;
        let dock_size = dock.outer_size().map_err(|e| e.to_string())?;

        // SetWindowRgn 用的是相对窗口左上角的客户区坐标
        let x = dock_pos.x - ink_pos.x;
        let y = dock_pos.y - ink_pos.y;

        win32::punch_hole(
            ink_hwnd.0 as isize,
            x,
            y,
            dock_size.width as i32,
            dock_size.height as i32,
        );
        log::info!("[挖洞] ink 挖掉 {x},{y} {dock_size:?}");
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        Err("该方式仅支持 Windows".to_string())
    }
}

/// 撤销批注层上的「挖洞」，恢复整窗区域。
///
/// 黑板模式专用：ink 窗口此时承载着不透明的灰绿底色，而挖洞是为了「让工具栏能被点到」
/// 才存在的（dock 靠 owner 关系本来就浮在 ink 之上，其实不需要它）。
/// 不撤销的话，工具栏那一块会变成透明、露出桌面 —— 现象是「工具栏周围有一圈透明」。
#[tauri::command]
fn clear_ink_hole(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(windows)]
    {
        let ink = app
            .get_webview_window("ink")
            .ok_or_else(|| "找不到 ink 窗口".to_string())?;
        let h = ink.hwnd().map_err(|e| e.to_string())?;
        win32::reset_window_region(h.0 as isize);
        log::info!("[挖洞] 已撤销挖洞（黑板模式：ink 需保持整面不透明）");
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        Err("该方式仅支持 Windows".to_string())
    }
}

/// 导出两个窗口的扩展样式，用于核对穿透 / 不抢焦点是否真的落到了窗口上。
#[tauri::command]
fn probe_windows(app: tauri::AppHandle) -> Result<String, String> {
    #[cfg(windows)]
    {
        let mut lines = Vec::new();
        for label in ["ink", "dock"] {
            if let Some(window) = app.get_webview_window(label) {
                let hwnd = window.hwnd().map_err(|e| e.to_string())?;
                lines.push(format!("{label}: {}", win32::describe(hwnd.0 as isize)));
            } else {
                lines.push(format!("{label}: 窗口不存在"));
            }
        }
        Ok(lines.join("\n"))
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        Err("该方式仅支持 Windows".to_string())
    }
}

/// 直接验证「工具栏那块地方到底归谁」。
///
/// 在工具栏区域取一点调用 `WindowFromPoint`：返回 dock 的 hwnd 才算对。
/// 这比推断 Z 序可靠得多——它问的是 Windows 本身。
#[tauri::command]
fn diagnose_owner(app: tauri::AppHandle) -> Result<String, String> {
    #[cfg(windows)]
    {
        let dock = app
            .get_webview_window("dock")
            .ok_or_else(|| "找不到 dock 窗口".to_string())?;
        let ink = app
            .get_webview_window("ink")
            .ok_or_else(|| "找不到 ink 窗口".to_string())?;

        let dock_hwnd = dock.hwnd().map_err(|e| e.to_string())?.0 as isize;
        let ink_hwnd = ink.hwnd().map_err(|e| e.to_string())?.0 as isize;
        let pos = dock.outer_position().map_err(|e| e.to_string())?;
        let size = dock.outer_size().map_err(|e| e.to_string())?;

        // 取工具栏实际可见那一块（窗口右下角），而不是整个窗口的中心
        let cx = pos.x + size.width as i32 - 90;
        let cy = pos.y + size.height as i32 - 60;
        let hit = win32::window_at(cx, cy);

        let verdict = if hit == dock_hwnd {
            "✅ 工具栏可点"
        } else if hit == ink_hwnd {
            "❌ 被批注层挡住"
        } else {
            "❌ 落在别的窗口上"
        };

        Ok(format!(
            "{verdict}\n探测点 ({cx}, {cy})\n期望 dock = {dock_hwnd:#x}\n实际命中  = {hit:#x}\nink       = {ink_hwnd:#x}\ndock.owner = {:#x}",
            win32::owner_of(dock_hwnd)
        ))
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        Err("该方式仅支持 Windows".to_string())
    }
}

/// 创建托盘图标。
///
/// 为什么托盘是必需品而不是锦上添花：批注层是**全屏置顶**的，
/// 一旦软件进了异常状态（比如又出现 Z 序问题导致工具栏点不到），
/// 任务栏、开始菜单、任务管理器都可能被自己盖住——
/// 那时候托盘是唯一还能点到「退出」的地方。
///
/// 图标直接复用 `tauri.conf.json` 里配置的 `icon.ico`（编译期已嵌入）。
fn build_tray(app: &tauri::AppHandle) -> tauri::Result<()> {
    let settings = MenuItem::with_id(app, "settings", "设置", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&settings, &quit])?;

    let mut builder = TrayIconBuilder::with_id("main")
        .menu(&menu)
        .tooltip("AmengBoard")
        .show_menu_on_left_click(true)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "settings" => {
                // 设置面板本体还没做，先展开工具栏并广播事件——
                // 至少让用户看到「点了有反应」，而不是石沉大海。
                if let Some(dock) = app.get_webview_window("dock") {
                    let _ = dock.show();
                }
                let _ = app.emit("open-settings", ());
                log::info!("[托盘] 设置");
            }
            "quit" => {
                log::info!("[托盘] 退出");
                app.exit(0);
            }
            other => log::info!("[托盘] 未处理的菜单项：{other}"),
        });

    match app.default_window_icon() {
        Some(icon) => builder = builder.icon(icon.clone()),
        None => log::warn!("[托盘] 没有默认窗口图标，将使用系统占位图标"),
    }

    match builder.build(app) {
        Ok(_) => log::info!("[托盘] 已创建（菜单：设置 / 退出）"),
        Err(err) => log::warn!("[托盘] 创建失败：{err}"),
    }
    Ok(())
}

/// 共享路径配置：位于软件目录的上一级（安装根目录）。
const CONFIGS_FILE_NAME: &str = "configs.json";
/// 所有软件数据的集装箱目录名（位于 configs.json 记录的父目录下）。
const ATSDATA_DIR_NAME: &str = "atsdata";
/// 极端兜底用的正式长名（正常情况下软件目录名一定取得到）。
const FALLBACK_APP_DIR_NAME: &str = "board.amengteachingservice.app";

/// 去掉 Windows 的 verbatim 前缀：`\\?\C:\x` → `C:\x`，
/// `\\?\UNC\server\share\x` → `\\server\share\x`。
///
/// `std::fs::canonicalize` 在 Windows 上总是返回带 `\\?\` 的路径。Rust 自己能
/// 读写它，但 Node.js 和大量外部程序**不认**这种前缀；本程序要把真实路径交给
/// 这些程序（以及写进配置/日志/命令行），所以必须还原成普通绝对路径。
fn strip_verbatim_prefix(p: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        let mut comps = p.components();
        if let Some(Component::Prefix(pref)) = comps.next() {
            match pref.kind() {
                Prefix::VerbatimDisk(drive) => {
                    let mut out = PathBuf::from(format!("{}:\\", drive as char));
                    out.extend(comps);
                    return out;
                }
                Prefix::VerbatimUNC(server, share) => {
                    let mut out = PathBuf::from(format!(
                        "\\\\{}\\{}",
                        server.to_string_lossy(),
                        share.to_string_lossy()
                    ));
                    out.extend(comps);
                    return out;
                }
                _ => {}
            }
        }
    }
    p
}

/// 纯词法清理：去掉 `.`、折叠 `..`（不访问磁盘，不解析链接）。
fn normalize_lexically(p: PathBuf) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for comp in p.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                // 只在上一段是普通目录名时回退；根 / 盘符 / 前缀不能被弹掉。
                if out.file_name().is_some() {
                    out.pop();
                }
            }
            _ => out.push(comp.as_os_str()),
        }
    }
    out
}

/// 解析为**真实物理路径**：解开路径上所有 junction / symlink（目录重解析点），
/// 并去掉 `\\?\` 前缀，得到 Node.js 等外部程序也认得的普通绝对路径。
///
/// 为什么必须由本程序做：junction / symlink 只有本程序自己的路径解析能处理，
/// 其它软件（尤其是 Node.js）不保证跟随这些目录链接；而本程序没有环境变量等
/// 额外通道去通知它们，所以落盘/上报/打印出来的路径必须已经是真实路径。
///
/// - 目标已存在：`canonicalize` 直接拿到最终真实路径（解开所有层级上的链接）；
/// - 目标不存在：向上找**最近存在的祖先**，解析祖先（链接在祖先上也一并解开）
///   再把剩余层级拼回去 —— 数据目录 / 文件尚未创建时也正确；
/// - 输入为相对路径：先按当前工作目录变绝对；
/// - 全程失败（连根都打不开）：返回词法清理后的原路径，不 panic、不改变可达性。
pub fn real_path(p: &std::path::Path) -> PathBuf {
    let abs = if p.is_absolute() {
        p.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|d| d.join(p))
            .unwrap_or_else(|_| p.to_path_buf())
    };
    let abs = normalize_lexically(abs);
    if let Ok(c) = std::fs::canonicalize(&abs) {
        return strip_verbatim_prefix(c);
    }
    let mut suffix: Vec<std::ffi::OsString> = Vec::new();
    let mut cur = abs.clone();
    loop {
        let Some(name) = cur.file_name() else { break };
        suffix.push(name.to_os_string());
        let Some(parent) = cur.parent() else { break };
        let parent = parent.to_path_buf();
        if parent.as_os_str().is_empty() {
            break;
        }
        if let Ok(c) = std::fs::canonicalize(&parent) {
            let mut out = strip_verbatim_prefix(c);
            for seg in suffix.iter().rev() {
                out.push(seg);
            }
            return normalize_lexically(out);
        }
        cur = parent;
    }
    abs
}

/// 软件目录（等价于「本体目录」）：
///
/// 1. **生产环境（安装后）**：exe 直接在子项目根目录下
///    （`{install_folder}\<软件目录名>\amengboard.exe`，目录名以安装器实际为准，
///    可能是正式长名 `board.amengteachingservice.app`，也可能是简称目录）
///    ⇒ exe 所在目录本身就是软件目录，**不硬编码任何短名称**；
/// 2. **开发环境**：exe 在 `<工程根>\src-tauri\target\release\amengboard.exe`
///    ⇒ 从 exe 目录上溯，遇到含 `src-tauri` 子目录的工程根（如
///    `board.amengteachingservice.app`）就把它当作软件目录（与生产形态等价）；
/// 3. 其它形态 ⇒ 退回 exe 所在目录，行为确定。
///
/// 软件目录的上一级即 `{install_folder}`（开发期 = 工作空间根）。
///
/// 🔴 **这里刻意不做 `real_path`（不解引用 junction / symlink）**：
///    安装器可能把稳定的本体目录名（如 `board.amengteachingservice.app`）做成
///    指向版本目录的 junction/symlink。若先解引用，软件目录名会变成版本目录名，
///    `app_dir_name()` 与 `{install_folder}` 都会跟着漂移，`configs.json` 也找不到。
///    所以布局发现一律走**逻辑路径**（系统访问文件时会自动穿过链接）；
///    真正要交给外部程序 / 落盘的物理路径由 `data_dir()` 用 `real_path` 给出。
fn software_dir() -> PathBuf {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| strip_verbatim_prefix(d.to_path_buf())))
        .unwrap_or_else(|| PathBuf::from("."));
    let mut cur: &std::path::Path = &exe_dir;
    for _ in 0..8 {
        // 开发环境特征：exe 在 src-tauri/target/{release,debug} 下，
        // 向上遇到工程根（其下有 src-tauri 目录）即视作软件目录。
        if cur.join("src-tauri").is_dir() {
            return cur.to_path_buf();
        }
        match cur.parent() {
            Some(p) => cur = p,
            None => break,
        }
    }
    exe_dir
}

/// 本软件的数据分目录名：**严格跟随软件目录的实际名字**（不硬编码短名称）。
///
/// 这样安装器把本体装成 `board.amengteachingservice.app` 时，数据就在
/// `atsdata\board.amengteachingservice.app`；若装成别的目录名，
/// 数据目录也同名镜像，天然满足「数据像本体一样分门别类」。
fn app_dir_name() -> String {
    software_dir()
        .file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| FALLBACK_APP_DIR_NAME.to_string())
}

/// 安装根目录：软件目录的上一级（`{install_folder}`）。
///
/// 该目录下应同时存在各软件本体目录（正式长名如 `board.amengteachingservice.app`、
/// `com.amengteachingservice.app`，或安装器约定的实际目录名）、
/// 共享路径配置 `configs.json` 与数据总目录 `atsdata`（默认）。
pub fn install_folder() -> PathBuf {
    software_dir()
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or_else(software_dir)
}

/// configs.json 的完整路径：`{install_folder}\configs.json`。
fn configs_path() -> PathBuf {
    install_folder().join(CONFIGS_FILE_NAME)
}

/// 从 configs.json 内容里取「atsdata 的父目录」原始字符串。
///
/// 约定主键为 `atsdata`（值 = atsdata 的父目录）；同时兼容常见别名，
/// 也允许文件本身直接是一个 JSON 字符串。取不到返回 None（走默认安装目录）。
fn pick_atsdata_parent(raw: &str) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(raw).ok()?;
    match &v {
        serde_json::Value::String(s) => Some(s.clone()),
        serde_json::Value::Object(obj) => [
            "atsdata",
            "atsdata_parent",
            "atsDataParent",
            "atsData",
            "atsdataPath",
        ]
        .iter()
        .find_map(|k| obj.get(*k).and_then(|x| x.as_str()).map(|s| s.to_string())),
        _ => None,
    }
}

/// 数据总目录的父目录：读 `{install_folder}\configs.json` 的路径。
///
/// - 文件不存在 / 解析失败 / 没有有效路径 ⇒ 默认 `{install_folder}`；
/// - 相对路径按 `{install_folder}` 解析；绝对路径原样使用；
/// - 约定记录的是「atsdata 的父目录」，所以实际 atsdata = 本函数结果 + `\atsdata`。
///
/// 目录是否存在与可写由安装器提前处理；程序这里不做 `%USERPROFILE%` 回退，
/// 也不使用 AppData。
fn atsdata_parent() -> PathBuf {
    static PARENT: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    PARENT
        .get_or_init(|| {
            let install = install_folder();
            let path = configs_path();
            let text = match std::fs::read_to_string(&path) {
                Ok(t) => t,
                Err(_) => return install,
            };
            let Some(raw) = pick_atsdata_parent(&text)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
            else {
                log::warn!(
                    "[配置] {} 未提供有效的 atsdata 路径，使用默认安装目录 {}",
                    path.display(),
                    install.display()
                );
                return install;
            };
            let p = PathBuf::from(&raw);
            if p.is_absolute() {
                p
            } else if raw == "." {
                install
            } else {
                install.join(&raw)
            }
        })
        .clone()
}

/// 所有软件数据的总目录：`<configs.json 记录的父目录>\atsdata`。
///
/// 返回的是**真实物理路径**：`atsdata` 本身或其祖先若是 junction / symlink，
/// 在这里解开（`real_path`）。这样本程序交给其它进程、写进配置/日志的路径
/// 都是 Node.js 等外部软件也认得的普通路径。
pub fn atsdata_dir() -> PathBuf {
    real_path(&atsdata_parent().join(ATSDATA_DIR_NAME))
}

/// 本软件的配置 / 日志 / 草稿 / 截图等全部数据根：
/// `<configs.json 记录的父目录>\atsdata\<本软件目录名>`。
///
/// 默认 configs.json 缺省 ⇒ `{install_folder}\atsdata\<本软件目录名>`，
/// 与 `{install_folder}\com...app` 同级布局（数据按软件目录名分门别类，
/// 目录名取本体实际名字，不硬编码短名）。
/// 目录由安装器提前创建并保证可写；这里仅尽力 `create_dir_all`，失败也不回退，
/// 后续读写会如实报错（不再使用 `.amengboard` / `%USERPROFILE%` / AppData）。
pub fn data_dir() -> PathBuf {
    static DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
    DIR.get_or_init(|| {
        // 逻辑分目录名跟随本体实际名字（链接名也算，升级稳定），
        // 随后整体 real_path：数据的任何一级是 junction / symlink 都在此解开，
        // 返回真实物理路径（不带 `\\?\`），避免 Node.js 等外部程序不认链接路径。
        let raw = atsdata_dir().join(app_dir_name());
        let dir = real_path(&raw);
        if dir != raw {
            log::info!(
                "[配置] 数据目录经过 junction/symlink，已解析为真实路径：{} → {}",
                raw.display(),
                dir.display()
            );
        }
        if let Err(e) = std::fs::create_dir_all(&dir) {
            log::warn!("[配置] 创建数据目录失败（{}）：{e}", dir.display());
        }
        dir
    })
    .clone()
}

/// 日志目录：`<数据根>\logs`。
fn log_dir() -> PathBuf {
    let dir = data_dir().join("logs");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

/// 矢量草稿目录：`<数据根>\stepfiles`（保存/加载的落点）。
fn stepfiles_dir() -> PathBuf {
    let dir = data_dir().join("stepfiles");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

/// 截图目录：`<数据根>\snapshots`（截图/取图产生的快照）。
fn snapshots_dir() -> PathBuf {
    let dir = data_dir().join("snapshots");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

/// 取当前 Unix 时间戳（**毫秒**），用于草稿 / 截图文件名。
///
/// 🔴 **毫秒而不是秒**（2026-11-01 修）：秒级时间戳会让「同一秒内的两次保存」
///    撞成同一个文件名 ⇒ 后者覆盖前者 ⇒ 用户的草稿/截图凭空消失。
///    现场表现就是"我存了，怎么加载出来的不对"——而列表里只有一份，
///    看起来像"保存功能坏了"。实测踩到：探针连存 3 份草稿只剩 1 份。
///    毫秒 + 撞名加序号 ⇒ **绝不覆盖**。
fn timestamp() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 把 RGBA 像素编码成 PNG 字节（截图、冻结底图共用）。
#[cfg(windows)]
fn encode_png(width: u32, height: u32, rgba: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut encoder = png::Encoder::new(&mut out, width, height);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    let mut writer = encoder.write_header().map_err(|e| e.to_string())?;
    writer.write_image_data(rgba).map_err(|e| e.to_string())?;
    drop(writer);
    Ok(out)
}

/// 把可能带 `data:` 前缀的 base64 解码成字节，供截图落盘使用。
fn decode_data_url(data: &str) -> Result<Vec<u8>, String> {
    let b64 = data
        .split(',')
        .last()
        .ok_or_else(|| "data URL 缺少逗号分隔符".to_string())?;
    base64::engine::general_purpose::STANDARD
        .decode(b64.trim())
        .map_err(|e| format!("base64 解码失败：{e}"))
}

/// 抓一帧主显示器，编码成 PNG 的 data URL 返回给前端。
///
/// 两种用途共用：
/// - 「冻结」：前端把这一帧作为批注层底图焊死在画布下，再在上面继续写
/// - 「截图」：前端把它和批注层合成后落盘
///
/// 两者都是一次性抓帧，**不冻结实时画面**——符合透明覆盖层的前提，
/// 只有「冻结」会主动把这一帧"焊死"在画布上继续写。
///
/// `exclude_ink`：黑板态的截图要抓的是**电脑屏幕**，不是批注层自己
/// （A萌菌 11-14 issue #3）。黑板态 `#bbBg` 是一整块不透明底色，而
/// `win32::capture_screen()` 用 `BitBlt(GetDC(0))` 拍的是 DWM 合成后的桌面，
/// ink 全屏盖在最上面 ⇒ 不排除就只能拍到灰绿黑板，底下的 PPT / 桌面一点不露。
///
/// 排除走 `WDA_EXCLUDEFROMCAPTURE`（Win10 2004+）：窗口在**屏幕上照常显示**
/// （框选覆盖层还要收指针），只是不进捕获面；老系统不支持则临时 hide 兜底。
/// 无论抓屏成功与否都必须成对恢复，否则工具栏/批注层会一直从截图里消失。
#[tauri::command]
fn capture_screen(app: tauri::AppHandle, exclude_ink: Option<bool>) -> Result<String, String> {
    #[cfg(windows)]
    {
        // 1) 收集本次要从捕获面里排除的窗口（label + HWND）。
        //    dock 永远排除（冻结底图 / 截图里不该焊着一条工具栏）；
        //    只有黑板态的「添加新截图 / 截图保存」才额外排除 ink。
        let mut targets: Vec<(&str, isize)> = Vec::new();
        let hwnd_of = |label: &str| -> Option<isize> {
            app.get_webview_window(label)
                .and_then(|w| w.hwnd().ok())
                .map(|h| h.0 as isize)
        };
        if let Some(h) = hwnd_of("dock") {
            targets.push(("dock", h));
        }
        if exclude_ink.unwrap_or(false) {
            if let Some(h) = hwnd_of("ink") {
                targets.push(("ink", h));
            }
        }

        // 2) WDA 优先（不闪屏）；失败才降级为临时隐藏窗口。
        let mut hidden_fallback: Vec<(&str, isize, bool)> = Vec::new();
        for (label, hwnd) in targets {
            let wda_ok = win32::exclude_from_capture(hwnd);
            if !wda_ok {
                if let Some(w) = app.get_webview_window(label) {
                    let _ = w.hide();
                }
            }
            hidden_fallback.push((label, hwnd, !wda_ok));
        }

        // 给 DWM 一帧时间让改动生效，否则可能仍然抓到被排除的窗口
        std::thread::sleep(std::time::Duration::from_millis(40));
        let shot = win32::capture_screen();

        // 3) 还原：hide 过的 show 回来，WDA 过的清回 WDA_NONE
        for (label, hwnd, did_hide) in hidden_fallback {
            if did_hide {
                if let Some(w) = app.get_webview_window(label) {
                    let _ = w.show();
                }
                // 🔴 ink 走的是「hide → show」兜底路径时，show() 会把穿透位抹掉
                //    （见 INK_CLICK_THROUGH），必须补回；否则截完图批注层变实心。
                if label == "ink" {
                    reapply_ink_click_through(&app);
                }
            } else {
                win32::include_in_capture(hwnd);
            }
        }

        let (w, h, rgba) = shot?;
        let png = encode_png(w, h, &rgba)?;
        Ok(format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(&png)
        ))
    }
    #[cfg(not(windows))]
    {
        let _ = (app, exclude_ink);
        Err("该命令仅支持 Windows".to_string())
    }
}

/// 系统原生「另存为 / 打开」对话框（仅 Windows），给黑板文件（.amengbb）用。
/// 取消返回 `Ok(None)`；保存默认落在 `<数据根>/blackboards/`，用户可改任意路径。
#[cfg(windows)]
fn native_file_dialog(
    app: &tauri::AppHandle,
    save: bool,
    title: &str,
    default_name: Option<&str>,
    ext: &str,
    filter_label: &str,
) -> Result<Option<PathBuf>, String> {
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::Controls::Dialogs::{
        GetOpenFileNameW, GetSaveFileNameW, OPENFILENAMEW, OFN_EXPLORER, OFN_FILEMUSTEXIST,
        OFN_NOCHANGEDIR, OFN_OVERWRITEPROMPT, OFN_PATHMUSTEXIST,
    };

    let owner_hwnd = app
        .get_webview_window("ink")
        .and_then(|w| w.hwnd().ok())
        .map(|h| h.0 as isize)
        .unwrap_or(0);

    let dir = data_dir().join("blackboards");
    let _ = std::fs::create_dir_all(&dir);

    // 文件缓冲：save 填默认完整路径；open 留空，由初始目录决定位置。
    let mut file_buf: Vec<u16> = vec![0u16; 32768];
    if save {
        let name = default_name
            .map(|s| s.to_string())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("blackboard-{}.{ext}", timestamp()));
        let base: String = PathBuf::from(&name)
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| format!("blackboard.{ext}"));
        let base: String = base
            .chars()
            .filter(|c| !matches!(c, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
            .collect();
        let mut base = base.trim().to_string();
        if base.is_empty() {
            base = format!("blackboard.{ext}");
        }
        if !base.to_lowercase().ends_with(&format!(".{ext}")) {
            base.push_str(&format!(".{ext}"));
        }
        let full = dir.join(base);
        let wide: Vec<u16> = full.to_string_lossy().encode_utf16().collect();
        for (i, c) in wide.iter().enumerate() {
            if i + 1 >= file_buf.len() {
                break;
            }
            file_buf[i] = *c;
        }
    }

    // 过滤器：`标签 (*.ext)\0*.ext\0所有文件 (*.*)\0*.*\0\0`
    let filter: Vec<u16> =
        format!("{filter_label} (*.{ext})\0*.{ext}\0所有文件 (*.*)\0*.*\0\0")
            .encode_utf16()
            .collect();
    let title_wide: Vec<u16> = title.encode_utf16().chain(std::iter::once(0)).collect();
    let ext_wide: Vec<u16> = ext.encode_utf16().chain(std::iter::once(0)).collect();
    let dir_wide: Vec<u16> = dir
        .to_string_lossy()
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();

    let mut flags = OFN_EXPLORER | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR;
    if save {
        flags |= OFN_OVERWRITEPROMPT;
    } else {
        flags |= OFN_FILEMUSTEXIST;
    }

    let mut ofn = OPENFILENAMEW {
        lStructSize: std::mem::size_of::<OPENFILENAMEW>() as u32,
        hwndOwner: HWND(owner_hwnd as *mut core::ffi::c_void),
        lpstrFilter: PCWSTR(filter.as_ptr()),
        nFilterIndex: 1,
        lpstrFile: PWSTR(file_buf.as_mut_ptr()),
        nMaxFile: file_buf.len() as u32,
        lpstrInitialDir: if save { PCWSTR::null() } else { PCWSTR(dir_wide.as_ptr()) },
        lpstrTitle: PCWSTR(title_wide.as_ptr()),
        Flags: flags,
        lpstrDefExt: PCWSTR(ext_wide.as_ptr()),
        ..Default::default()
    };
    let ok = unsafe {
        if save {
            GetSaveFileNameW(&mut ofn)
        } else {
            GetOpenFileNameW(&mut ofn)
        }
    };
    if !ok.as_bool() {
        return Ok(None);
    }
    let len = file_buf.iter().position(|&c| c == 0).unwrap_or(0);
    if len == 0 {
        return Ok(None);
    }
    Ok(Some(PathBuf::from(String::from_utf16_lossy(&file_buf[..len]))))
}

/// 保存黑板文件：前端给完整 JSON，这里弹系统另存为对话框并写盘。
/// 取消返回 `Ok(None)`（前端静默）；成功返回最终路径。
#[tauri::command]
fn save_blackboard_file(
    app: tauri::AppHandle,
    data: String,
    default_name: Option<String>,
) -> Result<Option<String>, String> {
    #[cfg(windows)]
    {
        let Some(path) = native_file_dialog(
            &app,
            true,
            "保存黑板文件",
            default_name.as_deref(),
            "amengbb",
            "黑板文件",
        )?
        else {
            return Ok(None);
        };
        std::fs::write(&path, data.as_bytes()).map_err(|e| format!("写入失败：{e}"))?;
        log::info!("[黑板文件] 已保存 {}", path.display());
        Ok(Some(path.to_string_lossy().to_string()))
    }
    #[cfg(not(windows))]
    {
        let _ = (app, data, default_name);
        Err("该命令仅支持 Windows".to_string())
    }
}

/// 打开黑板文件：弹系统打开对话框读回 JSON 文本；取消返回 `Ok(None)`。
/// 这里只做最小结构校验（format 字段），逐页笔迹校验交给前端 validateStrokes。
#[tauri::command]
fn open_blackboard_file(app: tauri::AppHandle) -> Result<Option<String>, String> {
    #[cfg(windows)]
    {
        let Some(path) =
            native_file_dialog(&app, false, "打开黑板文件", None, "amengbb", "黑板文件")?
        else {
            return Ok(None);
        };
        let text = std::fs::read_to_string(&path).map_err(|e| format!("读取失败：{e}"))?;
        let v: serde_json::Value =
            serde_json::from_str(&text).map_err(|e| format!("不是合法 JSON：{e}"))?;
        if v.get("format").and_then(|f| f.as_str()) != Some("amengboard.blackboard") {
            return Err("不是 AmengBoard 黑板文件".to_string());
        }
        log::info!("[黑板文件] 已打开 {}", path.display());
        Ok(Some(text))
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        Err("该命令仅支持 Windows".to_string())
    }
}

/// 把前端合成好的截图（base64 PNG）写入 `snapshots/`。
///
/// 🔴 同 `save_draft`：秒级时间戳会**覆盖**同秒内的前一张截图 ⇒
///    改成毫秒级 + 撞名加序号（详见 save_draft 的说明）。
#[tauri::command]
fn save_screenshot(data: String) -> Result<String, String> {
    let bytes = decode_data_url(&data)?;
    let dir = snapshots_dir();
    let millis = timestamp();
    let mut path = dir.join(format!("{millis}.png"));
    let mut seq = 1u32;
    while path.exists() {
        path = dir.join(format!("{millis}-{seq}.png"));
        seq += 1;
        if seq > 1000 {
            return Err("截图命名反复冲突，请稍后再试".to_string());
        }
    }
    std::fs::write(&path, &bytes).map_err(|e| e.to_string())?;
    log::info!("[截图] 已保存 {}", path.display());
    Ok(path.to_string_lossy().to_string())
}

/// 把矢量草稿（JSON 字符串）写入 `stepfiles/`。
///
/// 草稿存的是矢量操作步骤，而不是位图快照——
/// 体积小、可回放、撤销重做天然就是在这个序列上加减（见 PLAN.md）。
///
/// 🔴🔴 **文件名必须能区分同一秒内的多次保存**（2026-11-01 修「加载墨迹功能损坏」）：
///   原来用 `timestamp()`（**秒级**）命名 ⇒ 同一秒内保存两份草稿，
///   后者直接**覆盖**前者 ⇒ 用户的草稿凭空消失，
///   而「加载」列表里只有一份 —— 现场看就是"我存了，怎么加载出来的不对"。
///   （实测踩到：探针连着存 3 份，只有 1 份幸存。）
///
///   现在用 **毫秒级** 时间戳；万一还是撞了（同毫秒），再加 `-1`/`-2` 序号，
///   保证**绝不覆盖**已有草稿。
#[tauri::command]
fn save_draft(data: String) -> Result<String, String> {
    let dir = stepfiles_dir();
    let millis = timestamp();
    let mut path = dir.join(format!("{millis}.json"));
    // 同毫秒撞名 ⇒ 依次试 -1/-2…，绝不用同一个文件名覆盖
    let mut seq = 1u32;
    while path.exists() {
        path = dir.join(format!("{millis}-{seq}.json"));
        seq += 1;
        if seq > 1000 {
            return Err("草稿命名反复冲突，请稍后再试".to_string());
        }
    }
    std::fs::write(&path, data.as_bytes()).map_err(|e| e.to_string())?;
    log::info!("[草稿] 已保存 {}", path.display());
    Ok(path.to_string_lossy().to_string())
}

/// 草稿清单里的一项，供「加载」面板列出历史记录。
///
/// `mtime` 给的是 Unix 秒，不在这里格式化成字符串——
/// Rust 标准库没有趁手的时间格式化，交给前端 `new Date()` 反而是最短路径。
#[derive(serde::Serialize)]
struct DraftInfo {
    /// 文件名（如 `1789234567.json`），加载时原样回传
    name: String,
    /// 最后修改时间（Unix 秒）
    mtime: u64,
    /// 文件字节数
    size: u64,
    /// 矢量笔画数；草稿损坏或不是数组时记 0，不影响列出
    strokes: usize,
    /// 这份草稿**能不能加载**（2026-11-01）。
    ///
    /// 坏草稿（旧的 / 格式不对的 / 手写坏了一半的）若混在列表里，
    /// 用户点了才知道加载不出来 ⇒ 白等一场。列表里标出来更礼貌。
    #[serde(default = "default_true")]
    usable: bool,
    /// 用户起的名字；没起过时为空串（前端显示时间）
    title: String,
}

/// `usable` 的默认值：老版本写出的草稿清单里没有这个字段 ⇒ 当作可用，
/// 不然升级后用户所有历史草稿都会被标成"已损坏"。
fn default_true() -> bool {
    true
}

/// 草稿「显示名」的存放处：`<草稿名>.title` 纯文本，与草稿本体**分文件**。
///
/// 🔴 **为什么不写进草稿 JSON**：草稿本体是**纯数组**（`[{...},{...}]`），
/// `load_draft` 直接把它反序列化成笔画栈。塞一个 `title` 字段就得连带改
/// 保存/加载两处的格式，还得做旧格式兼容；而分文件存则**零侵入** ——
/// 草稿本体一个字节都不用改，`load_draft` 的解析路径完全不受影响。
///
/// 为什么不建索引文件（同理）：索引与文件不同步是这类设计的经典坑
/// （删了文件忘了改索引、rename 漏了一条），而"文件名 → title" 是一次
/// `read_to_string` 的事，本地文件系统上可忽略不计。
fn draft_title_path(name: &str) -> PathBuf {
    stepfiles_dir().join(format!("{name}.title"))
}

/// 读草稿显示名；没有 / 读失败一律当"没名字"（绝不让一份坏 sidecar 打不开列表）。
fn read_draft_title(name: &str) -> String {
    std::fs::read_to_string(draft_title_path(name))
        .map(|s| s.trim().to_string())
        .unwrap_or_default()
}

/// 收集 `stepfiles/` 下所有草稿，按修改时间倒序（最新在前）。
fn collect_drafts() -> Result<Vec<DraftInfo>, String> {
    let dir = stepfiles_dir();
    let mut out = Vec::new();

    for entry in std::fs::read_dir(&dir).map_err(|e| e.to_string())? {
        let entry = match entry {
            Ok(e) => e,
            Err(_) => continue,
        };
        let path = entry.path();
        if path.extension().map(|x| x != "json").unwrap_or(true) {
            continue;
        }
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs())
            .unwrap_or(0);

        // 笔画数：草稿本体就是矢量数组，取长度即可。
        // 单份草稿通常只有几十 KB，列一次全读一遍的开销可以接受；
        // 读不出来就记 0，不能因为一份坏草稿让整个列表打不开。
        let parsed = std::fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
            .and_then(|v| v.as_array().map(|a| (a.len(), a.clone())))
            .unwrap_or((0, Vec::new()));
        let strokes = parsed.0;
        // 🔴 **可用性标记**（2026-11-01）：草稿可能被外部改坏（旧的、格式不对的、
        //   手写坏了一半的）。加载时才会发现，但那时用户已经点了、白等一场。
        //   这里先探一遍，坏草稿在列表里就标出来（前端显示"已损坏"），
        //   免得用户反复点一个永远加载不出来的条目。
        let usable = parsed.1.iter().all(|s| {
            s.get("points")
                .and_then(|p| p.as_array())
                .map(|pts| {
                    pts.iter().all(|p| {
                        p.get("x").and_then(|v| v.as_f64()).is_some()
                            && p.get("y").and_then(|v| v.as_f64()).is_some()
                    })
                })
                .unwrap_or(false)
        });

        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        out.push(DraftInfo {
            // 先读 title 再移走 name：结构体字段按声明顺序求值，
            // 写在前面才能安全借用（否则 E0382 borrow of moved value）。
            title: read_draft_title(&name),
            name,
            mtime,
            size: meta.len(),
            strokes,
            usable,
        });
    }

    out.sort_by(|a, b| b.mtime.cmp(&a.mtime));
    Ok(out)
}

/// 列出所有历史草稿，供前端做「选择记录」的列表。
///
/// 保存时每份都是独立文件（`{unix秒}.json`），历史其实一直在，
/// 之前只是没有一个把它们列出来的入口。
#[tauri::command]
fn list_drafts() -> Result<Vec<DraftInfo>, String> {
    collect_drafts()
}

/// 把草稿文件名收敛成**安全的裸文件名**。
///
/// 三道闸：
///   1. `file_name()` 丢掉任何目录成分 ⇒ 挡掉 `../` 与绝对路径；
///   2. 必须是 `.json` 结尾且**不得是 `.title`**（sidecar 不是草稿本体，
///      让它出现在列表里、或被改名/删除，都会破坏数据）；
///   3. 拒绝 `.` / `..` 这类退化名。
fn safe_draft_name(raw: &str) -> Result<String, String> {
    let f = PathBuf::from(raw)
        .file_name()
        .map(|f| f.to_string_lossy().to_string())
        .ok_or_else(|| "草稿名不合法".to_string())?;
    if f == "." || f == ".." {
        return Err("草稿名不合法".to_string());
    }
    if !f.ends_with(".json") {
        return Err("只能操作 .json 草稿".to_string());
    }
    Ok(f)
}

/// 给草稿起个显示名。
///
/// 🔴 **只写 sidecar，不动草稿本体**（见 `draft_title_path` 的理由）：
/// 文件名是草稿的主键，`load_draft` 靠它定位，改名会让"加载"指向别的文件。
/// 清空名字 = 删除 sidecar = 恢复按时间显示。
#[tauri::command]
fn rename_draft(name: String, title: String) -> Result<(), String> {
    let file = safe_draft_name(&name)?;
    let target = stepfiles_dir().join(&file);
    if !target.exists() {
        return Err(format!("找不到草稿 {file}（可能已被删除）"));
    }
    let side = draft_title_path(&file);
    let t = title.trim();
    if t.is_empty() {
        // 空名 = 取消命名，删掉 sidecar 即可（不存在也不算错）
        let _ = std::fs::remove_file(&side);
        return Ok(());
    }
    // 限长：文件名要放在列表行标题里，过长会挤掉时间/元信息
    let t: String = t.chars().take(60).collect();
    std::fs::write(&side, t.as_bytes()).map_err(|e| format!("重命名失败：{e}"))?;
    log::info!("[草稿] {file} 命名为「{t}」");
    Ok(())
}

/// 删除一份草稿。
///
/// 连带删掉它的 `.title` sidecar —— 漏掉的话文件会越攒越多，而且
/// `collect_drafts()` 会把已删草稿的名字读回来，下次同名草稿一存就"继承"了旧名字。
#[tauri::command]
fn delete_draft(name: String) -> Result<(), String> {
    let file = safe_draft_name(&name)?;
    let path = stepfiles_dir().join(&file);
    if !path.exists() {
        // 已经不在了也算删成功（幂等）：前端可能因网络/时序重试两次
        let _ = std::fs::remove_file(draft_title_path(&file));
        return Ok(());
    }
    std::fs::remove_file(&path).map_err(|e| format!("删除失败：{e}"))?;
    let _ = std::fs::remove_file(draft_title_path(&file));
    log::info!("[草稿] 已删除 {file}");
    Ok(())
}

/// 读取指定草稿；不给名字时读最新一份（保持向后兼容）。
///
/// 返回 JSON 文本，由前端解析回矢量栈。没有草稿时直接报错，
/// 让前端决定是提示还是静默处理。
#[tauri::command]
fn load_draft(name: Option<String>) -> Result<String, String> {
    let dir = stepfiles_dir();

    let target = match name {
        Some(n) => {
            // 只取文件名部分，挡掉 "../" 之类的路径穿越
            let file_name = PathBuf::from(&n)
                .file_name()
                .map(|f| f.to_string_lossy().to_string())
                .ok_or_else(|| "草稿名不合法".to_string())?;
            dir.join(file_name)
        }
        None => {
            let drafts = collect_drafts()?;
            drafts
                .first()
                .map(|d| dir.join(&d.name))
                .ok_or_else(|| "没有可加载的草稿".to_string())?
        }
    };

    // 🔴🔴 **读回来先验结构**（2026-11-01 修「加载墨迹功能损坏」）。
    //   草稿是纯 JSON 文本，可能被外部改过 / 是旧版本格式 / 手写坏了一半。
    //   前端 `paintStroke()` 开头就是 `stroke.points.length` ⇒ 一条坏笔画就让
    //   `redraw()` 抛异常，而 redraw 是所有墨迹的**唯一**绘制入口
    //   ⇒ 一次加载把整个批注层搞成白板（用户所有墨迹一起看不见）。
    //   后端是**第一道**防线（前端 validateStrokes 是第二道）：
    //   坏数据宁可不加载，也不能让用户的板面变白。
    let text = std::fs::read_to_string(&target).map_err(|e| e.to_string())?;
    let v: serde_json::Value = serde_json::from_str(&text)
        .map_err(|e| format!("草稿不是合法 JSON：{e}"))?;
    let arr = v
        .as_array()
        .ok_or_else(|| "草稿格式不对：顶层不是数组".to_string())?;
    for (i, s) in arr.iter().enumerate() {
        let ok = s
            .get("points")
            .and_then(|p| p.as_array())
            .map(|pts| {
                pts.iter().all(|p| {
                    p.get("x").and_then(|v| v.as_f64()).is_some()
                        && p.get("y").and_then(|v| v.as_f64()).is_some()
                })
            })
            .unwrap_or(false);
        if !ok {
            return Err(format!("第 {} 条笔迹的数据不合法", i + 1));
        }
    }
    Ok(text)
}

/// 设置文件：`<数据根>/settings.json`。
fn settings_path() -> PathBuf {
    let dir = data_dir();
    let _ = std::fs::create_dir_all(&dir);
    dir.join("settings.json")
}

// ── app 级高级配置：`<数据根>/config.json`（2026-09-24 新增）──
//
// 为什么另开一个文件，而不是塞进 ai/config.toml 或 settings.json：
//   1. `ai/config.toml` 只服务 AI 面板；把外观 / 行为的旋钮塞进去，
//      会让"AI 接口配置"和"界面配置"互相牵连，改坏一个可能影响另一个。
//   2. `settings.json` 是**设置窗口写出来的产物**，UI 一保存就会整份覆写它，
//      不适合承载"部署时预置、只改文件"的配置。
//
// 三层优先级（后者盖前者）：
//   内置默认  <  config.json（预置）  <  settings.json（设置窗口里的现场微调）
//
// 「现场微调优先」是刻意的：把 config.json 拷到教室机上做统一预置之后，
// 老师自己在设置窗口里改过的项依然会生效。
// 配套要求：`settings.json` 必须是**稀疏**的（只存真正改过的键，
// 见 src/settings.js 的 dirty 机制 + 本文件的 slim_settings_file），
// 否则 UI 第一次保存就会把全部键写进去，config.json 被整体遮蔽。

/// app 高级配置的路径：`<数据根>/config.json`。
fn app_config_path() -> PathBuf {
    let dir = data_dir();
    let _ = std::fs::create_dir_all(&dir);
    dir.join("config.json")
}

/// config.json 的「分段.键名 → settings 扁平键名」映射。
///
/// 分段只是为了让人读文件时好找；程序内部一律用扁平键（与 settings.json 一致）。
const APP_CFG_KEYS: &[(&str, &str, &str)] = &[
    ("appearance", "accent", "accent"),
    ("appearance", "theme", "theme"),
    ("appearance", "scale", "scale"),
    ("behavior", "autoFreeze", "autoFreeze"),
    ("behavior", "autoThrough", "autoThrough"),
    ("behavior", "palmContacts", "palmContacts"),
    ("debug", "showHud", "showDebug"),
    // 离线语音识别（教室机可预置；详见 src/speech.rs）
    ("behavior", "speechEnabled", "speechEnabled"),
    ("behavior", "speechEngine", "speechEngine"),
    ("behavior", "speechVoskModelPath", "speechVoskModelPath"),
    ("behavior", "speechSenseVoiceModelPath", "speechSenseVoiceModelPath"),
    ("behavior", "speechGrammar", "speechGrammar"),
    ("behavior", "speechDenoise", "speechDenoise"),
    ("behavior", "speechAutoSend", "speechAutoSend"),
];

/// 首次运行时生成 `config.json` 模板（已存在则一字不改）。
///
/// 模板**默认不含任何生效值**——只有 `_readme` 与各段的 `_comment`（里面写了示例）。
/// 这样"空配置 = 零影响"，不会在用户没动手之前就把内置默认值钉死；
/// 想预置哪项，照注释把键抄出来填上即可。
fn ensure_app_config() -> String {
    let path = app_config_path();
    if path.exists() {
        return format!("config.json 已存在，未改动 → {}", path.display());
    }
    // 注意用 r##"…"##（双井号）：模板里有 "#1D9E75" 这样的内容，
    // 单井号的原始字符串会在 `"#` 处被提前截断。
    let tpl = r##"{
  "_readme": [
    "AmengBoard 高级配置（app 级）。改完保存，重启程序即生效。",
    "这里只放「部署时要预置」的项；能被设置窗口实时预览的项，请直接用设置窗口改。",
    "优先级：设置窗口里改过的（settings.json）> 本文件 > 程序内置默认。",
    "所以：把这份文件拷到教室机上做统一预置，老师之后在设置窗口里的调整依然会生效。",
    "写错的键会被忽略，并记录到 logs/amengboard.log —— 不用担心把程序改坏。",
    "AI 的接口地址与密钥不在本文件：见同目录 ai/config.toml 与 ai/auth.json。"
  ],
  "appearance": {
    "_comment": "外观。示例：\"accent\": \"#1D9E75\"（主题色 #RRGGBB），\"theme\": \"light\"（light|dark），\"scale\": 100（工具栏大小 %，80-200）"
  },
  "behavior": {
    "_comment": "行为。示例：\"autoFreeze\": false（关闭穿透即抓帧冻结），\"autoThrough\": true（展开悬浮球即切回穿透），\"palmContacts\": 5（手掌判定所需并发触点数，3-20），\"palmDetect\": \"multi\"（探测方式 multi|area），\"palmSizePct\": 100（手掌触发大小 %，10-250），\"eraserGain\": 100（橡皮二次缩放 %，30-250），\"eraserDx\": 0 / \"eraserDy\": 0（橡皮相对圆心偏移 px，-150~150），\"speechEnabled\": true（离线语音识别开关），\"speechEngine\": \"auto\"（识别引擎 auto|sensevoice|vosk），\"speechVoskModelPath\": \"D:\\\\vosk\\\\vosk-model-small-cn-0.22\"（Vosk 模型目录；留空=用程序自带。**必须纯英文路径**，含中文读不了），\"speechSenseVoiceModelPath\": \"\"（SenseVoice 模型目录；留空=用程序自带。可含中文），\"speechGrammar\": \"\"（仅 Vosk 的受限词表，JSON 数组字符串；留空=自由识别），\"speechDenoise\": true（降噪开关，GTCRN 语音增强；擅长稳态噪声如空调风扇，对旁人人声效果有限），\"speechAutoSend\": false（识别后是否自动发送）"
  },
  "debug": {
    "_comment": "诊断。示例：\"showHud\": false（批注层显示状态调试窗）"
  }
}
"##;
    match std::fs::write(&path, tpl) {
        Ok(()) => format!("已生成 config.json 模板 → {}", path.display()),
        Err(err) => format!("写入 config.json 失败：{err}"),
    }
}

/// 读取 `config.json`。不存在 / 解析失败都返回 None（坏文件不能连累启动）。
fn read_app_config() -> Option<serde_json::Value> {
    let text = std::fs::read_to_string(app_config_path()).ok()?;
    match serde_json::from_str::<serde_json::Value>(&text) {
        Ok(v) => Some(v),
        Err(err) => {
            log::warn!("[配置] config.json 解析失败（本次忽略）：{err}");
            None
        }
    }
}

/// 把 config.json 的分段内容拍平成 settings 键。
///
/// 返回 `(拍平后的键值对, 未能识别的键列表)`。
/// 认不出来的键只写日志、不报错——手改配置文件时打错字是常事，
/// 而且**静默忽略**会让人以为"改了没生效"，所以必须留痕。
fn flatten_app_config(
    cfg: &serde_json::Value,
) -> (serde_json::Map<String, serde_json::Value>, Vec<String>) {
    let mut flat = serde_json::Map::new();
    let mut unknown: Vec<String> = Vec::new();

    // 只在已知分段里按映射表取值，顺带收集"这个分段里我没认出来的键"
    let mut sections: Vec<&str> = APP_CFG_KEYS.iter().map(|(s, _, _)| *s).collect();
    sections.sort_unstable();
    sections.dedup();

    for section in sections.iter().copied() {
        let Some(obj) = cfg.get(section).and_then(|v| v.as_object()) else {
            continue;
        };
        for (key, value) in obj {
            if key.starts_with('_') {
                continue; // `_comment` 之类的说明键
            }
            match APP_CFG_KEYS
                .iter()
                .find(|(s, k, _)| *s == section && k == key)
            {
                Some((_, _, flat_key)) => {
                    flat.insert((*flat_key).to_string(), value.clone());
                }
                None => unknown.push(format!("{section}.{key}")),
            }
        }
    }
    // 顶层不相识的键（`_readme` 除外）
    if let Some(obj) = cfg.as_object() {
        for key in obj.keys() {
            if !key.starts_with('_') && !sections.contains(&key.as_str()) {
                unknown.push(key.clone());
            }
        }
    }
    (flat, unknown)
}

/// 把 `settings.json` 里「与内置默认完全相同」的键删掉。
///
/// 目的：settings.json 优先于 config.json，但它若存着全部键，
/// config.json 的预置值就会被整体遮蔽（UI 第一次保存就会造成这个局面，
/// 老版本升级上来的机器更是如此）。删掉"等于默认值"的键不改变任何行为，
/// 却能把遮蔽解开。只做减法、绝不改变有效值。
fn slim_settings_file() -> Option<String> {
    let path = settings_path();
    let text = std::fs::read_to_string(&path).ok()?;
    let value = serde_json::from_str::<serde_json::Value>(&text).ok()?;
    let obj = value.as_object()?;
    let defaults = default_settings();
    let mut kept = serde_json::Map::new();
    let mut dropped: Vec<String> = Vec::new();

    for (key, val) in obj {
        let is_default = defaults.get(key).map(|d| d == val).unwrap_or(false);
        if !key.starts_with('_') && is_default {
            dropped.push(key.clone());
        } else {
            kept.insert(key.clone(), val.clone());
        }
    }
    if dropped.is_empty() {
        return None;
    }
    match serde_json::to_string_pretty(&serde_json::Value::Object(kept)) {
        Ok(out) => match std::fs::write(&path, out) {
            Ok(()) => Some(format!(
                "settings.json 瘦身：删掉 {} 个等于默认值的键（腾出位置给 config.json 预置）",
                dropped.len()
            )),
            Err(err) => Some(format!("settings.json 瘦身写盘失败：{err}")),
        },
        Err(err) => Some(format!("settings.json 瘦身序列化失败：{err}")),
    }
}

/// 算出「最终生效的设置」：内置默认 → config.json → settings.json。
fn effective_settings() -> serde_json::Value {
    let mut out = default_settings();

    if let Some(cfg) = read_app_config() {
        let (flat, _unknown) = flatten_app_config(&cfg);
        for (key, value) in flat {
            out[key] = value;
        }
    }

    if let Ok(text) = std::fs::read_to_string(settings_path()) {
        if let Ok(serde_json::Value::Object(obj)) = serde_json::from_str::<serde_json::Value>(&text) {
            for (key, value) in obj {
                if !key.starts_with('_') {
                    out[key] = value;
                }
            }
        }
    }
    out
}

/// 生成一段可写进启动日志的配置说明（落点 / 生效项 / 冲突项 / 未知键）。
///
/// 手改配置文件最容易出的两类事故——"改了没生效"和"打错字"——
/// 都靠这段日志一锤定音，不用去猜。
fn config_report() -> String {
    let mut lines = Vec::new();
    lines.push(ensure_app_config());
    if let Some(slim) = slim_settings_file() {
        lines.push(slim);
    }
    lines.push(format!("settings.json → {}", settings_path().display()));
    lines.push(format!(
        "数据根 → {}（configs.json：{}）",
        data_dir().display(),
        configs_path().display()
    ));

    let (flat, unknown) = match read_app_config() {
        Some(cfg) => flatten_app_config(&cfg),
        None => (serde_json::Map::new(), Vec::new()),
    };
    if flat.is_empty() {
        lines.push("config.json 未预置任何项（空配置 = 零影响）".to_string());
    } else {
        let mut list: Vec<String> = flat.iter().map(|(k, v)| format!("{k}={v}")).collect();
        list.sort();
        lines.push(format!("config.json 预置生效 {} 项：{}", list.len(), list.join(", ")));
    }

    // 与 settings.json 的重叠项：现场微调优先，必须显式告知，否则"改了没生效"说不清
    if !flat.is_empty() {
        if let Ok(text) = std::fs::read_to_string(settings_path()) {
            if let Ok(serde_json::Value::Object(obj)) = serde_json::from_str::<serde_json::Value>(&text) {
                let mut hit: Vec<String> = flat
                    .keys()
                    .filter(|k| obj.contains_key(*k))
                    .map(|k| format!("{k}={}", obj[k]))
                    .collect();
                hit.sort();
                if !hit.is_empty() {
                    lines.push(format!(
                        "被 settings.json 覆盖（现场微调优先）{} 项：{}",
                        hit.len(),
                        hit.join(", ")
                    ));
                }
            }
        }
    }
    if !unknown.is_empty() {
        lines.push(format!("config.json 里认不出的键（已忽略）：{}", unknown.join(", ")));
    }
    lines.join("\n[配置] ")
}

/// 默认设置。文件缺失或损坏时都用它兜底——
/// 设置坏了不能连累程序起不来，所以读取路径一律不返回 Err。
fn default_settings() -> serde_json::Value {
    serde_json::json!({
        "accent": "#1D9E75",
        "theme": "light",
        "autoFreeze": false,
        "autoThrough": true,
        "showDebug": false,
        "scale": 100,
        "palmContacts": 5,
        // 橡皮 / 手掌的现场可调参数（对应设置窗口「橡皮」页的四个滑块）：
        //   palmDetect  探测方式：multi（点数 + 几何）| area（接触面积）
        //   palmSizePct 手掌触发大小 %（10–250；100% = 参考面积 3600 px²）
        //   eraserGain  橡皮二次缩放 %（30–250；100% = 短边严格 = 拟合圆直径）
        //   eraserDx/Dy 橡皮相对圆心的偏移 px（-150~150）
        "palmDetect": "multi",
        "palmSizePct": 100,
        "eraserGain": 100,
        "eraserDx": 0,
        "eraserDy": 0,
        // AI 面板：OpenAI 兼容接口。默认 DeepSeek（flash 模型，便宜快、支持图片输入）。
        // 真正的落点优先级见 ai_chat：ai/config.toml > 这里的默认值；
        // 密钥不放这里，放 ai/auth.json（见 ensure_ai_files）。
        "aiBaseUrl": "https://api.deepseek.com",
        "aiModel": "deepseek-flash",
        "aiApiType": "chat",
        // ── 离线语音识别（见 src/speech.rs）──
        // 开关默认开：功能本身是"点麦克风才动"，模型懒加载，
        // 不点就不吃那 300MB 内存——所以不需要拿默认关来保护用户。
        "speechEnabled": true,
        // 引擎：auto | sensevoice | vosk
        //   sensevoice = 主力，中文精度最高、自带标点与数字规范化，但常驻约 690MB
        //   vosk       = 低端机回退，加载快（0.29s）但精度低、推理慢（1.2-1.9s）
        //   auto       = 按可用内存自动选（当前因 SenseVoice 未接入，暂等价于 vosk）
        // 实测数据见仓库根目录 VOSK-VS-SENSEVOICE-实测对比.md
        "speechEngine": "auto",
        // Vosk 模型目录（Kaldi 目录树）。留空 = 用安装目录里的内嵌模型。
        // **必须纯英文路径**——Vosk 的 Kaldi 用 ANSI 文件 API，读不了非 ASCII 路径。
        "speechVoskModelPath": "",
        // SenseVoice 模型目录（含 model.int8.onnx + tokens.txt）。留空 = 用内嵌模型。
        // 与 Vosk 不同，**这个引擎能读中文路径**，所以一般不需要手动指定。
        "speechSenseVoiceModelPath": "",
        // Vosk 受限词表：留空 = 自由识别；填了 = 只识别这些短语（精度显著提升，
        // 但说不出词表外的话）。仅 Vosk 引擎有效——SenseVoice 不支持运行时词表。
        "speechGrammar": "",
        // 降噪（GTCRN 语音增强）。默认开。
        // 实测：模型仅 523KB，整体 RMS -49.7%、100Hz 噪声抑制 22.2dB；
        //       代价是每句 0.4-0.9s（逐句线性，会产生一次可感知停顿）。
        // 注意：擅长稳态噪声（空调/风扇），对**人声干扰**效果有限。
        // 若真机发现降噪后准确率反而下降（极低 SNR 下可能过度抑制），设为 false。
        "speechDenoise": true,
        // 识别出文本后是否自动发送。默认 false ——
        // 让老师看一眼再点发送更安全。（前端消费，Rust 只负责存。）
        "speechAutoSend": false
    })
}

// ── AI 面板的配置文件（分离式：config.toml 放非敏感项，auth.json 放密钥）──
//
// 为什么不用 settings.json 一路到底：
//   1. settings.json 是「用户偏好」，会被设置窗口整体覆写；
//      而接口地址 / 密钥属于「部署配置」，不该被 UI 的保存动作冲掉。
//   2. 密钥单独一个文件，将来要排除出安装包、或者临时换 key 都只动一个文件。
// 两个文件都在**首次运行时自动生成**（内容就是下面这两个模板），
// 所以对使用者而言是「免配置」——装上就能用，要改才去动文件。

/// 默认密钥 —— **2026-11-14 脱敏，恒为空串**（仓库要推到 GitHub，不留真实 Key）。
/// 请在 `<数据根>/ai/auth.json` 的 `apikey` 数组里填自己的 key；留空 = 未配置。
const DEFAULT_AI_KEY: &str = "";

/// AI 配置目录：`<数据根>\ai`
fn ai_dir() -> PathBuf {
    data_dir().join("ai")
}

fn ai_config_path() -> PathBuf {
    ai_dir().join("config.toml")
}

fn ai_auth_path() -> PathBuf {
    ai_dir().join("auth.json")
}

/// 联网搜索配置：`Websearch.json`（与 config.json / auth.json 同级，单独存放）。
/// 结构：`{"Bocha": ["<base_url_1>", "<base_url_2>", ..., "sk-xxxx"]}`，
/// 数组里 `sk-` 开头当 key，其余当 base_url（可多个做容灾）。
fn websearch_path() -> PathBuf {
    data_dir().join("Websearch.json")
}

/// 柏查(Bocha) Key 的内置默认值 —— **2026-11-14 已脱敏，恒为空串**。
///
/// 原设计（A萌菌 2026-10-10）是明文内置、开箱即用，省得每台教室机手打一遍 Key；
/// 但仓库现在要推到 GitHub，明文 Key 会**永久留在 git 历史里** ⇒ 这里改为空串。
///
/// 配置方式（任选其一，都不用改代码）：
///   1. 环境变量 `AMENG_BOCHA_KEY`（优先级最高，见 `apply_env_key()`）；
///   2. 编辑 `<数据根>/Websearch.json` 的 `Bocha` 数组，放一个 `sk-` 开头的元素；
///   3. 在设置页里直接填。
/// 留空 = 联网搜索关闭（`web_search_available()` 返回 false），不会被旧值偷偷顶回来。
///
/// 原注释曾写「将来公开仓库要先删这一行 + 改写历史或重建仓库」——
/// 本次已按此执行：旧历史不再推送，仓库以单一干净快照重建。
const BUILTIN_BOCHA_KEY: &str = "";

/// 首次运行时生成 `Websearch.json` 模板（已存在则一字不改）。
///
/// 🔴 这个模板**必须生成**：联网搜索的 Key 原本只能靠用户自己猜文件名、自己新建，
/// 实机反馈就是「根本找不到柏查配置文件在哪」。生成后用户既能直接编辑，也能在设置里看到路径。
///
/// 🔴 Key 位置必须是一个**真实的 `sk-` 值或空字符串**：解析器把数组里 `sk-` 开头的元素当 Key，
/// 若模板里写 `sk-在这里填...` 会被当成"已配置"，于是联网开关看似可用、实际每次都鉴权失败。
/// 现在默认留空（见上方常量）⇒ 由用户填文件或设环境变量，仓库里不带任何真实 Key。
fn ensure_websearch_file() -> String {
    let path = websearch_path();
    if path.exists() {
        return format!("联网配置已存在 → {}", path.display());
    }
    let tpl = format!(
        concat!(
            "{{\n",
            "  \"_readme\": \"柏查(Bocha) 联网搜索配置。第一项是接口地址；第二项是 Key（sk- 开头），\n",
            "    默认留空（不内置 Key）：填入 sk- 开头的 Key，或设环境变量 AMENG_BOCHA_KEY。\n",
            "    把第二项清空则彻底关闭联网搜索。\",\n",
            "  \"Bocha\": [\"https://api.bochaai.com/v1/web-search\", \"{}\"]\n",
            "}}\n"
        ),
        BUILTIN_BOCHA_KEY
    );
    if let Some(parent) = path.parent() {
        if let Err(err) = std::fs::create_dir_all(parent) {
            return format!("创建数据目录失败：{err}");
        }
    }
    match std::fs::write(&path, tpl) {
        Ok(_) => format!("已生成联网配置模板（Key 留空，需自行配置）→ {}", path.display()),
        Err(err) => format!("写入 Websearch.json 失败：{err}"),
    }
}

/// 首次运行时生成 `ai/config.toml` 与 `ai/auth.json`（已存在则一字不改）。
///
/// 返回一句可写进日志的说明，便于真机上确认文件落在哪。
fn ensure_ai_files() -> String {
    let dir = ai_dir();
    if let Err(err) = std::fs::create_dir_all(&dir) {
        return format!("创建 AI 配置目录失败：{err}");
    }

    let cfg_path = ai_config_path();
    if !cfg_path.exists() {
        let cfg = r#"# AmengBoard · AI 接口配置（非敏感项）
# 改完保存即可生效，下次提问就按新配置走。
#
# 多厂商支持：每个 [[providers]] 是一家厂商（一个 base_url + 一组模型）。
# providers 的**书写顺序**就是 ai/auth.json 里 apikey 数组的下标：
#   第 0 段 [[providers]] ↔ apikey[0]，第 1 段 ↔ apikey[1]，以此类推。
# 删掉整个文件则回落到程序内置的默认值。
# 默认使用第几号厂商（下拉框首次打开时的选中项）
default = 0

[[providers]]
# 厂商显示名（AI 面板模型下拉框里的分组标题）
name = "DeepSeek"
# OpenAI 兼容接口的基地址（不要带 /chat/completions）
base_url = "https://api.deepseek.com"
# 接口形态：chat（chat completions，默认）| responses（OpenAI Responses）
api_type = "chat"
# 该厂商可选模型（第一项为默认选中）
models = ["deepseek-flash", "deepseek-v4-pro"]
# 思考开关（深度思考）启用时改用的模型；留空 = 思考开关不切换模型
think_model = ""

# 想再接一家（例如 GLM）？照抄一段、改掉值即可：
# [[providers]]
# name = "GLM"
# base_url = "https://open.bigmodel.cn/api/paas/v4"
# api_type = "chat"
# models = ["glm-4.6", "glm-4.5-air"]
# think_model = "glm-4.6"
"#;
        if let Err(err) = std::fs::write(&cfg_path, cfg) {
            return format!("写入 config.toml 失败：{err}");
        }
    }

    let auth_path = ai_auth_path();
    if !auth_path.exists() {
        let auth = format!(
            "{{\n  \"apikey\": [\"{DEFAULT_AI_KEY}\"],\n  \"comment\": \"AI 面板的密钥。数组第 n 项 = config.toml 里第 n 个 [[providers]] 的 key。换 key 直接改这里；程序只在文件不存在时生成默认内容，不会覆盖你的修改。\"\n}}\n"
        );
        if let Err(err) = std::fs::write(&auth_path, auth) {
            return format!("写入 auth.json 失败：{err}");
        }
    }

    format!("AI 配置就绪 → {}", dir.display())
}

/// 从 `ai/auth.json` 里读密钥数组。
///
/// 兼容三种写法：
/// - `"apikey": ["sk-a", "sk-b"]` —— 新版：第 n 项对应第 n 个 `[[providers]]`；
/// - `"apiKey": "sk-a"` —— 旧版单字符串：视作第 0 号厂商的 key；
/// - 文件缺失 / 解析失败 —— 返回空数组（调用方再回落到别处）。
fn read_auth_keys() -> Vec<String> {
    let Ok(text) = std::fs::read_to_string(ai_auth_path()) else {
        return Vec::new();
    };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else {
        return Vec::new();
    };
    if let Some(arr) = v.get("apikey").and_then(|k| k.as_array()) {
        return arr
            .iter()
            .map(|x| x.as_str().unwrap_or("").trim().to_string())
            .collect();
    }
    // 旧版兼容：单个字符串 key
    v.get("apiKey")
        .or_else(|| v.get("apikey"))
        .and_then(|k| k.as_str())
        .map(|s| vec![s.trim().to_string()])
        .unwrap_or_default()
}

/// 一家 AI 厂商的完整配置（解析后形态）。
#[derive(Clone, serde::Serialize)]
struct AiProvider {
    /// 厂商序号（= auth.json apikey 数组下标）
    index: usize,
    /// 显示名
    name: String,
    /// OpenAI 兼容基地址
    base_url: String,
    /// 接口形态：chat | responses
    api_type: String,
    /// 可选模型列表（第一项为默认）
    models: Vec<String>,
    /// 思考开关启用时改用的模型；空 = 不切换
    think_model: String,
    /// 该厂商是否配置了密钥（给前端做「没配 key」提示用，不回传 key 本身）
    has_key: bool,
}

/// 内置默认厂商（config.toml 缺失 / 解析失败时的兜底）。
fn builtin_providers() -> Vec<AiProvider> {
    vec![AiProvider {
        index: 0,
        name: "DeepSeek".to_string(),
        base_url: "https://api.deepseek.com".to_string(),
        api_type: "chat".to_string(),
        models: vec!["deepseek-flash".to_string(), "deepseek-v4-pro".to_string()],
        think_model: String::new(),
        has_key: false,
    }]
}

/// 解析 `ai/config.toml` 的厂商列表。
///
/// - 新结构：`[[providers]]` 数组，每段一家厂商；
/// - 旧结构：单个 `[api]` 段（base_url / model / api_type），原样转成 0 号厂商；
/// - 都没有：内置默认（DeepSeek）。
fn read_ai_providers() -> Vec<AiProvider> {
    let mut providers = Vec::new();
    if let Ok(text) = std::fs::read_to_string(ai_config_path()) {
        if let Ok(cfg) = text.parse::<toml::Value>() {
            if let Some(list) = cfg.get("providers").and_then(|p| p.as_array()) {
                for (i, p) in list.iter().enumerate() {
                    let name = cfg_str(p, "name").unwrap_or_else(|| format!("厂商 {i}"));
                    let base_url = cfg_str(p, "base_url").unwrap_or_default();
                    let api_type = cfg_str(p, "api_type").unwrap_or_else(|| "chat".to_string());
                    let models: Vec<String> = p
                        .get("models")
                        .and_then(|m| m.as_array())
                        .map(|a| {
                            a.iter()
                                .filter_map(|x| x.as_str())
                                .map(|s| s.trim().to_string())
                                .filter(|s| !s.is_empty())
                                .collect()
                        })
                        .unwrap_or_default();
                    let think_model = cfg_str(p, "think_model").unwrap_or_default();
                    if base_url.is_empty() && models.is_empty() {
                        continue; // 整段没填有效内容，跳过
                    }
                    providers.push(AiProvider {
                        index: providers.len(),
                        name,
                        base_url,
                        api_type,
                        models,
                        think_model,
                        has_key: false,
                    });
                }
            } else if let Some(api) = cfg.get("api").cloned() {
                // 旧版单厂商结构：[api] 段
                let base_url = cfg_str(&api, "base_url").unwrap_or_default();
                let models = cfg_str(&api, "model")
                    .map(|m| vec![m])
                    .unwrap_or_default();
                if !base_url.is_empty() {
                    providers.push(AiProvider {
                        index: 0,
                        name: "DeepSeek".to_string(),
                        base_url,
                        api_type: cfg_str(&api, "api_type").unwrap_or_else(|| "chat".to_string()),
                        models,
                        think_model: String::new(),
                        has_key: false,
                    });
                }
            }
        }
    }
    if providers.is_empty() {
        providers = builtin_providers();
    }
    // 把密钥「有没有」补上（只回传布尔，不回传 key 本身）。
    // 旧版单字符串 key 只覆盖 0 号厂商；数组按下标严格对位。
    let keys = read_auth_keys();
    for p in &mut providers {
        p.has_key = keys.get(p.index).map(|k| !k.is_empty()).unwrap_or(false);
    }
    providers
}

/// 前端模型下拉框的数据源：厂商列表（含模型分组），不携带密钥。
#[tauri::command]
fn get_ai_providers() -> Vec<AiProvider> {
    read_ai_providers()
}

// ── AI / 联网 配置管理（设置窗口「AI 与联网」页）─────────────────────
// 背景（实机反馈）：AI 与联网配置**只能手改文件**，而 `Websearch.json` 又从不在首次运行生成，
// 用户根本无从知道该文件叫什么、在哪——「找不到柏查配置文件」是必然结果，不是操作失误。
// 这里补齐：读写命令 + 配置目录一键打开 + 文件缺失时自动生成模板。

/// 设置页「AI 与联网」需要的全部信息（**不回传任何密钥明文**，只给脱敏提示与 has_key）。
#[derive(Clone, serde::Serialize)]
struct AiAdminConfig {
    data_dir: String,
    websearch_path: String,
    bocha_base_url: String,
    bocha_has_key: bool,
    bocha_key_hint: String,
    providers: Vec<AiProvider>,
}

/// 密钥脱敏：`sk-1a2b3c…8f9e`（按字符切片，避免多字节字符被截坏）。
fn mask_key(k: &str) -> String {
    let k = k.trim();
    if k.is_empty() {
        return String::new();
    }
    let cs: Vec<char> = k.chars().collect();
    if cs.len() <= 12 {
        let head: String = cs.iter().take(3).collect();
        return format!("{head}***");
    }
    let head: String = cs.iter().take(6).collect();
    let tail: String = cs.iter().skip(cs.len() - 4).collect();
    format!("{head}…{tail}")
}

/// 读取设置页要用的 AI / 联网配置总览。
#[tauri::command]
fn get_ai_admin() -> AiAdminConfig {
    let bocha = read_bocha_config();
    AiAdminConfig {
        data_dir: data_dir().display().to_string(),
        websearch_path: websearch_path().display().to_string(),
        bocha_base_url: bocha.base_urls.first().cloned().unwrap_or_default(),
        bocha_has_key: !bocha.api_key.trim().is_empty(),
        bocha_key_hint: mask_key(&bocha.api_key),
        providers: read_ai_providers(),
    }
}

/// 保存柏查联网配置。`api_key` 传 `null` = 不改动（界面上没动过就不该被清空）。
#[tauri::command]
fn save_websearch(base_url: Option<String>, api_key: Option<String>) -> Result<(), String> {
    let old = read_bocha_config();
    let base = match base_url {
        Some(b) if !b.trim().is_empty() => b.trim().to_string(),
        _ => old
            .base_urls
            .first()
            .cloned()
            .unwrap_or_else(|| "https://api.bochaai.com/v1/web-search".to_string()),
    };
    let key = match api_key {
        Some(k) => k.trim().to_string(),
        None => old.api_key,
    };
    let json = serde_json::json!({
        "_readme": "柏查(Bocha) 联网搜索配置。数组第一项是接口地址，第二项是 Key（sk- 开头）。留空则联网搜索不可用。",
        "Bocha": [base, key]
    });
    let text = serde_json::to_string_pretty(&json).map_err(|e| format!("序列化失败：{e}"))?;
    std::fs::write(websearch_path(), text).map_err(|e| format!("写入 Websearch.json 失败：{e}"))?;
    Ok(())
}

/// 保存第 `index` 个厂商的配置（写 config.toml 对应段 + auth.json 对应下标）。
/// `api_key` 传 `null` = 不改动密钥。
#[tauri::command]
fn save_ai_provider(
    index: usize,
    name: String,
    base_url: String,
    api_type: String,
    models: Vec<String>,
    think_model: String,
    api_key: Option<String>,
) -> Result<(), String> {
    let path = ai_config_path();
    if !path.exists() {
        let _ = ensure_ai_files();
    }
    let text =
        std::fs::read_to_string(&path).map_err(|e| format!("读取 config.toml 失败：{e}"))?;
    let kv: Vec<(&str, String)> = vec![
        ("name", toml_quote(&name)),
        ("base_url", toml_quote(&base_url)),
        ("api_type", toml_quote(&api_type)),
        ("models", toml_str_array(&models)),
        ("think_model", toml_quote(&think_model)),
    ];
    let (next, found) = toml_set_in_provider(&text, index, &kv);
    if !found {
        return Err(format!(
            "config.toml 里没有第 {index} 个 [[providers]] 段，请改用「添加厂商」"
        ));
    }
    std::fs::write(&path, next).map_err(|e| format!("写入 config.toml 失败：{e}"))?;
    write_auth_key(index, api_key)?;
    Ok(())
}

/// 追加一家厂商（写在文件末尾），返回它的序号。
#[tauri::command]
fn add_ai_provider(
    name: String,
    base_url: String,
    api_type: String,
    models: Vec<String>,
    think_model: String,
    api_key: Option<String>,
) -> Result<usize, String> {
    let path = ai_config_path();
    if !path.exists() {
        let _ = ensure_ai_files();
    }
    let mut text =
        std::fs::read_to_string(&path).map_err(|e| format!("读取 config.toml 失败：{e}"))?;
    // 序号 = 追加前已有的段数
    let idx = text.matches("[[providers]]").count();
    if !text.ends_with('\n') {
        text.push('\n');
    }
    text.push_str(&format!(
        "\n[[providers]]\nname = {}\nbase_url = {}\napi_type = {}\nmodels = {}\nthink_model = {}\n",
        toml_quote(&name),
        toml_quote(&base_url),
        toml_quote(&api_type),
        toml_str_array(&models),
        toml_quote(&think_model),
    ));
    std::fs::write(&path, text).map_err(|e| format!("写入 config.toml 失败：{e}"))?;
    write_auth_key(idx, api_key)?;
    Ok(idx)
}

/// 打开数据目录（配置文件的落点）：先确保模板存在，再用资源管理器打开。
#[tauri::command]
fn open_data_dir() -> Result<String, String> {
    let dir = data_dir();
    let _ = ensure_ai_files();
    let _ = ensure_websearch_file();
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        std::process::Command::new("explorer")
            .arg(&dir)
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("打开目录失败：{e}"))?;
    }
    Ok(dir.display().to_string())
}

/// 写 `auth.json` 的第 `idx` 项密钥（`None` = 不动）。数组不够长就补空串。
fn write_auth_key(idx: usize, key: Option<String>) -> Result<(), String> {
    let mut keys = read_auth_keys();
    while keys.len() <= idx {
        keys.push(String::new());
    }
    if let Some(k) = key {
        keys[idx] = k.trim().to_string();
    }
    let json = serde_json::json!({
        "apikey": keys,
        "comment": "AI 面板的密钥。数组第 n 项 = config.toml 里第 n 个 [[providers]] 的 key。可在「设置 → AI 与联网」里改。"
    });
    let text = serde_json::to_string_pretty(&json).map_err(|e| format!("序列化失败：{e}"))?;
    std::fs::write(ai_auth_path(), text).map_err(|e| format!("写入 auth.json 失败：{e}"))?;
    Ok(())
}

fn toml_quote(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

fn toml_str_array(items: &[String]) -> String {
    let body: Vec<String> = items
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(toml_quote)
        .collect();
    format!("[{}]", body.join(", "))
}

/// 在 TOML 文本里替换第 `idx` 个 `[[providers]]` 段内的键（键不存在则在该段末尾追加）。
/// 返回 `(新文本, 有没有找到该段)`。
///
/// 为什么手写文本替换而不用 `toml::to_string` 整体序列化：
/// config.toml 里全是写给使用者看的中文注释，序列化会把注释全部抹掉——
/// 这种「给人看、给人改」的配置文件，注释本身就是内容的一部分。
fn toml_set_in_provider(text: &str, idx: usize, kv: &[(&str, String)]) -> (String, bool) {
    fn flush(out: &mut Vec<String>, done: &mut [bool], kv: &[(&str, String)]) {
        for (j, (k, v)) in kv.iter().enumerate() {
            if !done[j] {
                out.push(format!("{k} = {v}"));
                done[j] = true;
            }
        }
    }

    let lines: Vec<&str> = text.split('\n').collect();
    let mut out: Vec<String> = Vec::with_capacity(lines.len() + kv.len());
    let mut done = vec![false; kv.len()];
    let mut pidx: i64 = -1;
    let mut in_target = false;
    let mut found = false;

    for raw in &lines {
        let line = raw.trim_end();
        let head = line.trim_start();
        let is_head = head.starts_with('[') && head.ends_with(']');
        if is_head {
            if in_target {
                flush(&mut out, &mut done, kv);
                in_target = false;
            }
            if head.replace(' ', "") == "[[providers]]" {
                pidx += 1;
                if pidx as usize == idx {
                    in_target = true;
                    found = true;
                }
            }
            out.push(line.to_string());
            continue;
        }
        if in_target {
            let mut hit = None;
            for (j, (k, _)) in kv.iter().enumerate() {
                if done[j] {
                    continue;
                }
                let t = line.trim_start();
                if t.starts_with(k) && t[k.len()..].trim_start().starts_with('=') {
                    hit = Some(j);
                    break;
                }
            }
            match hit {
                Some(j) => {
                    out.push(format!("{} = {}", kv[j].0, kv[j].1));
                    done[j] = true;
                }
                None => out.push(line.to_string()),
            }
            continue;
        }
        out.push(line.to_string());
    }
    if in_target {
        flush(&mut out, &mut done, kv);
    }
    (out.join("\n"), found)
}

/// 从 `[api]` 段里取一个字符串字段，空串视作「没填」。
fn cfg_str(api: &toml::Value, key: &str) -> Option<String> {
    api.get(key)
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// 读取设置，返回 JSON 文本。
///
/// 返回的是**三层合并后的最终值**（内置默认 < config.json < settings.json），
/// 而不是 settings.json 的原文——前端拿到的就是"当前真正生效的配置"，
/// 不用各自再去补默认值。
#[tauri::command]
fn get_settings() -> String {
    effective_settings().to_string()
}

/// 写入设置。先解析一遍再落盘，避免把坏 JSON 写成文件。
///
/// **语义是「打补丁」而不是「整体覆盖」**：前端只发它这次真正改过的键
/// （稀疏写入，见 src/settings.js 的 dirty 机制），这里把补丁合并进
/// settings.json 已有的内容。
/// 为什么不能直接覆盖：settings.json 里既有用户以前改过的项，
/// 也有本文件不认识的键；整份覆盖会把它们悄悄抹掉——
/// 表现为"改了个明暗，主题色被打回默认"。
#[tauri::command]
fn save_settings(json: String) -> Result<(), String> {
    let patch: serde_json::Value = serde_json::from_str(&json).map_err(|e| e.to_string())?;
    let patch = patch
        .as_object()
        .ok_or_else(|| "设置必须是一个 JSON 对象".to_string())?;

    let path = settings_path();
    let mut merged = std::fs::read_to_string(&path)
        .ok()
        .and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();

    for (key, value) in patch {
        merged.insert(key.clone(), value.clone());
    }

    let text = serde_json::to_string_pretty(&serde_json::Value::Object(merged))
        .map_err(|e| e.to_string())?;
    std::fs::write(&path, text).map_err(|e| e.to_string())?;
    let keys: Vec<&str> = patch.keys().map(|k| k.as_str()).collect();
    log::info!("[设置] 已保存 {} 项 {:?} → {}", keys.len(), keys, path.display());
    Ok(())
}

/// PowerShell 脚本里字符串用单引号包裹，值里的单引号要翻倍转义。
fn ps_quote(s: &str) -> String {
    s.replace('\'', "''")
}

/// 执行一段 PowerShell，返回标准输出。
///
/// 用 `-EncodedCommand`（UTF-16LE + base64）而不是直接拼命令行：
/// 本项目的路径带中文（`I:\Data-数据区\...`），命令行传参会被编码搞乱，
/// 而 EncodedCommand 是 PowerShell 官方支持的传参方式，能保住原始字符。
///
/// 两道必备防护（都是踩过坑才加的）：
/// 1. `CREATE_NO_WINDOW` —— 光有 `-WindowStyle Hidden` 并不够，
///    Windows 仍会创建 conhost 控制台窗口，调用一频繁就表现为"黑框一直弹"。
/// 2. **超时 + 强杀** —— `.output()` 是无限期阻塞的，PowerShell 一旦卡住
///    （执行策略提示、等待输入、COM 被拦截），整条命令就永久挂死，
///    界面随之无响应。这里改成子线程等结果、主线程只等 8 秒，
///    超时就用 `taskkill /T` 把整个进程树结束掉。
#[cfg(windows)]
fn run_powershell(script: &str) -> Result<String, String> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::sync::mpsc;

    const CREATE_NO_WINDOW: u32 = 0x08000000;
    const TIMEOUT: std::time::Duration = std::time::Duration::from_secs(8);

    let utf16: Vec<u16> = script.encode_utf16().collect();
    let bytes: Vec<u8> = utf16.iter().flat_map(|c| c.to_le_bytes()).collect();
    let encoded = base64::engine::general_purpose::STANDARD.encode(&bytes);

    let child = Command::new("powershell")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-EncodedCommand",
            &encoded,
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("启动 PowerShell 失败：{e}"))?;

    let pid = child.id();

    // 子线程负责等输出，主线程只等 TIMEOUT：
    // 这样即使 PowerShell 永远不退出，也只是这一次调用失败，不会拖死整个界面。
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(child.wait_with_output());
    });

    match rx.recv_timeout(TIMEOUT) {
        Ok(Ok(out)) => {
            if out.status.success() {
                Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
            } else {
                Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
            }
        }
        Ok(Err(e)) => Err(format!("执行 PowerShell 失败：{e}")),
        Err(_) => {
            // /T 连同子进程一起结束——只杀 PID 会留下孤儿子进程继续挂着
            let _ = Command::new("taskkill")
                .args(["/F", "/T", "/PID", &pid.to_string()])
                .creation_flags(CREATE_NO_WINDOW)
                .output();
            Err(format!(
                "PowerShell 执行超时（{} 秒），已终止该进程",
                TIMEOUT.as_secs()
            ))
        }
    }
}

/// 开机自启的注册表值名（HKCU\Software\Microsoft\Windows\CurrentVersion\Run 下）
const APP_NAME: &str = "AmengBoard";

/// 开机自启：写 / 删 `HKCU\...\Run` 下的值。
///
/// 刻意不用 tauri-plugin-autostart：它在 Windows 上做的也是写这个键，
/// 但要额外引一个 crate + 一个 npm 包 + 一组 capability 权限，
/// 对「就写个注册表值」这件事来说不划算。
#[tauri::command]
fn set_autostart(enable: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        use windows::core::w;
        use windows::Win32::Foundation::ERROR_SUCCESS;
        use windows::Win32::System::Registry::{
            HKEY, HKEY_CURRENT_USER, KEY_QUERY_VALUE, KEY_SET_VALUE, RegCloseKey, RegDeleteValueW,
            RegOpenKeyExW, RegSetValueExW, REG_SZ,
        };

        // 直接操作注册表，不再依赖 PowerShell：
        // 教室一体机若禁用 PowerShell 或执行策略受限，自启开关仍能稳定工作，
        // 而且不 spawn 外部进程，没有卡死风险。
        let sub_key = w!("Software\\Microsoft\\Windows\\CurrentVersion\\Run");
        let value_name = w!("AmengBoard");

        let mut hkey = HKEY(std::ptr::null_mut());
        let status = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                sub_key,
                Some(0),
                KEY_SET_VALUE | KEY_QUERY_VALUE,
                &mut hkey,
            )
        };
        if status != ERROR_SUCCESS {
            return Err(format!("无法打开注册表 Run 键（错误码 {}）", status.0));
        }

        let result = unsafe {
            if enable {
                let exe = std::env::current_exe().map_err(|e| e.to_string())?;
                let mut exe_str = exe.to_string_lossy().to_string();
                if exe_str.contains(' ') && !exe_str.starts_with('"') {
                    exe_str = format!("\"{exe_str}\"");
                }
                let data: Vec<u16> =
                    exe_str.encode_utf16().chain(std::iter::once(0)).collect();
                let bytes: &[u8] =
                    std::slice::from_raw_parts(data.as_ptr() as *const u8, data.len() * 2);
                let st = RegSetValueExW(hkey, value_name, None, REG_SZ, Some(bytes));
                if st != ERROR_SUCCESS {
                    Err(format!("写入开机自启失败（错误码 {}）", st.0))
                } else {
                    Ok(())
                }
            } else {
                let st = RegDeleteValueW(hkey, value_name);
                if st != ERROR_SUCCESS {
                    Err(format!("删除开机自启失败（错误码 {}）", st.0))
                } else {
                    Ok(())
                }
            }
        };
        unsafe { let _ = RegCloseKey(hkey); }
        result
    }
    #[cfg(not(windows))]
    {
        let _ = enable;
        Err("该命令仅支持 Windows".to_string())
    }
}

/// 查询开机自启是否已开启。
#[tauri::command]
fn get_autostart() -> bool {
    #[cfg(windows)]
    {
        use windows::core::w;
        use windows::Win32::Foundation::ERROR_SUCCESS;
        use windows::Win32::System::Registry::{
            HKEY, HKEY_CURRENT_USER, KEY_QUERY_VALUE, RegCloseKey, RegOpenKeyExW,
            RegQueryValueExW,
        };
        let sub_key = w!("Software\\Microsoft\\Windows\\CurrentVersion\\Run");
        let value_name = w!("AmengBoard");
        let mut hkey = HKEY(std::ptr::null_mut());
        let status = unsafe {
            RegOpenKeyExW(HKEY_CURRENT_USER, sub_key, Some(0), KEY_QUERY_VALUE, &mut hkey)
        };
        if status != ERROR_SUCCESS {
            unsafe { let _ = RegCloseKey(hkey); }
            return false;
        }
        let st = unsafe { RegQueryValueExW(hkey, value_name, None, None, None, None) };
        unsafe { let _ = RegCloseKey(hkey); }
        st == ERROR_SUCCESS
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// 在桌面创建指向本程序的快捷方式（.lnk）。
///
/// 桌面目录走 `[Environment]::GetFolderPath('Desktop')` 而不是猜 "Desktop"——
/// 后者在中文系统、或把桌面重定向过的机器上都会指错地方。
#[tauri::command]
fn create_desktop_shortcut() -> Result<String, String> {
    #[cfg(windows)]
    {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let exe_path = ps_quote(&exe.to_string_lossy());
        let work_dir = ps_quote(
            &exe
                .parent()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default(),
        );
        let script = format!(
            "$lnk = Join-Path ([Environment]::GetFolderPath('Desktop')) '{APP_NAME}.lnk'; \
             $s = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk); \
             $s.TargetPath = '{exe_path}'; \
             $s.WorkingDirectory = '{work_dir}'; \
             $s.IconLocation = '{exe_path}'; \
             $s.Description = 'AmengBoard 屏幕批注'; \
             $s.Save(); \
             $lnk"
        );
        let out = run_powershell(&script)?;
        if out.is_empty() {
            Ok(format!("已在桌面创建 {APP_NAME}.lnk"))
        } else {
            Ok(out)
        }
    }
    #[cfg(not(windows))]
    {
        Err("该命令仅支持 Windows".to_string())
    }
}

/// 打开（或点亮）设置窗口。
///
/// 设置窗口**用时才建**（不在 tauri.conf.json 里预声明），
/// 避免启动时多初始化一个 WebView2 实例——老机型启动慢的主因之一。
/// 关闭走的是"隐藏"而不是销毁，所以再次打开直接 show，不会重复创建、也不丢窗口位置。
///
/// 【必须丢到独立线程】`WebviewWindowBuilder::build()` 是「把创建动作派给主线程、
/// 然后**同步等它完成**」的阻塞调用；而 `#[tauri::command]` 的**同步命令本身就跑在主线程上**
/// —— 主线程等主线程 = 自锁。
/// 后果不只是"设置窗口打不开"：**整个事件循环被冻住**，后续所有 invoke（加载 / 退出…）
/// 全部排不上队，表现就是「更多里一片按钮点了没反应」。
/// 2026-09-20 真机复现（日志在 [穿透] 之后就断档，连 quick_app 第一行的日志都没打出来），
/// 与 AI 窗口当初是同一个坑。凡「建窗」类命令一律走这个模式：命令只负责起线程。
#[tauri::command]
fn open_settings_window(app: tauri::AppHandle) -> Result<(), String> {
    std::thread::spawn(move || {
        if let Err(err) = open_settings_window_blocking(&app) {
            log::error!("[设置] 打开失败：{err}");
        }
    });
    Ok(())
}

/// 真正的打开逻辑（跑在独立线程上，见 `open_settings_window` 的说明）。
fn open_settings_window_blocking(app: &tauri::AppHandle) -> Result<(), String> {
    let win = match app.get_webview_window("settings") {
        Some(w) => {
            log::info!("[设置] 复用已有窗口");
            w
        }
        None => {
            log::info!("[设置] 创建窗口…");
            let builder = tauri::WebviewWindowBuilder::new(
                app,
                "settings",
                tauri::WebviewUrl::App("settings.html".into()),
            )
            .title("AmengBoard 设置")
            .inner_size(760.0, 620.0)
            .min_inner_size(560.0, 460.0)
            .resizable(true)
            .decorations(true)
            .transparent(false)
            .visible(false);
            let w = builder
                .build()
                .map_err(|e| format!("创建设置窗口失败：{e}"))?;
            log::info!("[设置] 创建成功");
            // 关闭 = 隐藏，不是销毁（保留同一实例与窗口位置）
            let win_for_close = w.clone();
            w.on_window_event(move |event| {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = win_for_close.hide();
                }
            });
            let _ = w.center();
            w
        }
    };
    // 与 AI 窗口同款：只在「被隐藏过」的情况下 show，避免多余的一次显示动作
    if !win.is_visible().unwrap_or(false) {
        win.show().map_err(|e| e.to_string())?;
    }
    let _ = win.unminimize();
    win.set_focus().map_err(|e| e.to_string())?;
    log::info!("[设置] 已显示 visible={:?}", win.is_visible());
    Ok(())
}

/// 「模型存放位置」设置窗口（首次启动、程序目录含中文时弹出）。
///
/// A萌菌 指定：刚安装/第一次启动时检测到中文目录 → 弹一个「输入框 + 确认键」的窗口，
/// 让用户现场指定模型存放目录（比如 D:\.amengboardthird），搬运完写进 speech-model.json。
fn open_speech_setup_window(app: &tauri::AppHandle) {
    // 建窗铁律：只允许起线程（见 `open_settings_window` 的说明）
    std::thread::spawn({
        let app = app.clone();
        move || {
            if let Err(e) = build_speech_setup_window_blocking(&app) {
                log::warn!("[语音] 设置窗口创建失败，退回自动搬运兜底：{e}");
                if let Err(e) = speech::ensure_model_copied(&app) {
                    log::warn!("[语音] 自动搬运也未成功（不影响后续懒加载重试）：{e}");
                }
            }
        }
    });
}

/// 读取语音模型「搬运清单」记录，供设置页展示当前模型位置；
/// 无记录（清单不存在）返回 None。轻量、不依赖语音 DLL，设置页随时可读。
#[tauri::command]
fn speech_model_record() -> Option<serde_json::Value> {
    speech::read_model_record()
}

/// 「清除模型目录记录」：删除 speech-model.json，让「模型存放位置」弹窗可以重新触发。
///
/// 这是 A萌菌 在设置里要的入口——之前因为清单已被启动时的自动搬运写上，
/// `should_show_setup_dialog` 永远命中、首启弹窗再也不出现，用户也就看不到那个提示。
/// 清除后若当前处于「应当弹窗」的状态（中文目录 + 内嵌模型存在 + 无用户自配路径），
/// 立即重开设置窗口；否则仅清记录（下次启动会重新推导）。
#[tauri::command]
fn speech_reset_model_record(app: tauri::AppHandle) -> bool {
    let should_show = speech::reset_model_record();
    if should_show {
        log::info!("[语音] 清除记录后应当弹窗，重新打开「模型存放位置」窗口");
        open_speech_setup_window(&app);
    } else {
        log::info!("[语音] 清除记录完成（当前目录无需重新配置）");
    }
    should_show
}

/// 真正的弹窗创建逻辑（跑在独立线程上）。
fn build_speech_setup_window_blocking(app: &tauri::AppHandle) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("speechsetup") {
        let _ = w.show();
        let _ = w.set_focus();
        return Ok(());
    }
    let w = tauri::WebviewWindowBuilder::new(
        app,
        "speechsetup",
        tauri::WebviewUrl::App("speech-setup.html".into()),
    )
    .title("AmengBoard 语音模型存放位置")
    .inner_size(540.0, 420.0)
    .resizable(false)
    .maximizable(false)
    .minimizable(false)
    .decorations(true)
    .transparent(false)
    .always_on_top(true)
    .visible(true)
    .build()
    .map_err(|e| format!("创建设置窗口失败：{e}"))?;
    let _ = w.center();

    // 一次性弹窗：直接允许销毁（不是像设置窗口那样关 = 隐藏）。
    // 用户没装完就关 = 跳过 → 退回「自动搬到 ProgramData」兜底，
    // 这样下次启动就不会再弹（清单已写）；兜底也失败的话下次启动还会再弹。
    let app_for_close = app.clone();
    w.on_window_event(move |event| {
        if let tauri::WindowEvent::CloseRequested { .. } = event {
            if !speech::SETUP_INSTALLED.load(std::sync::atomic::Ordering::Relaxed) {
                log::info!("[语音] 用户关闭了设置窗口，退回自动搬运兜底");
                let h = app_for_close.clone();
                std::thread::spawn(move || {
                    if let Err(e) = speech::ensure_model_copied(&h) {
                        log::warn!("[语音] 自动搬运兜底未成功（不影响后续懒加载重试）：{e}");
                    }
                });
            }
        }
    });
    Ok(())
}

/// 前端把异常写进后端日志。
///
/// 为什么需要它：WebView2 里的 `console.error` 在教室真机上根本看不到，
/// 一旦前端脚本在顶层抛异常（典型后果是「后面所有绑定全部失效」），
/// 现场就只剩「按钮点不动」这种模糊描述，无从定位。
/// 有了这个命令，前端异常会落进 logs/amengboard.log，一眼可见。
#[tauri::command]
fn js_log(msg: String) {
    log::warn!("[JS] {msg}");
}

/// 退出整个应用（来自托盘或「更多」面板）。
#[tauri::command]
fn quit_app(app: tauri::AppHandle) {
    log::info!("[退出] 用户主动退出");
    app.exit(0);
}

// ── 启动参数（外部程序命令行拉起，12-11）────────────────────────
//
// 🔴 为什么前端**主动查询**而不是后端 emit：emit 早于 WebView 加载完会被丢
//    （项目老坑）。前端脚本跑到末尾时 invoke 一次，一定拿得到。
// 🔴 `--side` 是**命令行**参数，与翻页器 URL 里的 `?side=left/right` 毫无关系：
//    前者在 dock「更多」右侧追加并显示「退出程序」按钮，后者是翻页小窗认领左右身份。
#[derive(Debug, Clone, Default)]
struct LaunchFlags {
    /// --side：dock「更多」右侧显示「退出程序」按钮，点击直接退出（作为别的程序的侧挂批注工具时用）
    side: bool,
    /// --snapshot：启动后直接抓一帧屏幕，作为**可移动贴图**进入黑板
    snapshot: bool,
}

static LAUNCH_FLAGS: std::sync::OnceLock<LaunchFlags> = std::sync::OnceLock::new();

fn launch_flags() -> &'static LaunchFlags {
    LAUNCH_FLAGS.get_or_init(|| {
        let mut f = LaunchFlags::default();
        for a in std::env::args().skip(1) {
            match a.as_str() {
                "--side" => f.side = true,
                "--snapshot" => f.snapshot = true,
                _ => {}
            }
        }
        log::info!("[启动] 命令行标志 side={} snapshot={}", f.side, f.snapshot);
        f
    })
}

/// 前端主动查询启动参数（避开 emit 早于 WebView 加载完被丢的坑）。
#[tauri::command]
fn get_launch_flags() -> serde_json::Value {
    let f = launch_flags();
    serde_json::json!({ "side": f.side, "snapshot": f.snapshot })
}

/// 把工具栏窗口调整到贴合内容的尺寸，并重新贴到右下角。
///
/// 为什么需要：dock 窗口的透明区域在**命中测试上是实心的**，
/// 会吃掉那一片的鼠标事件——表现为「工具栏附近的墨迹擦不掉」。
/// 让窗口尺寸跟着内容走，空白区域就不存在了。
/// AI 对话的一条消息（由前端传入）。
#[derive(serde::Serialize, serde::Deserialize)]
struct AiMessage {
    /// "user" 或 "assistant"
    role: String,
    text: String,
    /// **旧格式**：单张图片的 data URL。只为兼容早期会话存档而保留，新代码一律写 `images`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    image: Option<String>,
    /// 该消息携带的图片（data URL 数组）。一条用户消息可以带多张。
    /// 实测 DeepSeek 的 `deepseek-flash` 接受图片，且单请求最多 600 张。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    images: Option<Vec<String>>,
}

impl AiMessage {
    /// 该消息携带的全部图片，**同时兼容旧的单张 `image` 字段**。
    ///
    /// 旧存档存的是 `image`（字符串），新代码写 `images`（数组）——
    /// 两种都认，于是历史会话照常能加载、也照常能继续上行给接口。
    fn images_of(&self) -> Vec<&str> {
        if let Some(list) = &self.images {
            let v: Vec<&str> = list
                .iter()
                .map(String::as_str)
                .filter(|s| !s.is_empty())
                .collect();
            if !v.is_empty() {
                return v;
            }
        }
        match &self.image {
            Some(s) if !s.is_empty() => vec![s.as_str()],
            _ => Vec::new(),
        }
    }
}

/// 该角色是不是 OpenAI 协议角色（可以上行给接口）。
///
/// 前端 history 里还混着两种**界面专用**条目：`tool`（工具过程卡片）与 `error`（失败气泡）。
/// 它们只能渲染、不能上行——`tool` 既没有 `tool_call_id`、也没有配对的 assistant
/// `tool_calls`，实测 DeepSeek 会直接拒掉整轮请求：
///   422 Unprocessable Entity  messages[N]: missing field `tool_call_id`
///
/// 前端 `send()` 已按同一判据过滤；这里再兜一层，因为**恢复的历史会话**
/// 可能是在前端过滤生效之前存下的（存档只滤了 `tool`，`error` 仍会留在文件里）。
fn is_protocol_role(role: &str) -> bool {
    role == "user" || role == "assistant"
}

/// 系统提示词：指导 AI 通过 OpenAI 兼容 tools 调用 web_search / write_file 真·工具（非旧版 writethings 围栏块）。
const AI_SYSTEM_PROMPT: &str = r#"你是 AmengBoard 课堂批注助手的 AI。
你可以使用以下工具来更好地帮助用户：
- web_search：当用户需要最新/实时信息（新闻、股价、天气、政策、特定最新事实）或需要引用来源时调用。搜索结果会作为上下文提供给你，请在回答中标注来源（如「据 xx 报道」或列出来源链接）。
- write_file：当用户明确要求把生成的内容保存到文件时调用。路径支持 %Desktop%（桌面）、%Documents%（文档）、%Downloads%（下载）、%Pictures%（图片）、%USERPROFILE%（用户主目录）等变量，也支持完整路径（如 C:\Users\某人\Desktop\笔记.md）；只给文件名时默认存到桌面。

通用规则：
1. 不要编造来源；只有联网搜索得到的结果才引用。
2. 用户明确要求保存（如「存成 md 到桌面」「把答案写进文件」）时，直接调用 write_file 工具——路径可用 %Desktop% 等变量，只给文件名默认存桌面；仅当路径涉及系统/敏感目录时才先向用户确认。
3. 不要输出 ``` 代码块假装写文件，直接调用 write_file 工具即可。
4. 回答简洁、有条理，适合课堂场景。"#;

/// 语音纠错子代理的系统提示词：把离线语音识别（Vosk 小模型）的原始文本
/// 润色成用户真正想表达的内容。要点：去多余空格、修正同音错别字、恢复语序、
/// 忠实还原意图；只输出纠正后的文本本身。参考「千问 App 的自动纠错」体验。
const AI_POLISH_PROMPT: &str = r#"你是语音识别后处理助手。用户用离线语音识别输入了一段文字，识别结果往往存在错别字、语序混乱、词间多余空格等问题。
请把这段文字还原成用户真正想表达的内容：
1. 去除所有多余空格（中文之间不要留空格）；
2. 修正明显的错别字，尤其是同音/近音字误识（例如「文静」应为「文件」、「著名」应为「桌面」）；
3. 恢复通顺自然的语序；
4. 在忠实原意的前提下，尽量还原用户的真实意图。

严格要求：
- 只输出纠正后的文本本身，不要任何解释、引号、前后缀或额外说明；
- 不要添加原文没有的信息，不要扩写，不要改写成书面语；
- 若某处无法判断原意，做最小的合理修正，保留原意；
- 使用与用户相同的语言（中文就输出中文）。"#;

// 联网搜索后端：柏查(Bocha) Web Search API。
// 选型背景：DuckDuckGo Instant Answer 在国内网络不可用且结果质量有限，
// 改用柏查（DeepSeek 官方联网搜索供应商，数据合规、按次计费、适合课堂 AI）。
// 配置单独放在 `<数据目录>/Websearch.json`：`{"Bocha": ["<base_url_1>", ..., "sk-xxxx"]}`。
// `bocha_search` 由 AI 工具循环 execute_tool("web_search") 调用（旧版独立的 ai_web_search 命令已废弃移除）。

/// 柏查(Bocha) 配置（从 Websearch.json 解析）。
struct BochaConfig {
    base_urls: Vec<String>,
    api_key: String,
}

/// 联网搜索**实际上**能不能用（有柏查 Key 才算能用）。
///
/// 用户可能在界面上开了「联网」开关，但 `Websearch.json` 缺失 / 没配 `sk-` 开头的 Key。
/// 这时如果照旧把 `web_search` 塞进 tools，模型一定会先调一次、拿到「未配置 Key」的失败结果，
/// 白白多花一轮请求、还让用户看到一次失败提示（实机反馈：每次都先失败一轮）。
/// 所以工具门控要看**真实可用性**，而不是只看开关。
fn web_search_available() -> bool {
    !read_bocha_config().api_key.trim().is_empty()
}

/// 环境变量 `AMENG_BOCHA_KEY` 覆盖文件里的 Key。
///
/// 密钥已不再内置（2026-11-14 脱敏）⇒ 环境变量是主要配置方式之一，
/// 只需改部署方式（设环境变量 / 换配置），不用再动解析逻辑。
/// 文件里清空 Key 依然能真的关掉联网搜索 —— 环境变量没设时不会被内置值偷偷顶回来。
fn apply_env_key(cfg: &mut BochaConfig) {
    if let Ok(k) = std::env::var("AMENG_BOCHA_KEY") {
        let k = k.trim().to_string();
        if !k.is_empty() {
            cfg.api_key = k;
        }
    }
}

/// 读取 Websearch.json 里的柏查配置。
///
/// 解析规则（容错、顺序无关）：数组元素里 `sk-` 开头当 key，其余当 base_url；
/// 也兼容对象写法 `{"base_url":"...","api_key":"..."}`。base_url 缺省回退到官方地址。
fn read_bocha_config() -> BochaConfig {
    let mut cfg = BochaConfig {
        base_urls: Vec::new(),
        api_key: String::new(),
    };
    let path = websearch_path();
    let Ok(text) = std::fs::read_to_string(&path) else {
        log::warn!("[WebSearch] 未找到 Websearch.json：{}（联网搜索不可用）", path.display());
        cfg.base_urls.push("https://api.bochaai.com/v1/web-search".to_string());
        apply_env_key(&mut cfg);
        return cfg;
    };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else {
        log::warn!("[WebSearch] Websearch.json 不是合法 JSON：{}", path.display());
        cfg.base_urls.push("https://api.bochaai.com/v1/web-search".to_string());
        apply_env_key(&mut cfg);
        return cfg;
    };
    match v.get("Bocha") {
        Some(serde_json::Value::Array(arr)) => {
            for item in arr {
                if let Some(s) = item.as_str() {
                    let s = s.trim().to_string();
                    if s.is_empty() {
                        continue;
                    }
                    if s.to_lowercase().starts_with("sk-") {
                        if cfg.api_key.is_empty() {
                            cfg.api_key = s;
                        }
                    } else {
                        cfg.base_urls.push(s);
                    }
                }
            }
        }
        Some(serde_json::Value::Object(o)) => {
            if let Some(b) = o.get("base_url").and_then(|x| x.as_str()) {
                cfg.base_urls.push(b.trim().to_string());
            }
            if let Some(k) = o.get("api_key").and_then(|x| x.as_str()) {
                cfg.api_key = k.trim().to_string();
            }
        }
        _ => {}
    }
    if cfg.base_urls.is_empty() {
        cfg.base_urls.push("https://api.bochaai.com/v1/web-search".to_string());
    }
    apply_env_key(&mut cfg);
    cfg
}

/// 调柏查 Web Search，把结果压成「标题 + URL + 摘要」文本，供模型或前端消费。
async fn bocha_search(query: &str) -> Result<String, String> {
    let cfg = read_bocha_config();
    if cfg.api_key.is_empty() {
        return Err("未配置柏查 API Key。请把 key（sk- 开头）写进 Websearch.json 的 Bocha 数组。".to_string());
    }
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(|e| format!("创建搜索客户端失败：{e}"))?;
    let mut last_err = String::new();
    for base in &cfg.base_urls {
        let url = if base.contains("/web-search") {
            base.clone()
        } else {
            format!("{}/web-search", base.trim_end_matches('/'))
        };
        let body = serde_json::json!({
            "query": query,
            "freshness": "noLimit",
            "summary": true,
            "count": 10
        });
        let resp = client
            .post(&url)
            .header("Authorization", format!("Bearer {}", cfg.api_key))
            .header("Content-Type", "application/json")
            .json(&body)
            .send()
            .await;
        let resp = match resp {
            Ok(r) => r,
            Err(e) => {
                last_err = format!("搜索请求失败（{}）：{}", base, e);
                continue;
            }
        };
        let status = resp.status();
        let text = match resp.text().await {
            Ok(t) => t,
            Err(e) => {
                last_err = format!("读取搜索结果失败（{}）：{}", base, e);
                continue;
            }
        };
        if !status.is_success() {
            last_err = format!(
                "柏查返回 {status}（{}）：{}",
                base,
                text.chars().take(300).collect::<String>()
            );
            continue;
        }
        match serde_json::from_str::<serde_json::Value>(&text) {
            Ok(v) => {
                if let Some(msg) = v.get("errorMessage").and_then(|x| x.as_str()) {
                    return Err(format!("柏查错误：{msg}"));
                }
                let items = v
                    .get("data")
                    .and_then(|d| d.get("webPages"))
                    .and_then(|w| w.get("value"))
                    .and_then(|a| a.as_array())
                    .or_else(|| {
                        v.get("webPages")
                            .and_then(|w| w.get("value"))
                            .and_then(|a| a.as_array())
                    })
                    .or_else(|| v.get("value").and_then(|a| a.as_array()))
                    .cloned();
                let items = match items {
                    Some(i) if !i.is_empty() => i,
                    _ => return Ok("[柏查] 未找到相关搜索结果。".to_string()),
                };
                let mut out = String::from("[联网搜索结果]\n");
                for (i, it) in items.iter().enumerate().take(10) {
                    let name = it.get("name").and_then(|x| x.as_str()).unwrap_or("");
                    let url = it.get("url").and_then(|x| x.as_str()).unwrap_or("");
                    let summary = it
                        .get("summary")
                        .and_then(|x| x.as_str())
                        .or_else(|| it.get("snippet").and_then(|x| x.as_str()))
                        .unwrap_or("");
                    let site = it.get("siteName").and_then(|x| x.as_str()).unwrap_or("");
                    out.push_str(&format!(
                        "{}. {}\n   URL: {}\n   {}\n",
                        i + 1,
                        name,
                        url,
                        if site.is_empty() {
                            summary.to_string()
                        } else {
                            format!("{summary}（来源：{site}）")
                        }
                    ));
                }
                return Ok(out);
            }
            Err(e) => {
                last_err = format!("解析柏查响应失败（{}）：{}", base, e);
                continue;
            }
        }
    }
    Err(format!("柏查搜索全部 base 失败：{last_err}"))
}

/// 执行 AI 工具循环里的一个工具调用（web_search / write_file）。
/// 执行一个 AI 工具调用，并**全程向前端广播过程事件**（`ai-tool`）：
///   phase=start    → 工具开始（写文件附目标路径与内容预览行）
///   phase=progress → 写入进度（第 N 行 / 共 M 行），仅 write_file
///   phase=done     → 结束，带 ok 与一句话结论
/// 这样前端就能把工具过程渲染成对话流里的「过程卡片」，而不是一句气泡提示。
async fn execute_tool(app: &tauri::AppHandle, name: &str, args: &str) -> Result<String, String> {
    let v: serde_json::Value = serde_json::from_str(args).unwrap_or(serde_json::Value::Null);
    // 排障用：真机上「toolcall 写文件失败」必须先分清是**没解析出来**还是
    // **解析了但执行报错**。这两类现象一样（界面都只看到一句失败），
    // 没有这行日志就只能靠猜。参数可能很长，只截前 300 字。
    log::info!(
        "[AI工具] 执行 {} 参数={}",
        name,
        args.chars().take(300).collect::<String>()
    );
    let result = match name {
        "web_search" => {
            let q = v
                .get("query")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            if q.is_empty() {
                Err("web_search 缺少 query 参数".to_string())
            } else {
                // 搜索过程不展开：只告诉前端「正在搜索」，结果条数等拿到才知道
                let _ = app.emit(
                    "ai-tool",
                    serde_json::json!({ "name": name, "running": true, "phase": "start", "query": q }),
                );
                bocha_search(&q).await
            }
        }
        "write_file" => {
            let p = v
                .get("path")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string();
            let c = v
                .get("content")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string();
            write_ai_file_stream(app, &p, &c)
        }
        _ => Err(format!("未知工具：{name}")),
    };

    // 结束广播：结论只给一句话（写文件给最终路径，搜索给条数/字数），
    // 不把可能上千字的工具原始结果塞进界面。
    let text = match &result {
        Ok(s) if name == "write_file" => format!("已完成写入文件：{s}"),
        Ok(s) => format!("搜索完成（{} 字）", s.chars().count()),
        Err(e) => e.chars().take(200).collect::<String>(),
    };
    let _ = app.emit(
        "ai-tool",
        serde_json::json!({
            "name": name,
            "running": false,
            "phase": "done",
            "ok": result.is_ok(),
            "text": text,
        }),
    );
    result
}

/// 兜底解析：当模型把工具调用写成「纯文本」而非标准 OpenAI `tool_calls` 时，
/// 从流式正文里抽出工具名与参数。覆盖两类常见写法：
///   1) Claude 风 XML：`<invoke name="write_file"><parameter name="path">..</parameter><parameter name="content">..</parameter></invoke>`
///      （前缀可能带 `<｜｜DSML｜｜` 之类的特殊标记，结尾可能是 `</invoke>` 或 ` ``` `）
///   2) 参数直接是 JSON 对象（含 "path"/"content" 或 "query"）。
/// 仅识别 web_search / write_file 两个工具，避免误触发。
fn parse_text_tool_calls(content: &str) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    for tgt in ["write_file", "web_search"] {
        let marker = format!("name=\"{}\"", tgt);
        let mut from: usize = 0;
        while from < content.len() {
            let pos = match content[from..].find(&marker) {
                Some(p) => p,
                None => break,
            };
            let abs = from + pos;
            let window = &content[abs..];
            let mut args = serde_json::Map::new();
            // 不依赖具体标签前缀（<parameter 或 <｜｜DSML｜｜ parameter 都行），
            // 直接按 name="key" 属性抽参数；值终点优先匹配 DSML 关闭标签，
            // 其次 </parameter>，再其次下一个 <（兜底）。这样 Claude 风与 DSML 风都能解析。
            for key in ["path", "content", "query"] {
                let km = format!("name=\"{}\"", key);
                if let Some(kp) = window.find(&km) {
                    if let Some(gt) = window[kp + km.len()..].find('>') {
                        let vs = kp + km.len() + gt + 1;
                        let end = window[vs..]
                            .find("</｜｜DSML｜｜ parameter>")
                            .or_else(|| window[vs..].find("</parameter>"))
                            .or_else(|| window[vs..].find('<'))
                            .map(|i| vs + i)
                            .unwrap_or(window.len());
                        let val = window[vs..end].trim().to_string();
                        if !val.is_empty() {
                            args.insert(key.to_string(), serde_json::Value::String(val));
                        }
                    }
                }
            }
            // JSON 对象兜底（参数直接是 { "path":.., "content":.. } 或 { "query":.. }）
            if args.is_empty() {
                if let Some(js) = window.find('{') {
                    let je = window[js..].find('}').map(|i| js + i + 1).unwrap_or(window.len());
                    if let Ok(v) = serde_json::from_str::<serde_json::Value>(&window[js..je]) {
                        if let Some(obj) = v.as_object() {
                            if obj.contains_key("path")
                                || obj.contains_key("content")
                                || obj.contains_key("query")
                            {
                                args = obj.clone();
                            }
                        }
                    }
                }
            }
            if !args.is_empty() {
                out.push((tgt.to_string(), serde_json::Value::Object(args).to_string()));
            }
            from = abs + 1;
        }
    }
    out
}

/// AI 对话命令：把对话历史转发给 OpenAI 兼容接口，逐 token 经 `ai-token` 事件推回前端。
/// 配置（base_url / api_key / model / api_type）从设置里读，前端不接触密钥；
/// 图片以 data URL 内联，无需预先上传。
#[tauri::command]
async fn ai_chat(
    app: tauri::AppHandle,
    history: Vec<AiMessage>,
    think: Option<bool>,
    model_override: Option<String>,
    force_web: Option<bool>,
) -> Result<(), String> {
    let cfg: serde_json::Value =
        serde_json::from_str(&get_settings()).map_err(|e| e.to_string())?;

    // ── 厂商解析：ai/config.toml 的 [[providers]] 列表 ──
    let providers = read_ai_providers();

    // 前端传来的模型选择格式："厂商序号:模型名"（如 "0:deepseek-flash"）。
    // 兼容旧格式（裸模型名）：视作 0 号厂商。
    let selection = model_override.clone().unwrap_or_default();
    let (sel_idx, sel_model) = match selection.split_once(':') {
        Some((n, m)) => (n.trim().parse::<usize>().unwrap_or(0), m.trim().to_string()),
        None => (0, selection.trim().to_string()),
    };
    let provider = providers
        .get(sel_idx)
        .or_else(|| providers.first())
        .cloned()
        .expect("read_ai_providers 保证至少返回一家厂商");
    let fallback_model = provider
        .models
        .first()
        .cloned()
        .or_else(|| {
            cfg.get("aiModel")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| "deepseek-flash".to_string());
    // 前端没选模型时用该厂商的默认模型
    let chosen_model = if sel_model.is_empty() { fallback_model.clone() } else { sel_model };

    let base = provider.base_url.trim_end_matches('/').to_string();
    let api_type = if provider.api_type.is_empty() { "chat".to_string() } else { provider.api_type.clone() };

    // 思考开关：改用该厂商配置的 think_model；没配置就不切换模型。
    // （不再硬编码 deepseek-reasoner —— deepseek 旧模型名已废弃，且其他厂商命名各异）
    let final_model = if think.unwrap_or(false) && api_type != "responses" && !provider.think_model.is_empty() {
        provider.think_model.clone()
    } else {
        chosen_model
    };

    // 密钥：ai/auth.json 的 apikey 数组按厂商下标取；再退回 settings.json 里手填的（兼容早期配置）。
    let keys = read_auth_keys();
    let mut key = keys.get(sel_idx).cloned().unwrap_or_default();
    if key.is_empty() && sel_idx == 0 {
        key = keys.first().cloned().unwrap_or_default();
    }
    if key.is_empty() {
        key = cfg
            .get("aiApiKey")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
    }

    if key.is_empty() {
        return Err(format!(
            "还没配置「{}」的 API Key。请把密钥写进：{} 的 apikey 数组第 {} 项",
            provider.name,
            ai_auth_path().display(),
            sel_idx
        ));
    }
    if base.is_empty() {
        return Err(format!(
            "「{}」的接口地址为空，请检查 ai/config.toml 的 base_url。",
            provider.name
        ));
    }

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(120))
        .build()
        .map_err(|e| format!("HTTP 客户端创建失败：{e}"))?;

    // ── responses 类型：维持原非流式路径（不挂工具）──
    if api_type == "responses" {
        let mut input = Vec::new();
        input.push(serde_json::json!({ "role": "system", "content": AI_SYSTEM_PROMPT }));
        for m in &history {
            // 界面专用条目（tool 卡片 / error 气泡）不能上行，见 is_protocol_role
            if !is_protocol_role(&m.role) {
                log::info!("[AI] 跳过非协议角色的历史消息：role={}", m.role);
                continue;
            }
            let mut content = Vec::new();
            for img in m.images_of() {
                content.push(serde_json::json!({ "type": "input_image", "image_url": img }));
            }
            if !m.text.is_empty() {
                content.push(serde_json::json!({ "type": "input_text", "text": m.text }));
            }
            input.push(serde_json::json!({ "role": m.role, "content": content }));
        }
        let url = format!("{base}/responses");
        let body = serde_json::json!({ "model": final_model, "input": input });
        let mut req = client.post(&url).json(&body);
        if !key.is_empty() { req = req.bearer_auth(&key); }
        let resp = req.send().await.map_err(|e| format!("请求 AI 接口失败：{e}"))?;
        let status = resp.status();
        if !status.is_success() {
            let raw = resp.text().await.unwrap_or_default();
            let brief: String = raw.chars().take(500).collect();
            return Err(format!("AI 接口返回 {status}：{brief}"));
        }
        let raw = resp.text().await.map_err(|e| e.to_string())?;
        let parsed: serde_json::Value =
            serde_json::from_str(&raw).map_err(|e| format!("解析响应失败：{e}"))?;
        let text = parsed
            .get("output_text")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .or_else(|| {
                let mut acc = String::new();
                if let Some(items) = parsed.get("output").and_then(|v| v.as_array()) {
                    for item in items {
                        if let Some(parts) = item.get("content").and_then(|v| v.as_array()) {
                            for part in parts {
                                if let Some(t) = part.get("text").and_then(|v| v.as_str()) {
                                    acc.push_str(t);
                                }
                            }
                        }
                    }
                }
                if acc.is_empty() { None } else { Some(acc) }
            })
            .unwrap_or_default();
        if !text.is_empty() {
            let _ = app.emit("ai-token", serde_json::json!({ "text": text }));
        }
        let _ = app.emit("ai-done", ());
        return Ok(());
    }

    // ── chat 类型：带工具调用的智能循环（web_search + write_file）──
    let url = format!("{base}/chat/completions");
    // 「真的能联网吗」= 开关打开 **且** 柏查 Key 配好了。
    // 只按开关判断的话，Key 没配时模型仍会照着 tools 去调 web_search，白失败一轮。
    let web_ok = force_web.unwrap_or(false) && web_search_available();
    if force_web.unwrap_or(false) && !web_ok {
        log::warn!("[AI工具] 用户开了联网，但未配置柏查 Key → 本次不提供 web_search，避免模型白调一次");
    }

    // tools 按「联网可用性」动态构造：
    //  - write_file 始终可用（用户显式要求写文件时调用，与联网无关）；
    //  - web_search 仅在**真的能联网**时提供。关掉则协议层根本不联网，既符合用户预期也控成本。
    let tools = {
        let mut t: Vec<serde_json::Value> = Vec::new();
        t.push(serde_json::json!({
            "type": "function",
            "function": {
                "name": "write_file",
                "description": "把内容保存到用户文件。路径支持 %Desktop% 等变量；只写桌面/文档/下载/图片/程序数据目录。当用户明确要求把生成内容写到文件时调用。",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "path": { "type": "string", "description": "目标路径（含文件名与扩展名），支持 %Desktop% 等变量" },
                        "content": { "type": "string", "description": "要写入的文本内容" }
                    },
                    "required": ["path", "content"]
                }
            }
        }));
        // 只有「开关打开 **且** 真的配了柏查 Key」才把 web_search 交给模型，
        // 否则模型必然会先白调一次再失败（见 web_search_available 的说明）。
        if web_ok {
            t.push(serde_json::json!({
                "type": "function",
                "function": {
                    "name": "web_search",
                    "description": "联网搜索最新信息。当用户询问实时/新闻/股价/天气/政策/特定最新事实，或需要引用来源时调用。输入为搜索关键词。",
                    "parameters": {
                        "type": "object",
                        "properties": { "query": { "type": "string", "description": "搜索关键词或问题" } },
                        "required": ["query"]
                    }
                }
            }));
        }
        serde_json::Value::Array(t)
    };

    // 基础消息（系统提示 + 历史）
    let mut messages: Vec<serde_json::Value> = Vec::new();
    messages.push(serde_json::json!({ "role": "system", "content": AI_SYSTEM_PROMPT }));
    for m in &history {
        // 🔴 界面专用条目必须在这里挡掉：`tool` 过程卡片没有 tool_call_id，
        // 上行会被接口以 422 拒掉整轮请求（见 is_protocol_role 的说明）。
        if !is_protocol_role(&m.role) {
            log::info!("[AI] 跳过非协议角色的历史消息：role={}", m.role);
            continue;
        }
        let imgs = m.images_of();
        if imgs.is_empty() {
            messages.push(serde_json::json!({ "role": m.role, "content": m.text }));
        } else {
            // OpenAI 兼容格式：content 是「块数组」，可混排文本与**多张**图。
            // 实测 DeepSeek 的 deepseek-flash 单请求最多接受 600 张。
            let mut blocks = vec![serde_json::json!({ "type": "text", "text": m.text })];
            for img in imgs {
                blocks.push(
                    serde_json::json!({ "type": "image_url", "image_url": { "url": img } }),
                );
            }
            messages.push(serde_json::json!({ "role": m.role, "content": blocks }));
        }
    }
    if web_ok {
        messages.push(serde_json::json!({
            "role": "system",
            "content": "用户要求本次必须联网搜索。请调用 web_search 工具获取最新信息后再回答。"
        }));
    } else if force_web.unwrap_or(false) {
        // 开关开了但 Key 没配：明确告诉模型别调，省掉一轮注定失败的请求
        messages.push(serde_json::json!({
            "role": "system",
            "content": "用户要求联网，但当前未配置搜索服务的 API Key，web_search 不可用。请直接基于已有知识回答，并在开头说明「未能联网核实」，不要尝试调用 web_search。"
        }));
    } else {
        // 联网关闭：明确告知模型不可用 web_search（配合上方 tools 门控 + 下方文本兜底跳过，三重保险）
        messages.push(serde_json::json!({
            "role": "system",
            "content": "当前未开启联网搜索，请勿调用 web_search 工具；如用户需要最新信息，请提示其打开「联网」开关。"
        }));
    }

    // 工具调用累计（按 streaming delta 的 index 归并）。第一轮就流式：
    // 边流边把正文 token 推给前端（保留打字机观感），同时累积 tool_calls；
    // 流完若无工具调用 → 答案已实时推完，直接收尾；若有 → 执行工具后补一轮不带 tools 的流式终答。
    #[derive(Default)]
    struct TcAcc {
        id: String,
        name: String,
        args: String,
    }
    let mut accs: Vec<TcAcc> = Vec::new();
    let mut had_tool_calls = false;
    let mut first_content = String::new();

    {
        let body = serde_json::json!({
            "model": final_model,
            "messages": messages,
            "tools": tools,
            "stream": true
        });
        let mut req = client.post(&url).json(&body);
        if !key.is_empty() { req = req.bearer_auth(&key); }
        let resp = req.send().await.map_err(|e| format!("请求 AI 接口失败：{e}"))?;
        let status = resp.status();
        if !status.is_success() {
            let raw = resp.text().await.unwrap_or_default();
            let brief: String = raw.chars().take(500).collect();
            return Err(format!("AI 接口返回 {status}：{brief}"));
        }
        let mut stream = resp.bytes_stream();
        let mut buf = String::new();
        while let Some(chunk) = stream.next().await {
            let bytes = chunk.map_err(|e| format!("读取流式响应失败：{e}"))?;
            buf.push_str(&String::from_utf8_lossy(&bytes));
            while let Some(nl) = buf.find('\n') {
                let line: String = buf.drain(..=nl).collect();
                let line = line.trim();
                if !line.starts_with("data:") { continue; }
                let data = line["data:".len()..].trim();
                if data == "[DONE]" { break; }
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(data) {
                    let delta = v.get("choices").and_then(|c| c.get(0)).and_then(|c| c.get("delta"));
                    if let Some(d) = delta {
                        if let Some(c) = d.get("content").and_then(|x| x.as_str()) {
                            if !had_tool_calls && !c.is_empty() {
                                let _ = app.emit("ai-token", serde_json::json!({ "text": c }));
                            }
                            first_content.push_str(c);
                        }
                        if let Some(tcs) = d.get("tool_calls").and_then(|x| x.as_array()) {
                            had_tool_calls = true;
                            for tc in tcs {
                                let idx = tc.get("index").and_then(|x| x.as_u64()).unwrap_or(0) as usize;
                                while accs.len() <= idx { accs.push(TcAcc::default()); }
                                let acc = &mut accs[idx];
                                if let Some(id) = tc.get("id").and_then(|x| x.as_str()) {
                                    if acc.id.is_empty() { acc.id = id.to_string(); }
                                }
                                if let Some(f) = tc.get("function") {
                                    if let Some(n) = f.get("name").and_then(|x| x.as_str()) {
                                        acc.name.push_str(n);
                                    }
                                    if let Some(a) = f.get("arguments").and_then(|x| x.as_str()) {
                                        acc.args.push_str(a);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // 文本级兜底：模型把工具调用写成纯文本（轻量模型/代理不回标准 tool_calls）
    let text_calls = if !had_tool_calls {
        let parsed = parse_text_tool_calls(&first_content);
        // 排障用：区分「模型压根没给工具调用」与「给了但解析不出来」
        log::info!(
            "[AI工具] 未收到标准 tool_calls，文本兜底解析出 {} 个调用（正文长度 {}）",
            parsed.len(),
            first_content.len()
        );
        parsed
    } else {
        Vec::new()
    };

    if had_tool_calls {
        // 把 assistant 的 tool_calls 原样回写，供模型带工具上下文
        let mut tool_calls_json = Vec::new();
        for acc in &accs {
            if acc.name.is_empty() { continue; }
            tool_calls_json.push(serde_json::json!({
                "id": acc.id,
                "type": "function",
                "function": { "name": acc.name, "arguments": acc.args }
            }));
        }
        messages.push(serde_json::json!({ "role": "assistant", "content": null, "tool_calls": tool_calls_json }));
        // 逐个执行工具并回填 tool 结果
        for acc in &accs {
            if acc.name.is_empty() { continue; }
            let id = acc.id.clone();
            // 过程事件（start/progress/done）由 execute_tool 内部统一广播，调用方不再重复发
            let result = execute_tool(&app, &acc.name, &acc.args).await;
            let content = match &result {
                Ok(s) => s.clone(),
                Err(e) => format!("工具执行失败：{e}"),
            };
            messages.push(serde_json::json!({ "role": "tool", "tool_call_id": id, "content": content }));
        }
        // 第二轮：不带工具，流式出最终答案
        let body = serde_json::json!({
            "model": final_model,
            "messages": messages,
            "stream": true
        });
        let mut req = client.post(&url).json(&body);
        if !key.is_empty() { req = req.bearer_auth(&key); }
        let resp = req.send().await.map_err(|e| format!("请求 AI 接口失败：{e}"))?;
        let status = resp.status();
        if !status.is_success() {
            let raw = resp.text().await.unwrap_or_default();
            let brief: String = raw.chars().take(500).collect();
            return Err(format!("AI 接口返回 {status}：{brief}"));
        }
        let mut stream = resp.bytes_stream();
        let mut buf = String::new();
        while let Some(chunk) = stream.next().await {
            let bytes = chunk.map_err(|e| format!("读取流式响应失败：{e}"))?;
            buf.push_str(&String::from_utf8_lossy(&bytes));
            while let Some(nl) = buf.find('\n') {
                let line: String = buf.drain(..=nl).collect();
                let line = line.trim();
                if !line.starts_with("data:") { continue; }
                let data = line["data:".len()..].trim();
                if data == "[DONE]" { break; }
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(data) {
                    let text = v
                        .get("choices").and_then(|c| c.get(0))
                        .and_then(|c| c.get("delta").and_then(|d| d.get("content").and_then(|t| t.as_str()))
                            .or_else(|| c.get("message").and_then(|m| m.get("content").and_then(|t| t.as_str()))))
                        .unwrap_or("").to_string();
                    if !text.is_empty() {
                        let _ = app.emit("ai-token", serde_json::json!({ "text": text }));
                    }
                }
            }
        }
    } else if !text_calls.is_empty() {
        // 文本级工具调用兜底：清掉界面上已流的原始工具调用文本，执行工具，再出干净终答
        let _ = app.emit("ai-clear", ());
        for (name, args) in &text_calls {
            // 联网关闭时不允许执行 web_search（协议层已不再提供该工具，这里兜底拦截文本式调用）
            // 联网不可用时直接跳过文本式 web_search（Key 没配时调了也必然失败）
            if name == "web_search" && !web_ok { continue; }
            // 同上：过程事件由 execute_tool 内部广播
            let result = execute_tool(&app, name, args).await;
            let content = match &result {
                Ok(s) => s.clone(),
                Err(e) => format!("工具执行失败：{e}"),
            };
            messages.push(serde_json::json!({ "role": "user", "content": format!("（系统已为你执行工具 {}，结果：{}）", name, content) }));
        }
        let body = serde_json::json!({
            "model": final_model,
            "messages": messages,
            "stream": true
        });
        let mut req = client.post(&url).json(&body);
        if !key.is_empty() { req = req.bearer_auth(&key); }
        let resp = req.send().await.map_err(|e| format!("请求 AI 接口失败：{e}"))?;
        let status = resp.status();
        if !status.is_success() {
            let raw = resp.text().await.unwrap_or_default();
            let brief: String = raw.chars().take(500).collect();
            return Err(format!("AI 接口返回 {status}：{brief}"));
        }
        let mut stream = resp.bytes_stream();
        let mut buf = String::new();
        while let Some(chunk) = stream.next().await {
            let bytes = chunk.map_err(|e| format!("读取流式响应失败：{e}"))?;
            buf.push_str(&String::from_utf8_lossy(&bytes));
            while let Some(nl) = buf.find('\n') {
                let line: String = buf.drain(..=nl).collect();
                let line = line.trim();
                if !line.starts_with("data:") { continue; }
                let data = line["data:".len()..].trim();
                if data == "[DONE]" { break; }
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(data) {
                    let text = v
                        .get("choices").and_then(|c| c.get(0))
                        .and_then(|c| c.get("delta").and_then(|d| d.get("content").and_then(|t| t.as_str()))
                            .or_else(|| c.get("message").and_then(|m| m.get("content").and_then(|t| t.as_str()))))
                        .unwrap_or("").to_string();
                    if !text.is_empty() {
                        let _ = app.emit("ai-token", serde_json::json!({ "text": text }));
                    }
                }
            }
        }
    }

    let _ = app.emit("ai-done", ());
    Ok(())
}

/// 语音纠错子代理：把离线语音识别的原始文本交给当前 AI 模型润色，
/// 返回「去空格 + 正语序 + 还原意图」后的纯文本。复用 AI 面板的
/// provider/model/key 配置（`model_override` 格式同 ai_chat：「厂商序号:模型名」）。
/// 非流式一次性调用；任何空结果都回退为原始文本，保证不阻塞用户。
#[tauri::command]
async fn ai_polish(text: String, model_override: Option<String>) -> Result<String, String> {
    let raw = text.trim().to_string();
    if raw.is_empty() {
        return Ok(String::new());
    }

    let cfg: serde_json::Value =
        serde_json::from_str(&get_settings()).map_err(|e| e.to_string())?;
    let providers = read_ai_providers();
    let selection = model_override.clone().unwrap_or_default();
    let (sel_idx, sel_model) = match selection.split_once(':') {
        Some((n, m)) => (n.trim().parse::<usize>().unwrap_or(0), m.trim().to_string()),
        None => (0, selection.trim().to_string()),
    };
    let provider = providers
        .get(sel_idx)
        .or_else(|| providers.first())
        .cloned()
        .ok_or_else(|| "未配置 AI 厂商".to_string())?;
    let fallback_model = provider
        .models
        .first()
        .cloned()
        .or_else(|| {
            cfg.get("aiModel")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| "deepseek-flash".to_string());
    let model = if sel_model.is_empty() { fallback_model } else { sel_model };
    let base = provider.base_url.trim_end_matches('/').to_string();
    if base.is_empty() {
        return Err("AI 接口地址为空".to_string());
    }
    let api_type = if provider.api_type.is_empty() { "chat".to_string() } else { provider.api_type.clone() };

    let keys = read_auth_keys();
    let mut key = keys.get(sel_idx).cloned().unwrap_or_default();
    if key.is_empty() {
        key = keys.first().cloned().unwrap_or_default();
    }
    if key.is_empty() {
        key = cfg.get("aiApiKey").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    }
    if key.is_empty() {
        return Err("未配置 API Key".to_string());
    }

    // 超时给足：DeepSeek 的思考型模型（如 deepseek-flash）遇到乱文本可能「想」很久
    // （实测单次近 100s）。原来 30s 会在 body 没读完时中断，被误报成「解析响应失败：EOF」。
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(120))
        .build()
        .map_err(|e| format!("HTTP 客户端创建失败：{e}"))?;
    let t0 = std::time::Instant::now();

    let raw_cleaned: String = if api_type == "responses" {
        let url = format!("{base}/responses");
        let body = serde_json::json!({
            "model": model,
            "input": [
                { "role": "system", "content": AI_POLISH_PROMPT },
                { "role": "user", "content": raw }
            ]
        });
        let resp = client
            .post(&url)
            .bearer_auth(&key)
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("请求 AI 失败：{e}"))?;
        let status = resp.status();
        let raw_resp = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            let brief: String = raw_resp.chars().take(300).collect();
            return Err(format!("AI 返回 {status}：{brief}"));
        }
        let parsed: serde_json::Value =
            serde_json::from_str(&raw_resp).map_err(|e| format!("解析响应失败：{e}"))?;
        parsed
            .get("output_text")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .or_else(|| {
                let mut acc = String::new();
                if let Some(items) = parsed.get("output").and_then(|v| v.as_array()) {
                    for item in items {
                        if let Some(parts) = item.get("content").and_then(|v| v.as_array()) {
                            for part in parts {
                                if let Some(t) = part.get("text").and_then(|v| v.as_str()) {
                                    acc.push_str(t);
                                }
                            }
                        }
                    }
                }
                if acc.is_empty() { None } else { Some(acc) }
            })
            .unwrap_or_default()
    } else {
        let url = format!("{base}/chat/completions");
        let body = serde_json::json!({
            "model": model,
            "messages": [
                { "role": "system", "content": AI_POLISH_PROMPT },
                { "role": "user", "content": raw }
            ],
            "stream": false,
            "temperature": 0.2
        });
        let resp = client
            .post(&url)
            .bearer_auth(&key)
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("请求 AI 失败：{e}"))?;
        let status = resp.status();
        let raw_resp = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            let brief: String = raw_resp.chars().take(300).collect();
            return Err(format!("AI 返回 {status}：{brief}"));
        }
        let parsed: serde_json::Value =
            serde_json::from_str(&raw_resp).map_err(|e| format!("解析响应失败：{e}"))?;
        parsed
            .get("choices")
            .and_then(|c| c.get(0))
            .and_then(|c| c.get("message"))
            .and_then(|m| m.get("content"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string()
    };

    let mut cleaned = raw_cleaned.trim().to_string();
    // 兜底：模型若把结果包在引号里，剥掉最外层一对引号
    if cleaned.len() >= 2 && cleaned.starts_with('"') && cleaned.ends_with('"') {
        cleaned = cleaned[1..cleaned.len() - 1].trim().to_string();
    }
    // 兜底：内容审核让模型「拒绝作答」而非真正纠错时，保留原始识别文本，
    // 绝不把拒绝语（如「涉及…的内容我不能协助」）塞进用户的输入框。
    const REFUSAL_MARKERS: [&str; 6] =
        ["我不能", "无法协助", "不能协助", "无法提供", "抱歉", "违反"];
    if cleaned.is_empty() || REFUSAL_MARKERS.iter().any(|m| cleaned.contains(m)) {
        log::warn!(
            "[语音纠错] 结果为空或疑似拒绝作答（{:.1}s），保留原文：{:?}",
            t0.elapsed().as_secs_f32(),
            cleaned.chars().take(60).collect::<String>()
        );
        return Ok(raw);
    }
    log::info!(
        "[语音纠错] {:.1}s {} → {}",
        t0.elapsed().as_secs_f32(),
        raw.chars().take(60).collect::<String>(),
        cleaned.chars().take(60).collect::<String>()
    );
    Ok(cleaned)
}

// ── AI 会话历史（「时光机」）────────────────────────────────
// 每个会话存为 `ai_dir()/sessions/<id>.json`：{ id, title, updated_at, messages }。
// 前端每次对话结束自动 save；时光机面板 list / load / rename / delete。

#[derive(serde::Serialize, serde::Deserialize)]
struct AiSession {
    id: String,
    title: String,
    updated_at: u64,
    messages: Vec<AiMessage>,
}

#[derive(serde::Serialize)]
struct SessionInfo {
    id: String,
    title: String,
    updated_at: u64,
    preview: String,
}

fn ai_sessions_dir() -> std::path::PathBuf {
    ai_dir().join("sessions")
}

/// 列出全部会话，按更新时间倒序（最新在前）。
#[tauri::command]
fn list_ai_sessions() -> Result<Vec<SessionInfo>, String> {
    let dir = ai_sessions_dir();
    if !dir.exists() {
        return Ok(vec![]);
    }
    let mut out = Vec::new();
    let entries = std::fs::read_dir(&dir).map_err(|e| format!("读取会话目录失败：{e}"))?;
    for entry in entries {
        let entry = match entry {
            Ok(e) => e,
            Err(_) => continue,
        };
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) != Some("json") {
            continue;
        }
        let raw = match std::fs::read_to_string(&path) {
            Ok(r) => r,
            Err(_) => continue,
        };
        let sess: AiSession = match serde_json::from_str(&raw) {
            Ok(s) => s,
            Err(_) => continue,
        };
        let preview = sess
            .messages
            .iter()
            .find(|m| m.role == "user")
            .map(|m| m.text.clone())
            .unwrap_or_default();
        let preview: String = preview.chars().take(40).collect();
        out.push(SessionInfo {
            id: sess.id,
            title: sess.title,
            updated_at: sess.updated_at,
            preview,
        });
    }
    out.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    Ok(out)
}

/// 保存（写入或覆盖）一个会话。
#[tauri::command]
fn save_ai_session(id: String, title: String, messages: Vec<AiMessage>) -> Result<(), String> {
    let dir = ai_sessions_dir();
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建会话目录失败：{e}"))?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let sess = AiSession {
        id: id.clone(),
        title,
        updated_at: now,
        messages,
    };
    let json = serde_json::to_string_pretty(&sess).map_err(|e| format!("序列化会话失败：{e}"))?;
    let path = dir.join(format!("{id}.json"));
    std::fs::write(&path, json).map_err(|e| format!("写入会话失败：{e}"))?;
    Ok(())
}

/// 读取一个会话的全部消息（用于「加载」）。
#[tauri::command]
fn load_ai_session(id: String) -> Result<Vec<AiMessage>, String> {
    let dir = ai_sessions_dir();
    let path = dir.join(format!("{id}.json"));
    let raw = std::fs::read_to_string(&path)
        .map_err(|_| format!("找不到会话 {id}（可能已被删除）"))?;
    let sess: AiSession =
        serde_json::from_str(&raw).map_err(|e| format!("解析会话失败：{e}"))?;
    Ok(sess.messages)
}

/// 仅改会话标题（重命名）。
#[tauri::command]
fn rename_ai_session(id: String, title: String) -> Result<(), String> {
    let dir = ai_sessions_dir();
    let path = dir.join(format!("{id}.json"));
    let raw = std::fs::read_to_string(&path)
        .map_err(|_| format!("找不到会话 {id}（可能已被删除）"))?;
    let mut sess: AiSession =
        serde_json::from_str(&raw).map_err(|e| format!("解析会话失败：{e}"))?;
    sess.title = title;
    let json = serde_json::to_string_pretty(&sess).map_err(|e| format!("序列化失败：{e}"))?;
    std::fs::write(&path, json).map_err(|e| format!("写入失败：{e}"))?;
    Ok(())
}

/// 删除一个会话。
#[tauri::command]
fn delete_ai_session(id: String) -> Result<(), String> {
    let dir = ai_sessions_dir();
    let path = dir.join(format!("{id}.json"));
    if path.exists() {
        std::fs::remove_file(&path).map_err(|e| format!("删除会话失败：{e}"))?;
    }
    Ok(())
}

// ── 写文件真工具（write_file toolcall 后端）──────────────────
// 由 AI 工具循环 execute_tool("write_file") 调用（旧版 writethings 围栏块方式已废弃）。
// 出于安全：只放行白名单目录（桌面/文档/下载/图片/用户主目录/程序数据目录），
// 拒绝写入系统目录，避免 AI 被诱导越权写盘。

/// 展开路径里的 Windows 风格环境变量（%NAME%）与 ~ 前缀。
fn expand_path_vars(p: &str) -> String {
    let mut out = p.to_string();
    if let Ok(up) = std::env::var("USERPROFILE") {
        out = out.replace("%USERPROFILE%", &up);
        out = out.replace("%Desktop%", &format!("{}\\Desktop", up));
        out = out.replace("%Documents%", &format!("{}\\Documents", up));
        out = out.replace("%Downloads%", &format!("{}\\Downloads", up));
        out = out.replace("%Pictures%", &format!("{}\\Pictures", up));
    }
    if let Ok(v) = std::env::var("TEMP") {
        out = out.replace("%TEMP%", &v);
    }
    if let Ok(v) = std::env::var("TMP") {
        out = out.replace("%TMP%", &v);
    }
    if out.starts_with("~/") {
        if let Ok(home) = std::env::var("USERPROFILE") {
            out = format!("{}{}", home, &out[1..]);
        }
    }
    out
}

/// 路径是否落在白名单目录内（大小写不敏感前缀比较）。
fn is_under_allowed(p: &std::path::Path) -> bool {
    let mut bases: Vec<std::path::PathBuf> = Vec::new();
    if let Ok(up) = std::env::var("USERPROFILE") {
        let up = std::path::PathBuf::from(&up);
        bases.push(up.clone());
        // 同时收录各目录「规范化后的真实路径」：桌面/文档等可能被重定向到
        // OneDrive 等位置，或其路径本身经过 junction / symlink，比较前必须与
        // 写入目标一样用 real_path 解开链接并去掉 `\\?\` 前缀，否则前缀匹配失败
        //（Node.js 等其他软件不认链接/verbatim 路径，本程序内部必须统一成物理路径）。
        bases.push(real_path(&up));
        for sub in ["Desktop", "Documents", "Downloads", "Pictures"] {
            let raw = up.join(sub);
            bases.push(raw.clone());
            bases.push(real_path(&raw));
        }
    }
    bases.push(ai_dir());
    bases.push(real_path(&ai_dir()));
    bases.push(data_dir()); // data_dir() 本身已 real_path
    bases.push(real_path(&data_dir()));

    // 非系统盘（盘符与 USERPROFILE 不同）放行：用户明确要求「写到 D 盘」这类数据盘
    // 路径时不应被拦（实测用户就是这么要求的）。系统盘仍严格只放行上面那批白名单，
    // 所以 C:\Windows 之类依旧写不进去，安全边界没被破坏。
    let drive_of = |x: &std::path::Path| -> Option<String> {
        x.components()
            .next()
            .map(|c| c.as_os_str().to_string_lossy().to_lowercase())
    };
    let p_drive = drive_of(p);
    let user_drive = std::env::var("USERPROFILE")
        .ok()
        .and_then(|up| drive_of(&std::path::PathBuf::from(&up)));
    if let (Some(pd), Some(ud)) = (p_drive, user_drive) {
        if pd != ud {
            return true;
        }
    }

    let p_lc = p.to_string_lossy().to_lowercase();
    bases.iter().any(|b| p_lc.starts_with(&b.to_string_lossy().to_lowercase()))
}

/// 把路径规范成**真实物理绝对路径**，**不要求目标、也不要求其父目录已存在**。
///
/// 🔴 旧实现要求「父目录必须已存在」，否则直接回「无法解析路径」——于是 AI 想写到
/// `%Desktop%\新建文件夹\x.md`，或写到某台机器上还不存在的盘符/目录时，**100% 失败**
/// （生产环境尤其明显：目录布局与开发机不同，而下面明明有 `create_dir_all` 会去建目录）。
/// 现在统一委托 `real_path`：能 canonicalize 就用；否则向上找**最近的存在祖先**
/// 解析，再把剩下的层级拼回去；同时解开 junction / symlink 并去掉 `\\?\` 前缀
///（与白名单 bases 的物理路径对齐，Node.js 等外部程序也认这种路径）。
fn absolutize(path: &str) -> Option<std::path::PathBuf> {
    Some(real_path(&std::path::PathBuf::from(path)))
}

/// 解析并检查写入目标：展开变量 → 规范化 → 安全白名单 → 建父目录。
///
/// 与 `write_ai_file` / `write_ai_file_stream` 共用，避免两条路出现校验差异
/// （曾出现「命令能写、工具调用被拦」这类不一致，排查成本极高）。
fn resolve_write_target(path: &str) -> Result<std::path::PathBuf, String> {
    let raw = path.trim();
    if raw.is_empty() {
        return Err("写入路径为空".to_string());
    }
    let expanded = expand_path_vars(raw);
    // 只给文件名（如 `格言.md`）时默认写到用户桌面（系统提示词里与 AI 约定的兜底）。
    let expanded = if std::path::Path::new(&expanded)
        .parent()
        .map(|p| p.as_os_str().is_empty())
        .unwrap_or(true)
    {
        match std::env::var("USERPROFILE") {
            Ok(up) => format!("{}\\Desktop\\{}", up, expanded),
            Err(_) => expanded,
        }
    } else {
        expanded
    };
    // 规范化为绝对路径：**父目录可以不存在**（下面会 create_dir_all 建出来）。
    let abs = absolutize(&expanded).ok_or_else(|| format!("无法解析路径：{raw}"))?;
    log::info!(
        "[AI写文件] 原始路径={} 展开后={} 规范化={}",
        raw,
        expanded,
        abs.display()
    );

    if !is_under_allowed(&abs) {
        return Err(format!(
            "安全限制：只能写入桌面 / 文档 / 下载 / 图片 / 程序数据目录，不允许写入：{}",
            abs.display()
        ));
    }

    if let Some(parent) = abs.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建目录失败：{e}"))?;
    }
    Ok(abs)
}

/// 把内容写到用户目录下的文件，返回解析后的绝对路径。
#[tauri::command]
fn write_ai_file(path: String, content: String) -> Result<String, String> {
    let abs = resolve_write_target(&path)?;
    std::fs::write(&abs, content.as_bytes()).map_err(|e| format!("写入文件失败：{e}"))?;
    Ok(abs.display().to_string())
}

/// 分块写入并广播进度：让前端能显示「正在写入 X 第 N / M 行…」。
///
/// 块数固定 ≤ 8（既能看出过程，又不会为长文件广播上百个事件），
/// 每块之间短暂让出 ~45ms —— 命令跑在 async 线程上，不阻塞 UI，
/// 总延迟不超过 ~0.4 秒，换来的是用户能看见"正在写"而不是干等。
fn write_ai_file_stream(
    app: &tauri::AppHandle,
    path: &str,
    content: &str,
) -> Result<String, String> {
    use std::io::Write;

    let abs = resolve_write_target(path)?;
    let file = abs.display().to_string();
    let lines: Vec<&str> = content.split('\n').collect();
    let total = lines.len().max(1);
    let preview: Vec<String> = lines
        .iter()
        .take(6)
        .map(|s| s.chars().take(80).collect::<String>())
        .collect();

    let _ = app.emit(
        "ai-tool",
        serde_json::json!({
            "name": "write_file",
            "running": true,
            "phase": "start",
            "file": file,
            "preview": preview,
            "total": total,
        }),
    );

    let mut f = std::fs::File::create(&abs).map_err(|e| format!("创建文件失败：{e}"))?;
    let blocks = total.min(8).max(1);
    let per = ((total + blocks - 1) / blocks).max(1);
    let mut done = 0usize;
    while done < lines.len() {
        let end = (done + per).min(lines.len());
        for i in done..end {
            f.write_all(lines[i].as_bytes())
                .map_err(|e| format!("写入文件失败：{e}"))?;
            if i + 1 < lines.len() {
                f.write_all(b"\n").map_err(|e| format!("写入文件失败：{e}"))?;
            }
        }
        f.flush().map_err(|e| format!("写入文件失败：{e}"))?;
        done = end;
        let _ = app.emit(
            "ai-tool",
            serde_json::json!({
                "name": "write_file",
                "running": true,
                "phase": "progress",
                "file": file,
                "line": done,
                "total": total,
            }),
        );
        if done < lines.len() {
            std::thread::sleep(std::time::Duration::from_millis(45));
        }
    }
    Ok(file)
}

/// 打开（或点亮）AI 助手 —— **2026-10-25 起改为唤起外部 exe**。
///
/// 🔴 拆分背景：AI 面板原先是 board 内的一个窗口（`build_ai_window` 建的无边框
///    透明卡片）。按 `PLAN-工作空间分工.md` 的定案，AI 独立成
///    `ai.amengteachingservice.app`，是**跨平台部分**，改用普通系统标题栏、
///    不含任何 win32 代码。于是 board 侧只剩"把它拉起来"这一件事。
///
/// 为什么不复刻"进程已在跑就不理"：
///    AI 是独立进程，用户点 AI 按钮的意图就是"要它出现在最前面"。
///    **每次都拉起一次**（已存在时 spawn 只是失败，忽略即可），
///    由 AI 自己的单实例逻辑决定是新建窗口还是把已有窗口带到最前。
///    这比"查进程在不在"简单，也不会出现"进程活着但窗口找不到"的中间态。
///
/// ⚠️ 与旧实现的另一个区别：旧版要在独立线程里**同步创建 WebView2 窗口**
///    （直接在命令里做会卡死事件循环，实测踩过）。现在只是 spawn 一个进程，
///    不涉及主线程同步，所以不需要再绕线程。
#[tauri::command]
fn open_ai_window(_app: tauri::AppHandle) -> Result<(), String> {
    let exe = find_ai_exe().ok_or_else(|| {
        format!(
            "找不到 AI 助手程序（{}）。已找过：{}",
            AI_EXE_NAME,
            AI_EXE_CANDIDATES.join(" / ")
        )
    })?;
    // 交给外部程序的路径必须是真实物理路径（解开 junction/symlink、去掉 `\\?\`）：
    // Node.js 等外部程序不保证能处理目录链接。
    let exe = real_path(&exe);
    log::info!("[AI] 唤起外部程序：{}", exe.display());
    // 🔴 **必须显式清掉 WebView2 的调试参数**（2026-10-25 实测踩坑）：
    //    `Command::spawn` 默认**继承父进程环境变量**。开发/探针启动 board 时常带
    //    `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9300 …`，
    //    AI 继承后**两个进程抢同一个调试端口** ⇒ AI 的 WebView2 建窗直接失败
    //    （`0x8007139F 组或资源的状态不是执行请求操作的正确状态`），
    //    表现是"amengai.exe 进程在、但一个窗口都没有、SSE 也连不上"，
    //    而日志里只有一句看不懂的 WebView2 错误，极难定位。
    //    调试参数只属于 board 自己，本来就不该外溢。
    match std::process::Command::new(&exe)
        .env_remove("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS")
        .spawn()
    {
        Ok(_) => Ok(()),
        Err(err) => {
            log::warn!("[AI] spawn 失败（可能已在运行）：{err}");
            Ok(())
        }
    }
}

/// AI 助手 exe 的候选路径（按优先级）。
///
/// 🔴 为什么需要候选而不是一个固定路径：三种运行形态的目录结构完全不同 ——
///   ① **开发期**：board 与 ai 是两个独立的 cargo 工程，各自在
///      `<工程>/src-tauri/target/release/` 下，互不相邻；
///   ② **安装后**：安装器把两者装到同一目录，exe 相邻；
///   ③ **ATS_HOME 显式指定**：便携 / 调试模式。
///   按这个顺序找，三个形态都能工作，且不需要改代码。
#[cfg(windows)]
const AI_EXE_NAME: &str = "amengai.exe";
#[cfg(not(windows))]
const AI_EXE_NAME: &str = "amengai";

fn ai_exe_candidates() -> Vec<std::path::PathBuf> {
    let mut v: Vec<std::path::PathBuf> = Vec::new();
    // ③ ATS_HOME（最高优先级 —— 便携 / 调试模式）
    if let Ok(h) = std::env::var("ATS_HOME") {
        if !h.trim().is_empty() {
            let b = std::path::PathBuf::from(h);
            v.push(b.join("bin").join(AI_EXE_NAME));
            v.push(b.join(AI_EXE_NAME));
        }
    }
    // ①② 相对本 exe
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            v.push(dir.join(AI_EXE_NAME));            // 同目录（安装后）
            v.push(dir.join("..").join(AI_EXE_NAME)); // 上一级
            // 开发期：board.../src-tauri/target/release → ai.../src-tauri/target/release
            if let Some(rel) = dir
                .parent()
                .and_then(|p| p.parent())
                .and_then(|p| p.parent())
                .and_then(|p| p.parent())
            {
                v.push(
                    rel.join("ai.amengteachingservice.app")
                        .join("src-tauri")
                        .join("target")
                        .join("release")
                        .join(AI_EXE_NAME),
                );
            }
        }
    }
    v
}

const AI_EXE_CANDIDATES: [&str; 4] = [
    "<ATS_HOME>/bin/amengai.exe",
    "<ATS_HOME>/amengai.exe",
    "<board.exe 同目录>/amengai.exe",
    "<工作空间>/ai.amengteachingservice.app/src-tauri/target/release/amengai.exe",
];

/// 找到 AI 助手 exe 的真实路径（文件存在才算）。
fn find_ai_exe() -> Option<std::path::PathBuf> {
    for c in ai_exe_candidates() {
        if c.is_file() {
            return Some(c);
        }
    }
    None
}



#[tauri::command]
fn fit_dock(
    app: tauri::AppHandle,
    width: f64,
    height: f64,
    anchor: Option<String>,
    ox: Option<i32>,
    oy: Option<i32>,
) -> Result<(), String> {
    let dock = app
        .get_webview_window("dock")
        .ok_or_else(|| "找不到 dock 窗口".to_string())?;
    let scale = dock.scale_factor().unwrap_or(1.0);
    let w = (width * scale).round().max(60.0) as i32;
    let h = (height * scale).round().max(60.0) as i32;

    // 显式落点（物理坐标）：**先改尺寸、再钉到这个点**，一步原子完成。
    // 专用于「从底部模式切回悬浮球」——那时窗口还是置底的宽条尺寸，
    // 若走下面的右下角锚点换算，会拿宽条宽度把 x 再往右推 (宽条宽 − 球宽)，
    // 球直接飞出屏幕右缘（实机现象：退出放映后球不见了，程序还在）。
    if let (Some(px), Some(py)) = (ox, oy) {
        let _ = dock.set_size(PhysicalSize::new(w as u32, h as u32));
        let _ = dock.set_position(PhysicalPosition::new(px, py));
        return Ok(());
    }

    // 🔴 「左上角」锚点（2026-10-11，PPT 放映态专用）：
    //   翻页小窗占着屏幕**左下 + 右下**两角，而 dock 悬浮球默认也在右下角
    //   ⇒ 两者直接重叠，实测截图里悬浮球整个压在翻页器上，**翻页器 UI 全废**
    //   （用户反馈"会导致翻页器 UI 不对"，真因就是这个，不是 CSS）。
    //   进放映时把工具栏挪到左上角：PPT 自己在左上角也基本不放大内容，
    //   是干扰最小的空位。退出放映时 dock 侧会改回"右下角"锚点。
    if anchor.as_deref() == Some("topleft") {
        let monitor = dock
            .current_monitor()
            .ok()
            .flatten()
            .or_else(|| dock.primary_monitor().ok().flatten());
        if let Some(monitor) = monitor {
            let pos = monitor.position();
            let margin = (14.0 * scale).round() as i32;
            let _ = dock.set_size(PhysicalSize::new(w as u32, h as u32));
            let _ = dock.set_position(PhysicalPosition::new(pos.x + margin, pos.y + margin));
        }
        return Ok(());
    }

    // 底部居中模式：水平居中 + 贴底。无论工具栏当前在哪，都按「显示器中心」重算，
    // 这样切到置底模式时窗口会立刻跳到屏幕底部中央，而不是停留在旧位置。
    if anchor.as_deref() == Some("bottomcenter") {
        // 多显示器 / 某些 DPI 场景下 current_monitor() 可能返回 None，
        // 此时退回主显示器，避免「取不到显示器 → 静默跳过 → 窗口原地不动 → 置底像没生效」。
        let monitor = dock
            .current_monitor()
            .ok()
            .flatten()
            .or_else(|| dock.primary_monitor().ok().flatten());
        if let Some(monitor) = monitor {
            let size = monitor.size();
            let pos = monitor.position();
            // 🔴 边距归零 = 真贴底（同 anchor_pager 的理由：300% 缩放下
            //    14×scale = 21~42px 的缝，看着就是"没贴到底部"）。
            let margin = 0;
            let cx = pos.x + size.width as i32 / 2;
            let x = cx - w / 2;
            let y = pos.y + size.height as i32 - h - margin;
            let _ = dock.set_size(PhysicalSize::new(w as u32, h as u32));
            let _ = dock.set_position(PhysicalPosition::new(x, y));
        } else {
            log::warn!("[fit_dock] 取不到显示器信息，底部居中定位失败");
        }
        return Ok(());
    }
    // 默认「右下角锚点」：新左上角 = 旧左上角 + (旧尺寸 - 新尺寸)。
    // 这样无论工具栏被拖到屏幕哪个位置，改尺寸时球（在右下角）都留在原地，
    // 不会跳回默认右下角。读不到当前位置就保持现状不动。
    if let (Ok(cur_pos), Ok(cur_size)) = (dock.outer_position(), dock.outer_size()) {
        let cur_w = cur_size.width as i32;
        let cur_h = cur_size.height as i32;
        let x = cur_pos.x + (cur_w - w);
        let y = cur_pos.y + (cur_h - h);
        let _ = dock.set_size(PhysicalSize::new(w as u32, h as u32));
        let _ = dock.set_position(PhysicalPosition::new(x, y));
    }
    Ok(())
}

/// 把 dock 窗口直接定位到指定物理坐标（由前端传当前 dock 窗口的 outer_position）。
/// 用于「从底部模式切回悬浮球模式」时，把球恢复到进入底部模式之前的位置，
/// 而不是留在底部中央。坐标用物理像素，和 fit_dock 的 scale 处理保持一致。
// ── 「本次放映使用内置批注器」开关（2026-10-25 修 U5）────────────────────
//
// 🔴 **为什么需要它**：给**希沃课堂助手**兜底 —— 有些学校装了希沃，它自己带批注层；
//   那种情况下 AmengBoard 的内置批注层（ink + dock）就该让位，不然后面两套批注叠在一起。
//   开关放在「点页切换」里 ⇒ **只对本次放映生效**，不动全局设置。
//
// 🔴 **与设置项「PPT 内工具栏隐藏」的关系**（用户原话：「应作为『默认显隐』选项，
//   而不是『是否显隐』」）：
//   · 设置里的 `pptHideToolbar` 降级为**默认值**（本次放映的起始状态）；
//   · 本次放映里，**内置批注器是总闸**：关掉它 ⇒ ink + dock 一起让位给希沃；
//     开着它 ⇒ 再按设置里的默认值决定 dock 显不显示。
//   ⇒ 这样两个概念不再混成一个开关：「谁来做批注」与「工具栏显不显示」是两件事。

/// 本次放映是否使用内置批注器（true=用，false=让位给希沃课堂助手）。
/// 进程级单例：跨窗口共享（点页切换窗改、board 的 ink/dock 听）。
static PPT_ANNOTATOR: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(true);

/// 读取当前值。
#[tauri::command]
fn ppt_get_annotator() -> bool {
    PPT_ANNOTATOR.load(std::sync::atomic::Ordering::SeqCst)
}

/// 设置「本次放映使用内置批注器」，并**立即生效**（显隐 ink + dock）。
///
/// 2026-11-25 改成**唯一总闸**（A萌菌决策）：放映态工具栏一律默认隐藏，
/// 只有点侧边栏「内部批注器」按钮才唤出悬浮球。所以：
///   · enable=false（放映默认）⇒ ink + dock **都藏**（连悬浮球都不留，只留翻页器侧边栏）；
///   · enable=true（点了内部批注器）⇒ ink + dock **都显示**（悬浮球出来，可批注）。
/// 按钮自身在前端随 `ppt-annotator-changed` 消失，本次放映内不再切回外部。
#[tauri::command]
fn ppt_set_annotator(app: tauri::AppHandle, enable: bool) -> Result<bool, String> {
    set_annotator_for_show(&app, enable)
}

/// 真正的实现，供 command 与 ppt.rs 放映边沿共用。
/// 🔴 不能把 `pub(crate)` 直接加在 `#[tauri::command]` 函数上：Tauri 宏会因此把
///    生成的 `__cmd__*` 符号重复导入（E0255），所以拆成这个普通函数供跨模块调用。
pub(crate) fn set_annotator_for_show(app: &tauri::AppHandle, enable: bool) -> Result<bool, String> {
    PPT_ANNOTATOR.store(enable, std::sync::atomic::Ordering::SeqCst);
    apply_annotator_visibility(app, enable);
    // 后端统一广播，左右两个翻页窗都能同步按钮显隐（原来只在前端 emit，另一侧收不到）。
    let _ = app.emit("ppt-annotator-changed", serde_json::json!({ "on": enable }));
    log::info!("[PPT] 本次放映使用内置批注器 = {enable}");
    Ok(enable)
}

/// 按「本次放映使用内置批注器」同步 ink / dock 的显隐（唯一决策点）。
///
/// ⚠️ 只动 **dock**（工具栏 + 悬浮球）与 **ink**（批注层）两个窗口：
///   · 内置批注器关闭 ⇒ 两者都藏（让位给希沃课堂助手，也满足「放映默认隐藏工具栏」）；
///   · 内置批注器开启 ⇒ 两者都显示（悬浮球出来，用户可批注）。
/// 不再把 dock 显隐甩给前端 CSS —— 那套 `ppt-hide-toolbar` 是旧的「默认显隐」层，
/// 与批注器总闸并存会造成「开关混乱」（用户 11-25 反馈），这里收敛成一处。
fn apply_annotator_visibility(app: &tauri::AppHandle, enable: bool) {
    if !enable {
        for label in ["ink", "dock"] {
            if let Some(w) = app.get_webview_window(label) {
                let _ = w.hide();
            }
        }
        return;
    }

    // 显示 ink / dock（批注器开启或退出放映）。
    //
    // 🔴 **必须把「show 完 + 补穿透」打包丢进主线程顺序执行**（2026-12-02）：
    //    `w.show()` 在后台线程（ppt.rs 的放映探测线程）调用时，是往主线程
    //    post 一条消息**异步执行**的（tauri-runtime-wry::send_user_message）。
    //    show 会把 tao 的 WindowFlags 整体重写成 GWL_EXSTYLE，从而抹掉我们
    //    手工加的穿透位（见 INK_CLICK_THROUGH 的注释）。如果 show 之后立刻
    //    补刀，补刀会先落地、随后又被后执行的 show 抹掉 —— 等于白做。
    //    放进 run_on_main_thread 后：主线程上 show 走同步快路径（tao 的
    //    ThreadExecutor 在事件循环线程里直接执行），返回时样式已写完，
    //    紧接着补刀，顺序确定。
    let handle = app.clone();
    let posted = app.run_on_main_thread(move || {
        for label in ["ink", "dock"] {
            if let Some(w) = handle.get_webview_window(label) {
                let _ = w.show();
                log::info!(
                    "[PPT] 显示窗口 {label}：visible={}",
                    w.is_visible().unwrap_or(false)
                );
            }
        }
        // dock 是交互窗口、不做穿透，只需要补 ink。
        #[cfg(windows)]
        reapply_ink_click_through(&handle);
    });
    if let Err(err) = posted {
        log::warn!("[PPT] 主线程显示 ink/dock 失败：{err}");
    }
}

#[tauri::command]
fn set_dock_position(app: tauri::AppHandle, x: i32, y: i32) -> Result<(), String> {
    let dock = app
        .get_webview_window("dock")
        .ok_or_else(|| "找不到 dock 窗口".to_string())?;

    // 🔴🔴 **越界兜底：最左侧超出屏幕 ⇒ 强制拉回默认位置**（2026-10-25，A萌菌要求）。
    //
    //   为什么要兜：dock 是可拖动的悬浮球，拖到屏幕左外侧时**整个窗口跑到屏幕外**，
    //   用户既看不见它、也点不回来（只能杀进程重启）——球"丢了"。
    //   之前 `set_dock_position` 是裸的 `set_position`，完全不做边界检查。
    //
    //   判据用**窗口左边缘**（x < 屏幕左边界）而不是"中心点"：
    //   球有大小，中心点还在屏内但左半截出去了，也算丢。
    //
    //   "默认位置"= 与 `place_windows` 同一套规则（置底模式→底部中央，否则→右下角），
    //   抽成 `default_dock_pos()` 避免两处各写一份、日后走样。
    let monitor = dock
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| dock.primary_monitor().ok().flatten());
    if let Some(monitor) = monitor {
        let mpos = monitor.position();
        if x < mpos.x {
            let cur = dock.outer_size().unwrap_or(tauri::PhysicalSize::new(120, 120));
            let (dx, dy) = default_dock_pos(&mpos, &monitor.size(), cur.width as i32, cur.height as i32);
            log::warn!("[dock] 左边缘超出屏幕（x={x} < 屏幕左 { }），拉回默认位置 ({dx},{dy})", mpos.x);
            let _ = dock.set_position(PhysicalPosition::new(dx, dy));
            return Ok(());
        }
    }

    let _ = dock.set_position(PhysicalPosition::new(x, y));
    Ok(())
}

/// dock 的**默认落点**（物理坐标）：置底模式→底部中央，否则→右下角。**边距为 0 = 真贴边**。
///
/// 抽出来给三处共用：`place_windows`（启动摆放）、`fit_dock` 的 bottomcenter 分支、
/// 以及 `set_dock_position` 的越界兜底 —— 免得三处各写一份、日后走样。
fn default_dock_pos(
    mpos: &tauri::PhysicalPosition<i32>,
    msize: &tauri::PhysicalSize<u32>,
    w: i32,
    h: i32,
) -> (i32, i32) {
    let margin = 0; // 真贴边（300% 缩放下留缝会被看成"没贴底"）
    if dock_bottom_mode() {
        // 底部中央：显示器水平中心减去半宽，垂直贴底
        let cx = mpos.x + msize.width as i32 / 2;
        (cx - w / 2, mpos.y + msize.height as i32 - h - margin)
    } else {
        (
            mpos.x + msize.width as i32 - w - margin,
            mpos.y + msize.height as i32 - h - margin,
        )
    }
}

/// 控制「退出置底」独立小球窗口的显隐。
///
/// 底部模式下 dock 自带的悬浮球被隐藏，改用这个**独立窗口**的退出球
/// （屏幕右下角、可拖动）来切回正常模式——点它即把 dockBottom 设回 false。
/// 窗口创建必须丢到独立线程（`WebviewWindowBuilder::build()` 会同步等主线程，
/// 同步命令本身就在主线程，主等主 = 自锁，见 open_settings_window 的说明）。
#[tauri::command]
fn set_exit_orb(app: tauri::AppHandle, visible: bool) -> Result<(), String> {
    std::thread::spawn(move || {
        if let Err(err) = set_exit_orb_blocking(&app, visible) {
            log::error!("[exitOrb] 失败：{err}");
        }
    });
    Ok(())
}

/// 真正的开/关逻辑（跑在独立线程上）。
fn set_exit_orb_blocking(app: &tauri::AppHandle, visible: bool) -> Result<(), String> {
    let win = match app.get_webview_window("exitOrb") {
        Some(w) => w,
        None => {
            if !visible {
                // 仅要隐藏、但退出球还不存在：没必要为了「隐藏」而新建一个窗口。
                return Ok(());
            }
            let builder = tauri::WebviewWindowBuilder::new(
                app,
                "exitOrb",
                tauri::WebviewUrl::App("exitorb.html".into()),
            )
            .title("AmengBoard 退出置底")
            .inner_size(30.0, 30.0)
            .resizable(false)
            .decorations(false)
            .transparent(true)
            .always_on_top(true)
            .skip_taskbar(true)
            .shadow(false);
            let w = builder
                .build()
                .map_err(|e| format!("创建 exitOrb 窗口失败：{e}"))?;
            // 让退出球压在 ink 全屏层之上，并置顶保证可点。
            // 层级看门狗只管 dock，不会碰它，所以这里一次性 owner + raise 就够。
            #[cfg(windows)]
            {
                if let (Some(eh), Some(ih)) = (
                    w.hwnd().ok(),
                    app.get_webview_window("ink").and_then(|i| i.hwnd().ok()),
                ) {
                    win32::set_owner(eh.0 as isize, ih.0 as isize);
                    win32::raise_to_top(eh.0 as isize);
                }
            }
            w
        }
    };
    // 🔴 30×30 会被系统「最小跟踪尺寸」（≈135×37）钳住：只要窗口还带
    // WS_THICKFRAME，inner_size / set_size 想设得比它小都会被悄悄钳回去。
    // 所以无论新建还是复用，都先剥掉 THICKFRAME 再补一次 set_size，
    // 否则退出球永远是个 135×37 的大窗、球体在窗口里错位还被裁切。
    #[cfg(windows)]
    if let Ok(h) = win.hwnd() {
        win32::strip_thickframe(h.0 as isize);
    }
    let _ = win.set_size(tauri::LogicalSize::new(30.0_f64, 30.0_f64));
    log::info!(
        "[exitOrb] 窗口尺寸 outer={:?}",
        win.outer_size().map(|s| (s.width, s.height)).unwrap_or((0, 0))
    );
    if visible {
        // 定位到屏幕右下角（与 dock 默认位置同款留白），每次显示都重定位，
        // 避免用户把它拖走后、下次进底部模式又跳回旧位置造成困惑。
        if let Ok(Some(monitor)) = win.current_monitor() {
            let size = monitor.size();
            let mpos = monitor.position();
            let sc = win.scale_factor().unwrap_or(1.0);
            let margin = (20.0 * sc).round() as i32;
            let cw = win.outer_size().map(|s| s.width as i32).unwrap_or(72);
            let ch = win.outer_size().map(|s| s.height as i32).unwrap_or(72);
            let x = mpos.x + size.width as i32 - cw - margin;
            let y = mpos.y + size.height as i32 - ch - margin;
            let _ = win.set_position(PhysicalPosition::new(x, y));
        }
        let _ = win.show();
    } else {
        let _ = win.hide();
    }
    Ok(())
}

/// 翻页小窗（左 / 右各一）的常驻创建 + 显示 / 隐藏。
///
/// 这两个窗口刻意**不加** `WS_EX_TRANSPARENT`（不穿透），但加 `WS_EX_NOACTIVATE`
/// （点了不抢 PPT 焦点），所以放映模式下点它们既能翻页、又不会把焦点从 PPT 抢走。
/// 这是修「翻页按钮点了没反应 / 点了都只翻下一页」的根治手段——
/// 旧版把按钮放在会穿透的批注层里，点击直接穿到了 PPT 上。
///
/// 窗口尺寸固定（112×46）、owner 设为 ink 并置顶，永远浮在批注层之上且可点。
/// 必须丢到独立线程跑 `WebviewWindowBuilder::build()`（同 set_exit_orb 的教训）。
#[tauri::command]
fn set_ppt_pager(app: tauri::AppHandle, visible: bool) -> Result<(), String> {
    std::thread::spawn(move || {
        if let Err(err) = set_ppt_pager_blocking(&app, visible) {
            log::error!("[pptPager] 失败：{err}");
        }
    });
    Ok(())
}

/// 翻页小窗的尺寸（CSS 逻辑像素，Rust 侧只用于创建时的初始值）。
///
/// 🔴 必须与前端 pptpager.js 的 `PAGER_W` **严格一致**：两边不一致的话，
///    收起时窗口会被拉回旧宽度（格子里放不下三个键 / 退出键被裁）。
///    2026-10-11 曾为放「退出」键调宽到 142，后按用户要求把退出键移进缩略图
///    侧边栏 ⇒ 宽度回到 112（收起态只剩 [<] [i/n] [>] 三个键）。
const PAGER_W: f64 = 112.0;
const PAGER_H: f64 = 46.0;

/// 【调试】当前是否处于 `AMENG_DEBUG_PPT` 调试模式。
///
/// 供 `pptwait.html` 主动查询 —— 因为后端那句 `emit("ppt-wait-debug")`
/// 发生在窗口 `show()` 的那一刻，**早于 WebView 加载完脚本**，
/// 事件会被直接丢掉（与 `ppt-request-state` 的首帧竞态同类）。
/// 所以除了 emit，前端还必须能主动问一句。
#[tauri::command]
fn ppt_debug_mode() -> bool {
    matches!(
        std::env::var("AMENG_DEBUG_PPT").ok().as_deref(),
        Some("wait") | Some("both")
    )
}

/// 显示「正在连接演示软件…」等待小窗（屏幕左上角）。
///
/// 🔴 **为什么需要**：进放映后要走 M1 探测 + **PowerShell worker 冷启动（~1s）**
/// 才出结果，这段里翻页器还没建、页码读不出来，现象是「按了没反应 / 页码一直 1/?」。
/// 这个窗把这段空白明说出来，而不是让用户对着课件猜。
///
/// 焦点与层级：`WS_EX_NOACTIVATE`（不抢 PPT 焦点，抢了会让正在放的幻灯片黑屏）
/// + owner = ink（浮在批注层之上）。已存在则只置前，不重复建。
pub fn show_ppt_wait(app: tauri::AppHandle) {
    // 调试模式（AMENG_DEBUG_PPT）下不让它自动消失：真实路径里那个窗口由
    // ppt.rs 在翻页小窗就位后 emit `ppt-wait-done` 关闭，而调试时那个事件不来 ——
    // 于是"帮助调试的窗口"会在超时后自己关掉，最想看的时候恰好没了。
    //
    // 🔴 判据除了 emit 还提供 `ppt_debug_mode` 命令让前端主动问：
    //    emit 发生在窗口 show() 那一刻，**早于 WebView 加载完脚本**，事件会被丢掉
    //    （与 `ppt-request-state` 的首帧竞态同类）。
    let debug = ppt_debug_mode();
    std::thread::spawn(move || {
        let win = if let Some(w) = app.get_webview_window("pptWait") {
            w
        } else {
            let b = tauri::WebviewWindowBuilder::new(
                &app,
                "pptWait",
                tauri::WebviewUrl::App("pptwait.html".into()),
            )
            .title("AmengBoard 正在连接")
            .inner_size(268.0, 92.0)
            .resizable(false)
            .decorations(false)
            .transparent(true)
            .always_on_top(true)
            .skip_taskbar(true)
            .shadow(false);
            match b.build() {
                Ok(w) => w,
                Err(err) => {
                    log::error!("[pptWait] 等待小窗创建失败：{err}");
                    return;
                }
            }
        };
        #[cfg(windows)]
        {
            if let (Some(wh), Some(ih)) = (
                win.hwnd().ok(),
                app.get_webview_window("ink").and_then(|i| i.hwnd().ok()),
            ) {
                let h = wh.0 as isize;
                win32::set_no_activate(h);
                win32::strip_thickframe(h);
                win32::set_owner(h, ih.0 as isize);
                win32::raise_to_top(h);
            }
        }
// 🔴 **放右上角**（2026-10-11 改，原为左上）：
        //   进 PPT 放映时 dock 悬浮球会挪到**左上角**避让翻页小窗（见 fit_dock 的
        //   topleft 锚点），而本窗口原先也在左上 ⇒ 两者直接重叠，
        //   等待小窗会把悬浮球盖住（用户根本点不到「退出演示」）。
        //   右上角是三者之外唯一稳定空位：PPT 自己那里不放内容、
        //   翻页小窗在左右下角、dock 在左上。
        //   margin 与翻页小窗一致（18 × scale）。CSS 尺寸 → 物理像素。
        if let Ok(Some(monitor)) = win.current_monitor().or_else(|_| win.primary_monitor()) {
            let size = monitor.size();
            let mpos = monitor.position();
            let sc = win.scale_factor().unwrap_or(1.0);
            let margin = (18.0 * sc).round() as i32;
            let cw = win.outer_size().map(|s| s.width as i32).unwrap_or(268);
            let x = mpos.x + size.width as i32 - cw - margin;
            let _ = win.set_position(PhysicalPosition::new(x, mpos.y + margin));
        }
        // 右上角定位（抽成 anchor_pager_wait 是为了让标题栏看门狗剥完标题栏后
        // 能重新锚一次，否则窗口宽度变小、左上角不动 ⇒ 右边缘缩进）
        anchor_pager_wait(&win);
        let _ = win.show();
        // 诊断：窗口走到这一步说明创建成功。这里打一下可见性与矩形 ——
        // 之前"调试时抓不到窗口"查了三轮，每次都靠猜；把这一步的状态记进日志，
        // 下次直接读日志就知道是"没建出来"还是"建了但没显示"。
        log::info!(
            "[pptWait] 已显示 debug={} 可见={} 矩形={:?}",
            debug,
            win.is_visible().unwrap_or(false),
            win.outer_position()
                .map(|p| (p.x, p.y))
                .map_err(|e| e.to_string())
        );
        // 通知前端「不要自关」（仅调试模式）。用 emit 而不是 URL 查询串 ——
        // 本项目从未在 WebviewUrl::App 上用过 `?debug=1`，不赌未验证的行为。
        if debug {
            let _ = win.emit("ppt-wait-debug", serde_json::json!({}));
        }
    });
}

/// 关闭等待小窗（探测有结果时调用）。
pub fn hide_ppt_wait(app: tauri::AppHandle) {
    std::thread::spawn(move || {
        if let Some(w) = app.get_webview_window("pptWait") {
            let _ = w.hide();
        }
    });
}

/// 真正逻辑（跑在独立线程上）。
pub fn set_ppt_pager_blocking(app: &tauri::AppHandle, visible: bool) -> Result<(), String> {
    for (label, side) in [("pptPagerL", "left"), ("pptPagerR", "right")] {
        let win = if let Some(w) = app.get_webview_window(label) {
            w
        } else {
            let builder = tauri::WebviewWindowBuilder::new(
                app,
                label,
                // 🔴 **URL 必须带 side**（2026-10-17 修「左右两个翻页器同时展开」）。
                //    两个窗口加载的是同一份 pptpager.html，各有一份 gridOpen 状态，
                //    天然会同时展开（用户实机截图：左右两块面板并排杵着）。
                //    前端靠这个参数认领身份，才能做左右互斥。
                //    （之前这行被去掉是因为"翻页器不依赖 side"，现在真的依赖了。）
                tauri::WebviewUrl::App(format!("pptpager.html?side={side}").into()),
            )
            .title("AmengBoard 翻页")
            .inner_size(PAGER_W, PAGER_H)
            .resizable(false)
            .decorations(false)
            .transparent(true)
            .always_on_top(true)
            .skip_taskbar(true)
            .shadow(false);
            match builder.build() {
                Ok(w) => w,
                Err(err) => {
                    log::error!("[pptPager] 创建 {label} 失败：{err}");
                    return Err(format!("创建 {label} 窗口失败：{err}"));
                }
            }
        };
        // 🔴 **每次都把尺寸钉回 PAGER_W/PAGER_H**（不只是创建时）。
        //    实测 2026-10-11：调试窗口留下的旧尺寸不会随代码改动收缩，
        //    表现是「翻页器右侧被别的东西压住/内容排不开」—— 而内容排不开时
        //    用户看到的就是 UI 坏了。定位时容易误以为是 CSS 问题。
        //    代价可忽略（一次 SetWindowPos 级调用）。
        {
            let sc = win.scale_factor().unwrap_or(1.0);
            let _ = win.set_size(tauri::PhysicalSize::new(
                (PAGER_W * sc).round() as u32,
                (PAGER_H * sc).round() as u32,
            ));
        }
        #[cfg(windows)]
        {
            if let (Some(wh), Some(ih)) = (
                win.hwnd().ok(),
                app.get_webview_window("ink").and_then(|i| i.hwnd().ok()),
            ) {
                let h = wh.0 as isize;
                win32::set_no_activate(h); // 点击不抢 PPT 焦点
                win32::strip_thickframe(h); // 去掉最小尺寸钳制，小窗真正小下来
                win32::set_owner(h, ih.0 as isize); // 永远浮在批注层之上
                win32::raise_to_top(h); // + 置顶，保证可点
            }
        }
        // 定位到屏幕左右下角（current_monitor 失败回退 primary_monitor）
        // 抽成 anchor_pager() 是为了让标题栏看门狗剥完标题栏后能**重新锚一次**
        // （否则窗口会因高度变小而上浮，见该函数的注释）。
        //
        // 🔴 **尺寸显式传收起态常量**（2026-10-23 修 B1）：上面刚把这个窗的尺寸
        //    钉回 PAGER_W×PAGER_H，所以这里的目标尺寸是已知的，不该再回读。
        //    展开态（680×400）由前端 `setWindowSize()` 自己锚，不归 Rust 管。
        anchor_pager(&win, side, Some((PAGER_W, PAGER_H)));
        if visible {
            let _ = win.show();
        } else {
            let _ = win.hide();
        }
    }
    Ok(())
}

/// 把翻页小窗钉到屏幕底部（左窗贴左、右窗贴右）。
///
/// 🔴 **尺寸必须由调用方显式传入，不要回读 `outer_size()`**（2026-10-23 改）：
/// 回读值在标题栏「加回来 → 剥掉」的循环里会停在**带标题栏的过渡态（更大）**，
/// 用它算 `y` 会把窗口整体放高一个标题栏高 —— 这正是 A萌菌实机报的
/// 「**收起 / 展开都没有贴到底部**」（10-18 我在这里回读，还被探针的 27px 假象骗过去了）。
///
/// `None` 时退回回读（仅用于调试/未知形态），并打日志说明用了回退值。
fn anchor_pager(win: &tauri::WebviewWindow, side: &str, want: Option<(f64, f64)>) {
    let monitor = match win.current_monitor() {
        Ok(Some(m)) => m,
        _ => match win.primary_monitor() {
            Ok(Some(m)) => m,
            _ => return,
        },
    };
    let size = monitor.size();
    let mpos = monitor.position();
    let sc = win.scale_factor().unwrap_or(1.0);
    // 🔴🔴 **边距归零 = 真贴边**（2026-10-25 修 B1「翻页器没贴到底部」）。
    //   原来用 `18 × scale`：一体机 300% 缩放下 scale=1.5~3 ⇒ 边距 27~54px，
    //   屏幕上看着就是"悬在底部上方一截"，用户明确报"没贴到底部"。
    //   「置底 / 贴底」的语义就是**底边与屏幕底边重合**，不是"离底 18px"。
    let margin = 0;
    // 目标尺寸：优先用调用方给的（CSS 逻辑像素），拿不到才回读。
    let (cw, ch, from_fallback) = match want {
        Some((w, h)) => ((w * sc).round() as i32, (h * sc).round() as i32, false),
        None => {
            let cw = win
                .outer_size()
                .map(|s| s.width as i32)
                .unwrap_or((PAGER_W * sc) as i32);
            let ch = win
                .outer_size()
                .map(|s| s.height as i32)
                .unwrap_or((PAGER_H * sc) as i32);
            (cw, ch, true)
        }
    };
    let x = if side == "left" {
        mpos.x + margin
    } else {
        mpos.x + size.width as i32 - cw - margin
    };
    let y = mpos.y + size.height as i32 - ch - margin;
    let _ = win.set_position(PhysicalPosition::new(x, y));
    // 诊断：把锚定结果打出来。「没贴底」这类问题，看这行就能直接读实际底边距
    // 与期望值（margin），不必再截图量像素。`回退` 标记用于识别"尺寸是猜的"。
    log::info!(
        "[pptPager] {side} 锚定：窗口 {cw}×{ch} @ ({x},{y})，屏幕 {}×{} @ ({},{}），margin={margin}，底边距={}px{}",
        size.width, size.height, mpos.x, mpos.y,
        (mpos.y + size.height as i32) - (y + ch),
        if from_fallback { "（尺寸为回读值，可能是过渡态）" } else { "" }
    );
}

/// 把等待小窗钉到屏幕**右上角**（2026-10-18 从 show_ppt_wait 里抽出）。
///
/// 抽出来的理由同 anchor_pager：标题栏看门狗剥掉标题栏后要能重新锚一次，
/// 否则窗口宽度变小、左上角不动 ⇒ 右边缘缩进，看着偏离右上角。
fn anchor_pager_wait(win: &tauri::WebviewWindow) {
    let monitor = match win.current_monitor() {
        Ok(Some(m)) => m,
        _ => match win.primary_monitor() {
            Ok(Some(m)) => m,
            _ => return,
        },
    };
    let size = monitor.size();
    let mpos = monitor.position();
    let sc = win.scale_factor().unwrap_or(1.0);
    let margin = (18.0 * sc).round() as i32;
    let cw = win.outer_size().map(|s| s.width as i32).unwrap_or(268);
    let x = mpos.x + size.width as i32 - cw - margin;
    let _ = win.set_position(PhysicalPosition::new(x, mpos.y + margin));
}

/// 读取「工具栏自动置底」开关。设置里没写则回落 false。
fn dock_bottom_mode() -> bool {
    get_settings()
        .parse::<serde_json::Value>()
        .ok()
        .and_then(|v| v.get("dockBottom").and_then(|b| b.as_bool()))
        .unwrap_or(false)
}

/// 摆放两个窗口：ink 铺满主显示器，dock 贴右下角。
fn place_windows(app: &tauri::AppHandle) {
    if let Some(ink) = app.get_webview_window("ink") {
        if let Ok(Some(monitor)) = ink.current_monitor() {
            let size = monitor.size();
            let position = monitor.position();
            let _ = ink.set_size(PhysicalSize::new(size.width, size.height));
            let _ = ink.set_position(PhysicalPosition::new(position.x, position.y));
        }
        #[cfg(windows)]
        if let Ok(hwnd) = ink.hwnd() {
            win32::set_no_activate(hwnd.0 as isize);
            // 摆完窗口也剥一次标题栏（显示器 / DPI 变化后系统会重新套框）
            win32::strip_caption(hwnd.0 as isize);
        }
    }

    if let Some(dock) = app.get_webview_window("dock") {
        if let Ok(Some(monitor)) = dock.current_monitor() {
            let size = monitor.size();
            let mpos = monitor.position();
            // 按窗口「当前实际尺寸」贴右下角（默认），或底部中央（自动置底模式），
            // 而不是写死数值：默认收起态和展开态尺寸不同，前端随后会用 fit_dock 精修。
            // 🔴 落点规则统一走 `default_dock_pos()`（边距 0 = 真贴边；置底判断也在里面），
            //    免得这里 / fit_dock / 越界兜底三处各写一份、日后走样。
            if let Ok(current) = dock.outer_size() {
                let (x, y) = default_dock_pos(
                    &mpos,
                    &size,
                    current.width as i32,
                    current.height as i32,
                );
                let _ = dock.set_position(PhysicalPosition::new(x, y));
            }
        }
        let _ = dock.set_always_on_top(true);
        let _ = dock.show();
        // 关键：ink 是全屏实心窗口，必须把 dock 强行抬到它上面
        #[cfg(windows)]
        if let Ok(hwnd) = dock.hwnd() {
            win32::raise_to_top(hwnd.0 as isize);
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
/// 检测系统是否已安装 Microsoft WebView2 运行时（Evergreen）。
///
/// 用 Advanced Installer 等第三方打包时，Tauri 自带的 webviewInstallMode
/// 引导不会生效；若目标机没装 WebView2，程序会在创建窗口时直接 panic（静默崩溃）。
/// 这里在构建任何窗口之前先查注册表，缺失就给出明确的下载引导而不是崩溃。
#[cfg(windows)]
fn webview2_installed() -> bool {
    use windows::Win32::System::Registry::*;
    use windows::core::PCWSTR;
    const GUID: &str = "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";
    let candidates = [
        (
            HKEY_CURRENT_USER,
            format!("SOFTWARE\\Microsoft\\EdgeUpdate\\Clients\\{GUID}"),
        ),
        (
            HKEY_LOCAL_MACHINE,
            format!("SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\{GUID}"),
        ),
    ];
    for (hive, path) in candidates {
        let path_w: Vec<u16> = path.encode_utf16().chain(std::iter::once(0)).collect();
        let mut hkey = HKEY(std::ptr::null_mut());
        let status =
            unsafe { RegOpenKeyExW(hive, PCWSTR(path_w.as_ptr()), Some(0), KEY_READ, &mut hkey) };
        if status.is_ok() {
            unsafe {
                let _ = RegCloseKey(hkey);
            }
            return true;
        }
    }
    false
}

/// 单实例互斥体名（Local\ 命名空间：当前登录会话内唯一，不跨用户会话冲突）。
/// 句柄由首个成功创建互斥体的进程持有到退出，系统自动回收。
#[cfg(windows)]
const SINGLE_INSTANCE_MUTEX: &str = "Local\\AmengBoard.SingleInstance";

/// 单实例闸门：返回 true 表示当前进程是唯一实例；false 表示已有实例在运行。
///
/// 用命名互斥体 CreateMutexW 实现：第二个进程创建同名互斥体会拿到
/// ERROR_ALREADY_EXISTS。若已有实例以管理员身份运行，非管理员进程创建会得到
/// ERROR_ACCESS_DENIED（无法打开该互斥体），同样视为「已在运行」。
/// 成功路径故意不 CloseHandle —— 保持互斥体存活直到进程退出。
#[cfg(windows)]
fn acquire_single_instance() -> bool {
    use windows::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_ACCESS_DENIED, ERROR_ALREADY_EXISTS,
    };
    use windows::Win32::System::Threading::CreateMutexW;
    use windows::core::PCWSTR;

    let name_w: Vec<u16> = SINGLE_INSTANCE_MUTEX
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    unsafe {
        match CreateMutexW(None, false, PCWSTR(name_w.as_ptr())) {
            Ok(handle) => {
                if GetLastError() == ERROR_ALREADY_EXISTS {
                    // 已存在：关掉刚拿到的重复句柄，让调用方提示并退出。
                    let _ = CloseHandle(handle);
                    false
                } else {
                    // 首个实例：不关闭句柄，保持互斥体直到本进程退出。
                    std::mem::forget(handle);
                    true
                }
            }
            Err(e) => {
                // windows-rs 把 Win32 错误包进 HRESULT（0x8007xxxx），低 16 位即错误码。
                let win32_code = (e.code().0 as u32) & 0xFFFF;
                if win32_code == ERROR_ACCESS_DENIED.0 {
                    false
                } else {
                    // 其他异常不拦启动，避免因创建互斥体失败导致程序完全打不开。
                    true
                }
            }
        }
    }
}

/// 已有实例运行时的系统提示框（纯 Win32 MessageBox，不依赖 WebView）。
#[cfg(windows)]
fn prompt_already_running() {
    use windows::Win32::UI::WindowsAndMessaging::*;
    use windows::core::PCWSTR;
    let text = "AmengBoard 已在运行，无需重复启动。";
    let caption = "AmengBoard";
    let text_w: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
    let caption_w: Vec<u16> = caption
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    unsafe {
        let _ = MessageBoxW(
            None,
            PCWSTR(text_w.as_ptr()),
            PCWSTR(caption_w.as_ptr()),
            MB_ICONINFORMATION | MB_OK | MB_SYSTEMMODAL | MB_SETFOREGROUND | MB_TOPMOST,
        );
    }
}

/// WebView2 缺失时弹出的引导框（纯 Win32 MessageBox，不依赖任何 WebView 窗口）。
#[cfg(windows)]
fn prompt_webview2_missing() {
    use windows::Win32::UI::WindowsAndMessaging::*;
    use windows::core::PCWSTR;
    let text = "AmengBoard 需要 Microsoft WebView2 运行时才能运行。\n\n请前往以下地址下载并安装「WebView2 运行时（Evergreen 引导程序）」后重新启动本程序：\nhttps://developer.microsoft.com/zh-cn/microsoft-edge/webview2/\n\n（教室一体机若已联网，安装程序会自动完成；若离线，请提前在有网机器上拷好离线安装包。）";
    let caption = "AmengBoard 启动失败：缺少 WebView2";
    let text_w: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
    let caption_w: Vec<u16> = caption.encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        let _ = MessageBoxW(
            None,
            PCWSTR(text_w.as_ptr()),
            PCWSTR(caption_w.as_ptr()),
            MB_ICONERROR | MB_OK,
        );
    }
}

pub fn run() {
    // 单实例闸门：必须在任何窗口 / WebView / 后台线程创建之前拦截。
    // 已有实例运行时弹出「AmengBoard 已在运行」并直接退出，不创建第二批窗口。
    #[cfg(windows)]
    {
        if !acquire_single_instance() {
            prompt_already_running();
            return;
        }
    }
    // 启动入口的第一道闸门：确保 WebView2 运行时存在。
    // 用 Advanced Installer / 手动解压打包时，Tauri 的自动引导不生效，
    // 这里在创建任何窗口之前拦截，缺失则友好提示而非静默崩溃。
    #[cfg(windows)]
    {
        if !webview2_installed() {
            prompt_webview2_missing();
            return;
        }
    }
    // 启动参数尽早解析一次（OnceLock，之后前端查询拿同一份）；日志先落地。
    let _ = launch_flags();
    let boot = std::time::Instant::now();
    tauri::Builder::default()
        .plugin(
            tauri_plugin_log::Builder::default()
                .level(log::LevelFilter::Info)
                .targets([
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Stdout),
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Folder {
                        path: log_dir(),
                        file_name: Some("amengboard".to_string()),
                    }),
                ])
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            set_click_through,
            refresh_ink_caption,
            refresh_caption_of,
            set_click_through_raw,
            raise_dock,
            activate_dock,
            set_dock_capture_hidden,
            fit_dock,
            set_dock_position,
            ppt_get_annotator,
            ppt_set_annotator,
            set_exit_orb,
            set_ppt_pager,
            sync_ink_hole,
            clear_ink_hole,
            selftest_click_through,
            diagnose_owner,
            probe_windows,
            capture_screen,
            save_screenshot,
            save_blackboard_file,
            open_blackboard_file,
            save_draft,
            load_draft,
            list_drafts,
            rename_draft,
            delete_draft,
            get_settings,
            save_settings,
            set_autostart,
            get_autostart,
            create_desktop_shortcut,
            open_settings_window,
            open_ai_window,
            speech::speech_status,
            speech::speech_ensure_model,
            speech::speech_setup_install,
            speech::speech_prepare,
            speech::speech_start,
            speech::speech_stop,
            speech::speech_set_model_path,
            speech::speech_open_model_dir,
            speech::speech_open_external_dir,
            speech::speech_selftest,
            speech_model_record,
            speech_reset_model_record,
            ppt::ppt_probe,
            ppt::ppt_debug_windows,
            ppt_debug_mode,
            ppt::ppt_goto,
            ppt::ppt_thumbs_state,
            ppt::ppt_thumbs_request,
            ppt::ppt_thumb_data,
            ai_chat,
            ai_polish,
            get_ai_providers,
            get_ai_admin,
            save_websearch,
            save_ai_provider,
            add_ai_provider,
            open_data_dir,
            list_ai_sessions,
            save_ai_session,
            load_ai_session,
            rename_ai_session,
            delete_ai_session,
            write_ai_file,
            js_log,
            quit_app,
            get_launch_flags
        ])
        .setup(move |app| {
            // 跨进程协作：AI（独立进程）靠它请求截图。端点写
            // `<ATS_HOME>/runtime/board.json`，AI 起来后读它连上来。
            ats_ipc::start(app.handle().clone());
            log::info!("[启动] setup 开始 t={:?}", boot.elapsed());

            // 语音识别自检：把「DLL 能不能加载 / 模型在哪 / 要不要搬运」写进日志。
            // 真机上这三件事出问题时的表现都是「麦克风点了没反应」，没有这段日志就只能靠猜。
            // 只读状态、不加载模型，所以不占内存、不拖慢启动。
            #[cfg(windows)]
            {
                let st = speech::speech_status();
                log::info!("[语音] {}", st.summary());
                if !st.message().is_empty() {
                    log::info!("[语音] {}", st.message());
                }
            }

            // 首次配置即把语音模型安置到纯 ASCII 落点，并写进专用清单 speech-model.json。
            // 升级（12.24.2）：程序目录含中文且模型未安置时，不再自作主张搬到
            // ProgramData，而是弹「模型存放位置」窗口让用户现场指定目录；
            // 用户直接关窗 = 跳过 → 在窗口关闭事件里退回自动搬运兜底。
            #[cfg(windows)]
            {
                if speech::should_show_setup_dialog() {
                    log::info!("[语音] 检测到中文安装目录，弹出「模型存放位置」设置窗口");
                    open_speech_setup_window(app.handle());
                } else {
                    let h = app.handle().clone();
                    std::thread::spawn(move || {
                        if let Err(e) = speech::ensure_model_copied(&h) {
                            log::warn!("[语音] 首次模型搬运未成功（不影响后续懒加载重试）：{e}");
                        }
                    });
                }
            }

            // PPT 放映态探测（PPT 联动 · M1）：独立线程 500ms 轮询前台窗口，
            // 判断是不是在放 PPT/WPS；状态翻转时打日志 + emit "ppt-state"。
            // 纯只读、状态不变不输出，开销可忽略；页码相关留到 M2 的 COM。
            #[cfg(windows)]
            ppt::start_watch(app.handle().clone());

            // 【调试】AMENG_DEBUG_PPT=wait|pager|both 时启动即造出对应的小窗。
            // 开发机没装 PPT，翻页器 / 等待小窗平时根本不会被创建 ——
            // 而它们恰恰是最该看外观的部分（「退出」按钮挤不挤得下、
            // Acrylic 效果对不对）。这个开关让那些地方无条件可见。
            //
            // 🔴 **必须延迟到启动完成之后再建窗**（2026-10-11 实测踩到）：
            //   在这里直接建出来的窗口会「后端报已显示、前端脚本一行没跑、
            //   窗口也从窗口列表里消失」—— 查了三轮才定位：setup 尚未返回时
            //   主线程还在做启动初始化，另一个线程去 `build()` 会与之竞争，
            //   建出来的窗口被初始化流程丢弃。日志里 `可见=true` 只是
            //   "那一瞬间存在过"，不代表活下来了 —— 这就是**必须加生命周期日志**。
            //   真实路径没这问题：ppt.rs 的 start_watch 在同一处 spawn，
            //   它要等到轮询循环里真的检测到放映（那时 setup 早已返回）才建窗。
            #[cfg(windows)]
            if let Ok(v) = std::env::var("AMENG_DEBUG_PPT") {
                let h = app.handle().clone();
                let want = v.clone();
                std::thread::spawn(move || {
                    // 等启动流程彻底走完再建窗（2s 足够覆盖 setup + 首次布局）
                    std::thread::sleep(std::time::Duration::from_millis(2000));
                    if want == "wait" || want == "both" {
                        show_ppt_wait(h.clone());
                    }
                    if want == "pager" || want == "both" {
                        if let Err(e) = set_ppt_pager_blocking(&h, true) {
                            log::error!("[pptDebug] 造翻页小窗失败：{e}");
                        }
                    }
                });
            }

            place_windows(app.handle());
            log::info!("[启动] 窗口摆放完成 t={:?}", boot.elapsed());

            // 建立确定的层级：工具栏 > 批注层 > 其他窗口。
            // 靠的不是抢 Z 序，而是 Windows 的 owner 机制：
            // 附属窗口（owned window）永远显示在 owner 之上，由系统保证。
            #[cfg(windows)]
            {
                let hwnd_of = |label: &str| {
                    app.get_webview_window(label)
                        .and_then(|w| w.hwnd().ok())
                        .map(|h| h.0 as isize)
                };
                if let (Some(dock), Some(ink)) = (hwnd_of("dock"), hwnd_of("ink")) {
                    win32::set_owner(dock, ink);
                    // 设完 owner 再抬一次，保证初始状态立刻正确
                    win32::raise_to_top(dock);
                    log::info!(
                        "[层级] dock={dock:#x} owner={:#x} 期望={ink:#x}",
                        win32::owner_of(dock)
                    );
                }
            }

            #[cfg(windows)]
            for label in ["ink", "dock"] {
                if let Some(window) = app.get_webview_window(label) {
                    if let Ok(hwnd) = window.hwnd() {
                        // 🔴 守卫**只给 ink**。dock 绝不能装：它是真正要被点击、要拿
                        // 键盘焦点的交互窗口，禁止激活会让工具栏按钮全部失灵
                        // （设置 / AI / 笔 / 橡皮都点不动）——2026-10-02 实测回归。
                        // 此处曾依次尝试 install_no_caption_guard / refresh_frame / drop_window_theme，
                        // 三者**均已实测无效或有害**（会破坏激活状态机 / 反而画出标题栏 / 对 DWM
                        // 那条主题化标题栏无效）。实现与踩坑记录都留在 win32.rs 各自的文档注释里，
                        // 全部以 #[allow(dead_code)] 停用。
                        // 现状：只靠看门狗周期性 strip_caption 维持样式位干净。
                        log::info!("[启动] {label} {}", win32::describe(hwnd.0 as isize));
                    }
                }
            }

            // ── 标题栏看门狗（P0「批注模式顶部冒出 AmengBoard Ink 标题栏」）──
            //
            // 为什么「在关键点剥一次」不够：2026-10-01 实测取证
            // （tools/ameng_style_probe.py + 手工剥离对照实验）——
            //   · 启动 8s 后 ink 的 GWL_STYLE=0x14C80000，**仍带 WS_CAPTION|WS_BORDER|WS_DLGFRAME**；
            //   · 手工剥离后 =0x14080000，**连续观测 15s 都没被系统加回**。
            // 结论：不是系统会自动加回，而是某个窗口操作（tao 重新套用 decorations / 置顶 /
            // 尺寸变化）在**我们剥离之后**又把样式写回去了。加回时机不可预测 ⇒ 触发式必漏。
            //
            // 策略：启动期高频（250ms × 24 ≈ 6 秒，覆盖启动阶段密集的窗口操作），
            // 之后降到 1.5s 兜底。稳态下 strip_caption 发现样式已干净会立刻返回，
            // 全程只有一次 GetWindowLongW，开销可忽略。
            #[cfg(windows)]
            {
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    // 🔴 **纯覆盖层**窗口清单：这些必须完全无框。
                    //   · 不含 `dock` —— 它是交互窗口（按钮 + 输入框），
                    //     刷新/禁止激活都会破坏工具栏（2026-10-02 实测回归），
                    //     它靠 `strip_caption` 兜底即可。
                    //   · 不含 settings / ai / speechsetup —— 常规窗口，不动边框。
                    //   · `pptWait`（2026-10-11 新增的等待小窗）也在这一族里 ——
                    //     它是覆盖层小窗，一旦被 DWM 合成出标题栏，
                    //     就会在用户课件角落露出一条。
                    //   · `exitOrb`（退出置底球）**10-15 补进来**：它是独立窗口，
                    //     点它就成了前台，而擦标题栏的命令以前硬编码只作用于 ink。
                    //   · `dock`（工具栏）**10-24 补进来**：它是交互窗口，此前被
                    //     "只给 ink" 的理由排除在外，于是**失焦时冒的那条 GDI 渐变栏
                    //     从头到尾没人擦** —— 这正是 ISSUE-002 的主角。
                    //   · `ai`（AI 面板）**10-24 补进来**：10-11 新增窗口，
                    //     两份名单都漏了它 ⇒ 完全裸奔（连 strip_caption 都没覆盖到）。
                    // ⚠️ **没有 "ai"**：2026-10-25 AI 面板拆成独立程序
                    //    （`ai.amengteachingservice.app`），它不再是 board 的窗口，
                    //    标题栏擦除 / 层级校正都不归 board 管了。
                    const PURE_OVERLAYS: [&str; 6] = [
                        "ink", "pptPagerL", "pptPagerR", "exitOrb", "pptWait", "dock",
                    ];
                    // 各窗口上一轮是否在前台（边沿检测用）。
                    // 🔴 用一个 map 而不是 per-label 的 static：label 清单会随功能增长，
                    //    每加一个窗口就多写一个 static 太容易漏（这次 exitOrb 就是漏的）。
                    static FG_STATE: std::sync::OnceLock<
                        std::sync::Mutex<std::collections::HashMap<String, bool>>,
                    > = std::sync::OnceLock::new();
                    // 冒出一条灰白的活动标题栏，比不做这个提示还难看。
                    // ⚠️ **没有 "ai"**（10-25 拆成独立程序，同上）。
                    const LAYERS: [&str; 6] = [
                        "ink", "dock", "pptPagerL", "pptPagerR", "exitOrb", "pptWait",
                    ];
                    let mut boot_ticks = 0u32;
                    loop {
                        let gap = if boot_ticks < 24 { 250 } else { 1500 };
                        std::thread::sleep(std::time::Duration::from_millis(gap));
                        for label in LAYERS {
                            let Some(w) = handle.get_webview_window(label) else {
                                continue;
                            };
                            if let Ok(h) = w.hwnd() {
                                // 幂等地确保「不长标题栏」守卫在位（窗口可能被重建）。
                                // 分工：守卫管**画不画**（拦 WM_NCPAINT + WM_NCACTIVATE 后补擦）；
                                //      strip_caption 剥 GWL_STYLE 里的样式位，管**脏不脏**。
                                // 2026-10-01 实测：只有后者时，窗口一被激活（点画布）
                                // 照样会冒出一条标题栏，且事后再剥样式位也撤不掉 —— 两者缺一不可。
                                //
                                // 🔴🔴 **2026-10-24：守卫重新装到全部无边框窗口**
                                // （此前它从没被调用过——10-02 因"拦 WM_NCACTIVATE 改返回值"
                                //   破坏激活状态机而停用，之后一直是死代码）。
                                //    重新启用的前提：wndproc 已改成「WM_NCACTIVATE **放行** +
                                //    画完立刻 RedrawWindow」，返回值原样透传、不碰激活状态机。
                                //    这正是那条 GDI 渐变的真正落笔点（tao 源码级定案，
                                //    见项目根 ISSUE-002-失焦时DWM标题栏.md）。
                                // ⚠️ 不再有"只给 ink"的限制：dock 是交互窗口，
                                //    但本守卫不禁止激活（10-02 炸的是改返回值那版），
                                //    所以工具栏/输入框不受影响。
                                win32::install_no_caption_guard(h.0 as isize);
                                if win32::strip_caption(h.0 as isize) {
                                    log::warn!("[标题栏看门狗] {label} 被套上了标题栏，已剥除");
                                    // 🔴🔴 **翻页小窗：不要在这里自己重锚，交给前端**
                                    //    （2026-10-23 修 B1「收起/展开都没贴底」）。
                                    //
                                    //    这里 10-18 加过一段 `anchor_pager(&w, side)`，当时探针
                                    //    量到底边距 27px 就判定修好了 —— **结论是错的**，
                                    //    A萌菌实机两种状态都仍未贴底。
                                    //
                                    //    错在哪儿：`anchor_pager()` 用 `outer_size()` **回读**
                                    //    当前尺寸算 y。而 `strip_caption()` 只改样式位、
                                    //    明确用 `SWP_NOSIZE` 不动尺寸 ⇒ 标题栏
                                    //    「加回来 → 剥掉」的循环里，回读值会停在
                                    //    **带标题栏的过渡态（更大）** ⇒ y 算高
                                    //    ⇒ 窗口整体上浮一个标题栏高。
                                    //
                                    //    前端算几何用的是**常量**（收起 112×46 / 展开 680×400），
                                    //    setSize + setPosition 一把出，没有回读、没有过渡态
                                    //    ⇒ 结果确定。所以这里只负责通知。
                                    if label == "pptPagerL" || label == "pptPagerR" {
                                        let _ = w.emit(
                                            "ppt-pager-reanchor",
                                            serde_json::json!({}),
                                        );
                                    } else if label == "pptWait" {
                                        // 等待小窗是**右上角**锚定，不受"贴底"问题影响，
                                        // 且它没有前端几何逻辑 ⇒ 继续由 Rust 锚。
                                        anchor_pager_wait(&w);
                                    }
                                }
                                // ── 穿透位自愈（2026-12-02）──
                                // `show()` / `hide()` 等窗口操作会按 tao 自己的
                                // WindowFlags 整体重写 GWL_EXSTYLE，把手工加的
                                // WS_EX_TRANSPARENT | WS_EX_LAYERED 抹掉
                                // （详见 INK_CLICK_THROUGH 的注释）。
                                // 触发式补刀已覆盖当前所有 show 路径；这里是
                                // 「最终一致」兜底：窗口上的实际位与后端记账的
                                // 期望态不一致就补回来 —— 即便将来又有人加了
                                // 一条 show 路径，也不会再让批注层变成实心。
                                // 前 4 秒跳过：启动期的穿透自检（1.5s 后跑）会
                                // 故意来回切这个位，那时候补刀只会污染自检读数。
                                // 隐藏态也跳过：进放映时 ink 本来就被 hide 了，
                                // tao 同样会抹掉穿透位，但看不见就没有影响；
                                // 退出放映的 show() 有触发式补刀负责，不需要看门狗
                                // 在隐藏期间反复写一个没人看的窗口。
                                if label == "ink"
                                    && boot_ticks >= 16
                                    && w.is_visible().unwrap_or(false)
                                {
                                    let want = INK_CLICK_THROUGH
                                        .load(std::sync::atomic::Ordering::SeqCst);
                                    if win32::is_click_through(h.0 as isize) != want {
                                        log::warn!(
                                            "[穿透看门狗] ink 穿透位与期望态不一致（期望 {want}），按期望态补回"
                                        );
                                        reapply_ink_click_through(&handle);
                                    }
                                }
                                // ink 在前台时，DWM 可能在**任意一次鼠标交互后**重新合成那条
                                // 活动标题栏（用户报的「开始/结束一个笔画时闪一下」就是它）。
                                // 主路径是前端在 pointerdown/pointerup 后主动调 `refresh_ink_caption`
                                // （约 40ms 内擦掉）；这里做「最终一致」兜底：只要它是前台就补擦一次。
                                // 单次 RedrawWindow 实测约 2ms，1.5s 一轮的开销可忽略。
                                // 完整踩坑记录见 win32::refresh_caption。
                                                                // ink / exitOrb / 翻页小窗在前台或**离开前台**时，
                                // DWM 都可能重新合成那条活动标题栏。
                                //   · 成为前台：DWM 当场画一条（用户报的「点一下球就冒」）
                                //   · 离开前台：DWM 把活动栏改成非活动色，**那条栏仍在**
                                //     （用户报的「悬浮球失去焦点时经常出现」就是这一种，
                                //      只擦前台那一侧的话，失焦后它会变灰继续赖着）
                                // 所以**前后台两个方向都擦**，且用边沿检测避免每轮白刷。
                                // 单次 RedrawWindow 实测约 2ms，1.5s 一轮的开销可忽略。
                                // 完整踩坑记录见 win32::refresh_caption。
                                if PURE_OVERLAYS.contains(&label) {
                                    let fg = win32::is_foreground(h.0 as isize);
                                    let prev = FG_STATE.get_or_init(|| {
                                        std::sync::Mutex::new(std::collections::HashMap::new())
                                    });
                                    let changed = {
                                        let mut m = prev.lock().unwrap();
                                        let was = m.get(label).copied().unwrap_or(false);
                                        if was != fg {
                                            m.insert(label.to_string(), fg);
                                            true
                                        } else {
                                            false
                                        }
                                    };
                                    if changed {
                                        win32::refresh_caption(h.0 as isize);
                                        log::info!(
                                            "[标题栏看门狗] {label} {}前台，已重绘擦除 DWM 标题栏",
                                            if fg { "进入" } else { "离开" }
                                        );
                                    }
                                }
                            }
                        }
                        if boot_ticks < 24 {
                            boot_ticks += 1;
                        }
                    }
                });
            }

            // ── 层级看门狗（P0「冻结后工具栏被埋」的兜底自愈）──
            //
            // 光靠"触发式"校正不够：漏掉任何一条路径（或系统在某次操作里顺手改了 Z 序），
            // 工具栏就会被全屏批注层盖住 —— 而它是唯一的操作入口，等于程序失控。
            // 这里每 1.5s 用 WindowFromPoint 直接问系统「工具栏中心那块地方归谁」：
            // 答不是工具栏就立刻重新 owner + 抬升，并把现场写进日志（含命中句柄，便于回溯）。
            // 命中判定必须取 GA_ROOT：WebView2 的命中目标是子窗口，不取 root 会误判。
            #[cfg(windows)]
            {
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    let mut repaired: u32 = 0;
                    loop {
                        std::thread::sleep(std::time::Duration::from_millis(1500));
                        let Some(dock) = handle.get_webview_window("dock") else {
                            continue;
                        };
                        if !dock.is_visible().unwrap_or(false) {
                            continue;
                        }
                        let (Ok(pos), Ok(size)) = (dock.outer_position(), dock.outer_size())
                        else {
                            continue;
                        };
                        let Ok(hwnd) = dock.hwnd() else { continue };
                        let dock_hwnd = hwnd.0 as isize;
                        let cx = pos.x + size.width as i32 / 2;
                        let cy = pos.y + size.height as i32 / 2;
                        let hit = win32::root_window_at(cx, cy);
                        if hit != 0 && hit != dock_hwnd {
                            repaired += 1;
                            log::warn!(
                                "[层级看门狗] 工具栏被盖住：({cx},{cy}) 命中 {hit:#x}，应为 {dock_hwnd:#x}，第 {repaired} 次自愈"
                            );
                            if let Some(info) = enforce_dock_layer(&handle) {
                                log::warn!("[层级看门狗] 已重新校正：{info}");
                            }
                        }
                    }
                });
            }
            // ── 穿透首次点击探针（色板 / 清屏滑块自动收起）──
            //
            // 需求：开了穿透后，用户第一次点屏幕（也就是真去操作底层程序了），
            // 就把工具栏上的色板 / 清屏滑块收起来 —— 面板挡着底层内容，
            // 又是「不叠叠乐」的一部分。
            //
            // 🔴 **判据必须是「前台进程换人了」，不能指望 ink 发事件**：
            // 穿透打开后 ink 收不到任何指针事件，那一下点给了底层窗口，
            // 事件根本到不了前端。所以只能在后端看 —— 每 250ms 问一次
            // 「当前前台窗口属于谁」，**从自己（amengboard）变成别人**
            // 就是一个边沿，正好对应"用户刚点了穿透区"。
            //
            // 为什么不用 GetAsyncKeyState / 低级鼠标钩子：要装钩子（新 DLL 或
            // 回调注入）是更大的改动，而这里要的只是"有没有点到别的窗口"，
            // 前台切换这个信号更直接、也更便宜。
            //
            // ⚠️ **这段目前是死代码**（2026-10-11 核实）：它 emit 的
            // `through-first-click` 在 dock.js / ink.js 里**都没有 listen**，
            // 所以这个边沿探到了也只是一次空 emit，不会改变任何行为。
            // 行为本身已由 ink 侧 `setThrough(true)` → `panels-collapse` 覆盖
            // （穿透**开启时**就收面板，不需要等用户去点底层）。
            // A萌菌 2026-10-11 拍板「先留着不动」—— 若以后要"穿透中点了底层
            // 也收面板"这条更强的语义，这里就是现成的信号源，届时去 dock.js
            // 补一个 listen 即可（届时再评估它每 250ms 轮询的开销是否可接受）。
            #[cfg(windows)]
            {
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    use std::collections::HashMap;
                    // 每个窗口标签上次记录的前台进程 pid（None = 上次记录的是自己）
                    let mut last: HashMap<&'static str, Option<u32>> = HashMap::new();
                    let mut through: HashMap<&'static str, bool> = HashMap::new();
                    loop {
                        std::thread::sleep(std::time::Duration::from_millis(250));
                        for label in ["ink", "dock"] {
                            let Some(win) = handle.get_webview_window(label) else {
                                continue;
                            };
                            let Ok(hwnd) = win.hwnd() else { continue };
                            let self_pid = std::process::id();
                            let fg = win32::foreground_pid();
                            if fg == 0 {
                                continue;
                            }
                            let prev = last.get(label).copied().flatten();
                            let is_self = fg == self_pid;
                            let was_through = through.get(label).copied().unwrap_or(false);
                            last.insert(label, Some(fg));
                            through.insert(label, !is_self);
                            // 边沿：上次是自己（没穿透）、这次是别人（穿透中且被点了）
                            if !was_through && !is_self && prev.is_some_and(|p| p == self_pid) {
                                let _ = handle.emit(
                                    "through-first-click",
                                    serde_json::json!({ "target": label }),
                                );
                            }
                        }
                    }
                });
            }

            log::info!("AmengBoard M0 spike 已启动");

            // 设置窗口：点关闭 = 隐藏，不是销毁。
            // 销毁后再打开就是冷启动（重新加载页面），而且会丢掉用户拖过的窗口位置；
            // 隐藏则保留同一个实例，下次 open_settings_window 直接 show 回来。
            if let Some(win) = app.get_webview_window("settings") {
                let win_for_close = win.clone();
                win.on_window_event(move |event| {
                    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        let _ = win_for_close.hide();
                    }
                });
            }

            // 托盘：批注层全屏置顶，软件一旦异常，它是不依赖屏幕上任何可交互区域的出口
            if let Err(err) = build_tray(app.handle()) {
                log::warn!("[托盘] 初始化失败：{err}");
            }

            // 启动后自动跑一遍穿透自检，结果直接进终端。
            // 这样即使工具栏被挡住、用户点不到任何按钮，也能拿到现场数据。
            #[cfg(windows)]
            {
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(1500));
                    match selftest_click_through(handle) {
                        Ok(report) => log::info!("[穿透自检]\n{report}"),
                        Err(err) => log::warn!("[穿透自检] 失败：{err}"),
                    }
                });
            }

            // AI 面板的配置文件：首次运行生成 ai/config.toml + ai/auth.json，
            // 已存在则一字不改（用户改过的配置绝不被覆盖）。
            // 放在 setup 里做，好处是启动即可确认文件落点，且失败也不影响主功能。
            log::info!("[AI] {}", ensure_ai_files());
            // 联网搜索配置模板（柏查 Key 的落点）。同样只在缺失时生成。
            log::info!("[联网] {}", ensure_websearch_file());

            // app 级高级配置：首次运行生成 config.json 模板（已存在则不改），
            // 并汇报「预置了哪些项 / 哪些被现场微调覆盖 / 有没有认不出的键」。
            log::info!("[配置] {}", config_report());

            log::info!("[启动] setup 完成 t={:?}（后续穿透自检在 1.5s 后异步跑）", boot.elapsed());
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
