/**
 * 「模型存放位置」设置弹窗（首次启动、程序目录含中文时由后端弹出）。
 *
 * 流程：输入目录 → 确认 → speech_setup_install（后端校验 + 搬运 + 写清单）
 * → 进度走 setup-progress 事件实时刷进度条 → 完成显示落点 → 完成键关窗。
 * 直接关窗 = 跳过，后端在关闭事件里退回自动搬运兜底（ProgramData）。
 */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { applyTheme, DEFAULT_SETTINGS } from "./theme.js";

// 跟随 App 明暗（不再只看系统 prefers-color-scheme）：
// 否则 App 设成亮色、系统设成暗色时，这个窗口会跟别处对不上。
(async () => {
  try {
    const raw = await invoke("get_settings");
    const s = typeof raw === "string" ? JSON.parse(raw) : raw;
    applyTheme({ ...DEFAULT_SETTINGS, ...(s || {}) });
  } catch (e) {
    applyTheme({ ...DEFAULT_SETTINGS });
  }
})();

const $ = (id) => document.getElementById(id);
const input = $("dirInput");
const btnOk = $("btnOk");
const btnFinish = $("btnFinish");
const errLine = $("errLine");
const errText = $("errText");
const progressArea = $("progressArea");
const progressText = $("progressText");
const progressPct = $("progressPct");
const barFill = $("barFill");
const doneArea = $("doneArea");
const donePath = $("donePath");

// 前端异常落进后端日志（WebView2 里 console 看不到，现场只剩"窗口点了没反应"）
window.addEventListener("error", (e) => {
  invoke("js_log", { msg: `speech-setup: ${e.message}` }).catch(() => {});
});

function setBusy(busy) {
  btnOk.disabled = busy;
  input.disabled = busy;
}

btnOk.addEventListener("click", async () => {
  errLine.hidden = true;
  setBusy(true);
  progressArea.hidden = false;
  progressText.textContent = "正在搬运模型…";
  progressPct.textContent = "0%";
  barFill.style.width = "0%";
  try {
    const r = await invoke("speech_setup_install", { dir: input.value });
    // 成功：隐藏进度与错误，显示落点，确认键换成完成键
    progressArea.hidden = true;
    donePath.textContent = r?.path || "";
    doneArea.hidden = false;
    btnOk.hidden = true;
    btnFinish.hidden = false;
    setBusy(false); // 恢复输入框（之前 setBusy(true) 后一直灰着，看着像卡死）
  } catch (e) {
    setBusy(false);
    progressArea.hidden = true;
    errText.textContent = String(e);
    errLine.hidden = false;
    invoke("js_log", { msg: `speech-setup 安装失败: ${e}` }).catch(() => {});
  }
});

btnFinish.addEventListener("click", async () => {
  // 一次性弹窗：安装完成直接销毁（不是隐藏）。
  // destroy 走 core:window ACL —— 之前窗口没进 capabilities，这里被拒 → "完成点不动"。
  // 兜底：destroy 失败再试 close，并把失败写进日志，别让现场只剩"点了没反应"。
  try {
    await getCurrentWindow().destroy();
  } catch (e) {
    invoke("js_log", { msg: `speech-setup: destroy 失败: ${e}` }).catch(() => {});
    try {
      await getCurrentWindow().close();
    } catch (_) {}
  }
});

// 搬运进度：后端按「已拷文件数 / 总数」推进
listen("setup-progress", (e) => {
  const { done, total } = e.payload || {};
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  barFill.style.width = pct + "%";
  progressPct.textContent = pct + "%";
  progressText.textContent = `正在搬运模型 ${done} / ${total}`;
}).catch((e) => {
  // 监听失败（典型：窗口没进 capabilities ACL）也要留痕，否则现场只剩"进度不动"
  invoke("js_log", { msg: `speech-setup: 监听 setup-progress 失败: ${e}` }).catch(() => {});
});
