use windows::Win32::Foundation::{COLORREF, GetLastError, HWND, LPARAM, LRESULT, POINT, WPARAM};
use windows::Win32::Graphics::Gdi::{
    BitBlt, CombineRgn, CreateCompatibleBitmap, CreateCompatibleDC, CreateRectRgn, DeleteDC,
    DeleteObject, GetDIBits, GetDC, HGDIOBJ, RedrawWindow, ReleaseDC, SelectObject, SetWindowRgn,
    BI_RGB, DIB_RGB_COLORS, BITMAPINFO, BITMAPINFOHEADER, RDW_ALLCHILDREN, RDW_FRAME,
    RDW_INVALIDATE, RDW_UPDATENOW, RGN_DIFF, SRCCOPY,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CallWindowProcW, DefWindowProcW, GetAncestor, GetForegroundWindow, GetSystemMetrics,
    GetWindowLongPtrW, GetWindowThreadProcessId,
    GetWindowLongW, SetForegroundWindow, SetLayeredWindowAttributes, SetWindowDisplayAffinity,
    SetWindowLongPtrW, SetWindowLongW, SetWindowPos, ShowWindow, WindowFromPoint, GA_ROOT,
    GWL_EXSTYLE,
    GWL_STYLE, GWLP_HWNDPARENT, GWLP_WNDPROC, HWND_TOPMOST, LWA_ALPHA, SM_CXSCREEN, SM_CYSCREEN,
    SW_HIDE, SW_SHOWNOACTIVATE, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOOWNERZORDER,
    SWP_NOSIZE, SWP_NOZORDER,
    WDA_EXCLUDEFROMCAPTURE, WDA_NONE, WNDPROC, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
    WS_EX_TRANSPARENT, WS_BORDER, WS_CAPTION, WS_DLGFRAME, WS_MAXIMIZEBOX, WS_MINIMIZEBOX,
    WS_SYSMENU, WS_THICKFRAME,
};

fn hwnd_of(raw: isize) -> HWND {
    HWND(raw as *mut core::ffi::c_void)
}

fn ex_style(hwnd: HWND) -> u32 {
    unsafe { GetWindowLongW(hwnd, GWL_EXSTYLE) as u32 }
}

fn set_ex_style(hwnd: HWND, style: u32) {
    unsafe {
        SetWindowLongW(hwnd, GWL_EXSTYLE, style as i32);
        // 改完扩展样式必须让窗口重新计算框架，否则新样式不会立刻生效。
        //
        // 🔴 必须带 SWP_NOZORDER（2026-09-24 修 P0「冻结后工具栏被埋」的根因）：
        // 少了它 + hwndInsertAfter 传 NULL，系统会把窗口**顺带抬到 Z 序最前**。
        // 而这个函数在每次「切穿透」时都会跑（冻结必然切一次 enable=false），
        // 于是批注层一次次爬到工具栏上面 → 工具栏看得见却点不到 →
        // 整个程序失去唯一的操作入口。样式变更就该只改样式，不动 Z 序。
        let _ = SetWindowPos(
            hwnd,
            None,
            0,
            0,
            0,
            0,
            SWP_NOMOVE
                | SWP_NOSIZE
                | SWP_NOACTIVATE
                | SWP_NOOWNERZORDER
                | SWP_NOZORDER
                | SWP_FRAMECHANGED,
        );
    }
}

/// 设置鼠标穿透。
///
/// `with_layered` 控制是否同时补上 `WS_EX_LAYERED`：
/// - tao / Electron 的实现是两个都加，但分层窗口有可能破坏 Tauri 的 DWM 透明；
/// - 所以默认只加 `WS_EX_TRANSPARENT`，两种模式都保留以便实测对比。
///
/// 补 LAYERED 时必须立刻设置 alpha=255，否则分层窗口会因为缺少属性配置
/// 而完全不绘制，看起来就是窗口凭空消失。
pub fn set_click_through_ex(raw: isize, enable: bool, with_layered: bool) {
    let hwnd = hwnd_of(raw);
    let mut style = ex_style(hwnd);
    let mut bits = WS_EX_TRANSPARENT.0;
    if with_layered {
        bits |= WS_EX_LAYERED.0;
    }
    if enable {
        style |= bits;
    } else {
        style &= !bits;
    }
    set_ex_style(hwnd, style);
    if enable && with_layered {
        unsafe {
            let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), 255, LWA_ALPHA);
        }
    }
}

/// 默认模式：`WS_EX_TRANSPARENT` + `WS_EX_LAYERED`。
///
/// 实测结论（见启动日志的穿透自检）：
/// - 只设 `WS_EX_TRANSPARENT` 时系统直接忽略，扩展样式纹丝不动
/// - 必须同时补上 `WS_EX_LAYERED`，两条一起才生效
pub fn set_click_through(raw: isize, enable: bool) {
    set_click_through_ex(raw, enable, true);
}

/// 只读地取当前扩展样式，供自检与诊断使用。
pub fn ex_style_of(raw: isize) -> u32 {
    ex_style(hwnd_of(raw))
}

/// 当前是否**真正**处于穿透态（`WS_EX_TRANSPARENT` 与 `WS_EX_LAYERED` 都在）。
///
/// 两个位缺一不可（只设 TRANSPARENT 系统会忽略，见 `set_click_through` 的文档），
/// 所以自愈时按「两位都在」判断，避免只补回一半、看着像好了其实还点不动。
///
/// 给「穿透位自愈」用：tao 的窗口操作会整体重写 `GWL_EXSTYLE`（见 lib.rs 的
/// `INK_CLICK_THROUGH`），所以看门狗要能只读地问一句「位还在不在」，
/// 而不是每轮都无脑重设一遍。
pub fn is_click_through(raw: isize) -> bool {
    let style = ex_style(hwnd_of(raw));
    style & WS_EX_TRANSPARENT.0 != 0 && style & WS_EX_LAYERED.0 != 0
}

/// 把扩展样式**整体**写回某个快照值。
///
/// 与 `set_no_activate`（只做"或"运算往上加位）的区别：这里是精确还原。
/// 为什么需要它：Tauri 的 `set_ignore_cursor_events(false)` 会顺带抹掉
/// `WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW`，而这两个位是"不抢焦点 + 不进任务栏"
/// 的关键。只补 NOACTIVATE 不够——TOOLWINDOW 丢了，批注层会在任务栏和
/// Alt-Tab 里冒出来。正确做法是开头存快照、结尾整体写回。
pub fn restore_ex_style(raw: isize, style: u32) {
    set_ex_style(hwnd_of(raw), style);
}

/// 让窗口出现时不激活（不抢焦点），并从任务栏隐藏。
/// 全屏覆盖层必须加这个，否则会抢走底层视频的焦点。
pub fn set_no_activate(raw: isize) {
    let hwnd = hwnd_of(raw);
    let mut style = ex_style(hwnd);
    style |= WS_EX_NOACTIVATE.0 | WS_EX_TOOLWINDOW.0;
    set_ex_style(hwnd, style);
}

/// 剥掉 `WS_THICKFRAME`（可缩放边框）。
///
/// 为什么需要它（2026-09-25 退出球 135×37 bug 的根因）：
/// Windows 对带 `WS_THICKFRAME` 的窗口强制「最小跟踪尺寸」
/// （SM_CXMINTRACK × SM_CYMINTRACK，约 135×37），任何想把它设得更小的
/// `inner_size` / `set_size` 都会被系统悄悄钳回最小值 ——
/// 30×30 的退出置底小球就是这么变成 135×37 大窗的。
/// 剥掉 THICKFRAME 后这条最小尺寸限制随之消失，小窗口才能真正小下来。
pub fn strip_thickframe(raw: isize) {
    let hwnd = hwnd_of(raw);
    unsafe {
        let style = GetWindowLongW(hwnd, GWL_STYLE) as u32;
        let stripped = style & !WS_THICKFRAME.0;
        if stripped != style {
            SetWindowLongW(hwnd, GWL_STYLE, stripped as i32);
            // 改样式必须让系统重算框架；不动 Z 序（同 set_ex_style 的教训）。
            let _ = SetWindowPos(
                hwnd,
                None,
                0,
                0,
                0,
                0,
                SWP_NOMOVE
                    | SWP_NOSIZE
                    | SWP_NOACTIVATE
                    | SWP_NOOWNERZORDER
                    | SWP_NOZORDER
                    | SWP_FRAMECHANGED,
            );
        }
    }
}

/// 把窗口强行抬到置顶组的最前面。
///
/// 两个都带 WS_EX_TOPMOST 的窗口之间，谁在上面取决于 Z 序。
/// 批注层是全屏实心的（Tauri 的透明走 DWM，命中测试仍然是实心），
/// 一旦压在工具栏之上，工具栏就再也点不到，必须靠这个函数抢回来。
pub fn raise_to_top(raw: isize) {
    unsafe {
        let _ = SetWindowPos(
            hwnd_of(raw),
            Some(HWND_TOPMOST),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER,
        );
    }
}

/// 把窗口真正置为前台并拿到输入焦点（不是只抬 Z 序）。
///
/// `raise_to_top` 走 `SetWindowPos(..., SWP_NOACTIVATE)`——只改 Z 序、不激活。
/// 但「焦点问题」的根因是窗口没成为 foreground：点它时 Windows 先激活窗口，
/// 这一下点击被吞、第二次才命中。所以在用户 click 之前（pointerenter）用
/// `SetForegroundWindow` 把它提为前台，首点即可直接命中。dock 与 ink 同进程，
/// 同进程内的前台切换 `SetForegroundWindow` 是被允许的，不会被前台锁定机制拒绝。
pub fn activate_window(raw: isize) {
    unsafe {
        let hwnd = hwnd_of(raw);
        let _ = SetForegroundWindow(hwnd);
    }
}

/// 把 `owned` 设为 `owner` 的附属窗口（owned window）。
///
/// Windows 保证：**附属窗口永远显示在 owner 之上**。
/// 这是机制层面的保证，不需要在运行期反复抢 Z 序——
/// 正是「工具栏 > 批注层 > 其他窗口」这个阶梯关系的正解。
pub fn set_owner(owned: isize, owner: isize) {
    unsafe {
        SetWindowLongPtrW(hwnd_of(owned), GWLP_HWNDPARENT, owner);
    }
}

/// 查询屏幕某一点最终归属哪个窗口。
///
/// 用来直接验证「工具栏那块地方到底归谁」——比推断 Z 序可靠得多。
/// 在工具栏中心点调用，若返回 dock 的 hwnd，说明层级正确。
pub fn window_at(x: i32, y: i32) -> isize {
    unsafe { WindowFromPoint(POINT { x, y }).0 as isize }
}

/// 查询某点最终归属哪个**顶层**窗口（命中窗口 → `GA_ROOT`）。
///
/// 为什么必须取 root：WebView2 的命中目标是子窗口（`Chrome Legacy Window`），
/// 直接拿 hwnd 去比对会把"工具栏本来就在最上面"误判成"被盖住"，
/// 于是看门狗会疯狂做无用重排。
pub fn root_window_at(x: i32, y: i32) -> isize {
    unsafe {
        let hit = WindowFromPoint(POINT { x, y });
        if hit.0.is_null() {
            return 0;
        }
        let root = GetAncestor(hit, GA_ROOT);
        if root.0.is_null() {
            hit.0 as isize
        } else {
            root.0 as isize
        }
    }
}

/// 读取窗口的 owner 句柄，用于核对 `set_owner` 是否真的生效。
pub fn owner_of(raw: isize) -> isize {
    use windows::Win32::UI::WindowsAndMessaging::{GetWindow, GW_OWNER};
    unsafe {
        match GetWindow(hwnd_of(raw), GW_OWNER) {
            Ok(owner) => owner.0 as isize,
            Err(_) => 0,
        }
    }
}

/// 以文本形式导出当前扩展样式，便于在日志里核对上面几个函数是否真的生效。
pub fn describe(raw: isize) -> String {
    let hwnd = hwnd_of(raw);
    let style = ex_style(hwnd);
    let flag = |value: u32| i32::from(style & value != 0);
    format!(
        "hwnd={:#x} ex_style=0x{style:08X} layered={} transparent={} no_activate={} tool_window={}",
        raw,
        flag(WS_EX_LAYERED.0),
        flag(WS_EX_TRANSPARENT.0),
        flag(WS_EX_NOACTIVATE.0),
        flag(WS_EX_TOOLWINDOW.0),
    )
}

/// 在覆盖层身上挖一个洞，矩形使用**客户区坐标**（相对该窗口左上角）。
///
/// 挖掉之后，这块区域在 Windows 的命中测试上彻底消失，鼠标事件会直接落到
/// 位于其下的窗口——不再依赖 Z 序抢位。
///
/// 这是打破「批注层压死工具栏 → 点不到穿透按钮 → 批注层继续压着」这个
/// 循环依赖的根治手段：只要工具栏所占的矩形不归批注层管，工具栏就永远点得到。
pub fn punch_hole(ink: isize, x: i32, y: i32, width: i32, height: i32) {
    if width <= 0 || height <= 0 {
        return;
    }
    unsafe {
        // 取一个足够大的矩形代表"整窗"，再减掉要挖的洞
        const BIG: i32 = 32767;
        let full = CreateRectRgn(-BIG, -BIG, BIG, BIG);
        let hole = CreateRectRgn(x, y, x + width, y + height);
        if full.is_invalid() || hole.is_invalid() {
            return;
        }
        CombineRgn(Some(full), Some(full), Some(hole), RGN_DIFF);
        let _ = DeleteObject(hole.into());
        // SetWindowRgn 成功后区域归系统所有，不要再手动释放 full
        SetWindowRgn(hwnd_of(ink), Some(full), true);
    }
}

/// 撤销窗口区域裁剪，让**整个窗口**恢复显示与命中。
///
/// 为什么需要（2026-10-10）：批注层为了「让工具栏能被点到」会在 dock 位置挖一个洞
/// （`punch_hole`）。可黑板模式下 ink 窗口承载着**不透明**的灰绿底色 ——
/// 被挖掉的那一块就变成**透明**、直接露出桌面，现象就是
/// **「黑板模式下工具栏周围有一圈透明」**（实机反馈）。
///
/// 黑板期间并不需要这个洞：dock 是 ink 的 **owned window**，机制上就永远浮在 ink 之上，
/// 不靠挖洞也能点到。所以黑板模式直接恢复整窗即可。
pub fn reset_window_region(hwnd: isize) {
    unsafe {
        // 第二个参数传 None = 去掉整窗区域裁剪，第三个参数 false = 不重绘
        // （由调用方按需要决定要不要刷新，避免与黑板的 canvas 绘制抢时序）
        SetWindowRgn(hwnd_of(hwnd), None, false);
    }
}

/// 剥掉标题栏与所有边框（WS_CAPTION | WS_BORDER | WS_DLGFRAME | WS_THICKFRAME |
/// WS_SYSMENU | WS_MINIMIZEBOX | WS_MAXIMIZEBOX）。
/// 返回 true 表示**本次真的改了**样式（调用方可据此打日志）。
///
/// 批注层必须是**完全无框**的全屏覆盖层。配置里的 `decorations: false` 只保证创建那一刻无框，
/// 运行期会被重新套框 —— 2026-10-01 实测取证（tools/ameng_style_probe.py + 手工剥离实验）：
///   · 启动 8s 后 ink 的 GWL_STYLE = 0x14C80000，**仍带 WS_CAPTION|WS_BORDER|WS_DLGFRAME**；
///   · 用 Win32 手工剥离后 style = 0x14080000，且**连续观测 15s 都没被系统加回**。
/// 结论：不是"系统会自动加回"，而是某个窗口操作（tao 重新套用 decorations / 置顶 / 尺寸变化）
/// **在我们剥离之后**又把样式写回去了。既然加回时机不可预测，靠"在关键点调用一次"必然漏。
///
/// 所以这里改成幂等的强制剥离 + 由看门狗周期性调用（见 lib.rs 的标题栏看门狗）：
/// 谁在什么时候加回都无所谓，最迟一个周期就被剥掉。
///
/// 🔴 `WS_SYSMENU` 必须一起剥（2026-10-01 二次取证，这是「穿透关闭就冒出标题栏」的真根因）：
///   · 只剥 CAPTION/BORDER/DLGFRAME/THICKFRAME、留下 SYSMENU 时，**DWM 已经把标题栏画出来了**；
///     此后无论怎么剥剩下的四个位，**DWM 都不会收回那条标题栏**（GWL_STYLE 看着已经干净，
///     客户区几何也是 0 非客户区 —— 所有样式检查都会误判成"没问题"）；
///   · 而只要再剥掉 SYSMENU 并 `SWP_FRAMECHANGED`，标题栏**当场消失**（探针实测）。
///   · 为什么平时看不见、一关穿透就冒出来：`WS_EX_LAYERED` 在时 DWM 走分层合成、不画框架；
///     切到笔/橡皮会摘掉 LAYERED，DWM 便按它自己缓存的框架把标题栏渲染出来。
///   · 触发源是"某次窗口操作写回过 WS_CAPTION"（本项目里就是启动时的穿透自检调
///     `set_ignore_cursor_events`）——撤销了那个位也没用，必须连 SYSMENU 一起剥才能让 DWM 放弃。
///   · MINIMIZEBOX/MAXIMIZEBOX 一并剥：无框覆盖层上它们没有任何意义，留着只会让
///     Windows 误以为这是个"常规窗口"。
///
/// 🔴 样式已经干净时**必须直接返回、一个 Win32 调用都不做**：
/// 看门狗会以亚秒级频率跑，无条件 `SetWindowPos(SWP_FRAMECHANGED)` 等于不停地让系统重算
/// 框架 —— 白白吃 CPU，还可能引起闪烁。
pub fn strip_caption(raw: isize) -> bool {
    let hwnd = hwnd_of(raw);
    unsafe {
        let style = GetWindowLongW(hwnd, GWL_STYLE) as u32;
        // WS_CAPTION 本身就等于 WS_BORDER | WS_DLGFRAME，一起清干净
        let stripped = style
            & !(WS_CAPTION.0
                | WS_BORDER.0
                | WS_DLGFRAME.0
                | WS_THICKFRAME.0
                | WS_SYSMENU.0
                | WS_MINIMIZEBOX.0
                | WS_MAXIMIZEBOX.0);
        if stripped == style {
            return false; // 已经是干净的了，别碰它
        }
        SetWindowLongW(hwnd, GWL_STYLE, stripped as i32);
        let _ = SetWindowPos(
            hwnd,
            None,
            0,
            0,
            0,
            0,
            SWP_NOMOVE
                | SWP_NOSIZE
                | SWP_NOACTIVATE
                | SWP_NOOWNERZORDER
                | SWP_NOZORDER
                | SWP_FRAMECHANGED,
        );
        true
    }
}

/// 🔴「窗口一被激活就长出标题栏」的**真根因修复**——拦下 `WM_NCACTIVATE`，
/// 不让它走到 `DefWindowProc`（默认处理才会画活动标题栏）。
///
/// 2026-10-01 实测取证（`tools/ameng_focus_probe.py` + 样式候选扫描 + 真实点击复现）：
/// 之前 `strip_caption()` 只对**样式位**做功，治的是表征。把链条钉死之后真相是：
///   · 出问题时 `GWL_STYLE = 0x14000000`（**不含** CAPTION/SYSMENU/BORDER/DLGFRAME/THICKFRAME），
///     且 `GetWindowRect == GetClientRect`（**非客户区 = 0**）——
///     也就是说，所有基于"样式位 / 客户区几何"的检查都会判它「干净」；
///   · 可画面上实实在在地画着一条标准活动标题栏（图标 + "AmengBoard Ink" + 最小化/关闭）。
///   · 触发条件只有一个：**窗口成为前台**。真实点一下画布 100% 复现
///     （点击后 `GetForegroundWindow()` 就是 ink）；`SetForegroundWindow` + 手工投
///     `WM_NCACTIVATE(TRUE)` 同样复现。
///   · 事后**撤不掉**：CAPTION/SYSMENU/BORDER/THICKFRAME 逐个剥、加 `WS_POPUP`、
///     `SetWindowPos(SWP_FRAMECHANGED)`、`DwmSetWindowAttribute(DWMWA_NCRENDERING_POLICY,
///     DWMNCRP_DISABLED)`、`DwmExtendFrameIntoClientArea(0,0,0,0)` —— **全部无效**；
///     唯一能擦掉的是 `SW_HIDE + SW_SHOWNOACTIVATE`（会闪、会丢键盘焦点，不能当常规手段）。
///   · 写回源也找到了：tao `window_state.rs:244` 的 `to_window_styles()` **无条件**塞
///     `WS_CAPTION | WS_CLIPSIBLINGS | WS_SYSMENU`，所以每次 `set_window_flags`
///     （切穿透就会触发）都把这三个位写回一遍；看门狗随后剥掉，稳态看着是干净的，
///     但只要"写回"与"激活"撞在同一瞬间，标题栏就被画出来了 —— 这就是它「偶发、
///     一关穿透/一点画布就冒出来」的原因。
///
/// ⇒ 正解是**别让那条消息走到 `DefWindowProc`**。`WM_NCACTIVATE` 的返回值语义正是为此设计：
///   · 返回 `TRUE(1)`  = 继续默认处理 → 画标题栏；
///   · 返回 `FALSE(0)` = 阻止默认处理 → 不画。
/// 所以这里返回 0，并**不往下传**（tao 最终会走到 `DefWindowProc`，传下去等于让它画）。
///
/// ⚠️ 实测教训（2026-10-02）——**不要**改成拦 `WM_MOUSEACTIVATE`/`WM_POINTERACTIVATE`
/// 去"从源头禁止窗口被激活"：那样虽然也能压住标题栏，但窗口失去激活态之后：
///   · WebView2 的指针捕获/拖动随即异常 → **触屏拖动卡顿、鼠标按住拖不动**；
///   · 主线程被模态拖动循环占住 → `visible()/position()/size()` 返回
///     `Runtime(FailedToReceiveMessage)`，新建窗口的 WebView2 直接报 `0x80070057(参数错误)`
///     → **设置窗口 / AI 面板全打不开（连托盘入口也失效）**。
/// ⇒ **功能完整性优先于消灭标题栏**；只拦 `WM_NCACTIVATE` 已经足够干净（实测顶部无标题栏）。
///
/// 副作用（可接受）：tao 的 `window_state.is_active` 不再随 `WM_NCACTIVATE` 更新。
/// 前端用的是 DOM 的 `window.addEventListener("focus")`（WebView2 自己感知激活），
/// 不依赖 tao 的 `Focused` 事件，因此没有可见影响。
/// 原窗口过程登记表：`hwnd → 替换前的 WndProc`。
///
/// 🔴 为什么不用 `SetWindowSubclass`：2026-10-01 实测它在本进程里**直接返回 FALSE**
/// （日志 `[标题栏守卫] SetWindowSubclass 失败`）。而且即便装上也不好用——
/// comctl32 的 subclass 链**只认链头**的返回值，后挂的那一段返回什么并不要紧，
/// 顺序一变就失效。
///
/// ⇒ 改成直接替换 `GWLP_WNDPROC`：我们**必然是**最外层，返回值一定有效；
/// 内部再 `CallWindowProcW` 转给原过程（原过程就是 tao 那条 subclass 链的入口
/// comctl32 `MasterSubclassProc`），消息照常往下走，不影响 tao / WebView2。
#[allow(dead_code)]
fn orig_procs() -> &'static std::sync::Mutex<std::collections::HashMap<isize, isize>> {
    static M: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<isize, isize>>> =
        std::sync::OnceLock::new();
    M.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// 给窗口装上「不长标题栏」守卫。
///
/// 完整原理与 2026-10-01/02 两次实测踩坑，见紧邻上方那段长 doc（它紧贴在
/// `orig_procs` 上，内容讲的其实就是本函数）。
///
/// 🔴 **2026-10-24 重新启用**（此前是死代码：10-02 因"拦 WM_NCACTIVATE 改返回值"
///    破坏激活状态机而停用，之后一直没装到任何窗口上）。
///    重新启用的底气是 wndproc 已改成「**放行 + 画完立刻 RedrawWindow**」：
///    返回值原样透传，不碰激活状态机，只在 `DefWindowProc` 画完 GDI 栏的同一消息内
///    把它擦掉。装上加它之后，看门狗的边沿检测 / 前端连擦全部降级为兜底。
///    调用点见 lib.rs 标题栏看门狗（幂等，每轮重复调用无副作用）。
pub fn install_no_caption_guard(raw: isize) {
    // 只记一次装载结果：看门狗会周期性重复调用，全记会刷屏；
    // 而"到底装没装上"正是这类问题最需要先确认的事实。
    static LOGGED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    let hwnd = hwnd_of(raw);
    let mine = no_caption_wndproc as *const () as isize;
    unsafe {
        // 幂等：已经是我们自己的过程就直接返回（看门狗每轮都会调用一次）
        if GetWindowLongPtrW(hwnd, GWLP_WNDPROC) == mine {
            return;
        }
        let prev = SetWindowLongPtrW(hwnd, GWLP_WNDPROC, mine);
        if prev == 0 {
            if !LOGGED.swap(true, std::sync::atomic::Ordering::SeqCst) {
                log::warn!(
                    "[标题栏守卫] SetWindowLongPtrW(GWLP_WNDPROC) 失败: {:?}",
                    GetLastError()
                );
            }
            return;
        }
        orig_procs().lock().unwrap().insert(hwnd.0 as isize, prev);
        if !LOGGED.swap(true, std::sync::atomic::Ordering::SeqCst) {
            log::info!(
                "[标题栏守卫] 已装载：拦 WM_NCPAINT（不画非客户区）；WM_NCACTIVATE 放行后补擦"
            );
        }
    }
}

/// 摘掉窗口的**主题**（视觉样式）。
///
/// 2026-10-02 尝试：DWM 会在窗口「成为前台」时给它画一条**主题化的活动标题栏**
/// （白→浅蓝渐变、半透明，能看到底下内容），**即使样式位里根本没有 `WS_CAPTION`**。
/// 既然那条栏是"主题"画出来的，就把主题摘掉试试 —— 这是唯一还不碰激活状态机的思路。
///
/// `SetWindowTheme(hwnd, L"", L"")` 即"移除主题"。风险：可能影响非 WebView 的原生控件观感；
/// WebView2 是自绘的，影响很小。
#[allow(dead_code)] // 2026-10-02 实测：摘主题**无法**阻止 DWM 在窗口激活时画那条标题栏，保留备查
pub fn drop_window_theme(raw: isize) {
    use windows::core::w;
    use windows::Win32::UI::Controls::SetWindowTheme;
    unsafe {
        let _ = SetWindowTheme(hwnd_of(raw), w!(""), w!(""));
    }
}

/// 强制刷新一次窗口框架，清掉 DWM **已经画出来**的那条标题栏。
///
/// 🔴 这是唯一有效的手段，别再试别的了（2026-10-01 逐项单变量实测）：
/// 剥 `CAPTION/SYSMENU/BORDER/DLGFRAME/THICKFRAME`、加 `WS_POPUP`、
/// `SetWindowPos(SWP_FRAMECHANGED)`、`DwmSetWindowAttribute(NCRENDERING_POLICY, DISABLED)`、
/// `DwmExtendFrameIntoClientArea(0,0,0,0)` —— **全部无效**；
/// 只有 `SW_HIDE` + `SW_SHOWNOACTIVATE` 能让系统丢弃框架再重建。
///
/// 代价：窗口会闪一下，hide 期间还会丢键盘焦点。
/// ⇒ **只在启动时清一次**；装好 `install_no_caption_guard` 之后就再也不需要它了，
///   绝不能放进看门狗里周期性跑。
#[allow(dead_code)] // 2026-10-02 停用（hide/show 重建框架反而把标题栏画出来）
pub fn refresh_frame(raw: isize) {
    unsafe {
        let hwnd = hwnd_of(raw);
        let _ = ShowWindow(hwnd, SW_HIDE);
        let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
    }
}

/// 系统要绘制"非客户区"（标题栏 / 边框）时发的消息。
#[allow(dead_code)]
const WM_NCPAINT: u32 = 0x0085;

/// 激活态变化（成为前台 / 失去前台）时发的消息。
///
/// 🔴 **这就是那条渐变的真正落笔点**（2026-10-24 依据 tao 0.35.3 源码定案，
///    分析过程见项目根 `ISSUE-002-失焦时DWM标题栏.md`）：
///    带 `WS_CAPTION` 的窗口收到本消息时，`DefWindowProc` 会走 **GDI 经典兜底绘制**——
///    `DrawCaption` 拿**全窗 DC** 把标题栏画出来。而 tao 的 `WM_NCCALCSIZE`
///    在 `decorations=false` 时返回 0（客户区吞掉全部 NC 空间），NC 区本已不存在，
///    **GDI 照样画，直接落在客户区顶部**，且 `DC_GRADIENT` 默认就是左→右线性渐变
///    —— 正是用户说的「Windows 2000 式左→右渐变」。
///
///    而 tao `window_state.rs:244` 的 `style |= WS_CAPTION | ...` 是**无条件**的
///    （不看 decorations），任何窗口操作都会把这三个位写回来 ⇒ 触发面极大且不可控。
const WM_NCACTIVATE: u32 = 0x0086;

#[allow(dead_code)]
unsafe extern "system" fn no_caption_wndproc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    // 🔴 只拦 `WM_NCPAINT`（系统要绘制非客户区时发），返回 0 = 什么都不画。
    //
    // ⚠️⚠️ 两条"更直接"的路都实测炸了（2026-10-02），**激活相关的消息绝不能改返回值**：
    //   ① 拦 `WM_MOUSEACTIVATE` 返回 `MA_NOACTIVATE`（禁止被激活）→ WebView2 指针捕获/
    //      拖动异常、主线程被模态拖动循环占住 → `visible()/position()` 报
    //      `FailedToReceiveMessage`、新窗口 WebView2 报 `0x80070057`，设置 / AI 全打不开；
    //   ② 拦 `WM_NCACTIVATE` 返回 `FALSE`（阻止默认处理）→ 标题栏确实不画了，但**窗口的
    //      激活状态机被破坏**：**落下第一笔之后，点工具栏收不到任何事件**
    //      （dock 侧一条 pointerdown 都没有；窗口区域、命中测试、全线程 capture 均正常，
    //       纯状态机问题）。移除该拦截后立刻恢复。
    // ⇒ `WM_NCACTIVATE` 必须原样转发，**只能从"绘制"这一侧下手**。
    if msg == WM_NCPAINT {
        return LRESULT(0);
    }
    let prev = orig_procs().lock().unwrap().get(&(hwnd.0 as isize)).copied();
    // 🔴🔴 `WM_NCACTIVATE`：**放行 + 画完立刻擦**（2026-10-24 新增）。
    //
    // 这是与 10-02 那次失败的本质区别，也是本项目标题栏问题"久治不愈"的解法：
    //   · 10-02：拦下本消息、改返回值 → 激活状态机被破坏（见上方 ⚠️⚠️）
    //   · 现在：**先让原过程跑完**（激活状态照常更新、`DefWindowProc` 也照常把
    //     GDI 标题栏画出来），**紧接着在同一条消息处理内同步 `RedrawWindow`**
    //     —— 画完的下一微秒就擦，客户区内容盖掉 GDI 像素。
    //
    // 为什么这能消灭竞速：现在的看门狗方案是"前端叫一声 → 后端 200ms 连擦 8 次"，
    // 本质上在猜 GDI 的落笔时机；而这里擦除与绘制在**同一条消息内**，时序必然正确，
    // 不需要任何猜测。装上新守卫后，看门狗的边沿检测与前端连擦全部降级为兜底。
    //
    // 返回值**原样返回原过程的结果**（TRUE/FALSE 语义不变）⇒ 不碰激活状态机。
    // `RedrawWindow` 的代价项目实测约 2ms，且只在激活态变化时触发，可忽略。
    if msg == WM_NCACTIVATE {
        let r = match prev {
            Some(p) => CallWindowProcW(
                std::mem::transmute::<isize, WNDPROC>(p),
                hwnd,
                msg,
                wparam,
                lparam,
            ),
            None => DefWindowProcW(hwnd, msg, wparam, lparam),
        };
        let _ = RedrawWindow(
            Some(hwnd),
            None,
            None,
            RDW_FRAME | RDW_INVALIDATE | RDW_UPDATENOW | RDW_ALLCHILDREN,
        );
        return r;
    }
    match prev {
        Some(p) => CallWindowProcW(
            std::mem::transmute::<isize, WNDPROC>(p),
            hwnd,
            msg,
            wparam,
            lparam,
        ),
        None => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}

/// 擦掉 DWM 给「刚成为前台的批注层」画出来的那条活动窗口标题栏。
///
/// ## 现象（2026-10-02 实测定案）
///
/// 批注层被点击后会**成为前台窗口**，此时 DWM 会在窗口顶部合成一条
/// 「白→天蓝渐变、半透明、带窗口标题文字」的标题栏，而且**一旦画出就常驻**
/// （切模式、失焦都不会自己消失）。用户看到的就是「批注/笔/橡皮模式下冒出
/// AmengBoard Ink 标题栏」。
///
/// ## 它为什么难缠 —— 所有常规判据都显示「一切正常」
///
/// - `GWL_STYLE` 里**根本没有** `WS_CAPTION`（`strip_caption` 一直在剥）；
/// - `GetClientRect` 与 `GetWindowRect` 等大（**非客户区 = 0**）；
/// - tao 对 `WM_NCCALCSIZE` 实测返回「无框架」：客户区传进去什么就是什么，不被内缩；
/// - `SetWindowPos(SWP_FRAMECHANGED)`、`DwmSetWindowAttribute(NCRENDERING_POLICY)`、
///   `DwmExtendFrameIntoClientArea(0,0,0,0)`、`SetWindowTheme` 全部**无效**。
///
/// 即：DWM 这条标题栏**独立于窗口样式与客户区几何**，样式层怎么看都是干净的。
///
/// ## 也防不住它出现（三条路全部实测失败）
///
/// - **`WS_EX_NOACTIVATE`**：运行期用 `SetWindowLong` 写的**系统不认**
///   （实测 `SendMessage(WM_MOUSEACTIVATE)` 仍返回 `MA_ACTIVATE`）；
///   创建时写（`tauri.conf.json` 里 `focusable: false`）也没用 —— 因为点击落在
///   WebView2 那些**跨进程子窗口**（`Chrome_WidgetWin_1` / `Chrome_RenderWidgetHostHWND`，
///   属于 `msedgewebview2.exe`）上，它们没有这个位，系统按「被点击窗口」的样式判定；
/// - **给整条子窗口链补位**：跨进程 + 运行期设置，无效；
/// - **owner 关系**（附属于一个不可见的工具窗口）：仍被抢前台。
///
/// 根因是 **Chromium 在 WebView2 内部自行调用了 `SetForegroundWindow`**，
/// 绕过了所有窗口样式规则。
///
/// ## 能擦掉的三条路（实测对比）
///
/// - `RedrawWindow(RDW_FRAME | RDW_INVALIDATE | RDW_UPDATENOW | RDW_ALLCHILDREN)`：
///   **有效且零代价** —— 不闪、不改窗口区域（工具栏挖的洞完好）、不丢键盘焦点。← 本函数采用
/// - `SW_HIDE` + `SW_SHOWNOACTIVATE`：有效，但会闪一下并丢掉键盘焦点；
/// - `SetWindowRgn` 设成完整矩形：有效，但**会把工具栏的洞一起填掉**，工具栏随即点不到。
///
/// 原理：强制整窗（含框架与全部子窗口）**同步重绘**，令 DWM 重新合成一次，
/// 那条标题栏随之消失。
pub fn refresh_caption(raw: isize) {
    unsafe {
        let _ = RedrawWindow(
            Some(hwnd_of(raw)),
            None,
            None,
            RDW_FRAME | RDW_INVALIDATE | RDW_UPDATENOW | RDW_ALLCHILDREN,
        );
    }
}

/// 当前前台窗口是不是 `raw` 对应的那个窗口。
///
/// 用来检测「批注层刚刚被点成前台」——那正是 DWM 会给它画标题栏的时刻。
pub fn is_foreground(raw: isize) -> bool {
    unsafe { GetForegroundWindow() == hwnd_of(raw) }
}

/// 当前**前台窗口所属进程的 pid**；取不到返回 0。
///
/// 用途：穿透态下的自愈线程靠它判断「用户是不是点了别的窗口」——
/// 前台 pid 从"自己"变成"别人"，就说明这次点击穿透了、没落在批注层上。
///
/// 🔴 **必须用 `GetWindowThreadProcessId` 取 pid，不能用 `GetForegroundWindow`
/// 的返回值当进程 id**：前者拿的是创建该窗口的进程，后者只是窗口句柄。
/// 另注：前台窗口常属于**宿主进程之外的**壳/输入法/系统弹窗（DWM、Shell 宿主等），
/// 所以这里不做"只认常见宿主"的过滤 —— 那些壳同样意味着"点击没落到我们身上"。
pub fn foreground_pid() -> u32 {
    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.0.is_null() {
            return 0;
        }
        let mut pid = 0u32;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        pid
    }
}

/// 清除之前挖的洞，恢复窗口的完整矩形区域。
///
/// 当前未被调用——穿透现在靠「选择工具联动」+ owner 层级解决，
/// 挖洞兜底方案已退居二线。保留它是为了真机出 Z 序意外时还能手动救场。
#[allow(dead_code)]
pub fn clear_hole(ink: isize) {
    unsafe {
        SetWindowRgn(hwnd_of(ink), None, true);
    }
}

/// 抓取主显示器全屏为 RGBA 像素。
///
/// 用途：「冻结」把这一帧定格为批注层底图、「截图」把它落盘成 PNG。
/// 两者都是一次性抓帧，**不冻结实时画面**——符合"透明覆盖层"的前提，
/// 只有「冻结」会主动把这一帧"焊死"在画布上继续写。
///
/// 实现：GDI `GetDC(0)` 拿桌面 DC → `BitBlt` 整屏拷到内存位图 →
/// `GetDIBits` 取 BGRA → 转 RGBA。返回的宽高与 `dock.current_monitor` 一致，
/// 前端可直接 `drawImage(bg, 0, 0, viewW, viewH)` 铺满。
pub fn capture_screen() -> Result<(u32, u32, Vec<u8>), String> {
    unsafe {
        let hdc_screen = GetDC(None);
        if hdc_screen.is_invalid() {
            return Err("GetDC(桌面) 失败".to_string());
        }
        let width = GetSystemMetrics(SM_CXSCREEN);
        let height = GetSystemMetrics(SM_CYSCREEN);
        if width <= 0 || height <= 0 {
            let _ = ReleaseDC(None, hdc_screen);
            return Err("取不到屏幕尺寸".to_string());
        }

        let hdc_mem = CreateCompatibleDC(Some(hdc_screen));
        if hdc_mem.is_invalid() {
            let _ = ReleaseDC(None, hdc_screen);
            return Err("CreateCompatibleDC 失败".to_string());
        }
        let hbmp = CreateCompatibleBitmap(hdc_screen, width, height);
        let hbmp_gdi: HGDIOBJ = hbmp.into();
        let old = SelectObject(hdc_mem, hbmp_gdi);
        let _ = BitBlt(hdc_mem, 0, 0, width, height, Some(hdc_screen), 0, 0, SRCCOPY);

        let mut bmi: BITMAPINFO = std::mem::zeroed();
        bmi.bmiHeader.biSize = std::mem::size_of::<BITMAPINFOHEADER>() as u32;
        bmi.bmiHeader.biWidth = width as i32;
        bmi.bmiHeader.biHeight = -(height as i32); // 负高 = 从上到下
        bmi.bmiHeader.biPlanes = 1;
        bmi.bmiHeader.biBitCount = 32;
        bmi.bmiHeader.biCompression = BI_RGB.0;

        let mut buf = vec![0u8; (width * height * 4) as usize];
        let got = GetDIBits(
            hdc_mem,
            hbmp,
            0,
            height as u32,
            Some(buf.as_mut_ptr() as *mut core::ffi::c_void),
            &mut bmi,
            DIB_RGB_COLORS,
        );

        // 还原选择、释放 GDI 对象
        let _ = SelectObject(hdc_mem, old);
        let _ = DeleteObject(hbmp_gdi);
        let _ = ReleaseDC(None, hdc_screen);
        let _ = DeleteDC(hdc_mem);

        if got == 0 {
            return Err("GetDIBits 失败".to_string());
        }

        // BGRA → RGBA
        let mut rgba = vec![0u8; buf.len()];
        for i in (0..buf.len()).step_by(4) {
            rgba[i] = buf[i + 2];
            rgba[i + 1] = buf[i + 1];
            rgba[i + 2] = buf[i];
            rgba[i + 3] = buf[i + 3];
        }
        Ok((width as u32, height as u32, rgba))
    }
}

/// 让窗口从「截屏 / 录屏」的采集里消失——屏幕上照常显示，只是不被抓进去。
///
/// 用途：抓屏当底图 / 截图落盘时把工具栏排除掉，
/// 否则冻结出来的底图上会焊着一条工具栏。
///
/// 走 `WDA_EXCLUDEFROMCAPTURE`（Win10 2004+）。老系统上会失败并返回 false，
/// 调用方需要降级为「临时隐藏窗口」。
pub fn exclude_from_capture(raw: isize) -> bool {
    unsafe { SetWindowDisplayAffinity(hwnd_of(raw), WDA_EXCLUDEFROMCAPTURE).is_ok() }
}

/// 恢复正常采集（与 `exclude_from_capture` 配对）。
pub fn include_in_capture(raw: isize) {
    unsafe {
        let _ = SetWindowDisplayAffinity(hwnd_of(raw), WDA_NONE);
    }
}
