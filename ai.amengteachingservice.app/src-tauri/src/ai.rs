//! ai.rs —— AmengAI 的 AI 能力（2026-10-25 从 board 的 lib.rs 抽出）。
//!
//! 抽取范围（board/src-tauri/src/lib.rs）：
//!   · 数据目录与 AI 配置（ai/config.toml、ai/auth.json、providers、Websearch）
//!   · 设置读写（get_settings / save_settings）与其依赖（settings_path / effective_settings）
//!   · 会话 CRUD（save / load / list / rename / delete）
//!   · 对话主链 ai_chat / ai_polish（SSE 流式、工具调用、博查搜索）
//!   · 写文件工具与路径安全（expand_path_vars / is_under_allowed / absolutize）
//!
//! 🔴 **本文件刻意不含任何平台相关代码** —— AI 是跨平台部分。
//!    原先 board 里这些代码与 win32 窗口管理混在一个 4759 行的 lib.rs 中，
//!    拆出来后才真正"干净"：语音（Windows-only）在 speech.rs 里用 cfg 隔离，
//!    这里只剩 serde / reqwest / toml / png / base64 这些跨平台 crate。
//!
//! ⚠️ **`#[derive(...)]` 属性行必须跟 struct 一起搬**：抽段时若从 `struct X {`
//!    那行开始，上面的 `#[derive(serde::Serialize, serde::Deserialize)]` 就漏了，
//!    报的是 `cannot find attribute serde`（极具误导性，像缺 use，实际是缺 derive）。

use std::path::PathBuf;

// 本文件用到的 trait / 宏（board 的 lib.rs 顶部也有同样几条，
// 抽到子模块后**不会自动继承**，必须在这里重新写一遍）：
use futures::StreamExt;          // SSE 流式读取：bytes_stream().next()
use std::time::{SystemTime, UNIX_EPOCH};
// `app.emit(...)` 是 Emitter trait 的方法，不 use 就报
// "no method named `emit` found for reference `&AppHandle`"。
use tauri::Emitter;

/// 首次运行时写进 auth.json 的默认密钥（已存在则一字不改，不覆盖用户修改）。
/// 🔴 2026-11-14 脱敏：仓库要推到 GitHub，**不再内置任何真实 Key**，默认留空。
///    请在 `<数据根>/ai/auth.json` 的 `apikey` 数组里填自己的 key，或在设置页里改。
///    留空时 AI 请求会鉴权失败（不会崩溃），等同"未配置"。
const DEFAULT_AI_KEY: &str = "";


pub fn data_dir() -> PathBuf {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
        .unwrap_or_else(|| PathBuf::from("."));
    let candidates: Vec<PathBuf> = vec![
        exe_dir.join(".amengai"),
        env_data_dir("USERPROFILE"),
    ];
    for dir in &candidates {
        if dir_exists_or_creatable(dir) && probe_writable(dir) {
            return dir.clone();
        }
    }
    // 极端情况（两条都写不进）：退回 exe 同级，至少路径存在，
    // 真正的错误会在写 settings/draft 时暴露，而不是启动即崩。
    candidates[0].clone()
}

/// 由环境变量拼出数据目录（变量缺失时退化为当前目录下的 .amengai）。
fn env_data_dir(key: &str) -> PathBuf {
    std::env::var(key)
        .map(|v| PathBuf::from(v).join(".amengai"))
        .unwrap_or_else(|_| PathBuf::from(".").join(".amengai"))
}

/// 目录已存在，或现在能创建出来。
fn dir_exists_or_creatable(dir: &std::path::Path) -> bool {
    dir.exists() || std::fs::create_dir_all(dir).is_ok()
}

/// 轻量写探针：在目录里建一个临时文件再删掉，确认真的能写。
/// `create_dir_all` 对「已存在但只读」的目录会返回 Ok（因为目录确实在），
/// 所以必须再用一次真实写入兜底，否则只读目录会被误判为可用。
fn probe_writable(dir: &std::path::Path) -> bool {
    let probe = dir.join(".write_test");
    match std::fs::write(&probe, b"") {
        Ok(_) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

/// 日志目录：`<数据根>\logs`。
fn log_dir() -> PathBuf {
    let dir = data_dir().join("logs");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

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
pub fn ensure_ai_files() -> String {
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
pub struct AiProvider {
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
pub fn get_ai_providers() -> Vec<AiProvider> {
    read_ai_providers()
}

// ── AI / 联网 配置管理（设置窗口「AI 与联网」页）─────────────────────
// 背景（实机反馈）：AI 与联网配置**只能手改文件**，而 `Websearch.json` 又从不在首次运行生成，
// 用户根本无从知道该文件叫什么、在哪——「找不到柏查配置文件」是必然结果，不是操作失误。
// 这里补齐：读写命令 + 配置目录一键打开 + 文件缺失时自动生成模板。

/// 设置页「AI 与联网」需要的全部信息（**不回传任何密钥明文**，只给脱敏提示与 has_key）。
#[derive(Clone, serde::Serialize)]
pub struct AiAdminConfig {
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
pub fn get_ai_admin() -> AiAdminConfig {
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
pub fn save_websearch(base_url: Option<String>, api_key: Option<String>) -> Result<(), String> {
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
pub fn save_ai_provider(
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
pub fn add_ai_provider(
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
pub fn open_data_dir() -> Result<String, String> {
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
pub fn get_settings() -> String {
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
pub fn save_settings(json: String) -> Result<(), String> {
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

fn settings_path() -> PathBuf {
    let dir = data_dir();
    let _ = std::fs::create_dir_all(&dir);
    dir.join("settings.json")
}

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

#[tauri::command]
pub fn js_log(msg: String) {
    log::warn!("[JS] {msg}");
}

#[derive(serde::Serialize, serde::Deserialize)]
pub struct AiMessage {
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
/// 文件里清空 Key 依然能真的关掉联网搜索 —— 环境变量没设时不会被任何内置值偷偷顶回来。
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
pub async fn ai_chat(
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
pub async fn ai_polish(text: String, model_override: Option<String>) -> Result<String, String> {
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

#[derive(serde::Serialize, serde::Deserialize)]
pub struct AiSession {
    id: String,
    title: String,
    updated_at: u64,
    messages: Vec<AiMessage>,
}

#[derive(serde::Serialize)]
pub struct SessionInfo {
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
pub fn list_ai_sessions() -> Result<Vec<SessionInfo>, String> {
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
pub fn save_ai_session(id: String, title: String, messages: Vec<AiMessage>) -> Result<(), String> {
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
pub fn load_ai_session(id: String) -> Result<Vec<AiMessage>, String> {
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
pub fn rename_ai_session(id: String, title: String) -> Result<(), String> {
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
pub fn delete_ai_session(id: String) -> Result<(), String> {
    let dir = ai_sessions_dir();
    let path = dir.join(format!("{id}.json"));
    if path.exists() {
        std::fs::remove_file(&path).map_err(|e| format!("删除会话失败：{e}"))?;
    }
    Ok(())
}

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
        // OneDrive 等位置，canonicalize 解析后路径与字面量不同，白名单须含真实路径，
        // 否则在其他机器上会出现「写入被安全拦截」的误报。
        if let Ok(c) = std::fs::canonicalize(&up) { bases.push(c); }
        for sub in ["Desktop", "Documents", "Downloads", "Pictures"] {
            let raw = up.join(sub);
            bases.push(raw.clone());
            if let Ok(c) = std::fs::canonicalize(&raw) { bases.push(c); }
        }
    }
    bases.push(ai_dir());
    bases.push(data_dir());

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


// ── 以下为 get_settings / write_ai_file_stream 的依赖（从 board 补齐）──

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


// ── 依赖补齐：APP_CFG_KEYS（board lib.rs:898..917）──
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


// ── 依赖补齐：app_config_path（board lib.rs:891..896）──
/// app 高级配置的路径：`<数据根>/config.json`。
fn app_config_path() -> PathBuf {
    let dir = data_dir();
    let _ = std::fs::create_dir_all(&dir);
    dir.join("config.json")
}


// ── 依赖补齐：absolutize（board lib.rs:3408..3447）──
/// 把路径规范成绝对路径，**不要求目标、也不要求其父目录已存在**。
///
/// 🔴 旧实现要求「父目录必须已存在」，否则直接回「无法解析路径」——于是 AI 想写到
/// `%Desktop%\新建文件夹\x.md`，或写到某台机器上还不存在的盘符/目录时，**100% 失败**
/// （生产环境尤其明显：目录布局与开发机不同，而下面明明有 `create_dir_all` 会去建目录）。
/// 新实现：能 canonicalize 就用；否则向上找**最近的存在祖先**做 canonicalize，
/// 再把剩下的层级拼回去；连祖先都不存在时才退化为纯词法绝对路径，
/// 交给后面的白名单 / 建目录逻辑给出更明确的错误，而不是含糊的「无法解析」。
fn absolutize(path: &str) -> Option<std::path::PathBuf> {
    let p = std::path::PathBuf::from(path);
    let abs = if p.is_absolute() {
        p
    } else {
        std::env::current_dir().ok()?.join(p)
    };
    if let Ok(c) = std::fs::canonicalize(&abs) {
        return Some(c);
    }
    // 逐级向上，找最近的存在祖先
    let mut suffix: Vec<std::ffi::OsString> = Vec::new();
    let mut cur = abs.clone();
    loop {
        if let Some(name) = cur.file_name() {
            suffix.push(name.to_os_string());
        }
        let parent = match cur.parent() {
            Some(x) if !x.as_os_str().is_empty() => x.to_path_buf(),
            _ => break,
        };
        if let Ok(c) = std::fs::canonicalize(&parent) {
            let mut out = c;
            for s in suffix.iter().rev() {
                out.push(s);
            }
            return Some(out);
        }
        cur = parent;
    }
    Some(abs)
}
