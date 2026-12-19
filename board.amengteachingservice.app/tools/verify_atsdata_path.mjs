/**
 * atsdata 数据根路径规则探针（12-19）。
 *
 * 新规则：
 *   {install_folder}\configs.json 里记录一个路径（atsdata 的父目录）
 *   → {记录的父目录}\atsdata\<软件目录名>  （如 board.ats.app / com.ats.app）
 *   默认父目录 = {install_folder}（软件目录 board.ats.app 的上一级），
 *   即默认 {install_folder}\atsdata 与 {install_folder}\com.ats.app 同级。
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

let pass = 0, fail = 0;
const t = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  OK   ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
};

console.log("== A. 安装布局常量与目录解析 ==");
t("A1 常量：board.ats.app / configs.json / atsdata",
  /const BOARD_APP_DIR_NAME: &str = "board\.ats\.app";/.test(lib)
  && /const CONFIGS_FILE_NAME: &str = "configs\.json";/.test(lib)
  && /const ATSDATA_DIR_NAME: &str = "atsdata";/.test(lib));
t("A2 software_dir 向上找 board.ats.app 祖先，找不到退回 exe 所在目录",
  /fn software_dir\(\) -> PathBuf \{[\s\S]{0,900}?cur\.file_name\(\)\.and_then\(\|n\| n\.to_str\(\)\) == Some\(BOARD_APP_DIR_NAME\)[\s\S]{0,200}?return cur\.to_path_buf\(\);[\s\S]{0,600}?exe_dir\s*\}/.test(lib));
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
t("B4 atsdata_dir = atsdata_parent + atsdata",
  /pub fn atsdata_dir\(\) -> PathBuf \{[\s\S]{0,120}?atsdata_parent\(\)\.join\(ATSDATA_DIR_NAME\)/.test(lib));
t("B5 data_dir = atsdata_dir + board.ats.app，OnceLock 缓存，创建失败仅 warn",
  /pub fn data_dir\(\) -> PathBuf \{[\s\S]{0,160}?OnceLock<PathBuf>[\s\S]{0,160}?let dir = atsdata_dir\(\)\.join\(BOARD_APP_DIR_NAME\);/.test(lib)
  && /create_dir_all\(&dir\)[\s\S]{0,120}?log::warn!\("\[配置\] 创建数据目录失败/.test(lib));
t("B6 旧回退逻辑彻底移除（无 .amengboard / USERPROFILE / 写探针）",
  !/fn env_data_dir\(/.test(lib) && !/fn probe_writable\(/.test(lib) && !/fn dir_exists_or_creatable\(/.test(lib)
  && !/env_data_dir\("USERPROFILE"\)/.test(lib) && !/exe_dir\.join\("\.amengboard"\)/.test(lib));
t("B7 启动配置报告打印数据根与 configs.json 落点",
  /lines\.push\(format!\(\s*"数据根 → \{\}（configs\.json：\{\}）",\s*data_dir\(\)\.display\(\),\s*configs_path\(\)\.display\(\)\s*\)\);/.test(lib));

console.log("== C. 布局语义（纯逻辑镜像）==");
const joinWin = (...p) => p.map((x) => x.replace(/[\\/]+$/, "")).join("\\");
function resolveDataRoot(install, configObj) {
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
  return joinWin(parent, "atsdata", "board.ats.app");
}
const I = "C:\\ATS";
t("C1 缺省 configs.json ⇒ {install_folder}\\atsdata\\board.ats.app",
  resolveDataRoot(I, null) === "C:\\ATS\\atsdata\\board.ats.app");
t("C2 默认 atsdata 与 {install_folder}\\com.ats.app 同级",
  path.win32.dirname(resolveDataRoot(I, null)) === path.win32.join(I, "atsdata")
  && path.win32.dirname(path.win32.dirname(resolveDataRoot(I, null))) === I
  && path.win32.join(I, "com.ats.app").startsWith(I + "\\"));
t("C3 绝对路径记录 ⇒ <记录>\\atsdata\\board.ats.app",
  resolveDataRoot(I, { atsdata: "D:\\ATSDataRoot" }) === "D:\\ATSDataRoot\\atsdata\\board.ats.app");
t("C4 相对路径按 install_folder 解析",
  resolveDataRoot(I, { atsdata: "data" }) === "C:\\ATS\\data\\atsdata\\board.ats.app");
t("C5 '.' 等价 install_folder",
  resolveDataRoot(I, { atsdata: "." }) === "C:\\ATS\\atsdata\\board.ats.app");
t("C6 兼容别名 atsdata_parent / JSON 字符串",
  resolveDataRoot(I, { atsdata_parent: "D:\\X" }) === "D:\\X\\atsdata\\board.ats.app"
  && resolveDataRoot(I, "D:\\Y") === "D:\\Y\\atsdata\\board.ats.app");

console.log(`RESULT ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
