//! PPT / WPS 放映联动（COM 自动化翻页 + 前台探测）
//!
//! # 改编声明
//! 本模块的翻页逻辑参考自 **智绘教 Inkeys** 的 PPT 联动插件 `PptCOM.cs`
//! （https://github.com/Alan-CRL/Inkeys ，作者 Alan-CRL，许可证 GPL-3.0）。
//! 已获作者许可在**署名**前提下参考其实现；A萌菌 负责在项目/文档中标注出处。
//!
//! Inkeys 的翻页本质就是 PowerPoint / WPS 的 COM 自动化（不是前台窗口探测）：
//!   - 通过 Running Object Table (ROT) 找到正在运行的
//!     `PowerPoint.Application` 与 WPS 的 `KWPP.Application` / `Wpp.Application` / `WPP.Application`；
//!   - 取 `ActivePresentation.SlideShowWindow`；
//!   - 翻页 = `SlideShowWindow.View.Next()` / `.Previous()` / `.Exit()`；
//!   - 读页数 = `SlideShowWindow.View.Slide.SlideIndex`（当前）/ `Presentation.Slides.Count`（总页）。
//!
//! 这里把同一套思路落地，但**不引用 Inkeys 的 .NET `PptCOM.dll`**（教室机免 .NET 运行时依赖）。
//! 改用 PowerShell 进程内建的 COM 互操作（`[Marshal]::GetActiveObject` + 晚期绑定属性/方法调用）
//! 来驱动 PowerPoint / WPS，等价于 Inkeys 做的事情，但无需分发任何 .NET 程序集。
//! PowerShell 是 Windows 10/11 自带组件，COM 互操作不需要单独安装 .NET SDK。
//! **性能关键**：PowerShell 进程是**常驻**的（stdin/stdout 流式协议），不是每条命令
//! 现拉进程 —— 那样冷启动 5~10 秒，实机翻页完全不可用。
//!
//! # 两条探测线
//!   - M1（前台窗口）：判断「现在是不是在放 PPT/WPS」，并给类名/进程/标题做校准日志。
//!     作为底栏显示与软件名判定的来源之一。
//!   - COM 线（PowerShell）：真正的页码读取与翻页动作。
//!     底栏显示以 COM 为准、M1 兜底（软件名优先用 M1 的进程名识别 WPS）。
//!
//! 翻页动作由前端发 `ppt-next` / `ppt-prev` / `ppt-exit` 事件触发，后端在常驻线程里
//! 消费执行——既绕开每条命令都要配 capabilities 的麻烦，也保证不会被主线程拖慢。

use std::os::windows::process::CommandExt;
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde::Serialize;
use tauri::Emitter;
use tauri::Listener;
use windows::core::{BOOL, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HWND, LPARAM, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{
    GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST,
};
use windows::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetClassNameW, GetForegroundWindow, GetWindowRect, GetWindowTextW,
    GetWindowThreadProcessId, IsWindowVisible, PostMessageW, WM_KEYDOWN, WM_KEYUP,
};

/// 隐藏窗口创建标志，避免每次翻页时 PowerShell 闪一下控制台。
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

// ───────────────────────────── M1：前台窗口探测（只判断“是不是在放 PPT”） ─────────────────────────────

/// 当前 PPT / WPS 放映态快照。
#[derive(Clone, Default, PartialEq, Serialize)]
pub struct PptState {
    /// 是否处于放映态（M1 或 COM 任一判定为 true 即视为在放映）
    pub active: bool,
    /// 放映软件："PowerPoint" / "WPS" / ""（空 = 非放映）
    pub software: String,
    /// 前台窗口类名（实机校准用）
    pub class_name: String,
    /// 前台窗口所属进程名，如 `powerpnt.exe`
    pub process: String,
    /// 前台窗口标题
    pub title: String,
    /// 前台窗口是否精确覆盖整块显示器
    pub fullscreen: bool,
    /// 当前页码（COM 读取；0 = 未知 / 未放映）
    pub current: i32,
    /// 总页数（COM 读取；0 = 未知 / 未放映）
    pub total: i32,

    // ── 诊断字段（2026-10-15 加）────────────────────────────────
    // 🔴 为什么加：10-09~10-12 连续三次把症状当根因，核心原因是
    // **「翻页器能用」被当成了「COM 连上了」的证据**。实际上键盘兜底
    // （`EnumWindows` + `PostMessage`）在 COM 完全失败时也会让翻页器
    // 出现、翻页也能用，而总页是 0 —— 用户观感是"能用但页数怪"。
    //
    // 有了下面两个字段，"页数从哪来"就是**可观测的**，不必再靠推测。
    /// 页数来源：`"com"`=真实 COM ｜ `"fallback"`=兜底自维护计数（总页未知）
    /// ｜ `"none"`=不在放映 / 没读到
    pub total_source: String,
    /// 放映态是**哪条线**判出来的：`"m1"`=前台窗口探测 ｜ `"com"`=拿到放映窗口
    /// ｜ `"fallback"`=窗口扫描 ｜ `"mixed"`=多路同时成立
    pub active_source: String,
    /// COM worker 此刻是否可用（false = 拿不到放映窗口或进程没起来）
    pub com_worker_ok: bool,
}

unsafe fn class_name_of(hwnd: HWND) -> String {
    let mut buf = [0u16; 512];
    let n = GetClassNameW(hwnd, &mut buf);
    if n <= 0 {
        String::new()
    } else {
        String::from_utf16_lossy(&buf[..n as usize])
    }
}

unsafe fn title_of(hwnd: HWND) -> String {
    let mut buf = [0u16; 512];
    let n = GetWindowTextW(hwnd, &mut buf);
    if n <= 0 {
        String::new()
    } else {
        String::from_utf16_lossy(&buf[..n as usize])
    }
}

/// 取窗口所属进程的可执行文件名（去掉目录与路径）。取不到返回空串。
unsafe fn process_name_of(hwnd: HWND) -> String {
    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    if pid == 0 {
        return String::new();
    }
    let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
        return String::new();
    };
    let mut buf = [0u16; 1024];
    let mut len = buf.len() as u32;
    let ok = QueryFullProcessImageNameW(
        handle,
        PROCESS_NAME_WIN32,
        PWSTR(buf.as_mut_ptr()),
        &mut len,
    )
    .is_ok();
    let _ = CloseHandle(handle);
    if !ok || len == 0 {
        return String::new();
    }
    let full = String::from_utf16_lossy(&buf[..len as usize]);
    full.rsplit(['\\', '/']).next().unwrap_or(&full).to_string()
}

/// 窗口是否**精确**覆盖它所在显示器的完整矩形（容 1px 误差）。
unsafe fn is_fullscreen(hwnd: HWND) -> bool {
    let mut rect = RECT::default();
    if GetWindowRect(hwnd, &mut rect).is_err() {
        return false;
    }
    let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
    let mut info = MONITORINFO::default();
    info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
    if !GetMonitorInfoW(monitor, &mut info).as_bool() {
        return false;
    }
    let m = info.rcMonitor;
    (rect.left - m.left).abs() <= 1
        && (rect.top - m.top).abs() <= 1
        && (rect.right - m.right).abs() <= 1
        && (rect.bottom - m.bottom).abs() <= 1
}

/// 进程名 + 类名 + 是否精确全屏 → 判定放映软件。`None` = 不在放映。
fn detect(process: &str, class: &str, fullscreen: bool) -> Option<&'static str> {
    let p = process.to_ascii_lowercase();
    let is_ppt = p == "powerpnt.exe" || p == "powerpnt";
    let is_wps = p == "wpp.exe" || p == "wpp";
    if !is_ppt && !is_wps {
        return None;
    }
    let software = if is_wps { "WPS" } else { "PowerPoint" };
    // 1) 类名直接命中放映窗口（PowerPoint 放映窗口为 `screenClass`）
    if class.to_ascii_lowercase().contains("screenclass") {
        return Some(software);
    }
    // 2) 兜底：演示进程 + 精确全屏 → 疑似放映（类名待实机校准）
    if fullscreen {
        return Some(software);
    }
    None
}

/// 探测一次当前前台窗口的放映状态。
pub fn probe_foreground() -> PptState {
    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.0.is_null() || !IsWindowVisible(hwnd).as_bool() {
            return PptState::default();
        }
        let class_name = class_name_of(hwnd);
        let title = title_of(hwnd);
        let process = process_name_of(hwnd);
        let fullscreen = is_fullscreen(hwnd);
        let software = detect(&process, &class_name, fullscreen).unwrap_or("");
        PptState {
            active: !software.is_empty(),
            software: software.to_string(),
            class_name,
            process,
            title,
            fullscreen,
            current: 0,
            total: 0,
            // M1 只是"前台是个演示软件"，**没连接 COM**，所以页数一律未知
            total_source: "none".to_string(),
            active_source: "m1".to_string(),
            com_worker_ok: false,
        }
    }
}

// ─────────── 键盘兜底线：窗口扫描 + 按键注入（无 COM 的环境，如 WPS 绿色版） ───────────
//
// 为什么必须有这条线：绿色版 / 免安装版 WPS **不写 COM 注册表**，
// 系统里根本不存在 `KWPP.Application` 这个对象，`GetActiveObject` 无论怎么写都拿不到。
// 这时「读页码 / 翻页」的 COM 路线整条作废——但放映窗口确实在屏幕上，
// 所以退化方案是：**扫窗口列表认出放映窗口**（不看前台、不看 COM）+
// **按键注入翻页**（Right / Left），页码则靠我们自己数。

/// 扫描所有顶层窗口，找「正在放映的窗口」。
///
/// 判据 = 所属进程是演示程序（`powerpnt.exe` / `wpp.exe` / `wps.exe`）
/// **且**（窗口类名含 `screenclass` 或该窗口精确覆盖某块显示器）。
/// **与前台 / 焦点无关** —— 这正是它能给 WPS 兜底的关键：
/// 就算焦点在我们自己的工具栏上，照样认得出还在放映。
pub fn find_slideshow_window() -> Option<HWND> {
    struct Ctx {
        found: Option<HWND>,
    }
    unsafe extern "system" fn cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let ctx = unsafe { &mut *(lparam.0 as *mut Ctx) };
        if !unsafe { IsWindowVisible(hwnd) }.as_bool() {
            return BOOL(1);
        }
        let proc_name = unsafe { process_name_of(hwnd) }.to_ascii_lowercase();
        // 只认「演示」程序：PowerPoint = powerpnt.exe，WPS 演示 = wpp.exe。
        // 刻意**不含** wps.exe（那是 WPS 文字）——它的全屏阅读模式会误触发兜底。
        if !matches!(proc_name.as_str(), "powerpnt.exe" | "wpp.exe") {
            return BOOL(1);
        }
        let class = unsafe { class_name_of(hwnd) }.to_ascii_lowercase();
        if class.contains("screenclass") || unsafe { is_fullscreen(hwnd) } {
            ctx.found = Some(hwnd);
            return BOOL(0); // 找到即停
        }
        BOOL(1)
    }
    let mut ctx = Ctx { found: None };
    unsafe {
        let _ = EnumWindows(Some(cb), LPARAM(&mut ctx as *mut Ctx as isize));
    }
    ctx.found
}

/// 往指定窗口投递「下一张 / 上一张」按键。
///
/// 用 `PostMessage` 而**不是** `SendInput`：前者**不依赖键盘焦点**。
/// 我们的翻页窗虽是 `WS_EX_NOACTIVATE`（点击不抢焦点），但用户可能先点过工具栏，
/// 焦点就落在 dock 上；这时 `SendInput` 会把按键送进我们自己的窗口 → 翻不动
/// （正是之前「点了都只翻下一页 / 没反应」的同类坑）。PostMessage 直接投进
/// 放映窗口的消息队列，绕开焦点问题。
pub fn post_page_key(hwnd: HWND, next: bool) {
    // VK_LEFT=0x25 / VK_RIGHT=0x27；箭头键属扩展键（置 bit24），扫描码 0x4B / 0x4D。
    let (vk, scancode): (usize, isize) = if next { (0x27, 0x4D) } else { (0x25, 0x4B) };
    let down: isize = 1 | (scancode << 16) | (1 << 24);
    let up: isize = down | (1 << 30) | (1 << 31);
    unsafe {
        let _ = PostMessageW(Some(hwnd), WM_KEYDOWN, WPARAM(vk), LPARAM(down));
        let _ = PostMessageW(Some(hwnd), WM_KEYUP, WPARAM(vk), LPARAM(up));
    }
}

/// 往指定窗口投递 Esc —— 兜底模式下用来「结束放映」。
pub fn post_escape(hwnd: HWND) {
    const VK_ESCAPE: usize = 0x1B;
    let down: isize = 1 | (0x01 << 16); // 扫描码 0x01，非扩展键
    let up: isize = down | (1 << 30) | (1 << 31);
    unsafe {
        let _ = PostMessageW(Some(hwnd), WM_KEYDOWN, WPARAM(VK_ESCAPE), LPARAM(down));
        let _ = PostMessageW(Some(hwnd), WM_KEYUP, WPARAM(VK_ESCAPE), LPARAM(up));
    }
}

// ────────────────── COM 线：常驻 PowerShell worker（低延迟翻页） ──────────────────
//
// 第一版这里每次翻页/查询都 `powershell -EncodedCommand …` 现拉进程，冷启动 5~10 秒，
// 实机被 A萌菌 判 P0（点完翻页 5~10s 才动，再 5~10s 才回页码）。现改为**常驻 worker**：
// 启动时把脚本写到 %TEMP%，spawn 一个 `powershell -File` 长驻进程；Rust 每次往 stdin
// 写一行命令（next / prev / exit / state），worker 执行完从 stdout 回一行 `当前页|总页`。
// 进程只冷启动一次，之后单次往返毫秒级。
// COM 自动化逻辑（多 ProgID / SlideShowWindow / Next·Previous·Exit）仍改编自
// Inkeys `PptCOM.cs`（署名见文件头）。

/// worker 脚本：常驻循环读 stdin，每条命令回一行 **`在放映|当前页|总页`**
/// （不在放映 = `0|0|0`）。第一段 `在放映` 由 `Get-Show` 是否拿到放映窗口决定，
/// **与能否读到页数无关** —— 这样后端判定「在放映」不再依赖总页 > 0。
///
/// 🔴 **本脚本必须保持纯 ASCII！** 血泪教训（2026-09-27 实机）：
/// 早先这里混了中文注释，而脚本是 `std::fs::write` 写出的 **UTF-8 无 BOM** 文件；
/// Windows PowerShell 5.1 读无 BOM 脚本时按**系统 ANSI(GBK)** 解码，
/// 中文注释的多字节序列在 GBK 下会把**行尾换行吃掉**，导致下一行代码被并进注释，
/// 于是整体花括号失衡 → 脚本 **parse error** → 进程秒退 → `GetActiveObject` 从未执行
/// → COM 永远回 `0|0`（页码恒 ?/?、翻页无反应）。所以：
///   1) 脚本内容只用 ASCII（中文说明一律写在 Rust 的 // 注释里，不放进来）；
///   2) 写文件时额外加 UTF-8 BOM（双保险，将来万一误加非 ASCII 也不会再翻车）。
/// `$app` 跨命令缓存，COM 对象失效（放映关闭 / 程序退出）时自动重新解析 ProgID。
///
/// 取放映窗口：优先 ActivePresentation.SlideShowWindow（Inkeys 同款写法），
/// 兜底遍历 SlideShowWindows 集合——任一种能拿到即用，规避不同 Office / WPS 版本差异。
///
/// 🔴 **`$app` 必须带「探活」而不能永久缓存**（2026-10-10 实机定论）：
/// 早先写作 `if(-not $app){ $app=Resolve-App }`，即解析成功一次就再也不重解析。
/// 但 **COM 引用失效时它并不是 `$null`** —— 换了另一个 PPT 文件（WPS 重开，
/// 旧实例的 COM 对象已断开）之后，`$app` 仍是一个"看起来非空、实际已死"的引用，
/// `if(-not $app)` 永不成立 ⇒ `Get-Show` 一直拿不到放映窗口 ⇒ 页数**从此恒为 0**。
/// 现象正是：「同一份 PPT 退出再进放映一切正常」（引用还指向同一个实例），
/// **换一份 PPT 就必然读不到总页/当前页**。
/// 现在每轮先用 `$app.Version` 轻量探活（引用死掉时访问属性会抛异常），
/// 死了就丢掉引用、下一句重新 `Resolve-App` —— 换文件/重开程序都能自愈，
/// 而正常的放映期间不会多付 `GetActiveObject` 的开销（ROT 查询虽快，但没开演示
/// 程序时 4 个 ProgID 全抛异常，每 400ms 来一轮纯属浪费）。
///
/// 总页读取顺序也据此调整：**先问「放映窗口自己的 Presentation」**
/// （`$w.Presentation`），再退到 `ActivePresentation` —— 换过文件之后
/// `ActivePresentation` 未必指向正在放映的那一份。
const PPT_WORKER_PS: &str = r#"
$ErrorActionPreference='SilentlyContinue'
$apps=@('PowerPoint.Application','KWPP.Application','Wpp.Application','WPP.Application')
function Resolve-App{
  foreach($p in $apps){ try{ $x=[Runtime.InteropServices.Marshal]::GetActiveObject($p); if($x){ return $x } }catch{} }
  return $null
}
function Get-Show($a){
  try{ $w=$a.ActivePresentation.SlideShowWindow; if($w){ return $w } }catch{}
  try{ $c=$a.SlideShowWindows; if($c -and $c.Count -ge 1){ return $c.Item(1) } }catch{}
  return $null
}
function Read-State($a){
  $w=Get-Show $a
  if(-not $w){ return '0|0|0|0|0' }
  $v=$w.View
  $c=0;$t=0;$click=0;$clickN=0
  try{$c=$v.Slide.SlideIndex}catch{}
  if($c -le 0){ try{$c=$v.CurrentShowPosition}catch{} }
  try{$t=$w.Presentation.Slides.Count}catch{}
  if($t -le 0){ try{$t=$a.ActivePresentation.Slides.Count}catch{} }
  if($t -le 0){ try{$t=$a.Presentations.Item(1).Slides.Count}catch{} }
  # 🔴 动画进度（2026-10-18 加）：GetClickIndex = 当前正在播放/刚播完的那次点击索引，
  #    GetClickCount = 本页共有几次点击。两者相等 ⇒ 本页动画已全部播完。
  #    没有它们就无法区分"停在最后一页但还有动画"与"真的播完了"，
  #    旧代码因此把前者当成后者 ⇒ 直接 exit ⇒ 动画被跳过、放映当场结束。
  try{$click=$v.GetClickIndex()}catch{}
  try{$clickN=$v.GetClickCount()}catch{}
  if($click -lt 0){ $click=0 }
  if($clickN -lt 0){ $clickN=0 }
  return "1|$c|$t|$click|$clickN"
}
$app=$null
while($true){
  $line=[Console]::In.ReadLine()
  if($null -eq $line){ break }
  $cmd=$line.Trim()
  if($app){
    $alive=$false
    try{ $null=$app.Version; $alive=$true }catch{}
    if(-not $alive){ $app=$null }
  }
  if(-not $app){ $app=Resolve-App }
  $w=$null
  if($app){ $w=Get-Show $app }
  if($w){
    switch -Regex ($cmd){
      '^goto\s+(\d+)$'{
        $n=[int]$Matches[1]
        try{ $w.View.GotoSlide($n) }catch{}
      }
      # 🔴🔴 **next 必须先走动画，动画播完才换页**（2026-10-18 紧急修复）。
      #
      # 病根（A萌菌实机报「最后一页的 PPT 动画会被跳过，导致点击翻页直接
      # 退出 PPT 放映」）：原先直接 `$w.View.Next()`，而 MSDN 对该方法的
      # 定义是 "Displays the slide immediately following the slide that's
      # currently displayed" —— **它跳过动画直接换页**。
      # ⇒ 任何一页的动画都会被一次点击跳过；末页更糟：动画没播就换页失败，
      #   配合 Rust 侧的"cur>=tot 即 exit"判定，直接退出放映。
      #
      # 正解：本页还有点没播（click < clickN）时走 `GotoClick(click+1)`
      # （官方语义 "Plays an animation associated with a specified mouse
      #   click and any animations that follow"），播完了才 `Next()`。
      # 这与用户按键盘 → 的行为完全一致。
      'next'{
        $ci=0;$cn=0
        try{$ci=$w.View.GetClickIndex()}catch{}
        try{$cn=$w.View.GetClickCount()}catch{}
        if($ci -lt 0){$ci=0}
        if($cn -lt 0){$cn=0}
        if($cn -gt 0 -and $ci -lt $cn){
          try{ $w.View.GotoClick($ci+1) }catch{ try{ $w.View.Next() }catch{} }
        } else {
          try{ $w.View.Next() }catch{}
        }
      }
      'prev'{ try{ $w.View.Previous() }catch{} }
      'exit'{ try{ $w.View.Exit() }catch{} }
    }
    [Console]::Out.WriteLine((Read-State $app))
  } else {
    # Get-Show 失败：丢掉缓存的 $app，下一条命令重新从 ROT 解析。
    # 否则换文件/重开 PPT 后旧实例的引用会被一直攥着（$app.Version 仍可读），
    # 永远拿不到新放映窗口。
    $app=$null
    [Console]::Out.WriteLine('0|0|0')
  }
}
"#;

// ───────────────────────── 跳页：点缩略图直接跳到那一页 ─────────────────────────
//
// worker 侧已加 `goto <n>` 命令（走 `View.GotoSlide`，不是连按 PageDown ——
// 连按在 WPS 上会因切页动画丢键，几十页要按几十次）。
// 走**已有的 PptCmd 主通道**，不为跳页单开一条：主通道的 recv_timeout 就是轮询周期，
// 多一条通道只会让"翻页/跳页谁先执行"变得不确定。
// 键盘兜底模式（COM 拿不到放映窗口）无法直接跳页 → 明确回报 `ok=false`，
// 让前端提示"只能顺序翻"，而不是假装跳了。

/// 缩略图导出：**一次性独立 PowerShell 进程**，绝不复用常驻 worker。
///
/// 🔴 **为什么必须独立进程**：常驻 worker 是翻页的**唯一低延迟通道**（毫秒级往返）。
/// 若把导出塞进去，`Presentation.Export` 导几十页要几秒 —— 这几秒里连
/// `state` 查询都排在后面，翻页按钮**整段失灵**。独立进程各干各的：
/// 导出慢只影响缩略图逐格填充，不碰翻页。
///
/// 导出落在 `<数据目录>/pptthumbs/<hash>/`，`hash` = 演示文件绝对路径的
/// MD5 前 16 位（换文件 ⇒ 换目录 ⇒ 不会串图）。目录已存在且有图即**直接复用**
/// （秒开），不重复导 —— 这是缩略图必须缓存的原因，第二次开面板零成本。
///
/// 优先 `Presentation.Export(dir,"PNG",w,h)` 一次导全部；WPS 不支持则退回
/// 逐页 `Slide.Export`。两者都失败 ⇒ 删掉半成品目录并回 `ERR|empty`，
/// 前端继续用占位图（功能不残）。
///
/// 🔴 **文件名必须归一化成 `s001.png` / `s002.png`**（脚本尾部那段重命名）：
/// `Presentation.Export` 产出的名字随语言而变 —— 英文版是 `Slide1.PNG`，
/// **中文版 WPS 是 `幻灯片1.PNG`**。而 `ppt_thumb_data()` 按 `s{index:03}.png`
/// 取图，两边命名不一致就变成"导出成功但一张也读不出来"。归一化按文件名里的
/// **最后一串数字**当页码（`Slide12` → 12），比按语言猜前缀可靠。
///
/// 🔴 与 worker 同一条硬约束：**脚本必须纯 ASCII**（无 BOM UTF-8 会被 WinPS5.1
/// 按 GBK 解码，中文注释的多字节序列会吃掉行尾 → 下一行并进注释 → 花括号失衡
/// → 进程秒退）。中文说明一律只写在 Rust 注释里。
const PPT_THUMBS_PS: &str = r#"
$ErrorActionPreference='SilentlyContinue'
$dir=$args[0]
$w=[int]$args[1]
$h=[int]$args[2]
$apps=@('PowerPoint.Application','KWPP.Application','Wpp.Application','WPP.Application')
$app=$null
foreach($p in $apps){ try{ $x=[Runtime.InteropServices.Marshal]::GetActiveObject($p); if($x){ $app=$x; break } }catch{} }
if(-not $app){ [Console]::Out.WriteLine('ERR|no-app'); exit 1 }
$pres=$null
try{ $pres=$app.ActivePresentation }catch{}
if(-not $pres){ [Console]::Out.WriteLine('ERR|no-pres'); exit 1 }
$key='unknown'
try{ $k=[string]$pres.FullName; if($k){ $key=$k } }catch{}
$md5=[Security.Cryptography.MD5]::Create()
$hash=([BitConverter]::ToString($md5.ComputeHash([Text.Encoding]::UTF8.GetBytes($key)))).Replace('-','').Substring(0,16).ToLower()
$out=Join-Path $dir $hash
$old=@(Get-ChildItem -LiteralPath $out -Filter *.png -ErrorAction SilentlyContinue).Count
if($old -gt 0){ [Console]::Out.WriteLine("CACHE|$hash|$old"); exit 0 }
if(Test-Path -LiteralPath $out){ Remove-Item -LiteralPath $out -Recurse -Force }
New-Item -ItemType Directory -Path $out -Force | Out-Null
$done=$false
try{ $pres.Export($out,'PNG',$w,$h); $done=$true }catch{}
if(-not $done){
  $n=0
  try{ $n=$pres.Slides.Count }catch{}
  for($i=1;$i -le $n;$i++){
    try{ $pres.Slides.Item($i).Export((Join-Path $out ('s{0:d3}.png' -f $i)),'PNG',$w,$h) }catch{}
  }
}
$files=@(Get-ChildItem -LiteralPath $out -Filter *.png -ErrorAction SilentlyContinue)
if($files.Count -gt 0){
  $norm=@{}
  foreach($f in $files){
    $b=[IO.Path]::GetFileNameWithoutExtension($f.Name)
    $m=[regex]::Matches($b,'\d+')
    if($m.Count -gt 0){ $norm[[int]$m[$m.Count-1].Value]=$f.FullName }
  }
  if($norm.Count -gt 0){
    foreach($k in $norm.Keys){
      $dst=Join-Path $out ('s{0:d3}.png' -f $k)
      if($norm[$k] -ne $dst){ try{ Move-Item -LiteralPath $norm[$k] -Destination $dst -Force }catch{} }
    }
  }
}
$cnt=@(Get-ChildItem -LiteralPath $out -Filter *.png -ErrorAction SilentlyContinue).Count
if($cnt -le 0){ Remove-Item -LiteralPath $out -Recurse -Force -ErrorAction SilentlyContinue; [Console]::Out.WriteLine('ERR|empty'); exit 1 }
[Console]::Out.WriteLine("OK|$hash|$cnt")
"#;

/// 缩略图根目录（`<数据目录>/pptthumbs`）。前端靠它拼 `<root>/<hash>/<file>.png`。
pub fn thumbs_root() -> std::path::PathBuf {
    crate::data_dir().join("pptthumbs")
}

/// 导出脚本落盘路径 + 写盘（与 worker 同款：BOM + 纯 ASCII，启动即写）。
///
/// 🔴 写盘**不延迟到第一次导出**：`%TEMP%\amengboard_ppt_thumbs.ps1` 是探针
/// `tools/ameng_ppt_thumbs_probe.py` 的观测对象（它要能在没开 PPT 的机器上
/// 校验「纯 ASCII + BOM + 命名归一化」这三件事）。写成懒加载的话，
/// 探针在无 PPT 场景下永远拿不到脚本，"编码对不对"这个最容易翻车的点就没法测。
fn thumbs_script_path() -> Option<std::path::PathBuf> {
    let path = std::env::temp_dir().join("amengboard_ppt_thumbs.ps1");
    let mut body = String::with_capacity(PPT_THUMBS_PS.len() + 3);
    body.push('\u{FEFF}'); // UTF-8 BOM（WinPS5.1 无 BOM 会按 GBK 解码 → 秒退）
    body.push_str(PPT_THUMBS_PS);
    std::fs::write(&path, body).ok()?;
    Some(path)
}

/// 跑一次性导出脚本，回 `(状态, hash, 张数)`。
/// 状态：`ok` / `cache`（复用缓存）/ `fail`（原因字符串）。

/// 🔴 缩略图导出的**硬超时**（秒）。
///
/// 为什么必须有它（2026-10-17，A萌菌要求"不可以出现超时不返回"）：
/// `Command::output()` 会**阻塞等 powershell 退出**，而这个脚本在没有 COM 的
/// 机器上自己要等 `GetActiveObject` 超时 —— 实测能卡住**远远超过一分钟**。
/// 后果是连锁的：
///   · `ppt_thumbs_request` 那个线程一直挂着
///   · `THUMBS_BUSY` 一直为 `true` ⇒ **后面所有导出请求都被忽略**
///   · 前端 `await invoke("ppt_thumbs_request")` 挂死 ⇒ 面板永远停在"正在导出…"
///     ⇒ 用户看到的就是「点页码没反应」——而实际上是后端卡死了
///
/// 8 秒的取值依据：正常导出（50 页以内）实测 2~4 秒；留一倍余量给慢机器。
/// 超时后按 `fail` 处理，前端走占位图兜底（见 logThumbDegraded）。
const THUMB_EXPORT_TIMEOUT_SECS: u64 = 8;

/// 跑一次性导出脚本，回 `(状态, hash, 张数)`。
/// 状态：`ok` / `cache`（复用缓存）/ `fail`（原因字符串）。
///
/// 🔴 **绝不让调用方无限期等待**：用 `wait_timeout` 轮询等子进程退出，
///    到点就 `kill` 并当失败返回。（`Command::output()` 没有超时参数，
///    自己起线程再 `join` 也一样是阻塞 —— 只能这样绕。）
fn run_thumb_export(width: u32, height: u32) -> (String, String, usize) {
    use std::time::{Duration, Instant};
    let Some(path) = thumbs_script_path() else {
        return ("fail".into(), String::new(), 0);
    };
    let root = thumbs_root();
    let _ = std::fs::create_dir_all(&root);
    let mut child = match std::process::Command::new("powershell")
        .args([
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
        ])
        .arg(&path)
        .arg(&root)
        .arg(width.to_string())
        .arg(height.to_string())
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            log::warn!("[PPT] 缩略图导出进程拉起失败：{e}");
            return ("fail".into(), String::new(), 0);
        }
    };
    // 等退出，但最多等 THUMB_EXPORT_TIMEOUT_SECS 秒。
    let deadline = Instant::now() + Duration::from_secs(THUMB_EXPORT_TIMEOUT_SECS);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {
                if Instant::now() >= deadline {
                    log::warn!(
                        "[PPT] 缩略图导出超过 {THUMB_EXPORT_TIMEOUT_SECS}s 未结束，已杀掉（继续用占位图）"
                    );
                    let _ = child.kill();
                    let _ = child.wait();
                    return ("fail".into(), String::new(), 0);
                }
                std::thread::sleep(Duration::from_millis(200));
            }
            Err(e) => {
                log::warn!("[PPT] 等缩略图导出进程退出失败：{e}");
                let _ = child.kill();
                return ("fail".into(), String::new(), 0);
            }
        }
    }
    let out = child.wait_with_output();
    let Ok(o) = out else {
        return ("fail".into(), String::new(), 0);
    };
    let text = String::from_utf8_lossy(&o.stdout);
    let last = text.lines().filter(|l| !l.trim().is_empty()).next_back().unwrap_or("");
    let mut it = last.trim().split('|');
    let tag = it.next().unwrap_or("").trim().to_string();
    let hash = it.next().unwrap_or("").trim().to_string();
    let cnt = it.next().and_then(|x| x.trim().parse::<usize>().ok()).unwrap_or(0);
    match tag.as_str() {
        "OK" => ("ok".into(), hash, cnt),
        "CACHE" => ("cache".into(), hash, cnt),
        other => {
            let reason = it.next().unwrap_or(other).to_string();
            log::warn!("[PPT] 缩略图导出未成功（{other}: {reason}），继续用占位图");
            ("fail".into(), String::new(), 0)
        }
    }
}

/// 缩略图导出**状态缓存**：`hash` / `张数` / `是否正在导出`。
/// 前端每次开面板都问一次 `ppt_thumbs_state`，拿不到就再触发一次导出。
///
/// 🔴🔴 **`OnceLock` 必须 `get_or_init`，不能裸 `.get()`**（2026-10-17 修，
/// 「缩略图永远出不来 / 卡在正在导出」的真凶）。
/// 这两个 static 从来没被初始化过（全文搜不到 `.set()` / `get_or_init()`），
/// 于是 `.get()` **永远返回 None**：
///   1. `ppt_thumbs_state()` 永远返回空 hash ⇒ 前端永远走"导出"分支
///   2. 导出线程收尾处 `THUMBS_BUSY.get().unwrap()` **panic** ⇒
///      后面的 `emit("ppt-thumbs")` 永不执行 ⇒ 前端等事件等到天荒地老
/// ⇒ 现象：面板停在「正在导出缩略图…」，而日志里**一条 `[PPT] 缩略图` 都没有**
///   （panic 发生在 log::info! 之前，所以连失败日志都不打）。
/// 而前端 `withTimeout(invoke(...), 3500)` 看起来该兜住 —— 但 `ppt_thumbs_request`
/// 是「起线程就返回」的 `()` 命令，promise **立刻就 resolve**，竞速当然秒过。
/// ⇒ 前端超时不是兜底，真正的兜底是后端那个事件；事件被 panic 吃了，双重失效。
static THUMBS_STATE: OnceLock<Mutex<(String, usize)>> = OnceLock::new();
/// 「正在导出」租约：存**到期时刻**而非布尔。
/// 到期 = 可重试。这样即使导出线程卡死，也不会永久堵死后续请求
/// （旧版是纯 bool，卡死一次就再也导不出来了 —— 见 ppt_thumbs_request 的注释）。
static THUMBS_BUSY: OnceLock<Mutex<std::time::Instant>> = OnceLock::new();

/// 🔴 两把锁统一在这里初始化（`get_or_init`），**任何地方都不许裸 `.get()`**。
/// 上面那条注释里的坑，根因就是漏了这一行。
fn thumbs_locks() -> (
    &'static Mutex<(String, usize)>,
    &'static Mutex<std::time::Instant>,
) {
    (
        THUMBS_STATE.get_or_init(|| Mutex::new((String::new(), 0))),
        THUMBS_BUSY.get_or_init(|| Mutex::new(std::time::Instant::now())),
    )
}

/// 前端查询：`<数据目录>/pptthumbs` 下有没有可用的缩略图。
///
/// 🔴 返回值 `(hash, count)` 里的 hash **必须跟着当前放映的文件走**：
/// 换过文件之后若还返回旧 hash，`ppt_thumb_data` 会去读**上一个文件**的目录
/// ⇒ 用户看到「换 PPT 后缩略图还是旧文件那几页」（2026-10-18 实机反馈）。
#[tauri::command]
pub fn ppt_thumbs_state() -> (String, usize) {
    let (st, _) = thumbs_locks();
    st.lock()
        .ok()
        .map(|g| (g.0.clone(), g.1))
        .unwrap_or_else(|| (String::new(), 0))
}

/// 清掉缩略图缓存状态（**换文件时必须调**）。
///
/// 只清 `THUMBS_STATE`（hash + 张数），**不动磁盘上的 `pptthumbs/<hash>/`**：
/// 那些是按文件路径 MD5 分的目录，留着下次放映同一文件能秒开，
/// 真正要防的是"拿旧 hash 去读"。
pub fn reset_thumbs_state() {
    let (st, _) = thumbs_locks();
    if let Ok(mut g) = st.lock() {
        if !g.0.is_empty() {
            log::info!("[PPT] 清空缩略图缓存状态（旧 hash={}），换文件后重新导出", g.0);
        }
        *g = (String::new(), 0);
    }
}

/// 触发导出（去重 + 独立线程），完成后 `emit("ppt-thumbs")` 通知前端。
///
/// 前端策略：**先占位图，导出完再逐格换成真图** —— 所以这里永远不会阻塞面板打开，
/// 也不会因为导出失败就让功能不可用。
///
/// 🔴 **`THUMBS_BUSY` 改为到期自动释放**（2026-10-17）。
/// 以前它是"线程返回前一直 true"的纯布尔：若 `run_thumb_export` 卡住
/// （无 COM 时 powershell 自己要等 GetActiveObject 超时，实测远超一分钟），
/// 这个标志就**永远不释放** ⇒ 之后所有导出请求都被 `return` 掉、一次都不再跑 ——
/// 用户看到"缩略图永远出不来"，而日志里只有一条"失败"。
/// 现在存的是**到期时刻**：超时未释放就视作可重试，不会一次卡死堵死后面所有请求。
#[tauri::command]
pub fn ppt_thumbs_request(app: tauri::AppHandle, width: Option<u32>, height: Option<u32>) {
    // 到期时刻用 Instant 存；拿不到系统时间就退回"永久占用"的保守行为。
    let now = std::time::Instant::now();
    // 比导出硬超时再多留 3 秒余量（kill + wait + 读输出也要时间）。
    let lease = now + std::time::Duration::from_secs(THUMB_EXPORT_TIMEOUT_SECS + 3);
    let (_, busy) = thumbs_locks();
    {
        let mut g = match busy.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(), // 锁被污染也继续用，别让导出彻底停摆
        };
        if *g > now {
            return; // 租约未到期：已在导（或上一次卡住未到期），忽略重复请求
        }
        *g = lease;
    }
    let w = width.unwrap_or(320).clamp(120, 1280);
    let h = height.unwrap_or(180).clamp(90, 1280);
    std::thread::spawn(move || {
        let (status, hash, count) = run_thumb_export(w, h);
        // 释放租约：置成"过去"表示可立即重试。
        // 🔴 这里原来是 `THUMBS_BUSY.get().unwrap()` —— 而那个 OnceLock 从未初始化，
        //    `.get()` 返回 None ⇒ **panic** ⇒ 下面 emit("ppt-thumbs") 永不执行
        //    ⇒ 前端永远停在「正在导出缩略图…」（用户实机截图就是这个现象）。
        let (_, busy) = thumbs_locks();
        let mut g = match busy.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        *g = std::time::Instant::now() - std::time::Duration::from_secs(1);
        drop(g);
        // 🔴 emit 也必须放在**任何可能 panic 的代码之后**，且自身不能被 panic 挡住。
        let (st, _) = thumbs_locks();
        if status != "fail" {
            if let Ok(mut g) = st.lock() {
                *g = (hash.clone(), count);
            }
        }
        log::info!(
            "[PPT] 缩略图：{} hash={} 张数={}",
            if status == "fail" { "失败(用占位图)" } else { "就绪" },
            if hash.is_empty() { "-" } else { &hash },
            count
        );
        let _ = app.emit(
            "ppt-thumbs",
            serde_json::json!({ "hash": hash, "count": count, "ok": status != "fail" }),
        );
    });
}

/// 【调试】把「等待小窗」和「翻页小窗」各造一个出来 —— 不需要真的在放映。
///
/// 用途：这两个窗平时只在进放映时创建，而**开发机没有 PPT**，于是
/// 「退出按钮长什么样」「等待小窗的 Acrylic 效果对不对」「窗口宽度够不够
/// 装下四个按钮」这些最该看的地方，恰恰成了唯一看不见的部分。
/// 这个命令把它们无条件造出来，接上调试器就能看到真实渲染。
#[tauri::command]
pub fn ppt_debug_windows(app: tauri::AppHandle, which: String) -> Result<(), String> {
    match which.as_str() {
        "wait" => {
            crate::show_ppt_wait(app);
            Ok(())
        }
        "pager" => {
            crate::set_ppt_pager_blocking(&app, true)?;
            Ok(())
        }
        // 🔴 【调试】**直接打开缩略图面板**（2026-10-17 加）。
        // 为什么需要它：这个面板只在用户**点页码**时打开，而"点页码"要精确命中
        // 112px 小窗里的中间那个键 —— 用鼠标坐标去点极易落空（本轮就点空了好几次，
        // 抓到的是别的应用窗口）。加个命令就能稳定复现/验收面板本身，
        // 尤其是「`tot<=0` 时也要开面板 + 建 10 格骨架」这条新行为。
        // 走事件而非直接操作 DOM：前端才是面板状态机的所有者
        // （与真实点击完全同一条路径）。
        "grid" => {
            let _ = app.emit("ppt-debug-open-grid", serde_json::json!({}));
            Ok(())
        }
        other => Err(format!("未知的目标 {other}（可选 wait / pager / grid）")),
    }
}

/// 跳页。页码已夹到 1..=total（越界直接拒绝，避免 GotoSlide 跳到空白页）。
#[tauri::command]
pub fn ppt_goto(page: i32, total: i32) -> bool {
    let p = if total > 0 { page.clamp(1, total) } else { page.max(1) };
    let Some(tx) = PPT_TX.get() else {
        return false;
    };
    let Ok(g) = tx.lock() else {
        return false;
    };
    g.send(PptCmd::Goto(p)).is_ok()
}

/// 读某一张缩略图，返回 `data:image/png;base64,...`（没有就 None，前端继续用占位图）。
///
/// 为什么不走 asset protocol 拼 `file://` URL：那条路要么在 `tauri.conf.json` 里
/// 开 assetProtocol + 配 scope（等于给整个数据目录开文件读权限），要么仍要处理
/// 中文路径的百分号编码。几十 KB 的 base64 直接内联，反而没有这些坑。
/// 前端按页缓存，同一张只读一次。
#[tauri::command]
pub fn ppt_thumb_data(index: i32) -> Option<String> {
    if index < 1 {
        return None;
    }
    let (hash, _) = ppt_thumbs_state();
    if hash.is_empty() {
        return None;
    }
    let p = thumbs_root().join(&hash).join(format!("s{index:03}.png"));
    let bytes = std::fs::read(&p).ok()?;
    if bytes.is_empty() || bytes.len() > 8 * 1024 * 1024 {
        return None; // 空文件 / 异常大的都当没有，宁可留占位图
    }
    // hash 是脚本算出来的 MD5 前 16 位；这里再钉一道，防止目录被塞进别的内容
    if !hash.bytes().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    Some(format!("data:image/png;base64,{}", base64_encode(&bytes)))
}

/// 极简 base64（只编不编表，省一个依赖）。
fn base64_encode(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            T[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            T[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

/// 常驻 PowerShell worker：持有一个 powershell 子进程的 stdin 与 stdout 读线程。
///
/// stdout 不能继续用阻塞 `read_line()`：PPT 在切换 / 启动瞬间 COM 调用可能卡住，
/// 那会让整个 COM 轮询线程永远卡在读管道上，既不报错也不重试。
/// 现改为独立线程读行 → mpsc 通道，`request` 用 `recv_timeout` 等，超时即判定失败。
struct PptWorker {
    child: std::process::Child,
    stdin: std::process::ChildStdin,
    rx: std::sync::mpsc::Receiver<String>,
}

/// 杀掉并丢弃 worker。
///
/// 🔴 **必须显式 `kill()`**：`worker = None` 只会 move 并 drop 掉 `PptWorker`，
/// 而 Rust 的 `Child::drop` **既不 wait 也不 kill**（只 detach）——
/// 不杀的话 PowerShell 进程会漏在系统里，而且旧的陈化引用还在跑。
fn kill_worker(w: &mut Option<PptWorker>) {
    if let Some(mut wk) = w.take() {
        let _ = wk.child.kill();
        let _ = wk.child.wait();
    }
}

/// 把 worker 脚本写到 %TEMP% 并返回路径（每次启动覆盖，保证与内嵌脚本一致）。
///
/// 🔴 写入时**前置 UTF-8 BOM**：Windows PowerShell 5.1 对「无 BOM」的 .ps1
/// 会按系统 ANSI(GBK) 解码；脚本正文虽已保证纯 ASCII，但加 BOM 可彻底锁死
/// 「按 UTF-8 读取」的判定，将来万一有人往里加非 ASCII 也不会再出现
/// 「中文注释吃掉换行 → 花括号失衡 → parse error → COM 全死」的 P0。
fn worker_script_path() -> Option<std::path::PathBuf> {
    let path = std::env::temp_dir().join("amengboard_ppt_worker.ps1");
    let mut body = String::with_capacity(PPT_WORKER_PS.len() + 3);
    body.push('\u{FEFF}'); // UTF-8 BOM
    body.push_str(PPT_WORKER_PS);
    // 🔴 原先这里是 `.ok()?` —— 静默吞掉 io::Error，于是上层只能打一句
    //    「worker 启动失败」，**看不到到底是写盘失败还是 spawn 失败**。
    //    2026-10-11 真机排查为此卡了三轮：手工用完全相同的参数 spawn 一切正常，
    //    说明既不是脚本也不是 PowerShell 的问题，最后只能靠猜。
    //    现在把真实原因打出来。
    if let Err(e) = std::fs::write(&path, body) {
        log::error!(
            "[PPT] worker 脚本写入失败：{}（路径 {}）",
            e,
            path.display()
        );
        return None;
    }
    Some(path)
}

/// 拉起一个常驻 worker（隐藏窗口、不加载 profile）。
///
/// 🔴 每个 `?` 都要**各自记一条日志**再返回 None（2026-10-11）：
/// 这几个失败点（写盘 / spawn / 取管道）在此之前全被 `?` 吞成一句
/// 「启动失败」，实测让人无从下手 —— 手工用相同参数跑却一切正常。
/// 现在失败时能直接看到是哪一步、为什么。
/// 取本进程当前的句柄数；取不到返回 `?`。
///
/// 只用 `GetProcessHandleCount`（XP 起就有，winapi 里有），不需要额外 crate。
/// 拿它是为了让 `os error 231`（管道耗尽）这件事**可归因**：
/// 本进程句柄数很大 ⇒ 自己泄漏；不大 ⇒ 系统级/别的进程占用。
#[cfg(windows)]
fn current_handle_count() -> String {
    use windows::Win32::Foundation::HANDLE;
    // `GetProcessHandleCount` 在 `SystemServices` 命名空间下**没有**重新导出
    // （只作为 kernel32 导出函数存在），所以直接 extern 调用更省事，
    // 也免得为了一个诊断日志去动 Cargo.toml 的 features。
    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentProcess() -> HANDLE;
        fn GetProcessHandleCount(h: HANDLE, lpdwHandleCount: *mut u32) -> i32;
    }
    let mut n: u32 = 0;
    // SAFETY: 两个参数都合法；API 失败时返回 0 而不会崩。
    let ok = unsafe { GetProcessHandleCount(GetCurrentProcess(), &mut n) };
    if ok != 0 {
        n.to_string()
    } else {
        "?".to_string()
    }
}

#[cfg(not(windows))]
fn current_handle_count() -> String {
    "?".to_string()
}

/// 🔴🔴 2026-10-15 排查记录：`os error 231` 的四条实证（**别再重复这轮弯路**）
///
/// 现象：开发机上**每次启动** `spawn_worker()` 都报
///   `拉起 powershell 进程失败：所有的管道范例都在使用中。 (os error 231)`
/// 而用户实机（教室机）上 COM 是正常的。
///
/// 已排除的可能（每一条都有实测支撑）：
///  ① **不是句柄泄漏**：本进程句柄数只有 470~507（正常量级，见上面那条日志）
///  ② **不是系统级管道耗尽**：同一时刻用 ctypes 连续建 **2000 条**匿名管道
///     （4000 个句柄）**全部成功**；建了即关的话 600 条也全成功
///  ③ **不是脚本问题、也不是权限**：用**与生产完全相同的参数**手工 spawn，
///     `state` 正常回 `'0|0|0'`（`tools/ameng_worker_spawn_ab.py` 固化了这次 A/B）
///  ④ **不是可执行名问题**：裸名 `powershell` 与绝对路径两种写法都成功
///     （`tools/ameng_worker_path_ab.py`）
///  ⑤ **不是 setup 时序**：预热已延迟到启动流程完成之后（见调用处），
///     **仍然 231** —— 所以"setup 未返回导致管道池紧张"这个假设被自己证伪了
///
/// ⇒ 结论：**故障只发生在 amengboard 自身进程内的 `Command::spawn`**，
///   而同参数在同机、同会话、由另一个宿主进程（Python）执行则成功。
///   即差异在**宿主进程的运行环境**，不在参数。
///   已知还剩一个未排除的变量：amengboard 作为 GUI 子系统程序、被 Tauri/WebView2
///   拉起时的进程环境（作业对象 / 会话 / 完整性级别）是否限制了匿名管道分配。
///   🔴 **在真机上验证这一点之前，不要再改这里的代码去"试"**——
///      10-12~10-15 这三天已经错了四次（换文件 / 管道耗尽 / 误判自己 / setup 时序），
///      每次都是拿推测当根因。下一步该做的是：让用户在教室机上抓一条
///      `[PPT] 状态：… worker=不可用` 的日志，据此判断真机是否也是这条。
///
/// 退化行为（已经是对的）：失败后走指数退避重试、6 次后放弃，
/// 翻页仍可用键盘兜底（注入方向键），只是页数读不出 —— 且现在
/// **页码按钮会变橙色并说明"总页未知、当前页为内部计数"**（见 pptpager.js），
/// 用户不会再把兜底误当成 COM 正常。
fn spawn_worker() -> Option<PptWorker> {
    let path = worker_script_path()?; // 已自带失败日志
    let mut child = match std::process::Command::new("powershell")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
        ])
        .arg(&path)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            log::error!("[PPT] 拉起 powershell 进程失败：{e}（脚本 {}）", path.display());
            return None;
        }
    };
    let stdin = match child.stdin.take() {
        Some(s) => s,
        None => {
            log::error!("[PPT] 取不到 worker 的 stdin 管道（进程可能刚起就退了）");
            return None;
        }
    };
    let stdout = match child.stdout.take() {
        Some(s) => s,
        None => {
            log::error!("[PPT] 取不到 worker 的 stdout 管道");
            return None;
        }
    };
    // stdout 交给独立读线程逐行送入通道：主循环用 recv_timeout 等回复，
    // PowerShell/COM 卡死时可以超时返回并重拉 worker，而不是永久阻塞。
    let (line_tx, line_rx) = channel::<String>();
    std::thread::spawn(move || {
        use std::io::BufRead;
        let mut reader = std::io::BufReader::new(stdout);
        loop {
            let mut line = String::new();
            match reader.read_line(&mut line) {
                Ok(0) => break,
                Ok(_) => {
                    if line_tx.send(line).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });
    Some(PptWorker {
        child,
        stdin,
        rx: line_rx,
    })
}

/// 单次 worker 请求的超时（毫秒）。超过即视为本次读取页面失败：
/// 杀掉旧 worker（清掉可能卡死/陈化的 COM 引用），由主循环自动重拉重试。
/// 冷启动 PowerShell 约 1s，3s 足够覆盖正常启动，同时避免卡死 10 秒以上。
const WORKER_REPLY_TIMEOUT_MS: u64 = 3000;

impl PptWorker {
    /// 杀掉当前 worker 子进程并等待回收（超时 / 管道失败时调用，避免僵尸进程）。
    fn terminate(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }

    /// 发一条命令并等回一行 `在放映|当前页|总页`。默认带 3s 超时。
    /// worker 已死 / 管道断开 / 读取超时都返回 None（调用方重建并重试）。
    fn request(&mut self, cmd: &str) -> Option<(bool, i32, i32, i32, i32)> {
        self.request_with_timeout(cmd, Duration::from_millis(WORKER_REPLY_TIMEOUT_MS))
    }

    /// 带自定义超时的请求实现（单测/探针可验证超时分支）。
    ///
    /// 🔴 原先每个失败点都是 `.ok()?`，只让上层看到"worker 没了"，看不到是
    ///    「进程已退出」「管道写不进去」还是「读超时」—— 这三者的处置完全不同
    ///    （见 2026-10-11 真机排查：日志只有一句"启动失败"，无从下手）。
    ///
    /// 返回 `(在放映, 当前页, 总页, 动画点击索引, 动画点击总数)`。
    /// 后两段 2026-10-18 为修「末页动画被跳过、直接退出放映」而加
    /// （见 worker 脚本 Read-State 的注释）。
    fn request_with_timeout(
        &mut self,
        cmd: &str,
        timeout: Duration,
    ) -> Option<(bool, i32, i32, i32, i32)> {
        use std::io::Write;
        // 先看进程是否还活着（异常退出时避免写管道直接报错）。
        match self.child.try_wait() {
            Ok(Some(st)) => {
                log::warn!("[PPT] worker 已退出（status={st}），下次请求会重建");
                return None;
            }
            Ok(None) => {}
            Err(e) => log::warn!("[PPT] 查询 worker 状态失败：{e}"),
        }
        if let Err(e) = writeln!(self.stdin, "{}", cmd) {
            log::warn!("[PPT] 写 worker stdin 失败（cmd={cmd}）：{e}");
            self.terminate();
            return None;
        }
        if let Err(e) = self.stdin.flush() {
            log::warn!("[PPT] flush worker stdin 失败（cmd={cmd}）：{e}");
            self.terminate();
            return None;
        }
        match self.rx.recv_timeout(timeout) {
            Ok(line) => Some(parse_state(&line)),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                log::warn!(
                    "[PPT] 读取 worker 响应超时（cmd={cmd}，{}ms）⇒ 结束旧 worker，等待自动重试",
                    timeout.as_millis()
                );
                self.terminate();
                None
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                log::warn!("[PPT] worker stdout 读到 EOF / 通道断开（cmd={cmd}）⇒ 进程已退出");
                None
            }
        }
    }
}

/// 解析 `在放映|当前页|总页|动画点击索引|动画点击总数`。
///
/// 后两段是 2026-10-18 为修「末页动画被跳过、直接退出放映」加的：
/// `GetClickIndex` / `GetClickCount`，用于判断本页动画是否已播完。
/// 旧版 worker 只回三段 ⇒ 解析时缺省当 0（表示"无动画信息"），
/// 调用方据此退回"不拿动画做判据"的老行为，保持向后兼容。
///
/// 第一段「在放映」只代表「拿到了放映窗口」，与页数能否读出无关——
/// 判定在不在放映不能依赖总页 > 0（曾经因此踩坑：总页读不出 → 判不在放映）。
fn parse_state(s: &str) -> (bool, i32, i32, i32, i32) {
    let mut it = s.split('|');
    let in_show = it.next().map(|x| x.trim() == "1").unwrap_or(false);
    let cur = it.next().and_then(|x| x.trim().parse::<i32>().ok()).unwrap_or(0);
    let tot = it.next().and_then(|x| x.trim().parse::<i32>().ok()).unwrap_or(0);
    let click = it.next().and_then(|x| x.trim().parse::<i32>().ok()).unwrap_or(0);
    let click_n = it.next().and_then(|x| x.trim().parse::<i32>().ok()).unwrap_or(0);
    (in_show, cur, tot, click, click_n)
}

/// 翻页动作指令（由前端事件投递到 COM 线程）。
enum PptCmd {
    Next,
    Prev,
    Exit,
    /// 跳到指定页（键盘兜底模式下无 COM 可用，忽略）。
    Goto(i32),
}

/// 前端事件 → COM 线程的通道发送端（常驻进程级单例）。
static PPT_TX: OnceLock<Mutex<Sender<PptCmd>>> = OnceLock::new();

/// 供前端 / 调试按需查询一次（仅前台探测，保持轻量）。
#[tauri::command]
pub fn ppt_probe() -> PptState {
    probe_foreground()
}

/// 起一个常驻线程：轮询 M1 + COM 状态并 `emit("ppt-state")` →
/// 同时消费前端发来的翻页事件，通过 PowerShell COM 执行翻页。
pub fn start_watch(app: tauri::AppHandle) {
    let (tx, rx) = channel::<PptCmd>();
    let _ = PPT_TX.set(Mutex::new(tx));

    // 启动即把**缩略图导出脚本**写盘（不等到第一次点页码）。
    // 理由见 thumbs_script_path 的注释：它是探针的观测对象，且写盘只要几 KB。
    match thumbs_script_path() {
        Some(p) => log::info!("[PPT] 缩略图导出脚本：{}", p.display()),
        None => log::warn!("[PPT] 缩略图导出脚本写入失败（缩略图不可用，跳页不受影响）"),
    }

    // 前端发事件驱动翻页（事件已在 capabilities 放行，不必给每条命令单独配 ACL）。
    let tx_next = PPT_TX.get().unwrap().lock().unwrap().clone();
    let tx_prev = tx_next.clone();
    let tx_exit = tx_next.clone();
    let g1 = app.listen("ppt-next", move |_| {
        let _ = tx_next.send(PptCmd::Next);
    });
    let g2 = app.listen("ppt-prev", move |_| {
        let _ = tx_prev.send(PptCmd::Prev);
    });
    let g3 = app.listen("ppt-exit", move |_| {
        let _ = tx_exit.send(PptCmd::Exit);
    });
    // listen 返回的是 EventId（u32 Copy 类型），drop 不会自动取消监听；
    // 监听器随 AppHandle 进程存活，无需保留返回值，仅显式忽略以消除告警。
    let _ = g1;
    let _ = g2;
    let _ = g3;

    // 翻页窗「加载后索要当前页码」的通道：两个翻页窗是「进放映后才动态创建」的，
    // 后端在创建窗口的同一轮就 emit 了首帧 ppt-state（带真实页码），但那时 WebView
    // 还没加载完脚本、监听尚未注册 → 这帧被丢掉；之后页码不变就不再发新帧，
    // 窗口会永久停在 HTML 写死的 "?/?"。这里缓存最近一次状态，翻页窗一加载完
    // 就 emit ppt-request-state，后端把最近状态回放过去，根治该竞态。
    let last_state = Arc::new(Mutex::new(None::<PptState>));
    let ls_reply = last_state.clone();
    let app_reply = app.clone();
    let _g4 = app.listen("ppt-request-state", move |_| {
        if let Some(s) = ls_reply.lock().unwrap().clone() {
            let _ = app_reply.emit("ppt-state", s);
        }
    });
    let _ = _g4;

    // 🔴 等待小窗的**主动查询**兜底（2026-10-17，修 A2 真根因）。
    //
    // 与上面 ppt-request-state 是**同一个竞态的另一个受害者**：
    // `ppt-wait-done` 在翻页小窗就位后 emit，而 pptWait 窗口是每次进放映**新建**的，
    // 它的 JS 要几十~几百毫秒才加载完、才注册上监听。第一次放映时 worker 冷启动 ~1s
    // 给了它充足时间；**第二次** worker 已热、事件几十毫秒内就到 ⇒ 被丢掉
    // ⇒ 前端等不到关闭信号 ⇒ 6 秒超时。而 COM 与翻页小窗不受影响，
    // 于是出现"提示连接超时、但翻页器页数完全正常"这个矛盾现象
    // （10-09~10-17 我因此归错过三次根因）。
    //
    // 修法同 ppt-request-state：**前端加载完主动问一次**，后端按当前放映态补发。
    let wait_reply = last_state.clone();
    let app_wait = app.clone();
    let _g5 = app.listen("ppt-request-wait-state", move |_| {
        // 只在「确实已在放映」时补发：不在放映说明这条查询来晚了
        // （用户已退出放映），那让前端继续走它自己的超时/取消路径即可。
        let in_show = wait_reply
            .lock()
            .unwrap()
            .as_ref()
            .map(|s| s.active)
            .unwrap_or(false);
        // 🔴 查询到达就记一行（**无论是否补发**）—— 2026-10-18 加。
        //    为什么需要：前端改成 500ms 轮询兜底后，"轮询到底有没有在发"
        //    必须可观测，否则改完仍超时时无法区分
        //    「轮询没跑」与「跑了但 in_show 判错」。这是探针的判据来源。
        //    用 WARN 级：它是诊断信息，不该混在 INFO 的常规流程里。
        log::warn!(
            "[PPT] 等待小窗查询到达（轮询兜底）：in_show={} ⇒ {}",
            in_show,
            if in_show { "补发 ppt-wait-done" } else { "不补发（当前不在放映）" }
        );
        if in_show {
            log::info!("[PPT] 等待小窗主动查询 ⇒ 补发 ppt-wait-done（首帧竞态兜底）");
            let _ = app_wait.emit("ppt-wait-done", serde_json::json!({}));
        }
    });
    let _ = _g5;

    std::thread::spawn(move || {
        let mut last: Option<PptState> = None;
        let mut last_fg = String::new();
        // 上一场放映的窗口标题（带文件名），用于「换文件」检测。
        // 空串 = 还没进过放映，此时不触发换文件逻辑。
        let mut last_show_title = String::new();
        let mut com_was_active = false;
        log::info!(
            "[PPT] 放映联动已启动（PowerShell COM 自动化，参考 Inkeys PptCOM；轮询 400ms + 事件驱动翻页）"
        );

        // 🔴 worker 预热延迟到启动流程完成之后。
        //
        // ⚠️ **这个延迟不是根因修复**（2026-10-15 实测：延迟后仍报同样的 231），
        //    但它本身无害且有一点点好处（避开 setup 未返回时的初始化竞争），
        //    所以保留。真正的结论见下面 `spawn_worker` 上方的分析。
        std::thread::sleep(std::time::Duration::from_millis(2000));
        log::info!(
            "[PPT] 启动流程已完成，开始预热 COM worker（进程句柄数={}）",
            current_handle_count()
        );
        let mut worker = spawn_worker();
        /// 连续拉起失败次数（驱动指数退避）；达到上限即放弃，不再空转。
        const MAX_WORKER_SPAWN_FAILURES: u32 = 6;
        let mut spawn_failures: u32 = 0;
        // 已放弃重试：放弃后就不再拉起，避免无意义的循环与日志噪声。
        let mut worker_gave_up = false;
        // 下次可重试的时刻（退避用）。
        let mut next_worker_retry = std::time::Instant::now();
        // 🔴 **worker 陈化计数**（2026-10-18）。
        // 病根见下方「陈化检测」处的长注释：PowerShell 进程里缓存的 COM 代理
        // 会攥着上一个文件的 Presentation，`$app.Version` 探活验不到它。
        let mut stale_polls: u32 = 0;
        // ── COM 页面读取失败：自动超时重试（12-19）──
        // 解决「切换新 PPT 后 10 秒内开始放映，软件能启动但连接不到 COM」：
        // 进放映后若一直读不到页面（worker 连不上 / 总页为 0 / 请求超时），
        // 在超时窗口内每 2.5 秒重拉一次 worker 并立即重试读取，直到成功或超时。
        const COM_READ_RETRY_TIMEOUT: Duration = Duration::from_secs(15);
        const COM_READ_RETRY_RESTART_EVERY: Duration = Duration::from_millis(2500);
        let mut com_retry_since: Option<std::time::Instant> = None;
        let mut com_retry_last_restart = std::time::Instant::now();
        let mut com_retry_restarts: u32 = 0;
        let mut com_retry_gave_up = false;
        if worker.is_some() {
            log::info!("[PPT] 常驻 PowerShell COM worker 已启动");
        } else {
            log::warn!("[PPT] PowerShell COM worker 启动失败，稍后自动重试");
        }

        // 跨迭代缓存的当前页 / 总页，供末页拦截判断（最多落后一轮轮询，≤400ms，可接受）。
        let mut cur = 0i32;
        let mut tot = 0i32;
        // 🔴 动画进度缓存（2026-10-18）：`GetClickIndex` / `GetClickCount`。
        //    末页判定必须是「页码在末页 **且** 动画播完」，少了这两个值
        //    就会把"还有动画没播"当成"播完了" ⇒ 跳过动画 + 直接退出放映。
        let mut last_click = 0i32;
        let mut last_click_n = 0i32;

        // 「退出放映」的迟滞：前台窗口一旦被我们自己的工具栏 / 批注层抢走，M1 会瞬时
        // 判定「不在放映」（其实 PPT 只是失去前台焦点，放映还在）。COM 正常时
        // com_active 能兜住；但 COM 预热前的短暂空窗仍可能瞬时翻转，于是再加一道
        // 「连续 EXIT_DEBOUNCE 轮都判定不在放映才真正退出」的确认。
        // 之前表现为：教室里点一下「批注」，置底策略就被还原、翻页窗闪退。
        const EXIT_DEBOUNCE: u32 = 3;
        let mut inactive_polls = 0u32;
        // 进入侧的迟滞计数（2026-10-25 修 B3「工具栏时隐时现」）：
        // 原来只有退出有迟滞、进入是立即生效 ⇒ 单轮误判就让 active 翻 true 再翻 false，
        // 工具栏于是"藏起来又冒出来"。进出改成对称迟滞。
        let mut enter_polls = 0u32;

        // 键盘兜底线状态（COM 不可用时启用，例如 WPS 绿色版）：
        //   fb_was_active —— 上一轮是否处于兜底模式（翻页事件处理读它，最多落后一轮）
        //   fb_cur        —— 自维护的当前页（读不到总页，只能靠自己的翻页命令计数）
        let mut fb_was_active = false;
        let mut fb_cur = 1i32;

        // 🔴 worker 的预热已挪到**线程开头的 2s 延迟之后**（见上方注释）：
        //   在 `setup` 未返回时 `Command::spawn` 会撞上"管道实例分配不出去"
        //   （os error 231），且该现象在开发机每次启动必现。

        /// 确保 worker 可用。
        //
        // 🔴 **失败必须指数退避 + 有上限，不能固定 3 秒无限重试**（2026-10-11 实测）：
        //    spawn 持续失败时（本机报 `os error 231` = 匿名管道句柄耗尽），
        //    每 3 秒新建一对管道却从不释放，累积到系统上限后**连正常操作都起不来**，
        //    而日志只是一句"启动失败"，完全看不出是这个原因 —— 本轮为此查了三轮。
        //    现在：3s → 6s → 12s → 24s → 48s（封顶），连续 N 次后彻底放弃，
        //    并明确记一条"已放弃、翻页将走键盘兜底"。
        macro_rules! ensure_worker {
            ($worker:ident, $next_retry:ident) => {
                if $worker.is_none()
                    && !worker_gave_up
                    && std::time::Instant::now() >= $next_retry
                {
                    $worker = spawn_worker();
                    if $worker.is_some() {
                        spawn_failures = 0;
                        worker_gave_up = false;
                    } else {
                        spawn_failures += 1;
                        let secs = 3u64 << spawn_failures.saturating_sub(1).min(4);
                        $next_retry = std::time::Instant::now() + Duration::from_secs(secs);
                        if spawn_failures >= MAX_WORKER_SPAWN_FAILURES {
                            worker_gave_up = true;
                            log::error!(
                                "[PPT] COM worker 连续 {} 次拉起失败，已放弃重试；\
                                 翻页将走键盘兜底（注入方向键），页码读不出",
                                spawn_failures
                            );
                        } else {
                            log::warn!(
                                "[PPT] COM worker 拉起失败（第 {spawn_failures} 次），\
                                 {} 秒后再试",
                                secs
                            );
                        }
                    }
                }
            };
        }

        loop {
            // 优先处理翻页事件（一旦到达立即执行，翻页零延迟）。
            let mut cmd_done = false;
            match rx.recv_timeout(Duration::from_millis(400)) {
                Ok(PptCmd::Next) => {
                    if !com_was_active && fb_was_active {
                        // 键盘兜底：投递 →，并把自维护计数器 +1。
                        // 总页未知 ⇒ 不做末页拦截；翻到最后再点一次由放映程序自己结束
                        // 放映 —— 这恰好就是期望的「最后一页再点 = 退出」。
                        match find_slideshow_window() {
                            Some(h) => {
                                post_page_key(h, true);
                                fb_cur += 1;
                                log::info!("[PPT] 兜底翻页：下一张（计数 → {}）", fb_cur);
                            }
                            None => log::warn!("[PPT] 兜底翻页失败：找不到放映窗口"),
                        }
                    } else if tot > 0 && cur >= tot && last_click >= last_click_n && last_click_n > 0 {
                        // 🔴🔴 **末页判定必须带上动画进度**（2026-10-18 紧急修复）。
                        //
                        // 病根（A萌菌实机报「最后一页的 PPT 动画会被跳过，导致点击
                        // 翻页直接退出 PPT 放映」）：
                        //   `Slide.SlideIndex` 只报**页码**，不报**动画进度**。
                        //   停在最后一页、该页还有动画步骤没播时，cur 已经 == tot，
                        //   旧代码据此判定"已到末页" ⇒ 直接 exit ⇒
                        //   **该页剩余动画被跳过、放映当场结束**。
                        //
                        // 现在的判据是「页码在末页 **且** 本页动画已全部播完」
                        // （click >= clickN，由 worker 的 GetClickIndex/GetClickCount 给出）。
                        // 动画没播完时不退出，交给下面的透传分支去 GotoClick。
                        //
                        // 为什么不透传 next 让 PowerPoint 自己决定：`SlideShowView.Next()`
                        // 的官方语义是 "Displays the slide immediately following"——
                        // **它跳过动画直接换页**（查过 MSDN）。所以必须自己判断动画进度，
                        // 不能依赖透传。
                        //
                        // 副作用：不再有"干净利落的退出"，PowerPoint 会先进入自带的
                        // 「放映结束黑屏页」。旧代码正是为避开这个黑屏才主动 exit 的
                        // —— 但那是以"跳过动画"为代价换的，而动画是内容的组成部分，
                        // 比一个黑屏页重要得多。真按 Esc 退出仍是干净的。
                        log::info!(
                            "[PPT] 已是最后一页且动画播完（{cur}/{tot}，点击 {last_click}/{last_click_n}），结束放映"
                        );
                        ensure_worker!(worker, next_worker_retry);
                        match worker.as_mut().and_then(|w| w.request("exit")) {
                            Some((_in_show, c, t, ci, cn)) => {
                                cur = c;
                                tot = t;
                                // 翻页后动画进度立刻刷新：GotoClick 走的就是这个值，
                                // 不刷新会出现"点了 next 但 click 没变"的判定错位。
                                last_click = ci;
                                last_click_n = cn;
                            }
                            None => worker = None,
                        }
                    } else {
                        ensure_worker!(worker, next_worker_retry);
                        // 翻页与读页合一往返：动作做完 worker 直接回新页码，无需等下一轮询。
                        match worker.as_mut().and_then(|w| w.request("next")) {
                            Some((_in_show, c, t, ci, cn)) => {
                                cur = c;
                                tot = t;
                                // 翻页后动画进度立刻刷新：GotoClick 走的就是这个值，
                                // 不刷新会出现"点了 next 但 click 没变"的判定错位。
                                last_click = ci;
                                last_click_n = cn;
                            }
                            None => worker = None,
                        }
                    }
                    cmd_done = true;
                }
                Ok(PptCmd::Prev) => {
                    if !com_was_active && fb_was_active {
                        // 键盘兜底：投递 ←，计数器 -1（不低于 1）
                        match find_slideshow_window() {
                            Some(h) => {
                                post_page_key(h, false);
                                if fb_cur > 1 {
                                    fb_cur -= 1;
                                }
                                log::info!("[PPT] 兜底翻页：上一张（计数 → {}）", fb_cur);
                            }
                            None => log::warn!("[PPT] 兜底翻页失败：找不到放映窗口"),
                        }
                    } else if tot > 0 && cur <= 1 {
                        // 首页拦截：已在第一页忽略「上一页」，不报错也不乱跳。
                        log::info!("[PPT] 已是第一页，忽略「上一页」");
                    } else {
                        ensure_worker!(worker, next_worker_retry);
                        match worker.as_mut().and_then(|w| w.request("prev")) {
                            Some((_in_show, c, t, ci, cn)) => {
                                cur = c;
                                tot = t;
                                // 翻页后动画进度立刻刷新：GotoClick 走的就是这个值，
                                // 不刷新会出现"点了 next 但 click 没变"的判定错位。
                                last_click = ci;
                                last_click_n = cn;
                            }
                            None => worker = None,
                        }
                    }
                    cmd_done = true;
                }
                Ok(PptCmd::Exit) => {
                    if !com_was_active && fb_was_active {
                        // 键盘兜底：投递 Esc 结束放映（放映态下 Esc 就是退出放映）
                        match find_slideshow_window() {
                            Some(h) => {
                                post_escape(h);
                                log::info!("[PPT] 兜底退出放映（Esc 注入）");
                            }
                            None => log::warn!("[PPT] 兜底退出失败：找不到放映窗口"),
                        }
                    } else {
                        ensure_worker!(worker, next_worker_retry);
                        match worker.as_mut().and_then(|w| w.request("exit")) {
                            Some((_in_show, c, t, ci, cn)) => {
                                cur = c;
                                tot = t;
                                // 翻页后动画进度立刻刷新：GotoClick 走的就是这个值，
                                // 不刷新会出现"点了 next 但 click 没变"的判定错位。
                                last_click = ci;
                                last_click_n = cn;
                            }
                            None => worker = None,
                        }
                    }
                    cmd_done = true;
                }
                Ok(PptCmd::Goto(p)) => {
                    // 跳页：COM 正常时一条往返搞定（动作 + 回新页码）。
                    // 键盘兜底模式**不**用连按 PageDown 模拟 —— 切页动画会吞按键，
                    // 几十页要按几十次且大概率漏。这里只记一条日志，由前端提示
                    // "当前只能用上一页 / 下一页"，不假装跳了。
                    if !com_was_active && fb_was_active {
                        log::warn!("[PPT] 跳页请求（第 {p} 页）在键盘兜底模式下不可用，只能顺序翻页");
                    } else {
                        ensure_worker!(worker, next_worker_retry);
                        match worker.as_mut().and_then(|w| w.request(&format!("goto {p}"))) {
                            Some((_in_show, c, t, ci, cn)) => {
                                cur = c;
                                tot = t;
                                // 翻页后动画进度立刻刷新：GotoClick 走的就是这个值，
                                // 不刷新会出现"点了 next 但 click 没变"的判定错位。
                                last_click = ci;
                                last_click_n = cn;
                            }
                            None => worker = None,
                        }
                    }
                    cmd_done = true;
                }
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
            }

            // M1：前台窗口探测
            let m1 = probe_foreground();
            let m1_is_self = m1.process.eq_ignore_ascii_case("amengboard.exe");

            // 前台换窗口时记一行，专门用于实机校准「放映窗口长什么样」。
            let fg_key = format!("{}\u{1}{}", m1.process, m1.class_name);
            if fg_key != last_fg {
                last_fg = fg_key;
                let is_self = m1.process.eq_ignore_ascii_case("amengboard.exe");
                if m1.fullscreen && !is_self {
                    log::info!(
                        "[PPT] 前台全屏窗口：进程={} 类名={} 标题={:?} → {}",
                        if m1.process.is_empty() { "?" } else { &m1.process },
                        if m1.class_name.is_empty() { "?" } else { &m1.class_name },
                        m1.title,
                        if m1.active {
                            format!("判定为 {} 放映", m1.software)
                        } else {
                            "非放映".to_string()
                        }
                    );
                    // 🔴 **放映标题变了 = 换了文件**（2026-10-18 修「换 PPT 后缩略图还是旧的」）。
                    // 上面那条「放映结束即重置」覆盖不到这个场景：用户可以
                    // 放着 A 文件直接切到 B 文件放映（PowerPoint 不退出），
                    // 中间没有 active 翻 false 的时刻 ⇒ 走不到重置分支。
                    // 而 `m1.title` 里就带着文件名（`…幻灯片放映 - 刻纸欣赏.pptx`），
                    // 是现成、可靠的换文件信号。
                    let title_key = m1.title.clone();
                    if m1.active && title_key != last_show_title && !last_show_title.is_empty() {
                        log::info!(
                            "[PPT] 放映文件变化：{:?} → {:?}，重置缩略图缓存",
                            last_show_title,
                            title_key
                        );
                        reset_thumbs_state();
                    }
                    if m1.active {
                        last_show_title = title_key;
                    }
                }
            }

            // COM：读页码 / 判定放映（仅在可能处于放映态时询问 worker，worker 常驻后单次查询毫秒级）。
            // 注意：兜底模式下也继续问 COM（多一次毫秒级往返）—— 一旦 COM 恢复可用
            // （例如用户换了装了正版 WPS / 打开了 PowerPoint），能自动切回精确模式。
            let (com_active, current, total) =
                if m1.active || cmd_done || com_was_active || fb_was_active {
                ensure_worker!(worker, next_worker_retry);
                match worker.as_mut().and_then(|w| w.request("state")) {
                    Some((in_show, c, t, ci, cn)) => {
                        // 缓存给末页 / 首页拦截用（下一次翻页事件即据此判断）
                        cur = c;
                        tot = t;
                        // 动画进度一起缓存：末页判定要用（见下方 last_click 的用途）
                        last_click = ci;
                        last_click_n = cn;
                        // com_active 只认「拿到了放映窗口」，不再依赖 total>0：
                        // 之前总页读不出时 t=0 → com_active 恒 false → 只剩 M1 前台撑着，
                        // 一落笔（前台变 ink）就被判「退出放映」，置底与翻页窗一起被抖掉。
                        (in_show, c, t)
                    }
                    None => {
                        worker = None;
                        (false, 0, 0)
                    }
                }
            } else {
                (false, 0, 0)
            };
            com_was_active = com_active;

            // ─────────── COM 页面读取失败：自动超时重试（12-19）───────────
            //
            // 场景（A萌菌实机）：切换新 PPT 后 10 秒内开始放映，软件能启动、
            // M1 也判定在放映，但 worker 里的 COM 还连着旧实例 / 尚未进 ROT：
            //   · state 一直回 `0|0|0`（日志 worker=不可用）——旧代码不会重拉；
            //   · 或 COM 调用卡住，阻塞 `read_line` 永远等不到回复。
            //
            // 现在：放映态下读取页面失败（COM 未拿到放映窗口 / 总页读不出 / 请求超时）
            // 立即进入 10~15 秒自动重试窗口，每 2.5s 杀掉旧 worker 重拉一次，
            // 重试成功即结束并打恢复日志；超过 15s 才停止强拉，回落键盘兜底。
            // 单次请求卡死由 PptWorker::request 的 3s 超时兜住并杀掉旧进程。
            let expecting_show = (m1.active && !m1_is_self) || fb_was_active;
            let page_read_ok = com_active && total > 0;
            if !expecting_show {
                if com_retry_since.is_some() {
                    com_retry_since = None;
                    com_retry_restarts = 0;
                    com_retry_gave_up = false;
                }
            } else if page_read_ok {
                if let Some(since) = com_retry_since.take() {
                    log::info!(
                        "[PPT] COM 页面读取恢复：自动重试 {} 次成功，耗时 {}ms",
                        com_retry_restarts,
                        since.elapsed().as_millis()
                    );
                }
                com_retry_restarts = 0;
                com_retry_gave_up = false;
            } else {
                let now = std::time::Instant::now();
                if com_retry_since.is_none() {
                    com_retry_since = Some(now);
                    com_retry_last_restart = now;
                    com_retry_restarts = 0;
                    com_retry_gave_up = false;
                    log::warn!(
                        "[PPT] 读取页面失败（在放映但 COM 未就绪，worker进程={}，页={}/{}），\
                         开始自动超时重试（最长 {} 秒）",
                        if worker.is_some() { "存在" } else { "无" },
                        current,
                        total,
                        COM_READ_RETRY_TIMEOUT.as_secs()
                    );
                }
                let elapsed = now.duration_since(com_retry_since.unwrap());
                if elapsed >= COM_READ_RETRY_TIMEOUT {
                    if !com_retry_gave_up {
                        com_retry_gave_up = true;
                        log::error!(
                            "[PPT] COM 页面读取自动重试超时（{}ms，重拉 {} 次），\
                             停止强拉，等待恢复或转入键盘兜底",
                            elapsed.as_millis(),
                            com_retry_restarts
                        );
                    }
                } else if com_retry_last_restart.elapsed() >= COM_READ_RETRY_RESTART_EVERY {
                    kill_worker(&mut worker);
                    spawn_failures = 0;
                    worker_gave_up = false;
                    next_worker_retry = now;
                    com_retry_last_restart = now;
                    com_retry_restarts += 1;
                    log::warn!(
                        "[PPT] COM 读取页面自动重试（第 {} 次）：重拉 worker",
                        com_retry_restarts
                    );
                }
            }

            // ─────────── worker 陈化自愈（2026-10-18，A萌菌「重启程序就好」定论）───────────
            //
            // **病根**（10-17 真机日志取证，`amengboard.log`）：
            //   11:31:25  页=1/13  worker=可用  ← 新 worker，一切正常
            //   11:31:34  页=0/0   worker=可用  ← ★ 拿到放映窗口但 total=0
            //   11:31:36  页=0/0   worker=不可用 ← 随后连放映窗口都找不到
            //
            // 关键在中间那行：`worker=可用` 说明 worker 返回了 `in_show=1`
            // （**放映窗口找到了**），但 `total=0` —— 即 `Get-Show` 成功、
            // `$w.Presentation.Slides.Count` 读不出来。这是 **PowerShell 进程里
            // 缓存的 COM 代理（RCW）还攥着上一个文件的 Presentation**。
            //
            // 脚本里那道 `$app.Version` 探活**救不了这个场景**：它只验证
            // Application 对象还活着（换文件不换进程，Version 一直读得到），
            // 验证不了 Application 内部指向旧文件的 Presentation 引用
            // ⇒ 探活通过 ⇒ 不重解析 ⇒ 一直读旧引用 ⇒ 页数恒 0。
            //
            // 而「在学校重启 amengboard 就能解决」证明：只要进程是新的，
            // RCW 缓存就是干净的。⇒ **不必拆独立进程，同一效果**：
            // 陈化了就把 PowerShell worker 杀掉重拉，下一轮 `ensure_worker!`
            // 会拉起一个全新的（干净 RCW 缓存）。
            //
            // 检测条件刻意挑「in_show=1 但 total<=0」：
            //   · `worker=不可用`（in_show=0）说明是 COM 整体连不上，
            //     那是另一条已有路径（退避重试 / 键盘兜底），不该走这里；
            //   · 只有「窗口找到了却读不出页数」才是陈化的指纹。
            if com_active && total <= 0 && m1.active && !m1_is_self {
                stale_polls += 1;
            } else {
                stale_polls = 0;
            }
            if stale_polls >= 10 {
                // 10 轮 × 400ms ≈ 4 秒，足够覆盖换文件后 PPT 重建放映窗口的抖动，
                // 又不至于让用户等太久才自愈。
                log::warn!(
                    "[PPT] COM worker 陈化（有放映窗口但读不出页数，已持续 {} 轮），\
                     杀掉重拉以清掉缓存的旧 COM 代理",
                    stale_polls
                );
                kill_worker(&mut worker);
                // 重置退避与熔断：这是**主动**重启，不是失败重试，
                // 不能被 6 次上限和 48s 退避挡住（否则重启要等几分钟）。
                spawn_failures = 0;
                worker_gave_up = false;
                next_worker_retry = std::time::Instant::now();
                stale_polls = 0;
                // 本轮状态作废：新 worker 下一轮才给出真页码，
                // 这里先把 cur/tot 清掉，避免旧值继续参与末页/首页拦截判断。
                cur = 0;
                tot = 0;
            }

            // 兜底线：COM 拿不到放映窗口时，扫一遍顶层窗口找演示放映窗口。
            // 找到就进「键盘兜底模式」——翻页改投按键、页码靠自己数（总页未知）。
            let fb_hwnd = if com_active { None } else { find_slideshow_window() };
            let fb_now = fb_hwnd.is_some();
            if fb_now && !fb_was_active {
                // 刚进兜底：新开一场放映都从第一张起，计数器归 1
                fb_cur = 1;
                if let Some(h) = fb_hwnd {
                    let p = unsafe { process_name_of(h) };
                    let c = unsafe { class_name_of(h) };
                    log::info!(
                        "[PPT] 进入键盘兜底模式：窗口 进程={p} 类名={c}（未取得 COM，改用按键注入翻页；页码为自维护计数，总页未知）"
                    );
                }
            } else if !fb_now && fb_was_active {
                log::info!("[PPT] 退出键盘兜底模式");
            }
            fb_was_active = fb_now;

            // 合并三条探测线：任一判定在放映即 active；软件名优先用 M1 的（WPS 进程名最稳），
            // COM 仅在 M1 为空时兜底（例如 WPS 放映窗口类名尚未校准）。
            // 退出侧加迟滞：只有「本轮之前处于放映」且连续多轮都判定不在放映，才真正
            // 翻成 false —— 避免点我们自己的工具栏（前台瞬变）就把置底策略/翻页窗抖掉。
            // 🔴 **必须排除「我们自己」**（2026-10-11 真机实测踩到）：
            //    M1 的 active 判据是 `!software.is_empty()`，而 `detect()` 会把
            //    **任何铺满全屏的窗口**都算成演示软件 —— 包括我们自己那层
            //    全屏透明的批注层（类名 `Tauri Window`、进程 amengboard.exe）。
            //    于是 AmengBoard 一启动就自认"正在放映"，日志实测：
            //      进入放映态：WPS（进程 amengboard.exe / 类名 Tauri Window / 总页 0）
            //    之前 `is_self` 只用于抑制那行日志、**没有参与 active 判定**，
            //    属于"看到了却没用"的典型。
            //    判据放在合并处（而不是改 detect()）：COM 与兜底两条线仍可能
            //    从真正的演示软件那里给出 true，不该被这条误伤。
            let raw_active = (m1.active && !m1_is_self) || com_active || fb_now;
            // 上一轮是否在放映（用于「放映结束 ⇒ 重拉 worker」的边沿检测）。
            // 必须在状态块**之前**取：块内会把 `last` 更新成本轮状态。
            let prev_active = last.as_ref().map(|p| p.active).unwrap_or(false);
            // 🔴🔴 **进入侧也要迟滞**（2026-10-25 修 B3「工具栏隐藏时隐时现」）。
            //
            //   原来只有**退出**有 `EXIT_DEBOUNCE`（连续 3 轮不在放映才翻 false），
            //   **进入是立即生效**。于是任何一次单轮误判（COM 读失败一拍、
            //   M1 抓到我们的工具栏…）都会让 active 短暂翻 true：
            //     第 1 轮  active=true  → 前端把工具栏藏起来、dock 挪到左上角
            //     第 2-3 轮 探测又变 false（还没攒够 EXIT_DEBOUNCE）→ active 翻 false
            //     ⇒ 工具栏又冒出来、dock 挪回右下角
            //   用户看到的正是「工具栏时隐时现」，而且是**每次进出放映都来一遍**。
            //
            //   迟滞改成**进出对称**：进入也要连续 ENTER_DEBOUNCE 轮都判定在放映。
            //   取 2 而不是 3：进入侧要快（否则翻页器/工具栏响应变迟钝），
            //   而 2 轮 × 500ms = 1s 已足够吸收单轮抖动。
            const ENTER_DEBOUNCE: u32 = 2;
            let active = if raw_active {
                inactive_polls = 0;
                if !prev_active {
                    // 刚判定"在放映"：先累计，等攒够 ENTER_DEBOUNCE 轮再认。
                    enter_polls += 1;
                    enter_polls >= ENTER_DEBOUNCE
                } else {
                    true
                }
            } else {
                inactive_polls += 1;
                enter_polls = 0;
                let was_active = last.as_ref().map(|p| p.active).unwrap_or(false);
                was_active && inactive_polls < EXIT_DEBOUNCE
            };
            let software = if !m1.software.is_empty() {
                m1.software.clone()
            } else if com_active {
                "PowerPoint".to_string()
            } else if fb_now {
                // 兜底线实际只在「演示程序在跑但拿不到 COM」时走到，多数是 WPS 绿色版
                "WPS".to_string()
            } else {
                String::new()
            };
            // 展示用的页码：COM 准确优先；否则用兜底计数器（总页 0 → 前端显示 `n/?`）
            let (disp_cur, disp_tot) = if com_active {
                (current, total)
            } else if fb_now {
                (fb_cur, 0)
            } else {
                (0, 0)
            };
            // 下面 PptState 的构造会把 `software` / `m1.process` move 走，
            // 而日志还要读它们 ⇒ **克隆一份给日志留用**（每轮一次 String 克隆，
            // 500ms 一轮、两个短字符串，开销可忽略；借用方案过不了 move 检查）。
            let sw_log = software.clone();
            let proc_log = m1.process.clone();
            // 🔴 **页数来源透明化**（2026-10-15）：这三行是本项目 PPT 排查最贵的教训
            //   换来的。之前"翻页器能用"被当成了"COM 连上了"的证据，而键盘兜底在
            //   COM 完全失败时也会让翻页器出现、翻页也能用 —— 于是三次把症状当根因。
            //   现在 `total` 是 0 还是真页数、判据是哪条线，全部可观测。
            let total_source = if com_active && total > 0 {
                "com"
            } else if fb_now {
                "fallback"
            } else {
                "none"
            };
            // 放映态由哪条线判定：`m1` 是最弱的一路（只看前台是不是演示软件），
            // 它成立而 COM 不成立 = 典型的"COM 连不上但翻页器照常出现"。
            let active_source = match (
                m1.active && !m1_is_self,
                com_active,
                fb_now,
            ) {
                (true, true, _) | (true, _, true) => "mixed",
                (true, false, false) => "m1",
                (false, true, _) => "com",
                (false, false, true) => "fallback",
                (false, false, false) => "none",
            };
            let state = PptState {
                active,
                software,
                class_name: m1.class_name,
                process: m1.process,
                title: m1.title,
                fullscreen: m1.fullscreen,
                current: disp_cur,
                total: disp_tot,
                total_source: total_source.to_string(),
                active_source: active_source.to_string(),
                com_worker_ok: com_active,
            };

            // 🔴 **每次状态**翻转、或**页数来源变化**时，都把三个来源字段打进日志。
            //   这是让"第二次放映为什么连不上"变得可测量的唯一办法 ——
            //   日志里能直接看到 `active_source=m1 com_worker_ok=false`，
            //   一眼区分"worker 没起来"与"worker 活着但拿不到放映窗口"。
            let src_sig = (active, total_source, active_source, com_active, total);
            if last.as_ref().map(|p| (p.active, p.total, p.total_source.clone())) != Some((
                active,
                total,
                total_source.to_string(),
            )) || last.as_ref().map(|p| p.com_worker_ok) != Some(com_active)
            {
                log::info!(
                    "[PPT] 状态：放映={} 页={}/{} 来源={} 判定={} worker={} 软件={} 进程={}",
                    active,
                    disp_cur,
                    disp_tot,
                    total_source,
                    active_source,
                    if com_active { "可用" } else { "不可用" },
                    if sw_log.is_empty() { "-" } else { &sw_log },
                    if proc_log.is_empty() { "-" } else { &proc_log },
                );
                let _ = src_sig;
            }

            // 🔴 进入放映的那一轮**先弹等待小窗**（2026-10-11）：
            // 从"检测到放映"到"翻页小窗就位"之间还有一段 PowerShell worker 冷启动
            //（~1s，10-09 实测），这段里用户什么都看不到 —— 现象是「按了翻页没反应、
            // 页码一直 1/?」。小窗把这段空白明说出来。
            //
            // 放在 emit ppt-state **之前**：先告诉用户"在连"，再去做那一秒的活。
            // 关闭时机见下面的 emit ppt-wait-done（翻页小窗就绪后立刻关）。
            if last.as_ref() != Some(&state) {
                let was_active = last.as_ref().map(|p| p.active).unwrap_or(false);
                // 🔴 进入放映的那一轮**先弹等待小窗**（2026-10-11）：
                // 从"检测到放映"到"翻页小窗就位"之间还有一段 PowerShell worker
                // 冷启动（~1s，10-09 实测），这段里用户什么都看不到 —— 现象是
                // 「按了翻页没反应、页码一直 1/?」。小窗把这段空白明说出来。
                if state.active && !was_active {
                    crate::show_ppt_wait(app.clone());
                }
                if state.active && !was_active {
                    log::info!(
                        "[PPT] 进入放映态：{}（进程 {} / 类名 {} / 总页 {}）",
                        state.software,
                        state.process,
                        state.class_name,
                        state.total
                    );
                    // 🔴 11-25 决策：放映一律默认隐藏工具栏（连悬浮球一起藏），
                    // 只留翻页器侧边栏；要批注时点侧边栏「内部批注器」按钮唤出。
                    // 走和按钮同一个总闸（ppt_set_annotator），保证状态与显隐一致。
                    let _ = crate::set_annotator_for_show(&app, false);
                    // 进入放映：弹出左右翻页小窗（独立窗口，永远可点、不抢焦点）
                    if let Err(e) = crate::set_ppt_pager_blocking(&app, true) {
                        log::error!("[PPT] 翻页小窗创建失败：{e}");
                    }
                    // 翻页小窗已就位 ⇒ 让等待小窗退场（emit 而非直接关窗口：
                    // 前端那边还有超时/取消两条路径，交给它统一收尾更干净）
                    let _ = app.emit("ppt-wait-done", serde_json::json!({}));
                } else if !state.active && was_active {
                    log::info!("[PPT] 退出放映态");
                    // 🔴 退出放映恢复批注层与悬浮球（否则下次正常批注时 ink/dock 还是藏的）。
                    // 默认回到「内部批注器」，与进程启动默认值一致。
                    let _ = crate::set_annotator_for_show(&app, true);
                    // 退出放映：收起翻页小窗
                    if let Err(e) = crate::set_ppt_pager_blocking(&app, false) {
                        log::error!("[PPT] 翻页小窗收起失败：{e}");
                    }
                    // 兜底：万一上一轮进放映时等待小窗已经弹了、这轮没走上面的
                    // 分支（比如 COM 起不来、active 短暂翻 true 又 false），确保它
                    // 不会留在屏幕上继续转圈
                    let _ = app.emit("ppt-wait-done", serde_json::json!({}));
                } else if state.active
                    && was_active
                    && (state.current, state.total)
                        != (
                            last.as_ref().map(|p| p.current).unwrap_or(0),
                            last.as_ref().map(|p| p.total).unwrap_or(0),
                        )
                {
                    log::info!("[PPT] 页码 {}/{}", state.current, state.total);
                }
                let _ = app.emit("ppt-state", state.clone());
                // 缓存最近一次状态，供翻页窗加载后 ppt-request-state 回放（见上方说明）
                if let Ok(mut g) = last_state.lock() {
                    *g = Some(state.clone());
                }
                last = Some(state);
            }

            // ─────────── 放映结束 ⇒ 重拉 worker（跨文件失效的根治）───────────
            //
            // 陈化是在**放映期间/结束后**积累的，不是启动时。所以只靠
            // 「检测到陈化再重启」不够 —— 用户下次进放映时，worker 可能处于
            // 「还没陈化但已经不对」的中间态（日志 11:31:34 那一行就是）。
            //
            // 干脆在每场放映结束时主动重拉：下一场必然拿到**全新的 RCW 缓存**。
            // 代价是下一场多付一次 worker 冷启动（~1s）—— 而那段时间本来就有
            // 「等待小窗」在向用户说明，属于已经付过的成本。
            if prev_active && !active && worker.is_some() {
                log::info!(
                    "[PPT] 放映结束，重拉 COM worker（清掉可能陈化的 COM 代理，避免跨文件失效）"
                );
                kill_worker(&mut worker);
                spawn_failures = 0;
                worker_gave_up = false;
                next_worker_retry = std::time::Instant::now();
                stale_polls = 0;
                // 🔴 **同时清掉缩略图缓存状态**（2026-10-18 修「换 PPT 后缩略图还是旧的」）。
                // 不清的后果：`THUMBS_STATE` 仍持着上一个文件的 hash，
                //   · `ppt_thumbs_state()` 返回旧 hash ⇒ 前端认为"缩略图已就绪"
                //   · `ppt_thumb_data(i)` 直接去读**旧文件**的目录 ⇒ 张冠李戴
                // 磁盘上的 `pptthumbs/<hash>/` 保留（按文件 MD5 分目录，不会串），
                // 下次放同一文件还能秒开；这里只清"当前该读哪个目录"这个指针。
                reset_thumbs_state();
            }
        }
    });
}
