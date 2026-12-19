//! 离线语音识别（Vosk + WASAPI）。
//!
//! # 为什么是这套实现（两个刻意的取舍，改动前先读）
//!
//! **1. 不用 `vosk` crate，直接动态加载 `libvosk.dll`。**
//!
//! `vosk-sys` 在 Windows 上硬编码了 `#[link(name = "libvosk")]`，必须在**链接期**
//! 找到 `libvosk.lib`。那意味着：构建脚本要写死一个可能不存在的路径，换台机器就断，
//! 而且 `cargo build` 会把开发机的绝对路径记进构建脚本输出。
//! 改成 `LoadLibraryExW` + `GetProcAddress` 之后，链接期零依赖，运行期我们自己
//! 拿绝对路径去加载——既避开了链接期脆弱性，又比"依赖 PATH 搜索"可控得多
//! （教室机 PATH 里可能躺着别的版本）。
//!
//! **2. 不用 `cpal`，直接用 WASAPI。**
//! 本程序是 Windows 专用（`tauri.conf.json` 里只有 msi target），`cpal` 的主要价值
//! 是跨平台；为它多背一棵依赖树不划算。WASAPI 在已有的 `windows` crate 里就有。
//!
//! # 模型路径：本文件最容易踩的坑
//!
//! **Vosk / Kaldi 读不了含中文的路径。** 这不是猜测，是实测：
//! 同一份模型，放 `C:\...\vosk-model-small-cn-0.22` 能加载，放
//! `I:\Data-数据区\应用\自制\...\vosk-model-small-cn-0.22` 就报
//! `Folder '...' does not contain model files`（文件一个不缺）。
//! 试过无效的绕过：Windows 8.3 短路径（父目录中文仍在）、`\\?\` 前缀、相对路径
//! （Vosk 会拿 CWD 拼绝对路径，而 Tauri 的 CWD 不确定）。
//!
//! 所以：**凡是含非 ASCII 的模型目录，一律先拷到纯 ASCII 的固定位置再加载**，
//! 见 [`resolve_model`]。不做这一步，开发机（工程路径就是中文）根本跑不起来。

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use tauri::Emitter;

// ─────────────────────────────────────────────────────────────
// 常量
// ─────────────────────────────────────────────────────────────

/// Vosk 运行库所在子目录（相对 exe 目录，随安装包分发）。
const LIB_SUBDIR: &str = "vosk-win64-0.3.45";

/// 内嵌模型所在子目录（相对 exe 目录）。
const MODELS_SUBDIR: &str = "models";

/// Vosk 默认模型目录名。换模型时改这里，或让用户在 `speechVoskModelPath` 里指定。
const DEFAULT_MODEL: &str = "vosk-model-small-cn-0.22";

/// SenseVoice 模型目录名（含 `model.int8.onnx` + `tokens.txt`）。
///
/// **这是与安装模块之间的契约**：安装包把这两个文件放进这个目录，
/// 程序就认为 SenseVoice 可用。改名要同步改安装脚本。
const SENSEVOICE_SUBDIR: &str = "sense-voice";

/// 识别采样率。Vosk 对采样率敏感，且必须与喂进去的音频一致。
const SAMPLE_RATE: f32 = 16000.0;

/// SenseVoice 模型原生采样率（24kHz，阿里 SenseVoice 原生，非 16k）。
/// sherpa-onnx 的 SenseVoice 识别器要求 24kHz 输入，喂 16k 会被静默当成噪声。
/// 同时 SenseVoice 吃**归一化 [-1,1] 浮点**（与 Vosk 的 int16 尺度相反）、
/// 且是 OFFLINE 非流式整句识别——这两点贯穿整个识别内核，不能和 Vosk 混用同一套采音后处理。
const SENSEVOICE_RATE: u32 = 24000;

/// sherpa-onnx 运行库所在子目录（相对 exe 目录，随安装包分发）。
///
/// 与 Vosk 的 `vosk-win64-0.3.45` 同款思路：把 `sherpa-onnx-c-api.dll` +
/// `onnxruntime.dll` 摆在这个目录，运行期用 `LoadLibraryExW` 加载
///（`LOAD_WITH_ALTERED_SEARCH_PATH` 让它的兄弟 DLL 也优先同目录找）。
/// **这是与安装包之间的契约**：打包时把 sherpa-onnx 的 `lib/` 内容放进这个目录。
///
/// # ⚠️ 版本要求：必须 ≥ v1.13.8（实测踩过坑，别降级）
///
/// 本文件里的 C API 结构体是照**较新版本**的头文件转写的，包含
/// `SherpaOnnxOfflineModelConfig` 尾部的 `medasr / funasr_nano / fire_red_asr_ctc /
/// qwen3_asr / cohere_transcribe` 五个字段，以及 `whisper.enable_token_timestamps` 等。
///
/// 装 **v1.12.19**（我们最早下的那版）会因为这些字段不存在而**结构体尺寸对不上**：
/// `model_config` 偏大 → 其后 `lm_config` 字段偏移错位 → v1.12.19 把紧随的字节
/// 当成 `lm_config.model` 野指针去解引用 → **访问违例崩溃**（退出码 0xC0000005）。
/// 而且崩溃点在 C 函数内部、离真正原因很远，极难定位。
///
/// 排查工具：`python tools/ffi_layout_check.py <c-api.h 路径>`
/// 机械比对本文件的结构体与指定版本头文件，直接指出哪个字段对不上。
const SHERPA_LIB_SUBDIR: &str = "sherpa-onnx-win-x64";

// ─────────────────────────────────────────────────────────────
// Vosk C API 绑定（动态解析，无链接期依赖）
// ─────────────────────────────────────────────────────────────

/// 不透明的 C 侧句柄（对应 `vosk_api.h` 里的前向声明）。
#[repr(C)]
pub struct VoskModel {
    _private: [u8; 0],
}

/// 不透明的识别器句柄。
#[repr(C)]
pub struct VoskRecognizer {
    _private: [u8; 0],
}

/// 从 `libvosk.dll` 解析出来的函数表。
///
/// 函数指针与数据指针在 Windows x64 上同为 8 字节，所以统一走 `*const c_void` 中转。
struct Api {
    model_new: unsafe extern "C" fn(*const std::ffi::c_char) -> *mut VoskModel,
    model_free: unsafe extern "C" fn(*mut VoskModel),
    recognizer_new: unsafe extern "C" fn(*mut VoskModel, f32) -> *mut VoskRecognizer,
    recognizer_new_grm:
        unsafe extern "C" fn(*mut VoskModel, f32, *const std::ffi::c_char) -> *mut VoskRecognizer,
    recognizer_free: unsafe extern "C" fn(*mut VoskRecognizer),
    accept_waveform_f:
        unsafe extern "C" fn(*mut VoskRecognizer, *const f32, i32) -> i32,
    partial_result: unsafe extern "C" fn(*mut VoskRecognizer) -> *const std::ffi::c_char,
    final_result: unsafe extern "C" fn(*mut VoskRecognizer) -> *const std::ffi::c_char,
}

/// 解析一个导出符号；缺失时返回 `None`，由调用方汇总成一条人话错误。
unsafe fn sym(module: *mut core::ffi::c_void, name: &str) -> Option<*const core::ffi::c_void> {
    let cname = std::ffi::CString::new(name).ok()?;
    windows::Win32::System::LibraryLoader::GetProcAddress(
        windows::Win32::Foundation::HMODULE(module),
        windows::core::PCSTR(cname.as_ptr() as *const u8),
    )
    .map(|f| f as *const core::ffi::c_void)
}

impl Api {
    /// 加载 `libvosk.dll` 并解析全部所需符号。
    ///
    /// DLL 从 **exe 同级目录**加载（安装包就是这么摆的），用
    /// `LOAD_WITH_ALTERED_SEARCH_PATH` 让它的兄弟 DLL
    /// （`libgcc_s_seh-1.dll` / `libstdc++-6.dll` / `libwinpthread-1.dll`）
    /// 也优先从同一目录找——若靠默认搜索顺序，教室机上很容易命中别的版本。
    fn load() -> Result<Self, String> {
        use windows::Win32::System::LibraryLoader::{
            GetModuleHandleW, LoadLibraryExW, LOAD_WITH_ALTERED_SEARCH_PATH,
        };

        let exe_dir = std::env::current_exe()
            .map_err(|e| format!("取程序目录失败：{e}"))?
            .parent()
            .map(Path::to_path_buf)
            .ok_or_else(|| "程序目录不可用".to_string())?;
        let exe_dir = crate::real_path(&exe_dir);
        let dll = exe_dir.join(LIB_SUBDIR).join("libvosk.dll");

        let module = unsafe {
            // 先查已加载，避免重复 LoadLibrary 堆积引用计数
            match GetModuleHandleW(windows::core::w!("libvosk.dll")) {
                Ok(h) if !h.is_invalid() => h.0,
                _ => {
                    let wide = to_wide(&dll);
                    match LoadLibraryExW(
                        windows::core::PCWSTR(wide.as_ptr()),
                        None,
                        LOAD_WITH_ALTERED_SEARCH_PATH,
                    ) {
                        Ok(h) => h.0,
                        Err(e) => {
                            return Err(format!(
                                "加载语音组件失败：{}\n尝试的路径：{}",
                                e,
                                dll.display()
                            ))
                        }
                    }
                }
            }
        };

        let mut missing: Vec<&str> = Vec::new();
        // 逐个解析并立即转成具体函数指针类型；`transmute` 在这里是安全的：
        // GetProcAddress 返回的就是该符号的真实地址，类型由我们按 vosk_api.h 声明。
        macro_rules! take {
            ($name:literal, $ty:ty) => {
                match unsafe { sym(module, $name) } {
                    Some(p) => unsafe { std::mem::transmute::<*const core::ffi::c_void, $ty>(p) },
                    None => {
                        missing.push($name);
                        // 占位：下面的 missing 检查会拦下，不会真的被调用
                        unsafe {
                            std::mem::transmute::<*const core::ffi::c_void, $ty>(
                                std::ptr::null(),
                            )
                        }
                    }
                }
            };
        }

        let api = Api {
            model_new: take!("vosk_model_new", unsafe extern "C" fn(*const std::ffi::c_char) -> *mut VoskModel),
            model_free: take!("vosk_model_free", unsafe extern "C" fn(*mut VoskModel)),
            recognizer_new: take!(
                "vosk_recognizer_new",
                unsafe extern "C" fn(*mut VoskModel, f32) -> *mut VoskRecognizer
            ),
            recognizer_new_grm: take!(
                "vosk_recognizer_new_grm",
                unsafe extern "C" fn(*mut VoskModel, f32, *const std::ffi::c_char) -> *mut VoskRecognizer
            ),
            recognizer_free: take!(
                "vosk_recognizer_free",
                unsafe extern "C" fn(*mut VoskRecognizer)
            ),
            accept_waveform_f: take!(
                "vosk_recognizer_accept_waveform_f",
                unsafe extern "C" fn(*mut VoskRecognizer, *const f32, i32) -> i32
            ),
            partial_result: take!(
                "vosk_recognizer_partial_result",
                unsafe extern "C" fn(*mut VoskRecognizer) -> *const std::ffi::c_char
            ),
            final_result: take!(
                "vosk_recognizer_final_result",
                unsafe extern "C" fn(*mut VoskRecognizer) -> *const std::ffi::c_char
            ),
        };

        if !missing.is_empty() {
            return Err(format!(
                "语音组件缺少导出符号：{}（libvosk.dll 版本可能不对）",
                missing.join(", ")
            ));
        }
        log::info!("[语音] libvosk.dll 已加载：{}", dll.display());
        Ok(api)
    }
}

/// 全局加载一次的 API 表。
///
/// 用 `OnceLock` 缓存：加载失败的**原因**也要缓存，否则每次查询状态都会
/// 重新走一遍 LoadLibrary，既慢又会把日志刷满。
fn api() -> Result<&'static Api, String> {
    static API: OnceLock<Result<Api, String>> = OnceLock::new();
    let res = API.get_or_init(Api::load);
    match res {
        Ok(a) => {
            log::info!("[语音] libvosk.dll 已加载，全部符号解析成功");
            Ok(a)
        }
        Err(e) => {
            log::error!("[语音] libvosk.dll 加载失败：{e}");
            Err(e.clone())
        }
    }
}

/// Rust 字符串转以 NUL 结尾的宽字符（Windows API 用）。
fn to_wide(s: &Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    s.as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

/// Vosk 结果 JSON → 纯文本。
///
/// **关键坑**：Vosk 两套结果键名不一样——
///   - `vosk_recognizer_partial_result()` 返回 `{"partial": "..."}`（键是 `partial`）
///   - `vosk_recognizer_final_result()`   返回 `{"text": "..."}`（键是 `text`）
/// 见 `stt/vosk-win64-0.3.45/vosk_api.h` 的注释（line 269 / line 251）。
/// 早先只认 `text` 键，导致**增量结果永远是空串**：录音过程中输入框收不到实时字，
/// 且 `last_partial` 兜底缓存永远填不进去，用户点✓后 `final_result` 一旦返回空串，
/// 整条链路就退化成空文本——"识别结果没进输入框" 的根因就在这里。
/// 这里两个键都认，优先 `text`（定稿），其次 `partial`（增量）。
/// 解析失败时返回空串而不是报错：识别结果为空是**正常情况**（用户没说话），
/// 不该让界面弹出错误。
///
/// 吃 `&str`：便于在调用点先 `log` 原始 JSON 再解析（真机排障用）。
fn extract_text_str(s: &str) -> String {
    serde_json::from_str::<serde_json::Value>(s)
        .ok()
        .and_then(|v| {
            v.get("text")
                .and_then(|t| t.as_str())
                .or_else(|| v.get("partial").and_then(|t| t.as_str()))
                .map(str::to_string)
        })
        .unwrap_or_default()
}

// ─────────────────────────────────────────────────────────────
// 路径：ASCII 判定与外部化
// ─────────────────────────────────────────────────────────────

/// 路径是否全部落在 ASCII 可打印范围内。
///
/// 只看**目录部分**：Vosk 要读的是目录里的模型文件，目录名带中文就已经废了，
/// 文件名本身（`am/final.mdl` 等）是固定的 ASCII。
fn is_ascii_path(p: &Path) -> bool {
    p.to_string_lossy()
        .chars()
        .all(|c| c.is_ascii() && !c.is_control())
}

/// 外部副本的候选落点（按优先级）。
///
/// # 为什么是「候选列表 + 逐个真写测试」而不是一个固定路径
///
/// 首选 `%ProgramData%\AmengBoard\vosk`：机器级共享（多用户一份）、
/// 且由 Windows 建立、**保证纯 ASCII**（这点最关键，见文件顶部的路径坑说明）。
///
/// 但**不能假设它一定可写**：这里的 ACL 是 `BUILTIN\Users → Write`，
/// 标准用户能否在下面建子目录，取决于 Windows 如何合成有效权限。
/// 我在这台机器上实测是可写的，但教室机可能被策略收紧。
/// 与其赌，不如**每一级都真的 `create_dir_all` 试一次**再采用：
///   1. `%ProgramData%\AmengBoard\vosk` —— 首选，机器共享
///   2. `%LOCALAPPDATA%\AmengBoard\vosk` —— 用户级兜底
///   3. `%TEMP%\AmengBoard\vosk` —— 最后兜底，至少让功能能用
///
/// 注意第 2 级的 `%LOCALAPPDATA%` 含用户名（`C:\Users\<用户名>\...`），
/// 所以**先过一遍 ASCII 检查**——用户名叫「张老师」时它本身就不可用，
/// 直接跳到下一级，而不是搬过去再失败一次。
///
/// 三级都失败才报错。判定结果缓存，避免每次查询状态都去试探磁盘。
fn external_base() -> PathBuf {
    static CACHED: OnceLock<PathBuf> = OnceLock::new();
    CACHED
        .get_or_init(|| {
            let candidates = [
                std::env::var("ProgramData").ok(),
                std::env::var("LOCALAPPDATA").ok(),
                std::env::var("TEMP").ok(),
            ];
            for base in candidates.into_iter().flatten() {
                // 候选本身必须纯 ASCII，否则搬过去等于白搬
                if !is_ascii_path(Path::new(&base)) {
                    continue;
                }
                let dir = PathBuf::from(&base).join("AmengBoard").join("vosk");
                match std::fs::create_dir_all(&dir) {
                    Ok(()) => {
                        log::info!("[语音] 外部模型目录采用：{}", dir.display());
                        return dir;
                    }
                    Err(e) => {
                        log::warn!("[语音] 落点不可写，试下一个：{}（{e}）", dir.display());
                    }
                }
            }
            // 全失败：仍返回首选路径，让上层报错时给出一个具体的、
            // 用户可以手动创建的路径，而不是一句"找不到落点"。
            log::error!("[语音] 没有任何可写的外部落点，模型将无法搬运");
            PathBuf::from("C:\\ProgramData")
                .join("AmengBoard")
                .join("vosk")
        })
        .clone()
}

/// 模型目录是否**看起来**是一个 Vosk 模型。
///
/// 只查标志性文件，不做完整校验——真正的裁判是 `vosk_model_new`。
/// 这里的作用是尽早给出"路径填错了"而不是等 Kaldi 报那句含糊的
/// `does not contain model files`。
fn looks_like_model(dir: &Path) -> bool {
    dir.join("am").join("final.mdl").is_file() && dir.join("conf").join("mfcc.conf").is_file()
}

/// 目录是否像一个 SenseVoice 模型（有 `model.int8.onnx` + `tokens.txt`）。
///
/// 与 Vosk 的 [`looks_like_model`] 完全不同的判据——两者模型格式毫无共同点，
/// 所以**不能用同一个检查函数**。
fn looks_like_sensevoice(dir: &Path) -> bool {
    let has_onnx = dir.join("model.int8.onnx").is_file() || dir.join("model.onnx").is_file();
    has_onnx && dir.join("tokens.txt").is_file()
}

/// 降噪模型文件名（GTCRN，单文件）。
const GTCRN_MODEL_FILE: &str = "gtcrn_simple.onnx";

/// 确保 GTCRN 降噪模型在**纯 ASCII 落点**，返回可用路径。
///
/// 与 Vosk 模型不同，**不进搬运清单**（`speech-model.json`）：
/// 单文件 523KB，复制开销约 1ms，每次确保即可，免去"清单里多一种条目类型"的复杂度。
///
/// 🔴 实测（见 `docs/语音识别-降噪识别-完整对接方案.md` §2.2）：
/// 同一个 sherpa 引擎里 **SenseVoice 能从中文路径加载，但 GTCRN 不能**
///（中文路径报 `Errors in config!`）。所以降噪模型必须 ASCII 化——
/// 判定**按功能而不是按引擎**，别以为"SenseVoice 行、sherpa 就都行"。
fn ensure_gtcrn_ascii(prog: &Path) -> Result<PathBuf, String> {
    let src = prog.join(GTCRN_MODEL_FILE);
    if !src.is_file() {
        return Err(format!("降噪模型缺失（{GTCRN_MODEL_FILE}）"));
    }
    // 程序目录本身是 ASCII（如 `C:\Program Files\...`）→ 直接用，零拷贝
    if is_ascii_path(&src) {
        return Ok(src);
    }
    let dst = external_base().join(GTCRN_MODEL_FILE);
    if !dst.is_file() {
        if let Some(parent) = dst.parent() {
            std::fs::create_dir_all(parent).ok();
        }
        std::fs::copy(&src, &dst).map_err(|e| format!("复制降噪模型失败：{e}"))?;
        log::info!("[语音·降噪] 模型已搬至 ASCII 落点：{}", dst.display());
    }
    Ok(dst)
}

/// 降噪模型**是否实际可用**（文件在）。供 `status_now` 高频轮询用：只查文件、不加载。
fn denoise_available() -> bool {
    prog_dir()
        .map(|p| p.join(GTCRN_MODEL_FILE).is_file())
        .unwrap_or(false)
}

/// 解析降噪模型的可用路径（ASCII 化后）。
fn gtcrn_model_path() -> Result<PathBuf, String> {
    ensure_gtcrn_ascii(&prog_dir()?)
}

/// 扫描两个引擎的模型是否实际可用。
///
/// **每次调用都重新扫描磁盘**，不缓存。原因：模型是**可选安装模块**，
/// 用户可能先装主程序、后补装模型模块；若缓存了"没有模型"这个结论，
/// 补装之后程序还是认为不可用，必须重启才生效——那是明显的 bug。
///
/// 返回 `(vosk可用, vosk路径, sensevoice可用, sensevoice路径)`。
fn scan_engines(prog: &Path, cfg: &Cfg) -> (bool, PathBuf, bool, PathBuf) {
    // ── Vosk ──
    // 顺序：用户配置 → 搬运清单 → 程序目录内嵌
    let vosk_user = cfg.vosk_model_path.as_deref().map(PathBuf::from);
    let vosk = vosk_user
        .filter(|p| is_ascii_path(p) && looks_like_model(p))
        .or_else(|| {
            // 搬运清单命中（清单里的路径必为 ASCII）
            let txt = std::fs::read_to_string(manifest_path()).ok()?;
            let v: serde_json::Value = serde_json::from_str(&txt).ok()?;
            let p = PathBuf::from(v.get("modelPath")?.as_str()?);
            if is_ascii_path(&p) && looks_like_model(&p) {
                Some(p)
            } else {
                None
            }
        })
        .or_else(|| {
            let p = prog.join(MODELS_SUBDIR).join(DEFAULT_MODEL);
            if looks_like_model(&p) {
                Some(p)
            } else {
                None
            }
        });
    let vosk_ok = vosk.is_some();
    let vosk_embedded = prog.join(MODELS_SUBDIR).join(DEFAULT_MODEL);
    // 🔴 把「到底去哪找模型」打进日志（2026-10-10 加）。打包/换机器时最常见的困惑就是
    // 「模型拷哪了、为什么没生效」—— 只打"找到/没找到"没用，得把**两个候选位置**
    // （设置项指定的路径、程序目录内嵌的路径）都列出来，现场看一眼就知道该往哪放。
    log::info!(
        "[语音] Vosk 查找：设置项={} ｜ 程序内嵌={} ｜ 结果={}",
        cfg.vosk_model_path.as_deref().unwrap_or("(未设置)"),
        vosk_embedded.display(),
        if vosk_ok { "已就绪" } else { "未找到 → 语音识别不可用" }
    );
    let vosk_path = vosk.unwrap_or(vosk_embedded);

    // ── SenseVoice ──
    // 同样：用户配置 → 程序目录内嵌。
    // **不走搬运清单**：清单是 Vosk 那套（记录 Kaldi 目录树），格式不同。
    let sv_user = cfg.sv_model_path.as_deref().map(PathBuf::from);
    let sv_embedded = prog.join(MODELS_SUBDIR).join(SENSEVOICE_SUBDIR);
    let sv = sv_user
        .filter(|p| looks_like_sensevoice(p))
        .or_else(|| {
            if looks_like_sensevoice(&sv_embedded) {
                Some(sv_embedded.clone())
            } else {
                None
            }
        });
    let sv_ok = sv.is_some();
    log::info!(
        "[语音] SenseVoice 查找：设置项={} ｜ 程序内嵌={} ｜ 结果={}",
        cfg.sv_model_path.as_deref().unwrap_or("(未设置)"),
        sv_embedded.display(),
        if sv_ok { "已就绪" } else { "未找到" }
    );
    let sv_path = sv.unwrap_or(sv_embedded);

    (vosk_ok, vosk_path, sv_ok, sv_path)
}

/// 语音模型「搬运清单」路径：`<数据根>/speech-model.json`。
///
/// 专门记录上一次**实际加载成功**的模型位置（必为纯 ASCII）。
/// 下次启动直接读它，不必重新推导「要不要搬 / 搬到哪」，也便于排障时
/// 一眼看出现在用的是哪个目录——这正是 A萌菌 要求「专门一个配置文件存储被搬运后的模型到哪了」。
fn manifest_path() -> PathBuf {
    crate::data_dir().join("speech-model.json")
}

/// 读搬运清单；命中且目录确实像模型则返回 `(路径, 是否外部副本)`。
fn read_manifest() -> Option<(PathBuf, bool)> {
    let txt = std::fs::read_to_string(manifest_path()).ok()?;
    let v: serde_json::Value = serde_json::from_str(&txt).ok()?;
    let path = v.get("modelPath")?.as_str()?;
    let pb = PathBuf::from(path);
    if !looks_like_model(&pb) {
        return None;
    }
    let external = v.get("external").and_then(|x| x.as_bool()).unwrap_or(true);
    Some((pb, external))
}

/// 写搬运清单的通用实现。`chosen_dir` 是用户在设置弹窗里选定的目录（仅弹窗路径用到）。
fn write_manifest_with(path: &Path, external: bool, chosen_dir: Option<&Path>) {
    let p = manifest_path();
    if let Some(parent) = p.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let mut json = serde_json::json!({
        "modelPath": path.to_string_lossy(),
        "external": external,
        "note": "由程序自动维护，记录语音模型实际加载位置（必为纯 ASCII）；删除后下次启动会重新推导并搬运",
    });
    if let Some(d) = chosen_dir {
        json["chosenDir"] = serde_json::Value::String(d.to_string_lossy().into_owned());
    }
    if let Ok(s) = serde_json::to_string_pretty(&json) {
        let _ = std::fs::write(&p, s);
    }
}

/// 写搬运清单（程序自动维护，删除后下次启动会重建）。
fn write_manifest(path: &Path, external: bool) {
    write_manifest_with(path, external, None);
}

/// 写搬运清单并记录用户选定的目录（「模型存放位置」设置弹窗路径专用）。
fn write_manifest_chosen(path: &Path, chosen_dir: &Path) {
    write_manifest_with(path, true, Some(chosen_dir));
}

/// 搬运互斥锁：避免「启动后台搬运」与「点麦克风即时搬运」并发写同一目录。
static MODEL_COPY_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// 模型路径的解析结果。
struct Resolved {
    /// 真正要喂给 `vosk_model_new` 的路径（保证纯 ASCII）
    path: PathBuf,
    /// 是否用的是外部副本
    external: bool,
    /// 若需要拷贝，这里是要拷的源目录
    copy_from: Option<PathBuf>,
}

/// 模型目录的解析错误。
enum ResolveErr {
    /// 用户显式配置的路径含非 ASCII
    UserPathNotAscii(PathBuf),
    /// 用户配置的目录不存在或不像模型
    UserPathInvalid(PathBuf),
    /// 内嵌模型没找到
    BundledMissing(PathBuf),
}

/// 按「搬运清单 → 用户配置 → 内嵌」的顺序解析模型目录，必要时给出需要拷贝的源。
///
/// 不含拷贝动作本身——拷贝是慢操作，由调用方决定何时执行并报进度。
fn resolve_model(prog_dir: &Path, user_path: Option<&str>) -> Result<Resolved, ResolveErr> {
    // 0. 优先用搬运清单：记录上一次实际加载位置（必为纯 ASCII），
    //    免去每次重新推导 + 搬运，也便于排障。
    if let Some((p, external)) = read_manifest() {
        return Ok(Resolved {
            path: p,
            external,
            copy_from: None,
        });
    }

    // ① 用户显式指定：尊重它，但含非 ASCII 直接拒绝。
    //    这里不自动搬：用户可能故意把模型放在某个盘上做多机共享，
    //    悄悄拷一份到 ProgramData 会让他改了源头却不生效，更难排查。
    if let Some(raw) = user_path.map(str::trim).filter(|s| !s.is_empty()) {
        let p = PathBuf::from(raw);
        if !is_ascii_path(&p) {
            return Err(ResolveErr::UserPathNotAscii(p));
        }
        if !looks_like_model(&p) {
            return Err(ResolveErr::UserPathInvalid(p));
        }
        // 用户路径已是 ASCII 绝对路径，直接可用（不写清单：用户可能随时改路径）
        return Ok(Resolved {
            path: p,
            external: false,
            copy_from: None,
        });
    }

    // ② 内嵌模型
    let bundled = prog_dir.join(MODELS_SUBDIR).join(DEFAULT_MODEL);
    if !looks_like_model(&bundled) {
        return Err(ResolveErr::BundledMissing(bundled));
    }

    // 程序目录是纯 ASCII → 直接用内嵌模型，并记一笔清单（确定性 + 便于排障）
    if is_ascii_path(prog_dir) {
        write_manifest(&bundled, false);
        return Ok(Resolved {
            path: bundled,
            external: false,
            copy_from: None,
        });
    }

    // ③ 程序目录含非 ASCII（本工程的 I:\Data-数据区\...）：
    //    必须搬到外面。已搬过（落点已存在）就直接复用，不重复拷。
    let dest = external_base().join(DEFAULT_MODEL);
    if looks_like_model(&dest) {
        write_manifest(&dest, true);
        return Ok(Resolved {
            path: dest,
            external: true,
            copy_from: None,
        });
    }
    Ok(Resolved {
        path: dest,
        external: true,
        copy_from: Some(bundled),
    })
}

/// 首次配置即把模型搬到纯 ASCII 落点（**不加载 300MB 模型**），并写搬运清单。
///
/// 幂等：模型已就位（清单命中或落点已存在）就跳过，不重复拷。
/// 在 app 启动时后台调用，确保「中文目录下安装」也能在第一次用语音前就绪，
/// 而不是等到点麦克风才临时搬（那会让首次点按卡 1–3 秒）。
///
/// 注意：只搬文件、不检查 `speechEnabled`——把模型就位是无副作用的准备工作，
/// 即使当前关着语音，将来打开也能秒用，不必再等搬运。
pub fn ensure_model_copied(app: &tauri::AppHandle) -> Result<(), String> {
    let dir = prog_dir()?;
    let cfg = read_cfg();
    let r = match resolve_model_for(&dir, &cfg) {
        Ok(r) => r,
        Err(ResolveErr::UserPathNotAscii(p)) => {
            return Err(format!("模型路径含中文，语音组件无法读取：{}", p.display()))
        }
        Err(ResolveErr::UserPathInvalid(p)) => {
            return Err(format!("模型目录不存在或不是有效模型：{}", p.display()))
        }
        Err(ResolveErr::BundledMissing(p)) => {
            return Err(format!("未找到内嵌语音模型：{}", p.display()))
        }
    };

    if let Some(src) = r.copy_from {
        let _ = app.emit(
            "speech-state",
            serde_json::json!({ "state": "copying", "message": "首次准备语音模型…" }),
        );
        let app2 = app.clone();
        let mut on_progress = |done: usize, total: usize| {
            let _ = app2.emit(
                "speech-progress",
                serde_json::json!({ "phase": "copy", "done": done, "total": total }),
            );
        };
        let _guard = MODEL_COPY_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        copy_dir(&src, &r.path, &mut on_progress)?;
        write_manifest(&r.path, true);
        log::info!("[语音] 模型已就位：{}", r.path.display());
    } else {
        // 已就位（内嵌直用 / 已搬过）：记一笔清单，便于排障与幂等判定
        write_manifest(&r.path, r.external);
    }
    Ok(())
}

/// 前端也可显式触发的版本（主键首次打开 AI 面板时兜底调用，与启动后台搬运互补）。
#[tauri::command]
pub async fn speech_ensure_model(app: tauri::AppHandle) -> Result<(), String> {
    let h = app.clone();
    tauri::async_runtime::spawn_blocking(move || ensure_model_copied(&h))
        .await
        .map_err(|e| format!("模型准备任务异常：{e}"))?
}

/// 「模型存放位置」设置弹窗的安装完成标记。
///
/// 供窗口关闭事件判断：用户没走完安装就关窗 → 退回「自动搬运到 ProgramData」兜底，
/// 否则下次启动弹窗又会冒出来。
pub static SETUP_INSTALLED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 是否需要弹出「模型存放位置」设置弹窗（A萌菌 指定：第一次启动检测到中文目录就问用户）。
///
/// 条件**全部满足**才弹：
/// ① 程序目录含非 ASCII（中文目录，Vosk 读不了）；
/// ② 内嵌模型存在（有东西可搬，缺模型时弹窗只会让人白填一遍）；
/// ③ 搬运清单未命中（模型还没安置过）；
/// ④ 用户没在设置里自己配过模型路径（配置了就尊重用户，不弹）。
pub fn should_show_setup_dialog() -> bool {
    let Ok(dir) = prog_dir() else { return false };
    if is_ascii_path(&dir) {
        return false;
    }
    if !looks_like_model(&dir.join(MODELS_SUBDIR).join(DEFAULT_MODEL)) {
        return false;
    }
    if read_manifest().is_some() {
        return false;
    }
    match read_cfg().vosk_model_path {
        Some(p) if !p.trim().is_empty() => false,
        _ => true,
    }
}

/// 读取「搬运清单」(speech-model.json) 的内容，供设置页展示「当前模型位置」。
///
/// 与 `read_manifest` 的区别：这里不校验目录是否真的像模型，
/// 即使清单里的路径现在失效了也照常返回，方便用户在设置里看清「记录指向哪」再决定清不清。
/// 无清单（文件不存在 / 不是合法 JSON）时返回 None。
pub fn read_model_record() -> Option<serde_json::Value> {
    let txt = std::fs::read_to_string(manifest_path()).ok()?;
    let v: serde_json::Value = serde_json::from_str(&txt).ok()?;
    Some(serde_json::json!({
        "modelPath": v.get("modelPath").cloned().unwrap_or(serde_json::Value::Null),
        "external": v.get("external").cloned().unwrap_or(serde_json::Value::Null),
        "chosenDir": v.get("chosenDir").cloned().unwrap_or(serde_json::Value::Null),
    }))
}

/// 清除「搬运清单」(speech-model.json) 记录。
///
/// 这是 A萌菌 在设置里要的「清除模型目录记录」功能：
/// 清单一旦存在，「模型存放位置」弹窗就再也不会自动弹（should_show_setup_dialog 命中即返回 false）。
/// 删除清单后，若程序装在含中文目录、内嵌模型存在、且无用户自配路径，
/// 下一次（或当前，由调用方决定是否立即重开窗口）会重新弹出让用户指定目录。
///
/// 返回：清除后是否「应当弹窗」（即 should_show_setup_dialog 的当前判定）。
pub fn reset_model_record() -> bool {
    let p = manifest_path();
    if p.exists() {
        let _ = std::fs::remove_file(&p);
        log::info!("[语音] 已清除模型目录记录：{}", p.display());
    } else {
        log::info!("[语音] 清除模型目录记录：清单本就不存在，无需删除");
    }
    should_show_setup_dialog()
}

/// 「模型存放位置」弹窗的安装执行体：
/// 校验用户填的目录 → 搬运内嵌模型（进度走 `setup-progress` 事件推给弹窗）
/// → 写搬运清单（含 chosenDir）→ 发 `setup-done`。
///
/// 与 `ensure_model_copied` 的区别：落点由**用户现场指定**（比如 D:\.amengboardthird），
/// 而不是自动猜 ProgramData。
fn setup_install_blocking(
    app: &tauri::AppHandle,
    raw_dir: String,
) -> Result<serde_json::Value, String> {
    let raw = raw_dir.trim();
    if raw.is_empty() {
        return Err("请先填写模型存放目录".to_string());
    }
    let base = PathBuf::from(raw);
    if !base.is_absolute() {
        return Err("请填写以盘符开头的绝对路径，例如 D:\\.amengboardthird".to_string());
    }
    if !is_ascii_path(&base) {
        return Err("路径必须为纯英文/数字：语音组件无法读取含中文的路径".to_string());
    }
    let dest_base = base.join("vosk");
    std::fs::create_dir_all(&dest_base)
        .map_err(|e| format!("目录无法创建：{}（{e}）", dest_base.display()))?;
    // 探针：create_dir_all 成功不代表可写（ACL 可能只读），真写一次才算数
    let probe = dest_base.join(".ameng-write-test");
    std::fs::write(&probe, b"ok")
        .map_err(|e| format!("目录不可写：{}（{e}）", dest_base.display()))?;
    let _ = std::fs::remove_file(&probe);

    let dest = dest_base.join(DEFAULT_MODEL);
    if !looks_like_model(&dest) {
        let src = prog_dir()?.join(MODELS_SUBDIR).join(DEFAULT_MODEL);
        if !looks_like_model(&src) {
            return Err(format!("未找到内嵌语音模型：{}", src.display()));
        }
        let app2 = app.clone();
        let mut on_progress = |done: usize, total: usize| {
            let _ = app2.emit(
                "setup-progress",
                serde_json::json!({ "done": done, "total": total }),
            );
        };
        let _guard = MODEL_COPY_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        copy_dir(&src, &dest, &mut on_progress)?;
    }
    write_manifest_chosen(&dest, &base);
    SETUP_INSTALLED.store(true, std::sync::atomic::Ordering::Relaxed);
    log::info!("[语音] 用户指定模型落点：{}", dest.display());
    let payload = serde_json::json!({ "path": dest.to_string_lossy() });
    let _ = app.emit("setup-done", payload.clone());
    Ok(payload)
}

/// 用户显式指定的模型安装（「模型存放位置」设置弹窗的确认键）。
///
/// 走 spawn_blocking：拷贝是慢操作，不能占主线程（否则事件循环冻结、全窗口卡死）。
#[tauri::command]
pub async fn speech_setup_install(
    app: tauri::AppHandle,
    dir: String,
) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || setup_install_blocking(&app, dir))
        .await
        .map_err(|e| format!("搬运任务异常：{e}"))?
}

/// 递归拷贝目录，返回拷贝的文件数。
///
/// 手写而不是用 `fs::copy` 一把梭：模型是 Kaldi 的目录树（含子目录），
/// 而且我们要按文件数报进度——65MB 在教室机械盘上要几秒，没有反馈用户会以为死机。
fn copy_dir(from: &Path, to: &Path, on_progress: &mut dyn FnMut(usize, usize)) -> Result<(), String> {
    fn collect(dir: &Path, out: &mut Vec<PathBuf>) -> std::io::Result<()> {
        for e in std::fs::read_dir(dir)? {
            let e = e?;
            let p = e.path();
            if p.is_dir() {
                collect(&p, out)?;
            } else {
                out.push(p);
            }
        }
        Ok(())
    }

    let mut files = Vec::new();
    collect(from, &mut files).map_err(|e| format!("读取模型目录失败：{e}"))?;
    let total = files.len();
    std::fs::create_dir_all(to).map_err(|e| format!("创建目录失败 {}：{e}", to.display()))?;

    for (i, src) in files.iter().enumerate() {
        let rel = src
            .strip_prefix(from)
            .map_err(|_| "模型目录结构异常".to_string())?;
        let dst = to.join(rel);
        if let Some(parent) = dst.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("创建目录失败：{e}"))?;
        }
        std::fs::copy(src, &dst).map_err(|e| format!("拷贝 {} 失败：{e}", src.display()))?;
        on_progress(i + 1, total);
    }
    Ok(())
}

// ─────────────────────────────────────────────────────────────
// 状态
// ─────────────────────────────────────────────────────────────

/// 语音识别的整体状态，供前端决定按钮外观。
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeechStatus {
    /// 状态码，取值见前端接入文档第四节
    state: String,
    /// 人话版说明，**前端直接显示，不要自己拼**
    message: String,
    /// 当前实际使用的模型目录
    resolved_model_path: String,
    /// 是否在用外部副本
    using_external_copy: bool,
    /// 外部副本的落点，供 UI 提示与手动放置
    suggested_path: String,
    /// 是否正在收音
    listening: bool,
    /// 模型是否已加载进内存（预热完成）。
    ///
    /// **与 `listening` 是两件独立的事**，前端必须分开表达：
    ///   未预热 → 「加载中…」   已预热未收音 → 空闲   收音中 → 「正在识别…」
    /// 混在一起说会让用户在预热阶段看到"正在识别"却什么都没在录，是明显的错位。
    model_ready: bool,
    /// 当前使用的引擎：`vosk` | `sensevoice`
    engine: String,
    /// **哪些引擎的模型实际可用**，如 `["vosk"]`。
    ///
    /// 存在的意义：设置页要按这个**禁用未安装的引擎选项**。
    /// 否则用户选了一个没装的引擎，要么静默回落（困惑）、要么报错（以为坏了）。
    available_engines: Vec<String>,
    /// 降噪是否启用（由 `speechDenoise` 决定），供 UI 显示状态。
    denoise_enabled: bool,
    /// 降噪模型是否**实际可用**（`gtcrn_simple.onnx` 在）。
    ///
    /// 与 `denoise_enabled` 分开报：配置开了但模型缺失时
    /// `denoise_enabled=true` 而 `denoise_available=false`，
    /// UI 可据此提示"降噪未生效"，而不是让它假装生效。
    denoise_available: bool,
}

impl SpeechStatus {
    /// 一行摘要，供日志使用（字段保持私有，不给外部逐字段读的机会）。
    pub fn summary(&self) -> String {
        format!(
            "state={} engine={} available=[{}] denoise={}(avail={}) ready={} listening={} resolved={} external={}",
            self.state,
            self.engine,
            self.available_engines.join(","),
            self.denoise_enabled,
            self.denoise_available,
            self.model_ready,
            self.listening,
            self.resolved_model_path,
            self.using_external_copy
        )
    }

    /// 人话说明，空串表示无话可说。
    pub fn message(&self) -> &str {
        &self.message
    }
}

/// 是否正在收音。采音线程负责置位/清位。
static LISTENING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// 停止请求位：命令侧置 true，采音线程轮询到就收尾。
static STOP_FLAG: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// 模型是否已加载进内存（预热完成）。`speech_prepare` 成功后置位。
static MODEL_READY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// 是否正在预热。用于把并发的 `speech_prepare` 折叠成一次，
/// 同时让 `speech_status` 能报出「加载中」——**这正是前端区分
/// 「加载中」与「正在识别」的依据**。
static WARMING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 当前引擎名。`sensevoice` = 主力（精度高、内存大）；`vosk` = 低端机回退。
const ENGINE_SENSEVOICE: &str = "sensevoice";
const ENGINE_VOSK: &str = "vosk";

/// 语音配置（从三层设置里取）。
///
/// 双引擎：`engine` 决定用哪套模型，各引擎有各自独立的模型路径键——
/// **不能共用一个 `speechModelPath`**，因为两个引擎的模型格式完全不同
/// （Vosk 是 Kaldi 目录树，SenseVoice 是单个 onnx + tokens.txt），
/// 共用一个键必然出现"切了引擎却读到上一个引擎的路径"。
struct Cfg {
    enabled: bool,
    /// `auto` | `sensevoice` | `vosk`
    engine: String,
    /// Vosk 模型目录（Kaldi 目录树；**必须纯 ASCII**）
    vosk_model_path: Option<String>,
    /// SenseVoice 模型目录（含 model.int8.onnx + tokens.txt；可含中文）
    ///
    /// 目前只读取、不使用：sherpa-onnx 的识别内核尚未接入（见 `effective_engine`）。
    /// 留着是为了让配置键与前端文档先对齐，避免接入时再改一遍契约。
    #[allow(dead_code)]
    sv_model_path: Option<String>,
    /// Vosk 受限词表
    grammar: String,
    /// 降噪开关（GTCRN）
    denoise: bool,
}

fn read_cfg() -> Cfg {
    let s: serde_json::Value =
        serde_json::from_str(&crate::get_settings()).unwrap_or(serde_json::Value::Null);
    let non_empty = |key: &str| {
        s.get(key)
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .filter(|v| !v.trim().is_empty())
    };
    let engine = non_empty("speechEngine").unwrap_or_else(|| "auto".to_string());
    Cfg {
        enabled: s
            .get("speechEnabled")
            .and_then(|v| v.as_bool())
            .unwrap_or(true),
        engine,
        // 兼容旧键名：早期版本只有 speechModelPath（那时只有 Vosk）
        vosk_model_path: non_empty("speechVoskModelPath").or_else(|| non_empty("speechModelPath")),
        sv_model_path: non_empty("speechSenseVoiceModelPath"),
        grammar: non_empty("speechGrammar").unwrap_or_default(),
        denoise: s
            .get("speechDenoise")
            .and_then(|v| v.as_bool())
            .unwrap_or(true),
    }
}

/// 依据配置与两引擎「实际可用性」（模型 + 组件 DLL 都在）算出真正要用的引擎。
///
/// 与 [`status_now`] / [`speech_start`] / [`prepare_inner`] 共用，避免各处判据漂移：
/// 配置指定了没装的引擎时回落到已装的，并如实反映——否则会出现
/// "界面显示用 SenseVoice 实际在跑 Vosk" 的误导。
fn pick_engine(vosk_ok: bool, sv_ok: bool, cfg: &Cfg) -> &'static str {
    match cfg.engine.as_str() {
        ENGINE_SENSEVOICE if sv_ok => ENGINE_SENSEVOICE,
        ENGINE_VOSK if vosk_ok => ENGINE_VOSK,
        // auto 或指定的没装：优先 SenseVoice（精度高），否则 Vosk
        _ if sv_ok => ENGINE_SENSEVOICE,
        _ if vosk_ok => ENGINE_VOSK,
        _ => ENGINE_VOSK, // 都没装，给个名义值，state 会说明情况
    }
}

/// 按引擎解析模型目录（当前仅 Vosk 有实体解析逻辑；SenseVoice 待接入）。
fn resolve_model_for(dir: &Path, cfg: &Cfg) -> Result<Resolved, ResolveErr> {
    resolve_model(dir, cfg.vosk_model_path.as_deref())
}

/// 程序所在目录（exe 同级）。
///
/// 经 `real_path` 解开 junction / symlink 并去掉 `\\?\`：DLL 与模型路径交给
/// 原生模块（Vosk 走 ANSI 路径 API），真实物理路径最稳妥。
fn prog_dir() -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| format!("取程序目录失败：{e}"))?;
    let dir = exe
        .parent()
        .map(Path::to_path_buf)
        .ok_or_else(|| "程序目录不可用".to_string())?;
    Ok(crate::real_path(&dir))
}

/// 仅检查 Vosk 组件（libvosk.dll）是否就位，**不加载**。
///
/// 用于 `status_now` 高频查询，避免为「报告状态」把 Vosk DLL 提前加载进内存。
fn vosk_present() -> bool {
    if let Ok(exe_dir) = prog_dir() {
        return exe_dir.join(LIB_SUBDIR).join("libvosk.dll").exists();
    }
    false
}

/// 仅检查 sherpa-onnx 组件（sherpa-onnx-c-api.dll）是否就位，**不加载**。
///
/// 用于 `status_now` 高频查询，避免为「报告状态」把庞大的 sherpa DLL 提前加载进内存。
fn sherpa_present() -> bool {
    if let Ok(exe_dir) = prog_dir() {
        return exe_dir
            .join(SHERPA_LIB_SUBDIR)
            .join("sherpa-onnx-c-api.dll")
            .exists();
    }
    false
}

/// 组装当前状态。**所有命令与事件都用它**，避免各处拼出不一致的说法。
fn status_now() -> SpeechStatus {
    use std::sync::atomic::Ordering;
    let listening = LISTENING.load(Ordering::Relaxed);
    let ready = MODEL_READY.load(Ordering::Relaxed);
    let warming = WARMING.load(Ordering::Relaxed);
    let suggested = external_base().to_string_lossy().to_string();
    let cfg = read_cfg();

    let dir = prog_dir().unwrap_or_default();
    // 每次调用都重新扫描模型可用性（模型是可后装的可选模块，不能缓存"没有"的结论）
    let (vosk_ok, vosk_path, sv_ok, sv_path) = scan_engines(&dir, &cfg);

    let mut available: Vec<String> = Vec::new();
    // 引擎要「模型在 + 组件 DLL 在」才算真的可用，否则设置页会把它当成可选项、
    // 用户选了却因缺 DLL 直接报错，体验更差。
    if vosk_ok && vosk_present() {
        available.push(ENGINE_VOSK.to_string());
    }
    if sv_ok && sherpa_present() {
        available.push(ENGINE_SENSEVOICE.to_string());
    }
    // 实际生效的引擎：必须是**模型 + 组件都在**的那个。
    // 配置指定了没装的引擎时回落到已装的，并如实反映在 engine 字段——
    // 否则前端会显示"用的是 SenseVoice"而实际在跑 Vosk，是误导。
    let effective = pick_engine(vosk_ok, sv_ok, &cfg);
    let resolved = if effective == ENGINE_SENSEVOICE {
        sv_path.to_string_lossy().to_string()
    } else {
        vosk_path.to_string_lossy().to_string()
    };

    // 降噪模型是否实际可用（只查文件，不加载）
    let dn_ok = denoise_available();
    let mk = |state: &str, msg: String, path: String, ext: bool| {
        // 配置开了降噪但模型缺失：**不静默**，在非空提示后追加一句说明（对接方案 §5.3）
        let msg = if cfg.denoise && !dn_ok && !msg.is_empty() {
            format!("{msg}（降噪模型缺失，已按未降噪处理）")
        } else {
            msg
        };
        SpeechStatus {
            state: state.to_string(),
            message: msg,
            resolved_model_path: path,
            using_external_copy: ext,
            suggested_path: suggested.clone(),
            listening,
            model_ready: ready,
            engine: effective.to_string(),
            available_engines: available.clone(),
            denoise_enabled: cfg.denoise,
            denoise_available: dn_ok,
        }
    };

    // ── 顺序很重要：收音 > 预热 > 就绪 > 无模型 > 需要搬运 > 各种不可用 ──
    // 收音优先于预热：用户已经在说话了，这时候说"加载中"是错的。
    if listening {
        return mk("listening", "正在识别…".to_string(), resolved.clone(), false);
    }
    // 预热中：**这一条就是「加载中」的来源**，与 listening 完全分开。
    if warming {
        return mk("loading", "正在加载语音模型…".to_string(), resolved.clone(), false);
    }
    if ready {
        return mk("ready", String::new(), resolved.clone(), false);
    }

    // ★ 一个模型都没装：这是**可选安装模块**的必然场景，必须优雅处理。
    // 放在 DLL 检查之前——DLL 是随主程序走的，而模型是可选模块，
    // "没装模型"比"组件加载失败"更常见，也更该优先告诉用户。
    if !vosk_ok && !sv_ok {
        return mk(
            "needs-download",
            "未安装语音模型。语音识别需要额外的模型文件，\
             请在重新运行安装程序时勾选「语音识别模型」组件。"
                .to_string(),
            String::new(),
            false,
        );
    }

    // DLL 检查：按生效引擎选对应的内核地基。
    // 用「文件就位」轻量判断（不真加载），避免每次查状态都把 DLL 拖进内存。
    match effective {
        ENGINE_VOSK => {
            if !vosk_present() {
                return mk(
                    "unavailable",
                    "未找到语音组件（libvosk.dll）。语音识别需要该组件，\
                     请在重新运行安装程序时勾选「语音识别模型（Vosk）」组件。".to_string(),
                    resolved.clone(),
                    false,
                );
            }
            match resolve_model_for(&dir, &cfg) {
                Ok(r) => {
                    let path = r.path.to_string_lossy().to_string();
                    if r.copy_from.is_some() {
                        return mk(
                            "needs-copy",
                            "检测到程序安装在含中文的目录，语音模型需要放置到其他位置".to_string(),
                            path,
                            true,
                        );
                    }
                    return mk("ready", String::new(), path, r.external);
                }
                Err(ResolveErr::UserPathNotAscii(p)) => {
                    return mk(
                        "no-model",
                        format!(
                            "配置的语音模型路径含中文或其他特殊字符，语音组件无法读取：{}",
                            p.display()
                        ),
                        p.to_string_lossy().to_string(),
                        false,
                    )
                }
                Err(ResolveErr::UserPathInvalid(p)) => {
                    return mk(
                        "no-model",
                        format!("配置的语音模型目录不存在或不是有效模型：{}", p.display()),
                        p.to_string_lossy().to_string(),
                        false,
                    )
                }
                // 走到这里说明 scan_engines 认为可用但 resolve 不认，属内部不一致，
                // 如实报出来而不是假装就绪。
                Err(ResolveErr::BundledMissing(p)) => {
                    return mk(
                        "needs-download",
                        format!("未找到语音模型：{}", p.display()),
                        p.to_string_lossy().to_string(),
                        false,
                    )
                }
            }
        }
        ENGINE_SENSEVOICE => {
            if !sherpa_present() {
                return mk(
                    "unavailable",
                    "未找到 sherpa-onnx 组件（sherpa-onnx-c-api.dll）。SenseVoice 引擎需要该组件，\
                     请在重新运行安装程序时勾选「语音识别模型（SenseVoice）」组件。".to_string(),
                    resolved.clone(),
                    false,
                );
            }
            // SenseVoice 模型已确认存在（scan_engines 的 sv_ok），且可从中文路径直接加载，无需搬运。
            mk("ready", String::new(), resolved, false)
        }
        // 理论上不会到达：effective 一定落在上面两种之一；留兜底避免「无匹配分支」告警。
        _ => mk("ready", String::new(), resolved, false),
    }
}

// ─────────────────────────────────────────────────────────────
// 命令
// ─────────────────────────────────────────────────────────────

/// 查询语音识别状态。前端所有按钮状态都以它为准。
#[tauri::command]
pub fn speech_status() -> SpeechStatus {
    status_now()
}

/// 让资源管理器打开某个目录（目录不存在则创建）。
fn open_dir(path: &Path) -> Result<(), String> {
    if !path.is_dir() {
        std::fs::create_dir_all(path).map_err(|e| format!("创建目录失败：{e}"))?;
    }
    // 直接 ShellExecuteW，不 spawn `explorer.exe`：
    // 本工程已有"不 spawn 外部进程"的取向（见 set_autostart 的注释），
    // 少一个进程、也少一次命令行转义的机会出错。
    use windows::core::{w, PCWSTR};
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let wide = to_wide(path);
    let r = unsafe {
        ShellExecuteW(
            None,
            w!("open"),
            PCWSTR(wide.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        )
    };
    // ShellExecuteW 返回值 > 32 才算成功
    if r.0 as usize <= 32 {
        return Err(format!("打开目录失败：{}", path.display()));
    }
    Ok(())
}

/// 在资源管理器里打开模型目录。
#[tauri::command]
pub fn speech_open_model_dir() -> Result<(), String> {
    let dir = prog_dir()?;
    let cfg = read_cfg();
    let (vosk_ok, vosk_path, sv_ok, sv_path) = scan_engines(&dir, &cfg);
    let engine = pick_engine(vosk_ok, sv_ok, &cfg);
    let target = if engine == ENGINE_SENSEVOICE {
        sv_path
    } else {
        match resolve_model_for(&dir, &cfg) {
            Ok(r) => r.path,
            Err(_) => vosk_path,
        }
    };
    open_dir(&target)
}

/// 在资源管理器里打开外部副本目录（`suggested_path`）。
#[tauri::command]
pub fn speech_open_external_dir() -> Result<(), String> {
    open_dir(&external_base())
}

/// 校验并保存用户指定的模型目录。
///
/// 校验通过才写配置——写进去一个 Vosk 读不了的中文路径，会让下次启动直接坏掉，
/// 而且报错信息很含糊。所以宁可在入口处拒掉。
#[tauri::command]
pub fn speech_set_model_path(path: String) -> Result<serde_json::Value, String> {
    let p = PathBuf::from(path.trim());
    let reply = |ok: bool, reason: &str| {
        serde_json::json!({ "ok": ok, "reason": reason, "resolvedPath": p.to_string_lossy() })
    };

    if !is_ascii_path(&p) {
        return Ok(reply(
            false,
            "该路径含中文或其他特殊字符，语音组件无法读取，请换一个纯英文路径",
        ));
    }
    if !p.is_dir() {
        return Ok(reply(false, "该路径不存在"));
    }
    if !looks_like_model(&p) {
        return Ok(reply(false, "该目录里没有找到语音模型文件"));
    }

    crate::save_settings(serde_json::json!({ "speechModelPath": p.to_string_lossy() }).to_string())?;
    log::info!("[语音] 模型路径已保存 → {}", p.display());
    Ok(reply(true, ""))
}

/// 打开麦克风与模型，进入待收音状态（幂等）。
///
/// 首次调用可能很慢：搬运模型（65MB）+ 加载进内存（约 300MB）。
/// 所以**必须**异步 + 报进度，否则界面像卡死。
#[tauri::command]
pub async fn speech_prepare(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || prepare_blocking(&app))
        .await
        .map_err(|e| format!("语音准备任务异常：{e}"))?
}

/// `speech_prepare` 的真正实现（跑在阻塞线程池上）。
fn prepare_blocking(app: &tauri::AppHandle) -> Result<(), String> {
    use std::sync::atomic::Ordering;

    // 并发折叠 + 「加载中」状态位。
    // 前端看到 state=loading 就显示「正在加载语音模型」，**不是**「正在识别」——
    // 这正是本轮适配要区分开的两件事。
    if WARMING.swap(true, Ordering::SeqCst) {
        // 已有一次预热在跑：不重复加载（会白吃一份内存），但也不算失败。
        log::info!("[语音] 已有预热在进行，本次直接返回");
        return Ok(());
    }
    // 提前把「加载中」推给前端，别让它等第一次 progress 事件才发现。
    let _ = app.emit(
        "speech-state",
        serde_json::json!({ "state": "loading", "message": "正在加载语音模型…" }),
    );
    // 无论成功失败都要清 WARMING，否则状态会永远卡在「加载中」。
    let result = prepare_inner(app);
    WARMING.store(false, Ordering::SeqCst);
    match &result {
        Ok(()) => {
            MODEL_READY.store(true, Ordering::SeqCst);
            let _ = app.emit(
                "speech-state",
                serde_json::json!({ "state": "ready", "message": "" }),
            );
        }
        Err(e) => {
            MODEL_READY.store(false, Ordering::SeqCst);
            let _ = app.emit(
                "speech-state",
                serde_json::json!({ "state": "error", "message": e }),
            );
        }
    }
    result
}

fn prepare_inner(app: &tauri::AppHandle) -> Result<(), String> {
    let dir = prog_dir()?;
    let cfg = read_cfg();
    if !cfg.enabled {
        return Err("语音识别未开启（设置里的「语音识别」开关）".to_string());
    }
    let (vosk_ok, _vosk_path, sv_ok, sv_path) = scan_engines(&dir, &cfg);
    let engine = pick_engine(vosk_ok, sv_ok, &cfg);
    log::info!("[语音] 预热开始，引擎 = {}", engine);

    match engine {
        ENGINE_VOSK => {
            let r = match resolve_model_for(&dir, &cfg) {
                Ok(r) => r,
                Err(ResolveErr::UserPathNotAscii(p)) => {
                    return Err(format!("模型路径含中文，语音组件无法读取：{}", p.display()))
                }
                Err(ResolveErr::UserPathInvalid(p)) => {
                    return Err(format!("模型目录不存在或不是有效模型：{}", p.display()))
                }
                Err(ResolveErr::BundledMissing(p)) => {
                    return Err(format!("未找到内嵌语音模型：{}", p.display()))
                }
            };

            // 需要搬运：先拷再加载。拷贝以文件数为进度单位。
            // `copying` 状态只发**一次**：搬运和加载两段都会经过"准备中"，
            // 发两次会让前端的提示条闪一下又重来。
            let mut told_copying = false;
            let tell_copying = |app: &tauri::AppHandle, msg: &str| {
                let _ =
                    app.emit("speech-state", serde_json::json!({ "state": "copying", "message": msg }));
            };
            if let Some(src) = r.copy_from {
                tell_copying(app, "正在准备语音模型…");
                told_copying = true;
                log::info!(
                    "[语音] 程序目录含非 ASCII，搬运模型 {} → {}",
                    src.display(),
                    r.path.display()
                );
                let app2 = app.clone();
                let mut on_progress = |done: usize, total: usize| {
                    let _ = app2.emit(
                        "speech-progress",
                        serde_json::json!({ "phase": "copy", "done": done, "total": total }),
                    );
                };
                let _guard = MODEL_COPY_LOCK.lock().unwrap_or_else(|e| e.into_inner());
                copy_dir(&src, &r.path, &mut on_progress).map_err(|e| {
                    // 搬运失败要在 UI 上明确提示，并给出建议路径，不能静默
                    let _ = app.emit(
                        "speech-error",
                        serde_json::json!({
                            "code": "COPY_FAILED",
                            "message": format!("模型搬运失败，请手动把模型放到 {}", external_base().display()),
                        }),
                    );
                    e
                })?;
            }

            if !told_copying {
                tell_copying(app, "正在加载语音模型…");
            }

            // 加载模型只验证可用性、随即释放，不常驻（Vosk 加载便宜，不常驻是合理取舍）。
            let api = api()?;
            let cpath = std::ffi::CString::new(r.path.to_string_lossy().as_bytes())
                .map_err(|_| "模型路径含非法字符".to_string())?;
            let model = unsafe { (api.model_new)(cpath.as_ptr()) };
            if model.is_null() {
                return Err(format!(
                    "语音模型加载失败：{}（文件可能不完整）",
                    r.path.display()
                ));
            }
            unsafe { (api.model_free)(model) }; // 只验可用性，随即释放
            log::info!("[语音] 模型就绪：{}", r.path.display());
            Ok(())
        }
        ENGINE_SENSEVOICE => {
            if !sv_ok {
                return Err(
                    "未找到 SenseVoice 模型（models/sense-voice 缺少 model.int8.onnx 或 tokens.txt）"
                        .to_string(),
                );
            }
            if !sherpa_present() {
                return Err("未找到 sherpa-onnx 组件（sherpa-onnx-c-api.dll）".to_string());
            }
            // 真加载一次做功耗最高的「识别器创建」验证，随后释放；
            // sherpa DLL 经由 OnceLock 常驻（与 Vosk 的 api() 同样策略）。
            // 后续 `speech_start` 不再重复付这 ~2.7s，直接进采音。
            let api = sherpa_api()?;
            let cfg_sv = SenseVoiceCfg::build(&sv_path)?;
            let recognizer = unsafe { (api.create_offline_recognizer)(cfg_sv.as_ref()) };
            if recognizer.is_null() {
                return Err(format!(
                    "SenseVoice 识别器创建失败，请检查模型文件 {}",
                    sv_path.display()
                ));
            }
            unsafe { (api.destroy_offline_recognizer)(recognizer) };
            log::info!("[语音] SenseVoice 模型就绪：{}", sv_path.display());
            Ok(())
        }
        // 理论上不会到达：pick_engine 只可能返回上面两种；留兜底避免「无匹配分支」告警。
        _ => Err("语音引擎解析失败".to_string()),
    }
}

/// 开始收音。立即返回，识别结果通过事件推回。
#[tauri::command]
pub fn speech_start(app: tauri::AppHandle) -> Result<(), String> {
    use std::sync::atomic::Ordering;
    if LISTENING.load(Ordering::Relaxed) {
        return Ok(()); // 已在收音，重复调用是空操作
    }
    let dir = prog_dir()?;
    let cfg = read_cfg();
    let (vosk_ok, _vosk_path, sv_ok, sv_path) = scan_engines(&dir, &cfg);
    let engine = pick_engine(vosk_ok, sv_ok, &cfg);
    // 降噪是否真的生效：配置开了 **且** 模型在。模型缺失时不降噪（status 里会明说）。
    let denoise = cfg.denoise && denoise_available();
    log::info!(
        "[语音] speech_start：引擎={} enabled={} 降噪={} 词表长度={} vosk模型={:?} sv模型={:?}",
        engine,
        cfg.enabled,
        denoise,
        cfg.grammar.trim().len(),
        cfg.vosk_model_path,
        cfg.sv_model_path
    );
    if !cfg.enabled {
        return Err("语音识别未开启".to_string());
    }

    // 取本引擎要用的模型路径，并做前置校验（在收音线程外完成，错误才好立即回传）。
    let model_path: PathBuf = match engine {
        ENGINE_VOSK => match resolve_model_for(&dir, &cfg) {
            Ok(r) if r.copy_from.is_none() => r.path.clone(),
            Ok(_) => return Err("语音模型尚未就绪，请先调用 speech_prepare".to_string()),
            Err(e) => {
                return Err(match e {
                    ResolveErr::UserPathNotAscii(p) => {
                        format!("MODEL_NOT_FOUND：模型路径含中文，语音组件无法读取 {}", p.display())
                    }
                    ResolveErr::UserPathInvalid(p) => {
                        format!("MODEL_NOT_FOUND：模型目录无效 {}", p.display())
                    }
                    ResolveErr::BundledMissing(p) => {
                        format!("MODEL_NOT_FOUND：未找到模型 {}", p.display())
                    }
                })
            }
        },
        ENGINE_SENSEVOICE => {
            if !sv_ok {
                return Err(
                    "MODEL_NOT_FOUND：未找到 SenseVoice 模型（models/sense-voice 缺少 model.int8.onnx 或 tokens.txt）"
                        .to_string(),
                );
            }
            if !sherpa_present() {
                return Err("DLL_LOAD_FAILED：未找到 sherpa-onnx 组件（sherpa-onnx-c-api.dll）".to_string());
            }
            sv_path.clone()
        }
        _ => return Err("语音引擎解析失败".to_string()),
    };

    LISTENING.store(true, Ordering::Relaxed);
    STOP_FLAG.store(false, Ordering::Relaxed);
    let grammar = cfg.grammar.clone();
    let app2 = app.clone();
    log::info!("[语音] speech_start：引擎={} 模型路径 = {}", engine, model_path.display());

    // 采音与识别必须丢独立线程：命令若同步跑在主线程，`cpal::Stream`/WASAPI 的
    // 阻塞轮询会把整个事件循环冻住——本工程已记录过同型 P0
    //（见 lib.rs 里 open_settings_window 的长注释：主线程等主线程 = 自锁）。
    std::thread::spawn(move || {
        let started = std::time::Instant::now();
        let _ = app2.emit(
            "speech-state",
            serde_json::json!({ "state": "listening", "message": "正在聆听…" }),
        );
        let result = if engine == ENGINE_SENSEVOICE {
            recognize_sensevoice_blocking(&app2, &model_path, denoise)
        } else {
            recognize_vosk_blocking(&app2, &model_path, &grammar, denoise)
        };
        match result {
            Ok(text) => {
                let _ = app2.emit(
                    "speech-final",
                    serde_json::json!({ "text": text, "durationMs": started.elapsed().as_millis() as u64, "engine": engine }),
                );
            }
            Err(e) => {
                let (code, msg) = classify_error(&e);
                let _ = app2.emit("speech-error", serde_json::json!({ "code": code, "message": msg }));
            }
        }
        LISTENING.store(false, std::sync::atomic::Ordering::Relaxed);
        let _ = app2.emit(
            "speech-state",
            serde_json::json!({ "state": "ready", "message": "" }),
        );
    });
    Ok(())
}

/// 停止收音并收尾。最终文本走 `speech-final` 事件，**不是本命令的返回值**。
#[tauri::command]
pub fn speech_stop() -> Result<(), String> {
    log::info!("[语音] speech_stop 被调用：设置 STOP_FLAG，LISTENING = {}", LISTENING.load(std::sync::atomic::Ordering::Relaxed));
    STOP_FLAG.store(true, std::sync::atomic::Ordering::Relaxed);
    Ok(())
}

/// 把底层错误映射成前端认识的错误码（见前端接入文档 4.2）。
///
/// 各分支用**前缀标记**判定，而不是猜错误文案：底层错误串由本文件自己拼，
/// 所以在产生处就打上标记，这里只做分类，不去 match 中文描述——
/// 否则改一句文案就会让错误码静默失效。
fn classify_error(e: &str) -> (&'static str, String) {
    if e.starts_with("MIC_ROLE") {
        (
            "MIC_UNAVAILABLE",
            "未检测到可用麦克风，请检查设备与系统隐私设置".to_string(),
        )
    } else if e.starts_with("MIC_INIT") {
        (
            "MIC_PERMISSION",
            "无法使用麦克风，请在「设置 → 隐私 → 麦克风」中允许桌面应用访问".to_string(),
        )
    } else if e.starts_with("MODEL_NOT_FOUND") {
        (
            "MODEL_NOT_FOUND",
            "语音模型不存在或文件不完整，请在设置里检查模型位置".to_string(),
        )
    } else if e.starts_with("MODEL") {
        ("MODEL_LOAD_FAILED", e.to_string())
    } else {
        // 不吞原始信息：未知错误原样透出，便于真机排障
        ("MODEL_LOAD_FAILED", e.to_string())
    }
}

/// 采音 + 识别主循环（跑在独立线程）。
///
/// 返回最终识别文本。
fn recognize_blocking(app: &tauri::AppHandle, model_path: &Path, grammar: &str) -> Result<String, String> {
    // 占位：采音与识别在下一步接入。此处先只验证模型能建起来。
    let api = api()?;
    let cpath = std::ffi::CString::new(model_path.to_string_lossy().as_bytes())
        .map_err(|_| "MODEL：路径含非法字符".to_string())?;
    let model = unsafe { (api.model_new)(cpath.as_ptr()) };
    if model.is_null() {
        log::error!(
            "[语音] model_new 返回 null → 模型加载失败，路径 = {}",
            model_path.display()
        );
        return Err(format!("MODEL：加载失败 {}", model_path.display()));
    }
    log::info!(
        "[语音] model_new 成功（指针 {:p}），模型路径 = {}",
        model,
        model_path.display()
    );

    // 建识别器：配了词表就用受限词表（课堂场景精度提升明显）
    let rec = if grammar.trim().is_empty() {
        unsafe { (api.recognizer_new)(model, SAMPLE_RATE) }
    } else {
        let cg = std::ffi::CString::new(grammar).map_err(|_| "词表含非法字符".to_string())?;
        unsafe { (api.recognizer_new_grm)(model, SAMPLE_RATE, cg.as_ptr()) }
    };
    if rec.is_null() {
        log::error!("[语音] recognizer_new 返回 null → 识别器创建失败");
        unsafe { (api.model_free)(model) };
        return Err("MODEL：识别器创建失败".to_string());
    }
    log::info!(
        "[语音] recognizer_new 成功（指针 {:p}），SAMPLE_RATE = {}",
        rec,
        SAMPLE_RATE
    );

    let app2 = app.clone();
    // 缓存最近一次非空 partial：Vosk 的 final_result 在「短句未达句末边界」时常返回空串，
    // 而用户点 ✕/✓ 停录时说话内容其实还停在 partial 里。停录后用 final、空则退回 last partial，
    // 保证识别结果一定能落到输入框（修复「打勾后内容没进输入框」）。
    let last_partial = std::rc::Rc::new(std::cell::RefCell::new(String::new()));
    let lp2 = last_partial.clone();
    let result = run_capture(rec, api, &move |partial: &str| {
        if !partial.is_empty() {
            *lp2.borrow_mut() = partial.to_string();
            let _ = app2.emit("speech-partial", serde_json::json!({ "text": partial }));
        }
    });

    let final_raw = unsafe {
        let p = (api.final_result)(rec);
        if p.is_null() {
            String::new()
        } else {
            std::ffi::CStr::from_ptr(p).to_string_lossy().to_string()
        }
    };
    log::info!("[语音] final_result 原始 JSON = {:?}", final_raw);
    let text = extract_text_str(&final_raw);
    let _ = result; // 采音错误不吞掉最终结果：能出多少算多少
    unsafe {
        (api.recognizer_free)(rec);
        (api.model_free)(model);
    }
    let final_text = if text.trim().is_empty() {
        last_partial.borrow().clone()
    } else {
        text
    };
    log::info!(
        "[语音] 识别结束：final 文本长度 = {}，last_partial 长度 = {}，最终采用文本前 40 字 = {:?}",
        final_text.len(),
        last_partial.borrow().len(),
        final_text.chars().take(40).collect::<String>()
    );
    Ok(final_text)
}

/// 把 f32 采样线性重采样到 16 kHz。
///
/// 设备常给 44.1/48 kHz，而 Vosk 只吃 16 kHz。用线性插值而非专业重采样器：
/// 语音识别对这点高频损失不敏感，而线性插值只有几行、没有状态、不会引入延迟。
struct Resampler {
    ratio: f64,
    /// 上一批的最后一个样本（跨批次插值用，不丢边界样本）
    last: f32,
    /// 当前批内的读位置（小数部分保留，保证相位连续）
    pos: f64,
}

impl Resampler {
    fn new(from_rate: u32, to_rate: u32) -> Self {
        Self {
            ratio: from_rate as f64 / to_rate as f64,
            last: 0.0,
            pos: 0.0,
        }
    }

    fn process(&mut self, input: &[f32], out: &mut Vec<f32>) {
        if input.is_empty() {
            return;
        }
        // 把上一批的尾巴接在前面，这样插值不会在批次交界处断裂
        let mut buf: Vec<f32> = Vec::with_capacity(input.len() + 1);
        buf.push(self.last);
        buf.extend_from_slice(input);

        while self.pos < (buf.len() - 1) as f64 {
            let i = self.pos.floor() as usize;
            let frac = (self.pos - i as f64) as f32;
            out.push(buf[i] + (buf[i + 1] - buf[i]) * frac);
            self.pos += self.ratio;
        }
        self.pos -= (buf.len() - 1) as f64;
        self.last = input[input.len() - 1];
    }
}

/// 整段重采样（线性插值）。源与目标采样率相同则原样返回，避免白付开销。
fn resample(samples: &[f32], from: u32, to: u32) -> Vec<f32> {
    if from == to {
        return samples.to_vec();
    }
    let mut rs = Resampler::new(from, to);
    // 容量按比例预估；`+1` 兜住取整误差
    let mut out = Vec::with_capacity((samples.len() as u64 * to as u64 / from as u64) as usize + 1);
    rs.process(samples, &mut out);
    out
}

/// 采样格式的两种可能（WASAPI 共享模式实际只会给这两种）。
enum SampleKind {
    F32,
    I16,
    I32,
}

/// 从 `WAVEFORMATEX`（可能是 `WAVEFORMATEXTENSIBLE`）解析通道数、采样率与样本类型。
///
/// **注意 `WAVEFORMATEX` 是 `packed(1)` 的**，字段不能直接取引用，
/// 必须 `read_unaligned`，否则在严格对齐下会读出垃圾值。
///
/// `WAVE_FORMAT_EXTENSIBLE`(0xFFFE) 时真实格式在扩展部分的 `SubFormat` GUID 里，
/// 只比对 `wFormatTag` 会把浮点格式误判成 PCM——那样识别结果会全是噪声。
unsafe fn parse_format(
    p: *const windows::Win32::Media::Audio::WAVEFORMATEX,
) -> Result<(u16, u32, SampleKind), String> {
    use windows::Win32::Media::Audio::WAVEFORMATEX;
    if p.is_null() {
        return Err("MIC_INIT：设备未返回音频格式".to_string());
    }
    let channels = std::ptr::read_unaligned(std::ptr::addr_of!((*p).nChannels));
    let rate = std::ptr::read_unaligned(std::ptr::addr_of!((*p).nSamplesPerSec));
    let tag = std::ptr::read_unaligned(std::ptr::addr_of!((*p).wFormatTag));

    let kind = if tag == 0xFFFE {
        // WAVE_FORMAT_EXTENSIBLE
        #[repr(C, packed(1))]
        struct Ext {
            format: WAVEFORMATEX,
            samples: u16,
            channel_mask: u32,
            sub_format: windows::core::GUID,
        }
        let ext = p as *const Ext;
        let guid = std::ptr::read_unaligned(std::ptr::addr_of!((*ext).sub_format));
        // 规范值来源：Windows SDK `ksmedia.h`
        //   KSDATAFORMAT_SUBTYPE_IEEE_FLOAT = 00000003-0000-0010-8000-00AA00389B71
        //   KSDATAFORMAT_SUBTYPE_PCM        = 00000001-0000-0010-8000-00AA00389B71
        const FLOAT: windows::core::GUID =
            windows::core::GUID::from_u128(0x0000_0003_0000_0010_8000_00AA00389B71);
        const PCM: windows::core::GUID =
            windows::core::GUID::from_u128(0x0000_0001_0000_0010_8000_00AA00389B71);
        if guid == FLOAT {
            SampleKind::F32
        } else if guid == PCM {
            SampleKind::I16
        } else {
            return Err(format!(
                "MIC_INIT：不支持的采样格式 GUID {guid:?}（仅支持 32 位浮点与 16 位整数）"
            ));
        }
    } else if tag == 3 {
        // WAVE_FORMAT_IEEE_FLOAT
        SampleKind::F32
    } else if tag == 1 {
        // WAVE_FORMAT_PCM：按位深区分。32 位整数 PCM 极常见（很多声卡默认），
        // 必须单独处理——否则当成 i16 读会丢高 16 位，喂给 Vosk 的是错乱数据 → 识别全空。
        let bits = std::ptr::read_unaligned(std::ptr::addr_of!((*p).wBitsPerSample));
        if bits == 32 {
            SampleKind::I32
        } else {
            SampleKind::I16
        }
    } else {
        return Err(format!(
            "MIC_INIT：不支持的采样格式 wFormatTag={tag}（仅支持 PCM 与 IEEE_FLOAT）"
        ));
    };

    if channels == 0 || rate == 0 {
        return Err("MIC_INIT：设备返回的音频格式不完整".to_string());
    }
    Ok((channels, rate, kind))
}

/// 用 WASAPI 采音并把音频喂进识别器。
///
/// 采音线程自己持有全部 COM 对象：`IAudioClient` 等都不是 `Send`，
/// 跨线程搬会编译不过（也不安全）。线程退出时对象自动释放。
fn run_capture(
    rec: *mut VoskRecognizer,
    api: &'static Api,
    on_partial: &dyn Fn(&str),
) -> Result<(), String> {
    use windows::Win32::Media::Audio::{
        eCapture, eConsole, IAudioCaptureClient, IAudioClient, IMMDeviceEnumerator,
        MMDeviceEnumerator, AUDCLNT_SHAREMODE_SHARED,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
        COINIT_MULTITHREADED,
    };

    unsafe {
        // MTA：本线程不做界面，MTA 最省事。返回 S_FALSE 表示本线程已初始化过，也算成功。
        let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
        if hr.is_err() {
            return Err(format!("MIC_INIT：COM 初始化失败 {hr:?}"));
        }

        // 闭包式收尾，保证任何 return 路径都会 CoUninitialize
        let out = (|| -> Result<String, String> {
            let enumerator: IMMDeviceEnumerator =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
                    .map_err(|e| format!("MIC_INIT：创建音频设备枚举器失败 {e}"))?;

            let device = enumerator
                .GetDefaultAudioEndpoint(eCapture, eConsole)
                .map_err(|e| {
                    format!("MIC_ROLE：未找到默认录音设备（错误码 {e}）；请确认已插好麦克风")
                })?;

            let client: IAudioClient = device
                .Activate(CLSCTX_ALL, None)
                .map_err(|e| format!("MIC_INIT：打开录音设备失败 {e}"))?;

            let fmt = client
                .GetMixFormat()
                .map_err(|e| format!("MIC_INIT：读取设备音频格式失败 {e}"))?;
            let (channels, rate, kind) = parse_format(fmt)?;
            let bits =
                std::ptr::read_unaligned(std::ptr::addr_of!((*fmt).wBitsPerSample));

            // 缓冲 200ms、周期 50ms：够稳，又不会让 partial 结果憋太久
            let init = client.Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                0,
                200_0000,
                0,
                fmt,
                None,
            );
            CoTaskMemFree(Some(fmt as *const core::ffi::c_void));
            init.map_err(|e| format!("MIC_INIT：初始化录音失败 {e}"))?;

            let capture: IAudioCaptureClient = client
                .GetService()
                .map_err(|e| format!("MIC_INIT：获取录音捕获接口失败 {e}"))?;

            client
                .Start()
                .map_err(|e| format!("MIC_INIT：启动录音失败 {e}"))?;
            log::info!(
                "[语音] 采音已启动：{rate} Hz / {channels} 声道 / {} / {bits} bit",
                match kind {
                    SampleKind::F32 => "f32",
                    SampleKind::I16 => "i16",
                    SampleKind::I32 => "i32",
                }
            );

            let mut rs = Resampler::new(rate, SAMPLE_RATE as u32);
            let mut mono: Vec<f32> = Vec::new();
            let mut pcm16k: Vec<f32> = Vec::new();
            let mut last_partial = String::new();
            let mut next_partial = std::time::Instant::now();
            // —— 诊断计数器 ——
            let mut fed_samples: u64 = 0;
            let mut first_fed = false;
            let mut partial_count = 0u32;
            // 「0 帧→有帧」的恢复次数。用于给恢复日志降噪（只打前几次，结束汇总）。
            let mut recovered = 0u64;
            // 「采音中」诊断日志节流：按时间而非批次计数，避免设备供数包大小不同导致频率失控。
            let mut next_diag = std::time::Instant::now();

            // 轮询循环。50ms 一次，本线程独占，不影响界面。
            let mut zero_frame_iter = 0u32;
            while !STOP_FLAG.load(std::sync::atomic::Ordering::Relaxed) {
                let mut data: *mut u8 = std::ptr::null_mut();
                let mut frames: u32 = 0;
                let mut flags: u32 = 0;
                let ok = capture.GetBuffer(&mut data, &mut frames, &mut flags, None, None);
                if ok.is_err() || frames == 0 {
                    drop(ok);
                    zero_frame_iter += 1;
                    // 看门狗：连续长时间拿不到音频帧 → WASAPI 没真正在采音（典型表现：采音已启动但数据永远是 0 帧）
                    if zero_frame_iter == 200 {
                        log::warn!(
                            "[语音] 连续 200 次 GetBuffer 返回 0 帧（约 4 秒）：WASAPI 未真正采到音频，请检查默认输入设备 / 隐私授权"
                        );
                    }
                    std::thread::sleep(std::time::Duration::from_millis(20));
                    continue;
                }
                if zero_frame_iter != 0 {
                    // 只记前几次恢复：这个分支在正常采音里**会反复触发**（设备按小包供数），
                    // 每次都打会把日志刷爆、还带来持续的写盘开销。
                    // 留前 3 次足以确认"采音确实在跑"，其余静默。
                    recovered += 1;
                    if recovered <= 3 {
                        log::info!(
                            "[语音] GetBuffer 恢复拿到 {} 帧（之前 0 帧累计 {} 次）",
                            frames,
                            zero_frame_iter
                        );
                    }
                    zero_frame_iter = 0;
                }

                // AUDCLNT_BUFFERFLAGS_SILENT(2) = 本包是静音，data 内容无意义
                let silent = (flags & 2) != 0;
                let ch = channels as usize;
                mono.clear();
                if !silent && !data.is_null() {
                    match kind {
                        SampleKind::F32 => {
                            let src = std::slice::from_raw_parts(data as *const f32, frames as usize * ch);
                            for f in src.chunks_exact(ch) {
                                mono.push(f.iter().sum::<f32>() / ch as f32);
                            }
                        }
                        SampleKind::I16 => {
                            let src = std::slice::from_raw_parts(data as *const i16, frames as usize * ch);
                            for f in src.chunks_exact(ch) {
                                let s: f32 =
                                    f.iter().map(|&v| v as f32 / 32768.0).sum::<f32>() / ch as f32;
                                mono.push(s);
                            }
                        }
                        SampleKind::I32 => {
                            let src = std::slice::from_raw_parts(data as *const i32, frames as usize * ch);
                            for f in src.chunks_exact(ch) {
                                let s: f32 =
                                    f.iter().map(|&v| v as f32 / 2147483648.0).sum::<f32>() / ch as f32;
                                mono.push(s);
                            }
                        }
                    }
                } else {
                    mono.resize(frames as usize, 0.0);
                }
                let _ = capture.ReleaseBuffer(frames);

                pcm16k.clear();
                rs.process(&mono, &mut pcm16k);
                if pcm16k.is_empty() {
                    continue;
                }

                // 诊断：本批能量（此刻仍是 [-1,1] 归一化尺度，便于判读真实音量）
                let batch_rms = (pcm16k
                    .iter()
                    .map(|&x| (x as f64) * (x as f64))
                    .sum::<f64>()
                    / pcm16k.len().max(1) as f64)
                    .sqrt();
                let batch_peak = pcm16k.iter().map(|&x| x.abs()).fold(0.0f32, f32::max);

                // ⚠️ 关键铁律：Vosk 的 accept_waveform_f **不做归一化**。
                // 源码 `Recognizer::AcceptWaveform(const float*)` 原样拷贝 float，
                // 与 char*/short* 版本同域，期望 **int16 幅度范围 [-32768, 32767]**。
                // 我们的 pcm16k 是 [-1,1] 归一化 float，直接喂会比训练尺度小 32768 倍
                // → Vosk 听来是静音 → 识别结果恒为空（{"partial":""} / {"text":""}）。
                // 必须 ×32768 拉回 int16 尺度。
                for s in pcm16k.iter_mut() {
                    *s *= 32768.0;
                }

                let ret = (api.accept_waveform_f)(
                    rec,
                    pcm16k.as_ptr(),
                    pcm16k.len() as i32,
                );
                if ret < 0 {
                    log::error!(
                        "[语音] accept_waveform_f 返回负数（解码失败），已喂样本数 = {}",
                        fed_samples
                    );
                    return Err("MODEL：解码出错（音频流异常）".to_string());
                }
                fed_samples += pcm16k.len() as u64;
                if !first_fed {
                    first_fed = true;
                    log::info!(
                        "[语音] 首次成功喂入音频：本次 {} 样本（{} 秒@16k），设备 {}/{}ch/{}",
                        pcm16k.len(),
                        pcm16k.len() as f32 / SAMPLE_RATE,
                        rate,
                        channels,
                        match kind {
                            SampleKind::F32 => "f32",
                            SampleKind::I16 => "i16",
                            SampleKind::I32 => "i32",
                        }
                    );
                }
                if next_diag.elapsed().as_secs() >= 3 {
                    next_diag = std::time::Instant::now();
                    log::info!(
                        "[语音] 采音中：累计已喂 {} 样本（约 {} 秒@16k），本批 RMS={:.6} peak={:.4}（归一化尺度）",
                        fed_samples,
                        fed_samples as f32 / SAMPLE_RATE,
                        batch_rms,
                        batch_peak
                    );
                }

                // 节流推增量结果：每秒最多 5 次，避免把 IPC 刷爆
                if next_partial.elapsed().as_millis() > 0 {
                    let raw_ptr = (api.partial_result)(rec);
                    let raw_s = if raw_ptr.is_null() {
                        String::new()
                    } else {
                        std::ffi::CStr::from_ptr(raw_ptr).to_string_lossy().to_string()
                    };
                    if partial_count < 8 {
                        log::info!("[语音] partial#{} 原始 JSON = {:?}", partial_count, raw_s);
                    }
                    let p = extract_text_str(&raw_s);
                    if !p.is_empty() && p != last_partial {
                        last_partial = p.clone();
                        partial_count += 1;
                        if partial_count <= 5 {
                            log::info!("[语音] partial#{partial_count} 提取文本 = {:?}", p);
                        }
                        on_partial(&p);
                    }
                    next_partial = std::time::Instant::now() + std::time::Duration::from_millis(200);
                }
            }

            let _ = client.Stop();
            log::info!(
                "[语音] 采音循环结束：累计喂入 {} 样本（约 {} 秒@16k），partial 产出次数 = {}，0帧恢复次数 = {}",
                fed_samples,
                fed_samples as f32 / SAMPLE_RATE,
                partial_count,
                recovered
            );
            Ok(String::new())
        })();

        CoUninitialize();
        out.map(|_| ())
    }
}

// ─────────────────────────────────────────────────────────────
// sherpa-onnx C API 绑定（动态解析，无链接期依赖）
//
// SenseVoice 在 sherpa-onnx 里走 **OFFLINE（非流式）识别器**：采完整段音频，
// 一次性 AcceptWaveformOffline + DecodeOfflineStream + 取结果。这与定稿完全一致
// （SenseVoice 不推增量 partial，只在结束时给最终文本；标点 + ITN 由模型自带）。
//
// 结构体布局严格对齐 `sherpa-onnx/c-api/c-api.h`（离线部分）。改之前务必对照头文件：
// 字段或顺序错一格，建识别器时就是内存错乱 → 崩。所有子结构体嵌套顺序与 c-api.h 一致。
// ─────────────────────────────────────────────────────────────

#[repr(C)]
pub struct SherpaOfflineRecognizer {
    _private: [u8; 0],
}
#[repr(C)]
pub struct SherpaOfflineStream {
    _private: [u8; 0],
}
// 只需要读 `text`（第一个字段，与 c-api.h 一致），后续字段不关心。
// 只读第一个字段，且 C 保证 text 在偏移 0，Rust 读偏移 0 安全。
#[repr(C)]
pub struct SherpaOfflineResult {
    text: *const std::ffi::c_char,
}

#[repr(C)]
struct SherpaFeatureConfig {
    sample_rate: i32,
    feature_dim: i32,
}
#[repr(C)]
struct SherpaOfflineTransducerModelConfig {
    encoder: *const std::ffi::c_char,
    decoder: *const std::ffi::c_char,
    joiner: *const std::ffi::c_char,
}
#[repr(C)]
struct SherpaOfflineParaformerModelConfig {
    model: *const std::ffi::c_char,
}
#[repr(C)]
struct SherpaOfflineNemoEncDecCtcModelConfig {
    model: *const std::ffi::c_char,
}
#[repr(C)]
struct SherpaOfflineWhisperModelConfig {
    encoder: *const std::ffi::c_char,
    decoder: *const std::ffi::c_char,
    language: *const std::ffi::c_char,
    task: *const std::ffi::c_char,
    tail_paddings: i32,
    enable_token_timestamps: i32,
    enable_segment_timestamps: i32,
}
#[repr(C)]
struct SherpaOfflineTdnnModelConfig {
    model: *const std::ffi::c_char,
}
#[repr(C)]
struct SherpaOfflineSenseVoiceModelConfig {
    model: *const std::ffi::c_char,
    language: *const std::ffi::c_char,
    use_itn: i32,
}
#[repr(C)]
struct SherpaOfflineMoonshineModelConfig {
    preprocessor: *const std::ffi::c_char,
    encoder: *const std::ffi::c_char,
    uncached_decoder: *const std::ffi::c_char,
    cached_decoder: *const std::ffi::c_char,
    merged_decoder: *const std::ffi::c_char,
}
#[repr(C)]
struct SherpaOfflineFireRedAsrModelConfig {
    encoder: *const std::ffi::c_char,
    decoder: *const std::ffi::c_char,
}
#[repr(C)]
struct SherpaOfflineDolphinModelConfig {
    model: *const std::ffi::c_char,
}
#[repr(C)]
struct SherpaOfflineZipformerCtcModelConfig {
    model: *const std::ffi::c_char,
}
#[repr(C)]
struct SherpaOfflineCanaryModelConfig {
    encoder: *const std::ffi::c_char,
    decoder: *const std::ffi::c_char,
    src_lang: *const std::ffi::c_char,
    tgt_lang: *const std::ffi::c_char,
    use_pnc: i32,
}
#[repr(C)]
struct SherpaOfflineWenetCtcModelConfig {
    model: *const std::ffi::c_char,
}
#[repr(C)]
struct SherpaOfflineOmnilingualAsrCtcModelConfig {
    model: *const std::ffi::c_char,
}
#[repr(C)]
struct SherpaOfflineMedAsrCtcModelConfig {
    model: *const std::ffi::c_char,
}
#[repr(C)]
struct SherpaOfflineFunASRNanoModelConfig {
    encoder_adaptor: *const std::ffi::c_char,
    llm: *const std::ffi::c_char,
    embedding: *const std::ffi::c_char,
    tokenizer: *const std::ffi::c_char,
    system_prompt: *const std::ffi::c_char,
    user_prompt: *const std::ffi::c_char,
    max_new_tokens: i32,
    temperature: f32,
    top_p: f32,
    seed: i32,
    language: *const std::ffi::c_char,
    itn: i32,
    hotwords: *const std::ffi::c_char,
}
#[repr(C)]
struct SherpaOfflineFireRedAsrCtcModelConfig {
    model: *const std::ffi::c_char,
}
#[repr(C)]
struct SherpaOfflineQwen3ASRModelConfig {
    conv_frontend: *const std::ffi::c_char,
    encoder: *const std::ffi::c_char,
    decoder: *const std::ffi::c_char,
    tokenizer: *const std::ffi::c_char,
    max_total_len: i32,
    max_new_tokens: i32,
    temperature: f32,
    top_p: f32,
    seed: i32,
    hotwords: *const std::ffi::c_char,
}
#[repr(C)]
struct SherpaOfflineCohereTranscribeModelConfig {
    encoder: *const std::ffi::c_char,
    decoder: *const std::ffi::c_char,
    language: *const std::ffi::c_char,
    use_punct: i32,
    use_itn: i32,
}
#[repr(C)]
struct SherpaOfflineLMConfig {
    model: *const std::ffi::c_char,
    scale: f32,
}
#[repr(C)]
struct SherpaHomophoneReplacerConfig {
    dict_dir: *const std::ffi::c_char,
    lexicon: *const std::ffi::c_char,
    rule_fsts: *const std::ffi::c_char,
}
#[repr(C)]
struct SherpaOfflineModelConfig {
    transducer: SherpaOfflineTransducerModelConfig,
    paraformer: SherpaOfflineParaformerModelConfig,
    nemo_ctc: SherpaOfflineNemoEncDecCtcModelConfig,
    whisper: SherpaOfflineWhisperModelConfig,
    tdnn: SherpaOfflineTdnnModelConfig,
    tokens: *const std::ffi::c_char,
    num_threads: i32,
    debug: i32,
    provider: *const std::ffi::c_char,
    model_type: *const std::ffi::c_char,
    modeling_unit: *const std::ffi::c_char,
    bpe_vocab: *const std::ffi::c_char,
    telespeech_ctc: *const std::ffi::c_char,
    sense_voice: SherpaOfflineSenseVoiceModelConfig,
    moonshine: SherpaOfflineMoonshineModelConfig,
    fire_red_asr: SherpaOfflineFireRedAsrModelConfig,
    dolphin: SherpaOfflineDolphinModelConfig,
    zipformer_ctc: SherpaOfflineZipformerCtcModelConfig,
    canary: SherpaOfflineCanaryModelConfig,
    wenet_ctc: SherpaOfflineWenetCtcModelConfig,
    omnilingual: SherpaOfflineOmnilingualAsrCtcModelConfig,
    medasr: SherpaOfflineMedAsrCtcModelConfig,
    funasr_nano: SherpaOfflineFunASRNanoModelConfig,
    fire_red_asr_ctc: SherpaOfflineFireRedAsrCtcModelConfig,
    qwen3_asr: SherpaOfflineQwen3ASRModelConfig,
    cohere_transcribe: SherpaOfflineCohereTranscribeModelConfig,
}
#[repr(C)]
struct SherpaOfflineRecognizerConfig {
    feat_config: SherpaFeatureConfig,
    model_config: SherpaOfflineModelConfig,
    lm_config: SherpaOfflineLMConfig,
    decoding_method: *const std::ffi::c_char,
    max_active_paths: i32,
    hotwords_file: *const std::ffi::c_char,
    hotwords_score: f32,
    rule_fsts: *const std::ffi::c_char,
    rule_fars: *const std::ffi::c_char,
    blank_penalty: f32,
    hr: SherpaHomophoneReplacerConfig,
}

// ── GTCRN 降噪（离线语音增强）结构体（c-api.h L4107–4212）──────────────
// 命名沿用既有约定：C 的 `SherpaOnnxX` ↔ Rust 的 `SherpaX`
//（tools/ffi_layout_check.py 就按这个映射机械比对布局，别改成简写）。

/// GTCRN 降噪模型配置（c-api.h L4107）。
#[repr(C)]
struct SherpaOfflineSpeechDenoiserGtcrnModelConfig {
    model: *const std::ffi::c_char,
}

/// DPDFNet 降噪模型配置（c-api.h L4113）。
///
/// 🔴 **不可省略**：它在 `SherpaOfflineSpeechDenoiserModelConfig` 里排在 `provider` 之后，
/// 漏掉会让结构体变小、后续字段偏移错位。我们只用 GTCRN，DPDFNet 占位全 0 即可。
#[repr(C)]
struct SherpaOfflineSpeechDenoiserDpdfNetModelConfig {
    model: *const std::ffi::c_char,
    attenuation_limit_db: f32,
}

/// 降噪模型配置（c-api.h L4133）。
#[repr(C)]
struct SherpaOfflineSpeechDenoiserModelConfig {
    gtcrn: SherpaOfflineSpeechDenoiserGtcrnModelConfig,
    num_threads: i32,
    debug: i32,
    provider: *const std::ffi::c_char,
    dpdfnet: SherpaOfflineSpeechDenoiserDpdfNetModelConfig,
}

/// 降噪总配置（c-api.h L4147）。
#[repr(C)]
struct SherpaOfflineSpeechDenoiserConfig {
    model: SherpaOfflineSpeechDenoiserModelConfig,
}

/// 降噪结果（c-api.h L4198）。
///
/// `samples` 指向 C 侧分配的内存，用完必须调 `SherpaOnnxDestroyDenoisedAudio` 释放，
/// **不要自己 free**。`sample_rate` 是**输出**采样率——GTCRN 恒输出 16kHz，
/// 即便输入给 48kHz 也会被内部降采样，所以必须读它、不能假设与输入相同。
#[repr(C)]
struct SherpaDenoisedAudio {
    samples: *const f32,
    n: i32,
    sample_rate: i32,
}

/// 不透明降噪器句柄（c-api.h L4153，零尺寸占位）。
#[repr(C)]
struct SherpaOfflineSpeechDenoiser {
    _private: [u8; 0],
}

/// 从 `sherpa-onnx-c-api.dll` 解析出来的函数表。
struct SherpaApi {
    create_offline_recognizer:
        unsafe extern "C" fn(*const SherpaOfflineRecognizerConfig) -> *const SherpaOfflineRecognizer,
    destroy_offline_recognizer: unsafe extern "C" fn(*const SherpaOfflineRecognizer),
    create_offline_stream:
        unsafe extern "C" fn(*const SherpaOfflineRecognizer) -> *const SherpaOfflineStream,
    destroy_offline_stream: unsafe extern "C" fn(*const SherpaOfflineStream),
    accept_waveform_offline:
        unsafe extern "C" fn(*const SherpaOfflineStream, i32, *const f32, i32),
    decode_offline_stream:
        unsafe extern "C" fn(*const SherpaOfflineRecognizer, *const SherpaOfflineStream),
    get_offline_stream_result:
        unsafe extern "C" fn(*const SherpaOfflineStream) -> *const SherpaOfflineResult,
    destroy_offline_recognizer_result: unsafe extern "C" fn(*const SherpaOfflineResult),
    // ── GTCRN 降噪（离线语音增强）──
    create_offline_speech_denoiser: unsafe extern "C" fn(
        *const SherpaOfflineSpeechDenoiserConfig,
    ) -> *const SherpaOfflineSpeechDenoiser,
    destroy_offline_speech_denoiser: unsafe extern "C" fn(*const SherpaOfflineSpeechDenoiser),
    offline_speech_denoiser_get_sample_rate:
        unsafe extern "C" fn(*const SherpaOfflineSpeechDenoiser) -> i32,
    offline_speech_denoiser_run: unsafe extern "C" fn(
        *const SherpaOfflineSpeechDenoiser,
        *const f32,
        i32,
        i32,
    ) -> *const SherpaDenoisedAudio,
    destroy_denoised_audio: unsafe extern "C" fn(*const SherpaDenoisedAudio),
}

unsafe fn sherpa_sym(
    module: *mut core::ffi::c_void,
    name: &str,
) -> Option<*const core::ffi::c_void> {
    let cname = std::ffi::CString::new(name).ok()?;
    windows::Win32::System::LibraryLoader::GetProcAddress(
        windows::Win32::Foundation::HMODULE(module),
        windows::core::PCSTR(cname.as_ptr() as *const u8),
    )
    .map(|f| f as *const core::ffi::c_void)
}

impl SherpaApi {
    /// 加载 `sherpa-onnx-c-api.dll` 并解析全部所需符号。
    ///
    /// 与 Vosk 的 `Api::load` 同风格：DLL 从 exe 同级 `SHERPA_LIB_SUBDIR` 目录加载，
    /// 用 `LOAD_WITH_ALTERED_SEARCH_PATH` 让它的兄弟 DLL（onnxruntime 等）也优先同目录找。
    fn load() -> Result<Self, String> {
        use windows::Win32::System::LibraryLoader::{
            GetModuleHandleW, LoadLibraryExW, LOAD_WITH_ALTERED_SEARCH_PATH,
        };
        let dir = prog_dir().map_err(|e| e)?;
        let dll = dir.join(SHERPA_LIB_SUBDIR).join("sherpa-onnx-c-api.dll");
        if !dll.exists() {
            return Err(format!(
                "DLL_LOAD_FAILED：未找到 sherpa-onnx 组件 {}",
                dll.display()
            ));
        }
        let module = unsafe {
            match GetModuleHandleW(windows::core::w!("sherpa-onnx-c-api.dll")) {
                Ok(h) if !h.is_invalid() => h.0,
                _ => {
                    let wide = to_wide(&dll);
                    match LoadLibraryExW(
                        windows::core::PCWSTR(wide.as_ptr()),
                        None,
                        LOAD_WITH_ALTERED_SEARCH_PATH,
                    ) {
                        Ok(h) => h.0,
                        Err(e) => {
                            return Err(format!(
                                "DLL_LOAD_FAILED：加载 sherpa-onnx-c-api.dll 失败：{}（路径 {}）",
                                e,
                                dll.display()
                            ))
                        }
                    }
                }
            }
        };
        let s = |name: &str| -> Result<*const core::ffi::c_void, String> {
            unsafe { sherpa_sym(module, name) }
                .ok_or_else(|| format!("DLL_LOAD_FAILED：sherpa 缺少导出符号 {name}"))
        };
        // 每个符号从 *const c_void 转成具体函数指针；第二个类型由字段类型推断。
        let api = unsafe {
            SherpaApi {
                create_offline_recognizer: std::mem::transmute::<*const core::ffi::c_void, _>(
                    s("SherpaOnnxCreateOfflineRecognizer")?,
                ),
                destroy_offline_recognizer: std::mem::transmute::<*const core::ffi::c_void, _>(
                    s("SherpaOnnxDestroyOfflineRecognizer")?,
                ),
                create_offline_stream: std::mem::transmute::<*const core::ffi::c_void, _>(
                    s("SherpaOnnxCreateOfflineStream")?,
                ),
                destroy_offline_stream: std::mem::transmute::<*const core::ffi::c_void, _>(
                    s("SherpaOnnxDestroyOfflineStream")?,
                ),
                accept_waveform_offline: std::mem::transmute::<*const core::ffi::c_void, _>(
                    s("SherpaOnnxAcceptWaveformOffline")?,
                ),
                decode_offline_stream: std::mem::transmute::<*const core::ffi::c_void, _>(
                    s("SherpaOnnxDecodeOfflineStream")?,
                ),
                get_offline_stream_result: std::mem::transmute::<*const core::ffi::c_void, _>(
                    s("SherpaOnnxGetOfflineStreamResult")?,
                ),
                destroy_offline_recognizer_result: std::mem::transmute::<*const core::ffi::c_void, _>(
                    s("SherpaOnnxDestroyOfflineRecognizerResult")?,
                ),
                create_offline_speech_denoiser: std::mem::transmute::<*const core::ffi::c_void, _>(
                    s("SherpaOnnxCreateOfflineSpeechDenoiser")?,
                ),
                destroy_offline_speech_denoiser:
                    std::mem::transmute::<*const core::ffi::c_void, _>(
                        s("SherpaOnnxDestroyOfflineSpeechDenoiser")?,
                    ),
                offline_speech_denoiser_get_sample_rate:
                    std::mem::transmute::<*const core::ffi::c_void, _>(
                        s("SherpaOnnxOfflineSpeechDenoiserGetSampleRate")?,
                    ),
                offline_speech_denoiser_run: std::mem::transmute::<*const core::ffi::c_void, _>(
                    s("SherpaOnnxOfflineSpeechDenoiserRun")?,
                ),
                destroy_denoised_audio: std::mem::transmute::<*const core::ffi::c_void, _>(
                    s("SherpaOnnxDestroyDenoisedAudio")?,
                ),
            }
        };
        log::info!("[语音] sherpa-onnx-c-api.dll 已加载，全部符号解析成功");
        Ok(api)
    }
}

fn sherpa_api() -> Result<&'static SherpaApi, String> {
    static API: OnceLock<Result<SherpaApi, String>> = OnceLock::new();
    let res = API.get_or_init(SherpaApi::load);
    match res {
        Ok(a) => Ok(a),
        Err(e) => {
            log::error!("[语音] sherpa-onnx-c-api.dll 加载失败：{e}");
            Err(e.clone())
        }
    }
}

/// 持有 SenseVoice 识别器配置所需的全部 `CString`，**防止悬垂指针**。
///
/// `SherpaOfflineRecognizerConfig` 里大量 `const char*` 字段指向这些 CString；
/// 若把 CString 留在局部变量里、config 返回后就悬了。故用本结构体把
/// "CString 所有权" 和 "填好的 config" 绑在一起，通过 [`as_ref`] 把 config 借出去。
///
/// 前 5 个字段仅用于「持有 CString 所有权、保证指针生命周期」——`build` 内通过它们的
/// `.as_ptr()` 把地址写进 `raw`，之后字段本身不再被读取（被编译器判为 dead_code）。
/// 这是刻意设计，故 `#[allow(dead_code)]`。
#[allow(dead_code)]
struct SenseVoiceCfg {
    model: std::ffi::CString,
    tokens: std::ffi::CString,
    lang: std::ffi::CString,
    provider: std::ffi::CString,
    method: std::ffi::CString,
    raw: SherpaOfflineRecognizerConfig,
}

impl SenseVoiceCfg {
    /// 按 SenseVoice 的标准离线配置填好（24kHz / 80 维 / cpu / auto / 开 ITN）。
    fn build(model_path: &Path) -> Result<Self, String> {
        // sherpa-onnx 的 `sense_voice.model` 必须指向 onnx 文件本身，不是目录。
        // 优先量化版 `model.int8.onnx`（体积小），否则回退 `model.onnx`。
        let onnx = model_path.join("model.int8.onnx");
        let onnx = if onnx.is_file() {
            onnx
        } else {
            model_path.join("model.onnx")
        };
        if !onnx.is_file() {
            return Err(format!(
                "MODEL：SenseVoice 目录缺少 model.int8.onnx / model.onnx（{}）",
                model_path.display()
            ));
        }
        let model = std::ffi::CString::new(onnx.to_string_lossy().as_bytes())
            .map_err(|_| "MODEL：onnx 路径含非法字符".to_string())?;
        let tokens = std::ffi::CString::new(
            model_path.join("tokens.txt").to_string_lossy().as_bytes(),
        )
        .map_err(|_| "MODEL：tokens.txt 路径非法".to_string())?;
        let lang = std::ffi::CString::new("auto").unwrap();
        let provider = std::ffi::CString::new("cpu").unwrap();
        let method = std::ffi::CString::new("greedy_search").unwrap();
        // 全 0 初始化（所有字段都是 POD：指针 / i32 / f32），再填需要的几个字段。
        let mut raw: SherpaOfflineRecognizerConfig = unsafe { std::mem::zeroed() };
        raw.feat_config.sample_rate = SENSEVOICE_RATE as i32;
        raw.feat_config.feature_dim = 80;
        raw.model_config.tokens = tokens.as_ptr();
        raw.model_config.num_threads = 1;
        raw.model_config.debug = 0;
        raw.model_config.provider = provider.as_ptr();
        raw.model_config.sense_voice.model = model.as_ptr();
        raw.model_config.sense_voice.language = lang.as_ptr();
        raw.model_config.sense_voice.use_itn = 1;
        raw.decoding_method = method.as_ptr();
        Ok(Self {
            model,
            tokens,
            lang,
            provider,
            method,
            raw,
        })
    }

    /// 借出填好的配置（CString 仍由本结构体持有，生命周期安全）。
    fn as_ref(&self) -> &SherpaOfflineRecognizerConfig {
        &self.raw
    }
}

/// SenseVoice 专用采音：从默认麦克风采集，重采样到 24kHz、混单声道、归一化到 [-1,1]，
/// 累积整段返回。与 Vosk 的 `run_capture` 不同：**只采音、不识别**——整段交给
/// sherpa 离线解码（SenseVoice 是 OFFLINE 整句识别）。`STOP_FLAG` 置位时结束。
fn capture_audio_only(target_rate: u32) -> Result<Vec<f32>, String> {
    use windows::Win32::Media::Audio::{
        eCapture, eConsole, IAudioCaptureClient, IAudioClient, IMMDeviceEnumerator,
        MMDeviceEnumerator, AUDCLNT_SHAREMODE_SHARED,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
        COINIT_MULTITHREADED,
    };

    unsafe {
        let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
        if hr.is_err() {
            return Err(format!("MIC_INIT：COM 初始化失败 {hr:?}"));
        }
        let out = (|| -> Result<Vec<f32>, String> {
            let enumerator: IMMDeviceEnumerator =
                CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
                    .map_err(|e| format!("MIC_INIT：创建音频设备枚举器失败 {e}"))?;
            let device = enumerator
                .GetDefaultAudioEndpoint(eCapture, eConsole)
                .map_err(|e| {
                    format!("MIC_ROLE：未找到默认录音设备（错误码 {e}）；请确认已插好麦克风")
                })?;
            let client: IAudioClient = device
                .Activate(CLSCTX_ALL, None)
                .map_err(|e| format!("MIC_INIT：打开录音设备失败 {e}"))?;
            let fmt = client
                .GetMixFormat()
                .map_err(|e| format!("MIC_INIT：读取设备音频格式失败 {e}"))?;
            let (channels, rate, kind) = parse_format(fmt)?;
            let _bits =
                std::ptr::read_unaligned(std::ptr::addr_of!((*fmt).wBitsPerSample));
            let init = client.Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                0,
                200_0000,
                0,
                fmt,
                None,
            );
            CoTaskMemFree(Some(fmt as *const core::ffi::c_void));
            init.map_err(|e| format!("MIC_INIT：初始化录音失败 {e}"))?;
            let capture: IAudioCaptureClient = client
                .GetService()
                .map_err(|e| format!("MIC_INIT：获取录音捕获接口失败 {e}"))?;
            client
                .Start()
                .map_err(|e| format!("MIC_INIT：启动录音失败 {e}"))?;
            log::info!(
                "[语音·SenseVoice] 采音已启动：{rate} Hz / {channels} 声道 / {}",
                match kind {
                    SampleKind::F32 => "f32",
                    SampleKind::I16 => "i16",
                    SampleKind::I32 => "i32",
                }
            );

            let mut rs = Resampler::new(rate, target_rate);
            let mut mono: Vec<f32> = Vec::new();
            let mut pcm: Vec<f32> = Vec::new();
            let mut whole: Vec<f32> = Vec::new();
            let mut zero_frame_iter = 0u32;
            while !STOP_FLAG.load(std::sync::atomic::Ordering::Relaxed) {
                let mut data: *mut u8 = std::ptr::null_mut();
                let mut frames: u32 = 0;
                let mut flags: u32 = 0;
                let ok = capture.GetBuffer(&mut data, &mut frames, &mut flags, None, None);
                if ok.is_err() || frames == 0 {
                    drop(ok);
                    zero_frame_iter += 1;
                    if zero_frame_iter == 200 {
                        log::warn!(
                            "[语音·SenseVoice] 连续 200 次 GetBuffer 返回 0 帧（约 4 秒）：WASAPI 未真正采到音频"
                        );
                    }
                    std::thread::sleep(std::time::Duration::from_millis(20));
                    continue;
                }
                zero_frame_iter = 0;
                let silent = (flags & 2) != 0;
                let ch = channels as usize;
                mono.clear();
                if !silent && !data.is_null() {
                    match kind {
                        SampleKind::F32 => {
                            let src =
                                std::slice::from_raw_parts(data as *const f32, frames as usize * ch);
                            for f in src.chunks_exact(ch) {
                                mono.push(f.iter().sum::<f32>() / ch as f32);
                            }
                        }
                        SampleKind::I16 => {
                            let src =
                                std::slice::from_raw_parts(data as *const i16, frames as usize * ch);
                            for f in src.chunks_exact(ch) {
                                let s: f32 =
                                    f.iter().map(|&v| v as f32 / 32768.0).sum::<f32>() / ch as f32;
                                mono.push(s);
                            }
                        }
                        SampleKind::I32 => {
                            let src =
                                std::slice::from_raw_parts(data as *const i32, frames as usize * ch);
                            for f in src.chunks_exact(ch) {
                                let s: f32 =
                                    f.iter().map(|&v| v as f32 / 2147483648.0).sum::<f32>()
                                        / ch as f32;
                                mono.push(s);
                            }
                        }
                    }
                } else {
                    mono.resize(frames as usize, 0.0);
                }
                let _ = capture.ReleaseBuffer(frames);
                pcm.clear();
                rs.process(&mono, &mut pcm);
                if pcm.is_empty() {
                    continue;
                }
                whole.extend_from_slice(&pcm);
            }
            let _ = client.Stop();
            log::info!(
                "[语音·SenseVoice] 采音结束：累计 {} 样本（约 {} 秒@{target_rate}）",
                whole.len(),
                whole.len() as f32 / target_rate as f32
            );
            Ok(whole)
        })();
        CoUninitialize();
        out
    }
}

// ── GTCRN 降噪（离线语音增强）────────────────────────────────

/// 进程级常驻的 GTCRN 降噪器。
///
/// 为什么常驻：GTCRN 加载约 0.2s、模型仅 523KB，若每句重建会白等 0.2s。
/// 为什么加锁：sherpa 句柄不保证线程安全；本工具同一时刻只跑一个识别（单会话），
/// 用互斥锁既保证"首次惰性加载"，也杜绝并发误用。
struct Denoiser {
    handle: *const SherpaOfflineSpeechDenoiser,
    /// 降噪器要求的**输入**采样率（GTCRN 恒 16kHz，读 C 侧返回值，不写死）
    sample_rate: i32,
}

// 句柄是裸指针；通过 `DENOISER` 互斥锁串行访问，故声明为 Send。
unsafe impl Send for Denoiser {}

impl Denoiser {
    /// 加载降噪器。模型路径走 [`gtcrn_model_path`]（已保证 ASCII 落点）。
    fn load() -> Result<Self, String> {
        let api = sherpa_api()?;
        let path = gtcrn_model_path()?;
        let cpath = std::ffi::CString::new(path.to_string_lossy().as_bytes())
            .map_err(|_| "MODEL：降噪模型路径含非法字符".to_string())?;
        let provider = std::ffi::CString::new("cpu").unwrap();
        let mut cfg: SherpaOfflineSpeechDenoiserConfig = unsafe { std::mem::zeroed() };
        cfg.model.gtcrn.model = cpath.as_ptr();
        cfg.model.num_threads = 1;
        cfg.model.debug = 0;
        cfg.model.provider = provider.as_ptr();
        // dpdfnet 保持全 0（不用，但字段必须在，见结构体注释）
        let handle = unsafe { (api.create_offline_speech_denoiser)(&cfg) };
        if handle.is_null() {
            return Err(format!(
                "MODEL_LOAD_FAILED：GTCRN 降噪器创建失败，请检查模型文件 {}",
                path.display()
            ));
        }
        let sample_rate = unsafe { (api.offline_speech_denoiser_get_sample_rate)(handle) };
        log::info!(
            "[语音·降噪] GTCRN 已加载：{}（输入要求 {} Hz）",
            path.display(),
            sample_rate
        );
        Ok(Self {
            handle,
            sample_rate,
        })
    }

    /// 对整段音频降噪，返回 `(样本, 输出采样率)`。
    /// 输出采样率**读 C 侧返回**（GTCRN 恒 16k），调用方据此决定要不要再重采样。
    fn run(&self, samples: &[f32], rate: i32) -> Result<(Vec<f32>, i32), String> {
        if samples.is_empty() {
            return Ok((Vec::new(), self.sample_rate));
        }
        let api = sherpa_api()?;
        let out = unsafe {
            (api.offline_speech_denoiser_run)(
                self.handle,
                samples.as_ptr(),
                samples.len() as i32,
                rate,
            )
        };
        if out.is_null() {
            return Err("MODEL_LOAD_FAILED：GTCRN 降噪返回空结果".to_string());
        }
        let res = unsafe {
            let n = (*out).n.max(0) as usize;
            let sr = (*out).sample_rate;
            let p = (*out).samples;
            let v = if p.is_null() || n == 0 {
                Vec::new()
            } else {
                std::slice::from_raw_parts(p, n).to_vec()
            };
            (api.destroy_denoised_audio)(out);
            (v, sr)
        };
        Ok(res)
    }
}

impl Drop for Denoiser {
    fn drop(&mut self) {
        // 常驻器(静态)实际不会走到析构，但按 C API 契约释放句柄——
        // 也让 `destroy_offline_speech_denoiser` 这个符号真正被用到（否则是死字段）。
        if let Ok(api) = sherpa_api() {
            unsafe { (api.destroy_offline_speech_denoiser)(self.handle) };
        }
    }
}

/// 进程级降噪器（惰性加载；**加载失败不缓存**——模型是可后装模块，下次该重试）。
static DENOISER: std::sync::Mutex<Option<Denoiser>> = std::sync::Mutex::new(None);

/// 按配置决定是否降噪，并保证输出采样率满足目标引擎要求。
///
/// 链路（开降噪）：入(in_rate) → 16k → GTCRN 降噪(16k 出) → 目标率 → 出
/// 链路（关降噪）：入(in_rate) → 目标率 → 出
///
/// 关键点（见对接方案 §2.1）：
/// - GTCRN **恒输出 16kHz**，且要求 16kHz 输入 → 先降到 16k 再喂
/// - 输出采样率**读返回结构体**，不假设与输入相同
/// - 降噪不可用（模型缺失/加载失败）时**降级为未降噪并记日志**，不静默也不让整句识别失败
///  （对接方案 §5.3）
fn maybe_denoise(
    samples: Vec<f32>,
    in_rate: u32,
    target_rate: u32,
    denoise: bool,
) -> Result<Vec<f32>, String> {
    if samples.is_empty() || !denoise {
        return Ok(resample(&samples, in_rate, target_rate));
    }
    // 1) 降到 GTCRN 要求的 16k
    let at16k = resample(&samples, in_rate, 16000);
    // 2) 降噪（常驻器，惰性加载）
    let mut guard = DENOISER
        .lock()
        .map_err(|_| "降噪器状态锁被污染".to_string())?;
    if guard.is_none() {
        match Denoiser::load() {
            Ok(d) => *guard = Some(d),
            Err(e) => {
                // 不静默：降噪不可用时明确记日志 + 降级为未降噪（原采样率直接升到目标率）
                log::warn!("[语音·降噪] 降噪不可用，本次按未降噪处理：{e}");
                drop(guard);
                return Ok(resample(&samples, in_rate, target_rate));
            }
        }
    }
    let (denoised, out_rate) = guard.as_ref().unwrap().run(&at16k, 16000)?;
    drop(guard);
    // 3) 升到目标采样率（Vosk=16k 原样；SenseVoice=24k 上采样）
    let out_rate = if out_rate > 0 { out_rate as u32 } else { 16000 };
    Ok(resample(&denoised, out_rate, target_rate))
}

/// SenseVoice 识别（sherpa-onnx OFFLINE 整句识别）。
///
/// 与 Vosk 不同：SenseVoice 不流式推 partial，而是停录后把整段 24kHz 音频交给 sherpa
/// 一次性解码，返回带标点 / ITN 的最终文本。模型加载 ~2.7s、推理 ~0.08s——较重（见定稿），
/// 本次先不常驻（每次识别现加载），常驻 + 闲置卸载留作后续优化（见 prepare_inner 的 TODO）。
fn recognize_sensevoice_blocking(
    app: &tauri::AppHandle,
    model_path: &Path,
    denoise: bool,
) -> Result<String, String> {
    // 采音：开降噪时采 16k（GTCRN 固定吃 16k，链路瓶颈就是 16k，采更高只增重采样开销）；
    //       关降噪时采 SenseVoice 原生 24k，不白丢质量。
    let capture_rate = if denoise { 16000 } else { SENSEVOICE_RATE };
    let whole = capture_audio_only(capture_rate)?;
    if denoise {
        // 降噪 9s 音频约 0.74s，是用户可感知的停顿——必须发状态，否则像卡死（对接方案 §5.2）
        let _ = app.emit(
            "speech-state",
            serde_json::json!({ "state": "enhancing", "message": "正在降噪…" }),
        );
        let _ = app.emit(
            "speech-phase",
            serde_json::json!({ "phase": "enhancing", "message": "正在降噪…" }),
        );
    }
    let whole = maybe_denoise(whole, capture_rate, SENSEVOICE_RATE, denoise)?;
    recognize_sensevoice_samples(model_path, &whole)
}

/// 把**已采好的 16k 样本**整段交给 Vosk 识别（不采音、非流式）。
///
/// 用于「开降噪」时：Vosk 原路径是流式的（边采边喂、推 partial），
/// 而 GTCRN 是整段离线降噪 → 必须先采完整段、降噪，再一次性喂给 Vosk。
/// **代价：这条路径没有实时 partial**（降噪开启时）。
fn recognize_vosk_samples(
    model_path: &Path,
    grammar: &str,
    whole: &[f32],
) -> Result<String, String> {
    let api = api()?;
    let cpath = std::ffi::CString::new(model_path.to_string_lossy().as_bytes())
        .map_err(|_| "MODEL：路径含非法字符".to_string())?;
    let model = unsafe { (api.model_new)(cpath.as_ptr()) };
    if model.is_null() {
        return Err(format!("MODEL：加载失败 {}", model_path.display()));
    }
    let rec = if grammar.trim().is_empty() {
        unsafe { (api.recognizer_new)(model, SAMPLE_RATE) }
    } else {
        let cg = std::ffi::CString::new(grammar).map_err(|_| "词表含非法字符".to_string())?;
        unsafe { (api.recognizer_new_grm)(model, SAMPLE_RATE, cg.as_ptr()) }
    };
    if rec.is_null() {
        unsafe { (api.model_free)(model) };
        return Err("MODEL：识别器创建失败".to_string());
    }
    // ⚠️ 铁律：Vosk 的 accept_waveform_f **不做归一化**，要喂 int16 尺度（×32768）。
    if !whole.is_empty() {
        let pcm: Vec<f32> = whole.iter().map(|s| s * 32768.0).collect();
        unsafe { (api.accept_waveform_f)(rec, pcm.as_ptr(), pcm.len() as i32) };
    }
    let final_raw = unsafe {
        let p = (api.final_result)(rec);
        if p.is_null() {
            String::new()
        } else {
            std::ffi::CStr::from_ptr(p).to_string_lossy().to_string()
        }
    };
    let text = extract_text_str(&final_raw);
    unsafe {
        (api.recognizer_free)(rec);
        (api.model_free)(model);
    }
    log::info!(
        "[语音] Vosk(整段) 识别结束，文本长度 = {}，前 40 字 = {:?}",
        text.len(),
        text.chars().take(40).collect::<String>()
    );
    Ok(text)
}

/// Vosk 识别入口：按是否降噪选择流式 / 整段路径。
///
/// - **关降噪**：走原流式路径（[`recognize_blocking`]），有实时 partial（边说边出字）。
/// - **开降噪**：整段采音 → 降噪 → 一次性喂 Vosk（[`recognize_vosk_samples`]）。
///   ⚠️ **这条路径没有实时 partial**：GTCRN 是整段离线降噪，必须先等录完才能降噪。
fn recognize_vosk_blocking(
    app: &tauri::AppHandle,
    model_path: &Path,
    grammar: &str,
    denoise: bool,
) -> Result<String, String> {
    if !denoise {
        return recognize_blocking(app, model_path, grammar);
    }
    // 整段采 16k（GTCRN 固定吃 16k；Vosk 也正是 16k，降噪后无需再重采样）
    let whole = capture_audio_only(16000)?;
    let _ = app.emit(
        "speech-state",
        serde_json::json!({ "state": "enhancing", "message": "正在降噪…" }),
    );
    let _ = app.emit(
        "speech-phase",
        serde_json::json!({ "phase": "enhancing", "message": "正在降噪…" }),
    );
    let whole = maybe_denoise(whole, 16000, 16000, true)?;
    recognize_vosk_samples(model_path, grammar, &whole)
}

/// 把**已采好的样本**交给 SenseVoice 识别（不采音）。
///
/// 从 [`recognize_sensevoice_blocking`] 里抽出来，让"采音"与"识别"解耦：
/// 这样才能用一段 WAV 离线验证 C API 结构体布局与模型文件是否正确，
/// 而不必对着麦克风说话。生产路径只多一次函数调用，没有额外开销。
fn recognize_sensevoice_samples(model_path: &Path, whole: &[f32]) -> Result<String, String> {
    let api = sherpa_api()?;
    // 配置与持有它的 CString 绑在一起，生命周期安全（见 [`SenseVoiceCfg`]）。
    // 内部把目录解析成 model.int8.onnx / model.onnx 文件，正是 sherpa 要的路径。
    let cfg = SenseVoiceCfg::build(model_path)?;
    log::info!(
        "[语音·SenseVoice] 创建识别器，模型 = {}",
        model_path.display()
    );
    let recognizer = unsafe { (api.create_offline_recognizer)(cfg.as_ref()) };
    if recognizer.is_null() {
        return Err(format!(
            "MODEL_LOAD_FAILED：SenseVoice 识别器创建失败，请检查模型文件 {}",
            model_path.display()
        ));
    }
    let stream = unsafe { (api.create_offline_stream)(recognizer) };
    if stream.is_null() {
        unsafe { (api.destroy_offline_recognizer)(recognizer) };
        return Err("MODEL_LOAD_FAILED：SenseVoice 音频流创建失败".to_string());
    }

    let text = if whole.is_empty() {
        String::new()
    } else {
        unsafe {
            (api.accept_waveform_offline)(
                stream,
                SENSEVOICE_RATE as i32,
                whole.as_ptr(),
                whole.len() as i32,
            );
            (api.decode_offline_stream)(recognizer, stream);
            let result = (api.get_offline_stream_result)(stream);
            let t = if result.is_null() {
                String::new()
            } else {
                let text_ptr = (*result).text;
                if text_ptr.is_null() {
                    String::new()
                } else {
                    std::ffi::CStr::from_ptr(text_ptr).to_string_lossy().to_string()
                }
            };
            (api.destroy_offline_recognizer_result)(result);
            t
        }
    };
    unsafe {
        (api.destroy_offline_stream)(stream);
        (api.destroy_offline_recognizer)(recognizer);
    }
    log::info!(
        "[语音·SenseVoice] 识别结束，文本长度 = {}，前 40 字 = {:?}",
        text.len(),
        text.chars().take(40).collect::<String>()
    );
    Ok(text)
}

/// 用一段 WAV 走完整 SenseVoice 链路（不采音），返回识别文本。
///
/// **真机诊断用**：SenseVoice 出问题时最难区分的是两种失败——
/// "模型文件坏了" 和 "sherpa 组件/结构体不匹配"。这个命令用一段已知内容的
/// WAV 把整条链路跑一遍，一次就能定位。
/// 也用于验证 sherpa 运行库版本是否与代码里的结构体定义匹配
/// （见 [`SHERPA_LIB_SUBDIR`] 的版本说明）。
///
/// 前端用法：设置页放一个"测试语音识别"按钮，指向一段内置样本；
/// 或传入任意 16k 单声道 WAV 路径。
/// `denoise` 传 `Some(true)` 可验证「降噪 → 识别」整条链路（对比开关降噪的文本差异，
/// 见 `docs/语音识别-降噪识别-完整对接方案.md` §7 S3）；缺省 `None` = 不降噪。
#[tauri::command]
pub fn speech_selftest(wav: String, denoise: Option<bool>) -> Result<String, String> {
    let (sr, samples) = read_wav_mono(Path::new(&wav))?;
    let do_denoise = denoise.unwrap_or(false);
    log::info!(
        "[语音] 自检读入 {} 样本 @ {} Hz（降噪={}）",
        samples.len(),
        sr,
        do_denoise
    );
    // 开降噪：先降到 GTCRN 要求的 16k → 降噪 → 升到 SenseVoice 的 24k；
    // 关降噪：直接重采样到 24k（与生产路径一致）。
    let out = if do_denoise {
        let at16k = resample(&samples, sr, 16000);
        maybe_denoise(at16k, 16000, SENSEVOICE_RATE, true)?
    } else {
        resample(&samples, sr, SENSEVOICE_RATE)
    };
    log::info!("[语音] 自检处理后 {} 样本 @ {} Hz", out.len(), SENSEVOICE_RATE);
    let dir = prog_dir()?.join(MODELS_SUBDIR).join(SENSEVOICE_SUBDIR);
    recognize_sensevoice_samples(&dir, &out)
}

/// 读 16k/单声道/16bit WAV，返回 `(采样率, [-1,1] 样本)`。
fn read_wav_mono(path: &Path) -> Result<(u32, Vec<f32>), String> {
    let bytes = std::fs::read(path).map_err(|e| format!("读 WAV 失败：{e}"))?;
    if bytes.len() < 44 || &bytes[0..4] != b"RIFF" {
        return Err("不是有效的 WAV 文件".to_string());
    }
    let rd_u32 = |o: usize| u32::from_le_bytes([bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]]);
    let rd_u16 = |o: usize| u16::from_le_bytes([bytes[o], bytes[o + 1]]);
    let ch = rd_u16(22);
    let sr = rd_u32(24);
    let bits = rd_u16(34);
    if ch != 1 || bits != 16 {
        return Err(format!("需要单声道/16bit，实际 {ch} 声道/{bits} bit"));
    }
    // 找 data chunk（不能假设固定在 44 字节偏移）
    let mut pos = 12usize;
    while pos + 8 <= bytes.len() {
        let id = &bytes[pos..pos + 4];
        let size = rd_u32(pos + 4) as usize;
        if id == b"data" {
            let end = (pos + 8 + size).min(bytes.len());
            let pcm = &bytes[pos + 8..end];
            let n = pcm.len() / 2;
            let samples = (0..n)
                .map(|i| {
                    let v = i16::from_le_bytes([pcm[i * 2], pcm[i * 2 + 1]]);
                    v as f32 / 32768.0
                })
                .collect();
            return Ok((sr, samples));
        }
        pos += 8 + size + (size & 1);
    }
    Err("WAV 里找不到 data 块".to_string())
}
