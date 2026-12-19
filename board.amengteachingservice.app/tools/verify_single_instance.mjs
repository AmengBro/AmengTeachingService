/**
 * 单实例防重复启动探针（12-19）。
 *
 * 行为：已有 AmengBoard 实例运行时，再次启动直接弹出
 * 「AmengBoard 已在运行」系统提示框并退出，不再创建窗口 / 后台线程。
 * 实现：命名互斥体 CreateMutexW + ERROR_ALREADY_EXISTS（管理员/非管理员跨权限时
 * ERROR_ACCESS_DENIED 也视为已运行）。
 *
 * 本机 WebView2 调试端口探针失效，这里做源码接线验证（Rust 源码正则钉住）。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const lib = readFileSync(path.join(APP, "src-tauri/src/lib.rs"), "utf8");

let pass = 0, fail = 0;
function t(name, ok, extra = "") {
  if (ok) { pass++; console.log("  OK  ", name); }
  else { fail++; console.log("  FAIL", name, extra); }
}

console.log("== 单实例防重复启动 ==");
t("S1 命名互斥体名使用 Local\\ 会话内命名空间",
  /const SINGLE_INSTANCE_MUTEX: &str = "Local\\\\AmengBoard\.SingleInstance";/.test(lib));

const cargo = readFileSync(path.join(APP, "src-tauri/Cargo.toml"), "utf8");
t("S10 Cargo.toml 启用 Win32_Security（CreateMutexW 受该 feature 门控）",
  /"Win32_Security"/.test(cargo));

const guard = (lib.match(/fn acquire_single_instance\(\) -> bool \{[\s\S]*?\n\}/) || [""])[0];
t("S2 使用 CreateMutexW 创建命名互斥体",
  /CreateMutexW\(None, false, PCWSTR\(name_w\.as_ptr\(\)\)\)/.test(guard));
t("S3 ERROR_ALREADY_EXISTS 判为已有实例并 CloseHandle 后返回 false",
  /GetLastError\(\) == ERROR_ALREADY_EXISTS[\s\S]{0,160}?CloseHandle\(handle\);[\s\S]{0,80}?false/.test(guard));
t("S4 首个实例故意不关句柄（mem::forget）保持互斥体存活至进程退出",
  /std::mem::forget\(handle\);[\s\S]{0,80}?true/.test(guard));
t("S5 跨权限 ERROR_ACCESS_DENIED 也视为已运行（防止提权实例旁再开一个）",
  /ERROR_ACCESS_DENIED\.0[\s\S]{0,120}?false/.test(guard));

const prompt = (lib.match(/fn prompt_already_running\(\) \{[\s\S]*?\n\}/) || [""])[0];
t("S6 提示框文案为「AmengBoard 已在运行」且用纯 Win32 MessageBoxW",
  /AmengBoard 已在运行/.test(prompt) && /MessageBoxW\(/.test(prompt));
t("S7 提示框置顶/前台，避免被其它窗口挡住",
  /MB_ICONINFORMATION \| MB_OK \| MB_SYSTEMMODAL \| MB_SETFOREGROUND \| MB_TOPMOST/.test(prompt));

const runBody = (lib.match(/pub fn run\(\) \{[\s\S]*?\n\}/) || [""])[0];
t("S8 run() 最开头拦截：判断 acquire_single_instance() 失败即提示并 return",
  /pub fn run\(\) \{\n[\s\S]{0,260}?if !acquire_single_instance\(\) \{[\s\S]{0,120}?prompt_already_running\(\);[\s\S]{0,80}?return;/.test(lib));
t("S9 单实例闸门先于 WebView2 检查与 tauri Builder / setup",
  runBody.indexOf("acquire_single_instance") >= 0
  && runBody.indexOf("acquire_single_instance") < runBody.indexOf("webview2_installed")
  && runBody.indexOf("acquire_single_instance") < runBody.indexOf("tauri::Builder::default()"));

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
