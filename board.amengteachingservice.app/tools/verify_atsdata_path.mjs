/**
 * atsdata 数据根路径规则探针（12-19）。
 *
 * 新规则：
 *   {install_folder}\configs.json 里记录一个路径（atsdata 的父目录）
 *   → {记录的父目录}\atsdata\<本软件目录名>
 *   默认父目录 = {install_folder}（软件目录的上一级），
 *   即默认 {install_folder}\atsdata 与 {install_folder}\com...app 同级。
 *
 * 生产 / 开发两形态：
 *   - 生产：exe 直接在子项目根目录下（`{install_folder}\<软件目录名>\amengboard.exe`）
 *     ⇒ software_dir = exe 所在目录（不硬编码短名，长名/短名都跟随实际目录）
 *   - 开发：exe 在 `<工程根>\src-tauri\target\release\amengboard.exe`
 *     ⇒ 从 exe 目录上溯遇到含 src-tauri 的工程根作为 software_dir
 *   - 数据分目录名 = software_dir 实际文件名（不硬编码 board.ats.app 等短名）
 *
 * 目录是否存在/可写由安装器处理；程序不再回退 %USERPROFILE%/.amengboard/AppData。
 *
 * 用法：node tools/verify_atsdata_path.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const lib = fs.readFileSync(path.join(APP, "src-tauri/src/lib.rs"), "utf8");
const atsIpc = fs.readFileSync(path.join(APP, "src-tauri/src/ats_ipc.rs"), "utf8");
const speech = fs.readFileSync(path.join(APP, "src-tauri/src/speech.rs"), "utf8");

let pass = 0, fail = 0;
const t = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  OK   ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
};

console.log("== A. 安装布局常量与目录解析 ==");
t("A1 常量：configs.json / atsdata；兜底用正式长名，不硬编码短名 board.ats.app",
  /const CONFIGS_FILE_NAME: &str = "configs\.json";/.test(lib)
  && /const ATSDATA_DIR_NAME: &str = "atsdata";/.test(lib)
  && /const FALLBACK_APP_DIR_NAME: &str = "board\.amengteachingservice\.app";/.test(lib)
  && !/const BOARD_APP_DIR_NAME/.test(lib)
  && !/"board\.ats\.app"/.test(lib)
  && !/"com\.ats\.app"/.test(lib));
t("A2 开发形态：从 release 上溯遇到含 src-tauri 的工程根作为软件目录；生产 exe 直接在子项目根 → exe 目录本身",
  /fn software_dir\(\) -> PathBuf \{[\s\S]{0,1000}?cur\.join\("src-tauri"\)\.is_dir\(\)[\s\S]{0,120}?return cur\.to_path_buf\(\);/.test(lib)
  && /for _ in 0\.\.8 \{/.test(lib)
  && /\n\s*exe_dir\s*\n\}/.test(lib));
t("A2b 数据分目录名跟随软件目录实际文件名（不硬编码短名）",
  /fn app_dir_name\(\) -> String \{[\s\S]{0,380}?software_dir\(\)[\s\S]{0,140}?\.file_name\(\)[\s\S]{0,160}?FALLBACK_APP_DIR_NAME/.test(lib));
t("A3 install_folder = software_dir() 的上一级",
  /pub fn install_folder\(\) -> PathBuf \{[\s\S]{0,260}?software_dir\(\)[\s\S]{0,160}?\.parent\(\)/.test(lib));
t("A4 configs_path = install_folder 下 configs.json",
  /fn configs_path\(\) -> PathBuf \{[\s\S]{0,120}?install_folder\(\)\.join\(CONFIGS_FILE_NAME\)/.test(lib));

console.log("== B. configs.json 读取与路径拼装 ==");
t("B1 pick_atsdata_parent 解析 JSON 内容并克隆字符串（主键 atsdata + 别名）",
  /fn pick_atsdata_parent\(raw: &str\) -> Option<String> \{[\s\S]{0,180}?serde_json::from_str\(raw\)/.test(lib)
  && /serde_json::Value::String\(s\) => Some\(s\.clone\(\)\)/.test(lib)
  && /"atsdata",\s*"atsdata_parent",\s*"atsDataParent",\s*"atsData",\s*"atsdataPath",/.test(lib));
t("B2 atsdata_parent 从 configs_path 读文件；缺失时默认 install_folder",
  /fn atsdata_parent\(\) -> PathBuf \{[\s\S]{0,320}?let install = install_folder\(\);[\s\S]{0,160}?std::fs::read_to_string\(&path\)[\s\S]{0,120}?Err\(_\) => return install,/.test(lib));
t("B3 无有效值记 warn 并回落 install；相对路径拼 install、'.' 等价 install、绝对路径原样",
  /未提供有效的 atsdata 路径，使用默认安装目录[\s\S]{0,120}?return install;/.test(lib)
  && /if p\.is_absolute\(\) \{\s*p\s*\} else if raw == "\." \{\s*install\s*\} else \{\s*install\.join\(&raw\)\s*\}/.test(lib));
t("B4 atsdata_dir = real_path(atsdata_parent + atsdata)（总目录是链接时解引用）",
  /pub fn atsdata_dir\(\) -> PathBuf \{[\s\S]{0,200}?real_path\(&atsdata_parent\(\)\.join\(ATSDATA_DIR_NAME\)\)/.test(lib));
t("B5 data_dir = real_path(atsdata_dir + app_dir_name())，OnceLock 缓存，链接解析有日志，创建失败仅 warn",
  /pub fn data_dir\(\) -> PathBuf \{[\s\S]{0,180}?OnceLock<PathBuf>[\s\S]{0,420}?let raw = atsdata_dir\(\)\.join\(app_dir_name\(\)\);[\s\S]{0,140}?let dir = real_path\(&raw\);/.test(lib)
  && /if dir != raw \{[\s\S]{0,260}?junction\/symlink，已解析为真实路径/.test(lib)
  && /create_dir_all\(&dir\)[\s\S]{0,120}?log::warn!\("\[配置\] 创建数据目录失败/.test(lib));
t("B6 旧回退逻辑彻底移除（无 .amengboard / USERPROFILE / 写探针）",
  !/fn env_data_dir\(/.test(lib) && !/fn probe_writable\(/.test(lib) && !/fn dir_exists_or_creatable\(/.test(lib)
  && !/env_data_dir\("USERPROFILE"\)/.test(lib) && !/exe_dir\.join\("\.amengboard"\)/.test(lib));
t("B7 启动配置报告打印数据根与 configs.json 落点",
  /lines\.push\(format!\(\s*"数据根 → \{\}（configs\.json：\{\}）",\s*data_dir\(\)\.display\(\),\s*configs_path\(\)\.display\(\)\s*\)\);/.test(lib));

console.log("== C. 布局语义（纯逻辑镜像）==");
const joinWin = (...p) => p.map((x) => x.replace(/[\\/]+$/, "")).join("\\");
// 镜像 app_dir_name()：分目录名跟随软件目录实际文件名（默认正式长名，绝无短名硬编码）
function appDirName(softwareDirPath) {
  const base = path.win32.basename(softwareDirPath);
  return base && base !== "." && base !== "\\" ? base : "board.amengteachingservice.app";
}
function resolveDataRoot(install, configObj, appName = "board.amengteachingservice.app") {
  let raw = "";
  if (typeof configObj === "string") raw = configObj;
  else if (configObj && typeof configObj === "object") {
    for (const k of ["atsdata", "atsdata_parent", "atsDataParent", "atsData", "atsdataPath"]) {
      if (typeof configObj[k] === "string") { raw = configObj[k]; break; }
    }
  }
  raw = raw.trim();
  let parent = install;
  if (raw) {
    const abs = /^[A-Za-z]:[\\/]/.test(raw);
    if (abs) parent = raw;
    else if (raw !== ".") parent = joinWin(install, raw);
  }
  return joinWin(parent, "atsdata", appName);
}
const I = "C:\\ATS";
t("C1 缺省 configs.json ⇒ {install_folder}\\atsdata\\<本软件目录名>（正式长名）",
  resolveDataRoot(I, null) === "C:\\ATS\\atsdata\\board.amengteachingservice.app");
t("C2 默认 atsdata 与 {install_folder}\\com.amengteachingservice.app 同级",
  path.win32.dirname(resolveDataRoot(I, null)) === path.win32.join(I, "atsdata")
  && path.win32.dirname(path.win32.dirname(resolveDataRoot(I, null))) === I);
t("C3 绝对路径记录 ⇒ <记录>\\atsdata\\<本软件目录名>",
  resolveDataRoot(I, { atsdata: "D:\\ATSDataRoot" }) === "D:\\ATSDataRoot\\atsdata\\board.amengteachingservice.app");
t("C4 相对路径按 install_folder 解析",
  resolveDataRoot(I, { atsdata: "data" }) === "C:\\ATS\\data\\atsdata\\board.amengteachingservice.app");
t("C5 '.' 等价 install_folder",
  resolveDataRoot(I, { atsdata: "." }) === "C:\\ATS\\atsdata\\board.amengteachingservice.app");
t("C6 兼容别名 atsdata_parent / JSON 字符串",
  resolveDataRoot(I, { atsdata_parent: "D:\\X" }) === "D:\\X\\atsdata\\board.amengteachingservice.app"
  && resolveDataRoot(I, "D:\\Y") === "D:\\Y\\atsdata\\board.amengteachingservice.app");
// 镜像 software_dir()：生产 exe 直接在子项目根 → exe 目录；开发从 release 上溯找含 src-tauri 的工程根
function softwareDir(exeDir, hasSrcTauri) {
  const parts = exeDir.split("\\");
  for (let i = parts.length; i >= 1; i--) {
    const cur = parts.slice(0, i).join("\\");
    if (hasSrcTauri(cur)) return cur;
  }
  return exeDir;
}
const devExeDir = "I:\\AmengTeachingService\\board.amengteachingservice.app\\src-tauri\\target\\release";
const prodExeDirLong = "D:\\ATS\\board.amengteachingservice.app";
const prodExeDirShort = "D:\\ATS\\board.ats.app";
t("C7 生产/开发两种形态：生产 exe 直接在子项目根；开发上溯到含 src-tauri 的工程根",
  softwareDir(prodExeDirLong, () => false) === prodExeDirLong
  && softwareDir(devExeDir, (p) => /board\.amengteachingservice\.app$/.test(p))
       === "I:\\AmengTeachingService\\board.amengteachingservice.app"
  && path.win32.dirname(softwareDir(prodExeDirLong, () => false)) === "D:\\ATS"
  && path.win32.dirname(softwareDir(devExeDir, (p) => /board\.amengteachingservice\.app$/.test(p)))
       === "I:\\AmengTeachingService");
t("C8 数据分目录随本体实际名：长名装 → atsdata\\board.amengteachingservice.app；短名装 → atsdata\\board.ats.app",
  resolveDataRoot(I, null, appDirName(prodExeDirLong)) === "C:\\ATS\\atsdata\\board.amengteachingservice.app"
  && resolveDataRoot(I, null, appDirName(prodExeDirShort)) === "C:\\ATS\\atsdata\\board.ats.app");
t("C9 开发默认数据根 = 工作空间根\\atsdata\\board.amengteachingservice.app（不再是 target/release/.amengboard）",
  resolveDataRoot("I:\\AmengTeachingService", null, appDirName("I:\\AmengTeachingService\\board.amengteachingservice.app"))
    === "I:\\AmengTeachingService\\atsdata\\board.amengteachingservice.app");

console.log("== J. junction / symlink 路径解析（12-19）==");
t("J1 真实路径解析：canonicalize 已存在目标；不存在时上溯最近存在祖先解析并拼回剩余层级；去掉 verbatim 前缀",
  /pub fn real_path\(p: &std::path::Path\) -> PathBuf \{[\s\S]{0,700}?let abs = normalize_lexically\(abs\);[\s\S]{0,200}?std::fs::canonicalize\(&abs\)[\s\S]{0,100}?strip_verbatim_prefix\(c\)[\s\S]{0,700}?let Some\(name\) = cur\.file_name\(\) else \{ break \};[\s\S]{0,500}?std::fs::canonicalize\(&parent\)[\s\S]{0,220}?strip_verbatim_prefix\(c\)[\s\S]{0,220}?normalize_lexically\(out\)/.test(lib));
t("J2 strip_verbatim_prefix 处理 \\\\?\\C:\\（VerbatimDisk）与 \\\\?\\UNC\\（VerbatimUNC）",
  /fn strip_verbatim_prefix\(p: PathBuf\) -> PathBuf \{[\s\S]{0,700}?Prefix::VerbatimDisk\(drive\)[\s\S]{0,200}?drive as char[\s\S]{0,500}?Prefix::VerbatimUNC\(server, share\)/.test(lib));
t("J3 normalize_lexically 去掉 CurDir、折叠 ParentDir（不弹掉根/盘符/前缀）",
  /fn normalize_lexically\(p: PathBuf\) -> PathBuf \{[\s\S]{0,500}?Component::CurDir => \{\}[\s\S]{0,200}?Component::ParentDir => \{[\s\S]{0,160}?out\.file_name\(\)\.is_some\(\)[\s\S]{0,80}?out\.pop\(\);/.test(lib));
t("J4 software_dir 只去 verbatim 前缀、刻意不解引用链接（保本体目录名/install_folder/configs 稳定）",
  /fn software_dir\(\) -> PathBuf \{[\s\S]{0,900}?strip_verbatim_prefix\(d\.to_path_buf\(\)\)[\s\S]{0,900}?\n\}/.test(lib)
  && /刻意不做 `real_path`[\s\S]{0,160}?app_dir_name\(\)/.test(lib)
  && !/fn software_dir\(\) -> PathBuf \{[^}]*real_path\(/.test(lib));
t("J5 absolutize 委托 real_path；白名单 bases 也 real_path（与写入目标的物理路径对齐）",
  /fn absolutize\(path: &str\) -> Option<std::path::PathBuf> \{\s*Some\(real_path\(&std::path::PathBuf::from\(path\)\)\)\s*\}/.test(lib)
  && /bases\.push\(real_path\(&up\)\);/.test(lib)
  && /bases\.push\(real_path\(&raw\)\);/.test(lib)
  && /bases\.push\(real_path\(&ai_dir\(\)\)\);/.test(lib)
  && !/std::fs::canonicalize\(&up\)/.test(lib));
t("J6 ats_home：ATS_HOME 与 exe 目录都经 crate::real_path（端点文件路径交给其他进程）",
  /fn ats_home\(\) -> std::path::PathBuf \{[\s\S]{0,700}?crate::real_path\(std::path::Path::new\(trimmed\)\)[\s\S]{0,700}?let exe_dir = crate::real_path\(/.test(atsIpc));
t("J7 外部程序路径：open_ai_window spawn 前 real_path；speech prog_dir / 加载 DLL 的 exe_dir 都 real_path",
  /let exe = find_ai_exe\(\)[\s\S]{0,600}?let exe = real_path\(&exe\);[\s\S]{0,1200}?Command::new\(&exe\)/.test(lib)
  && /fn prog_dir\(\) -> Result<PathBuf, String> \{[\s\S]{0,320}?Ok\(crate::real_path\(&dir\)\)/.test(speech)
  && /let exe_dir = std::env::current_exe\(\)[\s\S]{0,320}?let exe_dir = crate::real_path\(&exe_dir\);/.test(speech));
t("J8 数据路径的所有读者都从 data_dir() 派生（日志/草稿/截图/AI/联网/PPT 缩略图）",
  /data_dir\(\)\.join\("logs"\)/.test(lib)
  && /data_dir\(\)\.join\("stepfiles"\)/.test(lib)
  && /data_dir\(\)\.join\("snapshots"\)/.test(lib)
  && /data_dir\(\)\.join\("ai"\)/.test(lib)
  && /data_dir\(\)\.join\("Websearch\.json"\)/.test(lib)
  && /crate::data_dir\(\)\.join\("pptthumbs"\)/.test(fs.readFileSync(path.join(APP, "src-tauri/src/ppt.rs"), "utf8")));

console.log(`RESULT ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
