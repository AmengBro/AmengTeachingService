/**
 * AI 助手窗口逻辑（豆包风格悬浮窗）。
 *
 * - 顶栏只是**功能按钮栏**（历史会话）；拖动 / 缩放 / 关闭全交给系统标题栏
 * - 关闭 = 系统标题栏的 X（退出进程，退出前在 Rust 侧停录音）
 * - 截图：隐藏自己 → 请 board 的批注层框选 → 收到选区显示缩略图
 * - 提问：整段对话（含截图）交给后端 ai_chat 转发
 */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow, LogicalSize } from "@tauri-apps/api/window";
import { applyTheme, DEFAULT_SETTINGS } from "./theme.js";
import { marked } from "marked";
import DOMPurify from "dompurify";
// 跨进程通路（2026-10-25 拆分新增）：与 board 之间的最小 IPC。
import { ipcSend, onIpc } from "./ats-ipc.js";

// ── GitHub 风格 Markdown 渲染（GFM：表格/任务列表/删除线/围栏代码）──
// 模型输出是 HTML 注入源，必须先 DOMPurify 净化再进 DOM，防 XSS。
marked.setOptions({ gfm: true, breaks: true });
function markdownify(src) {
  const html = marked.parse(src || "", { async: false });
  return DOMPurify.sanitize(html, { USE_PROFILES: { html: true } });
}

const heroEl = document.getElementById("hero");
const msgsEl = document.getElementById("msgs");
const bodyEl = document.getElementById("body");
const inputEl = document.getElementById("input");
const btnSend = document.getElementById("btnSend");
const btnShot = document.getElementById("btnShot");
const btnSearch = document.getElementById("btnSearch");
const recoList = document.getElementById("recoList");
const shotPreview = document.getElementById("shotPreview");

// 时光机 / 面板内快捷设置控件
const btnHistory = document.getElementById("btnHistory");
const historyOverlay = document.getElementById("historyOverlay");
const histList = document.getElementById("histList");
const btnHistClose = document.getElementById("btnHistClose");
const btnNewChat = document.getElementById("btnNewChat");
const chkThink = document.getElementById("chkThink");
// 自定义模型下拉（替代原生 select）
const modelDd = document.getElementById("modelDd");
const modelBtn = document.getElementById("modelBtn");
const modelBtnText = document.getElementById("modelBtnText");
const modelMenu = document.getElementById("modelMenu");
const toastEl = document.getElementById("toast");

/** 当前会话 id（一次连续对话一个 id；新建对话 / 加载历史会重置）。 */
let currentSessionId = null;
/** 首 token 是否已到达（决定是否还显示「思考中…」动态点）。 */
let firstToken = false;
/** 动态点计时器：首 token 前让「思考中」后面的点循环转。 */
let dotsTimer = null;

// 思考开关 / 模型选择：存 localStorage（仅 AI 面板内部用，不污染全局设置链）
const AI_THINK_KEY = "ameng_ai_think";
const AI_MODEL_KEY = "ameng_ai_model";
function loadLocal(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v;
  } catch {
    return fallback;
  }
}
function saveLocal(key, val) {
  try { localStorage.setItem(key, val); } catch {}
}

/** 「为你推荐」快捷问题：点击填入输入框 */
const RECOS = [
  "帮我讲解这道题",
  "把这段文字翻译成英文",
  "根据这页内容出 3 道练习题",
  "总结这个知识点的要点",
];

/** 对话历史：[{ role:"user"|"assistant"|"error", text, images? }] */
const history = [];
/** 待发送的截图（可多张，横排展示）。 */
const pendingImages = [];
/** 待发送张数上限：纯粹防手滑，接口本身单请求能收 600 张。 */
const SHOT_MAX = 9;
let busy = false;

// AI 面板基准尺寸（与 lib.rs open_ai_window 的 inner_size 对齐）。
// 缩放 = 真正改窗口尺寸：窗口变成「基准 × 比例」，.panel 的 transform 同步把内容放大，
// 于是「窗口变大」与「组件变大」一起发生——不再只是组件缩放、窗口纹丝不动。
const AI_BASE_W = 400;
const AI_BASE_H = 640;

// ── 主题：读设置 + 跟随变化 ────────────────────────────────
function apply(cfg) {
  const merged = { ...DEFAULT_SETTINGS, ...(cfg || {}) };
  applyTheme(merged);
  // R1：AI 面板缩放。--ai-scale 由 ai.html 的 .panel 用「反向尺寸 + transform」承接，
  // 这里额外真正改窗口尺寸，让缩放看得见、摸得着。
  const a = Math.max(0.5, Math.min(2, (Number(merged.aiScale) || 100) / 100));
  document.documentElement.style.setProperty("--ai-scale", String(a));
  // 真正改窗口尺寸（logical size）：缩放 1.5 → 窗口 600×960，内容同步放大。
  if (typeof a === "number" && a > 0) {
    getCurrentWindow()
      .setSize(new LogicalSize(AI_BASE_W * a, AI_BASE_H * a))
      .catch(() => {});
  }
}
async function loadSettings() {
  try {
    const raw = await invoke("get_settings");
    apply(typeof raw === "string" ? JSON.parse(raw) : raw);
  } catch (err) {
    console.error("[ai] 读取设置失败", err);
    apply(null);
  }
}
// 🔴 2026-10-25 拆分：删掉了 `listen("settings-changed", …)`。
//    那是 board 的设置广播（board 的 settings.json 变更 → 各窗口同步）。
//    AI 独立后用**自己的**配置文件，结构同原 `.amengboard/ai/`，
//    再也不需要跟着 board 的设置变。
loadSettings();
loadModelProviders();

// ── 轻量 toast（替代原生 alert）──
// Fluent InfoBar 风格：图标 + 文字（A萌菌 指定不要光秃秃的气泡）。
// 图标走 lucide SVG（不用 emoji）；文字仍用 textContent 注入防 XSS。
const TOAST_ICON_INFO =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg>';
const TOAST_ICON_ERR =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 20h16a2 2 0 0 0 1.73-2Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>';
let toastTimer = null;
function toast(msg, isErr = false) {
  toastEl.innerHTML =
    '<span class="toastIcon">' +
    (isErr ? TOAST_ICON_ERR : TOAST_ICON_INFO) +
    '</span><span class="toastText"></span>';
  toastEl.querySelector(".toastText").textContent = msg;
  toastEl.hidden = false;
  toastEl.classList.toggle("err", isErr);
  // 强制 reflow 让过渡生效
  void toastEl.offsetWidth;
  toastEl.classList.add("show");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.classList.remove("show");
    setTimeout(() => { toastEl.hidden = true; }, 180);
  }, 2600);
}

// 思考开关 / 模型选择：从 localStorage 恢复，变更即存（面板内快捷设置）
chkThink.checked = loadLocal(AI_THINK_KEY, "0") === "1";
chkThink.addEventListener("change", () =>
  saveLocal(AI_THINK_KEY, chkThink.checked ? "1" : "0"),
);
function getThink() { return chkThink.checked; }

// ── 自定义模型下拉：数据来自后端 get_ai_providers（多厂商 / 多模型）──
// 选中值格式：`<厂商序号>:<模型名>`，与 Rust ai_chat 的 modelOverride 约定一致。
let modelProviders = [];
let modelDefaultIndex = 0;

function getModel() {
  // 返回 "n:model"；未选则回落到默认厂商的首模型
  const v = loadLocal(AI_MODEL_KEY, "");
  if (v) return v;
  const p = modelProviders[modelDefaultIndex] || modelProviders[0];
  if (p && p.models && p.models.length) return p.index + ":" + p.models[0];
  return "0:deepseek-flash";
}
function setModel(val) { saveLocal(AI_MODEL_KEY, val); refreshModelBtn(); }

function refreshModelBtn() {
  const sel = getModel();
  let label = sel;
  for (const p of modelProviders) {
    const m = p.models.find((x) => p.index + ":" + x === sel);
    if (m) { label = `${p.name} · ${m}`; break; }
  }
  modelBtnText.textContent = label;
}

/** 折叠分组的展开状态：记录哪些厂商 section 是展开的。
 *  默认只展开「当前选中模型所在的厂商」，其余收起，菜单保持紧凑。 */
let modelExpanded = null;
function ensureModelExpanded() {
  if (modelExpanded) return;
  modelExpanded = new Set();
  const sel = getModel();
  for (const p of modelProviders) {
    if (p.models && p.models.some((m) => p.index + ":" + m === sel)) {
      modelExpanded.add(p.index);
      break;
    }
  }
  // 兜底：都没命中（比如回落默认项）则展开第一个厂商
  if (modelExpanded.size === 0 && modelProviders.length) {
    modelExpanded.add(modelProviders[0].index);
  }
}

function buildModelMenu() {
  ensureModelExpanded();
  modelMenu.innerHTML = "";
  const chevSvg =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>';
  const checkSvg =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>';
  for (const p of modelProviders) {
    const section = document.createElement("div");
    section.className = "ddSection" + (modelExpanded.has(p.index) ? "" : " collapsed");

    // 可点击的厂商折叠头
    const header = document.createElement("button");
    header.type = "button";
    header.className = "ddGroup";
    const label = document.createElement("span");
    label.className = "ddGroupLabel";
    label.textContent = p.name + (p.has_key ? "" : "（未配 key）");
    const chevron = document.createElement("span");
    chevron.className = "ddGroupChevron";
    chevron.innerHTML = chevSvg;
    header.appendChild(label);
    header.appendChild(chevron);
    header.addEventListener("click", (e) => {
      e.stopPropagation();
      if (modelExpanded.has(p.index)) modelExpanded.delete(p.index);
      else modelExpanded.add(p.index);
      section.classList.toggle("collapsed", !modelExpanded.has(p.index));
    });

    // 该厂商下的模型列表
    const items = document.createElement("div");
    items.className = "ddGroupItems";
    for (const m of p.models) {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "ddItem" + (p.index + ":" + m === getModel() ? " sel" : "");
      const check = document.createElement("span");
      check.className = "ddCheck";
      check.innerHTML = checkSvg;
      const name = document.createElement("span");
      name.className = "ddName";
      name.textContent = m;
      item.appendChild(check);
      item.appendChild(name);
      item.addEventListener("click", (e) => {
        e.stopPropagation();
        setModel(p.index + ":" + m);
        closeModelMenu();
      });
      items.appendChild(item);
    }

    section.appendChild(header);
    section.appendChild(items);
    modelMenu.appendChild(section);
  }
}

function openModelMenu() {
  buildModelMenu();
  modelMenu.hidden = false;
  modelDd.classList.add("open");
  // 菜单向下展开，但把高度限在面板可视范围内：
  // 用 getBoundingClientRect 取「面板底边 - 菜单顶边」的剩余空间，
  // 除以 --ai-scale 还原回未缩放坐标（.panel 用 transform: scale 承接），
  // 设为 max-height → 内容超出就滚动，绝不溢出被裁（超框 bug 用滚动条解决）。
  const scale = parseFloat(
    getComputedStyle(document.documentElement).getPropertyValue("--ai-scale"),
  ) || 1;
  const panelRect = document.querySelector(".panel").getBoundingClientRect();
  const menuRect = modelMenu.getBoundingClientRect();
  const avail = (panelRect.bottom - menuRect.top - 8) / scale;
  // 不设下限：avail 就是面板真实剩余空间，菜单恰好占满、绝不越界被裁，
  // 内容超出在菜单内部滚动（配可见滚动条）。仅兜底防负值。
  modelMenu.style.maxHeight = Math.max(0, avail) + "px";
}
function closeModelMenu() {
  modelMenu.hidden = true;
  modelDd.classList.remove("open");
}
modelBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  if (modelMenu.hidden) openModelMenu(); else closeModelMenu();
});
document.addEventListener("click", (e) => {
  if (!modelDd.contains(e.target)) closeModelMenu();
});

async function loadModelProviders() {
  try {
    const list = await invoke("get_ai_providers");
    if (Array.isArray(list) && list.length) {
      modelProviders = list;
      // 默认选中项：优先用 Default 配置（config.toml 的 default 字段无法前传，这里退化为 0 号）
      modelDefaultIndex = 0;
      refreshModelBtn();
      return;
    }
  } catch (err) {
    console.error("[ai] 读取厂商列表失败", err);
  }
  // 兜底：后端不可达时给一个最小可用项
  modelProviders = [{
    index: 0, name: "DeepSeek",
    base_url: "", api_type: "chat",
    models: ["deepseek-flash", "deepseek-v4-pro"], think_model: "", has_key: true,
  }];
  refreshModelBtn();
}

// ── 推荐卡片 ──────────────────────────────────────────────
for (const text of RECOS) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "recoCard";
  b.textContent = text;
  b.addEventListener("click", () => {
    inputEl.value = text;
    inputEl.focus();
    autoGrow();
  });
  recoList.appendChild(b);
}

// ── 窗口拖动：交给系统标题栏 ──────────────────────────────
//
// 🔴 2026-10-25 从 board 拆成独立程序时，**整段手写拖动逻辑删除**。
//
// 原先 board 里的 AI 窗口是「无边框透明卡片 + 自绘顶栏」，为了能拖动它付出了：
//   · 一套按指针增量手动定位窗口的代码（触屏与鼠标两条分支）；
//   · 串行化位置发送器（否则并发 invoke 落地顺序不定，窗口横跳）；
//   · 配套的 win32 标题栏守卫（压住 GDI 渐变栏）。
// 而拆出来时定了「AI 是跨平台部分，用普通系统标题栏」——
// 有真标题栏，拖动 / 缩放 / 贴边全是系统白送的，且不需要任何 win32 代码。
// 这段历史留在 board 的 git 记录里（`git log -- src/ai.js`），备查。


// 🔴 **自绘关闭按钮已删**（2026-10-25）。
//
// 原先面板右上角有个自绘的「✕」，作用是「隐藏窗口（不退出、不占任务栏）」。
// 拆成独立程序并改用**系统标题栏**后，标题栏右上角本来就有系统 X，
// 两者并存就是「两个关闭按钮」——纯倒退，用户也明确要求删掉自绘那个。
//
// 现在唯一的关闭方式是系统标题栏的 X。语义随之明确为：
//   · **X = 退出进程**（普通窗口语义，不是"隐藏"）；
//   · 退出前先停录音 —— 否则麦克风被占着不释放，下次开 AI 会打不开。
//     这件事在 Rust 侧做（见 src-tauri/src/lib.rs 的 CloseRequested 处理），
//     因为进程退出时前端的 JS 未必来得及跑完。
//
// 「隐藏但不退出」这个语义没有丢：它由 **board 侧唤起**承担 ——
// 点 dock 的 AI 按钮会拉起/点亮已有的 AI 实例（单实例），而不是新开一个。

// ── 渲染 ──────────────────────────────────────────────────
function bubbleClass(role) {
  return role === "user" ? "u" : role === "error" ? "err" : "a";
}

function render() {
  const has = history.length > 0;
  heroEl.hidden = has;
  msgsEl.hidden = !has;
  for (const node of [...msgsEl.querySelectorAll(".msg")]) node.remove();
  for (const m of history) {
    // 空回答气泡不渲染：文本兜底路径下 ai-clear 会把「模型把工具调用写成正文」那段
    // 清空，留下一条空 assistant，直接跳过可避免出现一个空白气泡。
    if (m.role === "assistant" && !m.text && !msgImages(m).length) continue;
    // 旧的「联网搜索结果卡片」已废弃：联网改为 AI 工具（web_search toolcall），
    // 结果由模型直接融入回答，不再单独渲染卡片。
    if (m.role === "tool") {
      // 工具过程：不是气泡，是贴在对话流里的一张过程卡（调用中 → 逐行进度 → 完成）
      const wrapT = document.createElement("div");
      wrapT.className = "msg a";
      wrapT.appendChild(renderToolRun(m.tool || {}));
      msgsEl.appendChild(wrapT);
      continue;
    }
    const wrap = document.createElement("div");
    wrap.className = "msg " + bubbleClass(m.role);
    const b = document.createElement("div");
    b.className = "bubble";
    // 图片：一条消息可以带多张，逐张 append
    // （.bubble img 已有 max-width:100% + max-height:220px 约束，多张会自然换行）
    const imgs = msgImages(m);
    imgs.forEach((src, i) => {
      const img = document.createElement("img");
      img.src = src;
      img.alt = imgs.length > 1 ? `截图 ${i + 1}` : "截图";
      b.appendChild(img);
    });
    if (m.text) {
      if (m.role === "user") {
        // 用户输入按纯文本，避免把学生随手打的 # 之类当成标题
        b.appendChild(document.createTextNode(m.text));
      } else {
        const md = document.createElement("div");
        md.className = "markdown-body";
        md.innerHTML = markdownify(m.text);
        b.appendChild(md);
      }
    }
    wrap.appendChild(b);
    msgsEl.appendChild(wrap);
  }
  bodyEl.scrollTop = bodyEl.scrollHeight;
}

// ── 工具过程卡片 ────────────────────────────────────────────
// 工具调用是「过程」不是「一句话提示」：贴在对话流里，可看到内容行与写入进度。
const TOOL_ICON = {
  web_search:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.6-3.6" /></svg>',
  write_file:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6" /><path d="M12 11v6" /><path d="M9 14h6" /></svg>',
  _default:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><circle cx="12" cy="12" r="3" /><path d="M12 2v4" /><path d="M12 18v4" /><path d="M2 12h4" /><path d="M18 12h4" /></svg>',
};

function baseName(p) {
  const s = String(p || "");
  const i = Math.max(s.lastIndexOf("\\"), s.lastIndexOf("/"));
  return i >= 0 ? s.slice(i + 1) : s || "文件";
}

function renderToolRun(t) {
  const finished = t.phase === "done";
  const okState = finished ? (t.ok ? "ok" : "fail") : "busy";
  const box = document.createElement("div");
  box.className = `toolRun ${okState}`;

  const head = document.createElement("div");
  head.className = "toolHead";
  const icon = document.createElement("span");
  icon.className = "toolIcon";
  icon.innerHTML = TOOL_ICON[t.name] || TOOL_ICON._default;
  const label = document.createElement("span");
  label.className = "toolLabel";
  label.textContent =
    t.name === "web_search" ? "搜索" : t.name === "write_file" ? "写文件" : String(t.name || "工具");
  const badge = document.createElement("span");
  badge.className = "toolBadge";
  badge.textContent = finished ? (t.ok ? "✓" : "✗") : "调用中…";
  head.appendChild(icon);
  head.appendChild(label);
  head.appendChild(badge);
  box.appendChild(head);

  // 写文件：把要写的内容按行铺出来（`| 行内容`），让用户一眼看到 AI 到底写了什么
  if (t.name === "write_file" && Array.isArray(t.preview) && t.preview.length) {
    const body = document.createElement("div");
    body.className = "toolBody";
    for (const ln of t.preview.slice(0, 6)) {
      const d = document.createElement("div");
      d.className = "toolLine";
      d.textContent = "| " + (ln === "" ? " " : ln);
      body.appendChild(d);
    }
    if (t.total > t.preview.length) {
      const more = document.createElement("div");
      more.className = "toolMore";
      more.textContent = `…还有 ${t.total - t.preview.length} 行`;
      body.appendChild(more);
    }
    box.appendChild(body);
  }

  // 进度 / 结论行
  let foot = "";
  if (t.name === "write_file") {
    const b = baseName(t.file);
    if (finished) {
      foot = t.ok ? `已完成写入文件：${b}` : t.text || "写入失败";
    } else if (t.phase === "progress") {
      foot = `正在写入 ${b} 第 ${t.line}/${t.total} 行…`;
    } else {
      foot = `准备写入 ${b}${t.total ? `（共 ${t.total} 行）` : ""}`;
    }
  } else if (t.name === "web_search") {
    if (finished) foot = t.ok ? t.text || "搜索完成" : t.text || "搜索失败";
    else foot = "正在搜索…";
  } else if (finished) {
    foot = t.text || (t.ok ? "已完成" : "执行失败");
  } else {
    foot = "执行中…";
  }
  const footEl = document.createElement("div");
  footEl.className = "toolFoot";
  footEl.textContent = foot;
  if (t.file) footEl.title = t.file; // 完整路径塞进悬浮提示，界面只显示文件名
  box.appendChild(footEl);

  return box;
}

/**
 * 取一条消息携带的图片列表。
 * 统一成数组：新格式用 `images`，旧存档是单张 `image` —— 两种都认，旧会话照样能打开。
 */
function msgImages(m) {
  if (!m) return [];
  if (Array.isArray(m.images)) return m.images.filter(Boolean);
  return m.image ? [m.image] : [];
}

/**
 * 渲染「待发送截图区」。
 * 多张时横排换行；每张外面包一层 `.shotItem`，删除按钮按它定位 ——
 * 若按容器定位，多张的删除按钮会全叠在容器右上角。缩略图用 `data-idx` 记住自己的下标。
 */
function renderShot() {
  shotPreview.textContent = "";
  if (!pendingImages.length) {
    shotPreview.hidden = true;
    return;
  }
  const frag = document.createDocumentFragment();
  pendingImages.forEach((src, i) => {
    const item = document.createElement("div");
    item.className = "shotItem";
    const img = document.createElement("img");
    img.src = src;
    img.alt = `待发送截图 ${i + 1}`;
    const del = document.createElement("button");
    del.type = "button";
    del.title = "移除这张截图";
    del.textContent = "×";
    del.dataset.idx = String(i);
    item.append(img, del);
    frag.appendChild(item);
  });
  shotPreview.appendChild(frag);
  shotPreview.hidden = false;
}

// 删除单张：事件委托（缩略图是动态生成的，没法预先绑到具体节点上）
shotPreview.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-idx]");
  if (!btn) return;
  pendingImages.splice(Number(btn.dataset.idx), 1);
  renderShot();
});

// ── 截图：隐藏自己 → 请 board 的批注层框选 → 回传后显示 ─────
//
// 🔴 2026-10-25 拆分改造：原来是**进程内 Tauri 事件**
//    （`emit("ai-capture-request")` → ink 收到 → `emit("ai-capture-result")`），
//    拆成独立进程后事件到不了 ⇒ 改走**最小 IPC**：
//      ai 连上 board 的本地服务（`std::net::TcpListener` + token），
//      发 `{"t":"capture"}` → board 让自己的 ink 层框选并截图 →
//      回 `{"t":"capture-result","dataUrl":…}` / `{"t":"capture-result","cancel":true}`。
//    连接细节封装在 ./ats-ipc.js（见那里），这里只发一句、收一句。
btnShot.addEventListener("click", async () => {
  try {
    await getCurrentWindow().hide();
    await ipcSend({ t: "capture" });
  } catch (err) {
    console.error("[ai] 进入框选失败", err);
    try {
      await getCurrentWindow().show();
    } catch {}
  }
});

// IPC 回包：board 把截图结果（或取消）送回来。
// 与旧的 `listen("ai-capture-result")` 等价，只是通道从进程内事件换成了 socket。
onIpc("capture-result", async (p) => {
  try {
    await getCurrentWindow().show();
    await getCurrentWindow().setFocus();
  } catch (err) {
    console.error("[ai] 唤回窗口失败", err);
  }
  if (p.cancel || !p.dataUrl) return;
  // 追加而不是覆盖 —— 于是可以连续框选多块区域，攒着一起提问。
  pendingImages.push(p.dataUrl);
  if (pendingImages.length > SHOT_MAX) {
    pendingImages.splice(0, pendingImages.length - SHOT_MAX);
    toast(`最多同时带 ${SHOT_MAX} 张截图，最早的那张已移除`, true);
  }
  renderShot();
  inputEl.focus();
});

// ── 发送 ──────────────────────────────────────────────────
// 「思考中」后面的点循环：. → .. → ... → .（让用户知道没卡死，而不是干等）
const DOT_FRAMES = [".", "..", "...", "."];
let dotFrame = 0;
function startDots() {
  stopDots();
  dotFrame = 0;
  dotsTimer = setInterval(() => {
    dotFrame = (dotFrame + 1) % DOT_FRAMES.length;
    // 按标记找占位，不能盲取最后一条：工具过程卡片可能已经插在占位后面
    const ph = history.find((m) => m.role === "assistant" && m.placeholder && !firstToken);
    if (ph) {
      ph.text = "思考中" + DOT_FRAMES[dotFrame];
      render();
    }
  }, 380);
}
function stopDots() {
  if (dotsTimer) { clearInterval(dotsTimer); dotsTimer = null; }
}

async function send(opts = {}) {
  if (busy) return;
  const text = inputEl.value.trim();
  if (!text && !pendingImages.length) return;

  // 整批挂到这条消息上（slice 复制：随后清空待发区不影响已入历史的引用）
  history.push({ role: "user", text, images: pendingImages.slice() });
  inputEl.value = "";
  autoGrow();
  pendingImages.length = 0;
  renderShot();

  // 新开一条会话（若当前没有）
  if (!currentSessionId) currentSessionId = String(Date.now());

  // 发给后端的载荷：**只带协议角色**（user / assistant）。
  // 🔴 必须过滤：history 里还混着两种「界面专用」条目——
  //   role:"tool"   工具过程卡片（ai-tool 事件插入，渲染「正在搜索…/正在写入…」）
  //   role:"error"  失败气泡（ai-error 事件插入）
  // 它们不是 OpenAI 协议消息：tool 卡片既没有 tool_call_id、也没有配对的
  // assistant.tool_calls，上行必被接口拒掉。实测 DeepSeek 真机返回：
  //   422 Unprocessable Entity  messages[3]: missing field `tool_call_id`
  // 而这条残留会一直留在 history 里，于是**从第 2 次提问起整轮对话全部失败**
  // （第 1 次因为还没有卡片所以正常）——正是「有 Key 也用不了」的原因。
  // 注：存档路径（ai-done 里的 clean）早就按同样理由过滤了 tool，
  // 这里当初只落实了一半，属于同一处逻辑漏了一边。
  const payload = history
    .filter((m) => m.role === "user" || m.role === "assistant")
    .map((m) => ({ role: m.role, text: m.text || "", images: msgImages(m) }));

  busy = true;
  btnSend.disabled = true;
  firstToken = false;
  // 占位：思考中 + 动态点（首 token 到达前一直转）。
  // placeholder 标记很关键：工具过程卡片会插在它后面，「占位」就不再位于末尾，
  // 后续清除/更新必须按标记找，绝不能盲取最后一条（否则会把工具卡片顶掉）。
  history.push({ role: "assistant", text: "思考中.", placeholder: true });
  render();
  startDots();

  try {
    // 流式：后端逐 token 经 ai-token 事件推回，这里只等命令收尾。
    // think 开启时后端强制 reasoner，model 选择被忽略；关闭时用当前 model。
    // 联网开关开启时每次发送都带 forceWeb（后端注入"必须调用 web_search"提示）。
    await invoke("ai_chat", {
      history: payload,
      think: getThink(),
      modelOverride: getModel(),
      forceWeb: searchOn,
    });
  } catch (err) {
    stopDots();
    if (!firstToken) {
      // 同 ai-token：按标记定位占位（末尾此时可能是工具卡片），不能盲改最后一条
      const ph = history.findIndex((m) => m.role === "assistant" && m.placeholder);
      if (ph >= 0) history[ph] = { role: "error", text: String(err) };
      else history.push({ role: "error", text: String(err) });
      render();
    }
  } finally {
    stopDots();
    busy = false;
    btnSend.disabled = false;
    render();
  }
}

btnSend.addEventListener("click", send);

// ── 联网搜索：TorF 开关（默认关），不是发送按钮 ──
// 点击只切状态不发送；开启后每次「发送」都会带 forceWeb=true
// （后端在消息里注入提示，模型会先调 web_search 工具再作答，来源融入回答）。
let searchOn = false;
function setSearch(on) {
  searchOn = !!on;
  btnSearch.classList.toggle("on", searchOn);
  btnSearch.setAttribute("aria-pressed", String(searchOn));
  btnSearch.title = searchOn ? "联网搜索：已开启（点击关闭）" : "联网搜索：已关闭（点击开启）";
}
btnSearch.addEventListener("click", () => setSearch(!searchOn));
setSearch(false);
inputEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    send();
  }
});

function autoGrow() {
  inputEl.style.height = "auto";
  inputEl.style.height = Math.min(130, inputEl.scrollHeight) + "px";
}
inputEl.addEventListener("input", autoGrow);

// ── 语音输入（本地识别）──────────────────────────────
// 后端 speech_* 命令与事件契约见 docs/语音识别-前端接入文档.md。
// 铁则：speech-partial 整段覆盖输入框（不是拼接）；speech-final 空串不覆盖；
// 不在面板打开时 speech_prepare（300MB 内存懒加载），首次点麦克风才准备。
const btnMic = document.getElementById("btnMic");
const recPill = document.getElementById("recPill");
const recTimeEl = document.getElementById("recTime");
const recCancelBtn = document.getElementById("recCancel");
const recConfirmBtn = document.getElementById("recConfirm");

const SPEECH_ERR_TEXT = {
  MIC_UNAVAILABLE: "未检测到可用麦克风，请检查设备与系统隐私设置",
  MIC_PERMISSION: "系统未授权使用麦克风，请在「设置 → 隐私 → 麦克风」中允许桌面应用访问",
  MODEL_NOT_FOUND: "语音模型不存在，请重新安装程序",
  MODEL_LOAD_FAILED: "语音模型加载失败，请重新安装程序",
  MODEL_PATH_NOT_ASCII: "安装目录含中文，正在自动搬运语音模型…",
  COPY_FAILED: "模型搬运失败，请检查权限后重试",
  DLL_LOAD_FAILED: "语音组件加载失败，请重新安装程序",
  BUSY: "正在识别，请稍候",
};
// 这些状态下后端无法识别 → 按钮禁用（doc 4.1 对照表）
// enhancing：正在降噪（0.4–0.9s 停顿），禁用麦克风避免重复触发
const SPEECH_BAD_STATES = new Set([
  "copying",
  "enhancing",
  "needs-download",
  "no-model",
  "unavailable",
  "error",
]);

let speechReady = false;      // 模型是否已 prepare（幂等，之后秒回）
let speechPreparing = false;
let listening = false;
let discardFinal = false;     // ✕ 取消：丢弃识别结果并还原输入框
let inputBeforeRec = "";      // 录音前的输入框内容（取消时还原）
let recTimerId = null;
let recStartAt = 0;
let lastProgressText = "";

function fmtRecTime(ms) {
  const s = Math.floor(ms / 1000);
  return String(Math.floor(s / 60)).padStart(2, "0") + ":" + String(s % 60).padStart(2, "0");
}
function setRecUI(on) {
  btnMic.closest(".toolRow").classList.toggle("recording", on);
  recPill.classList.remove("processing"); // 任何 UI 重置都清掉处理态
  if (on) {
    recStartAt = Date.now();
    recTimeEl.textContent = "00:00";
    recTimerId = setInterval(() => {
      recTimeEl.textContent = fmtRecTime(Date.now() - recStartAt);
    }, 500);
  } else {
    clearInterval(recTimerId);
    recTimerId = null;
  }
}
function speechErrText(err) {
  const s = String(err ?? "");
  // 后端 reject 可能直接是错误码字符串，也可能带 message
  for (const code of Object.keys(SPEECH_ERR_TEXT)) {
    if (s.includes(code)) return SPEECH_ERR_TEXT[code];
  }
  return s || "语音功能不可用";
}
function applySpeechState(st) {
  if (!st || !st.state) return;
  btnMic.disabled = SPEECH_BAD_STATES.has(st.state);
  if (st.state === "listening") {
    if (!listening) { listening = true; setRecUI(true); }
  } else if (listening && st.state !== "listening") {
    listening = false; setRecUI(false);
  }
}

async function startTalking() {
  if (listening || speechPreparing) return;
  inputBeforeRec = inputEl.value;
  discardFinal = false;
  try {
    if (!speechReady) {
      speechPreparing = true;
      btnMic.disabled = true;
      btnMic.classList.add("prep");
      btnMic.title = "正在准备语音模型…";
      await invoke("speech_prepare"); // 首次：搬运模型+加载（1–3s，进度走 speech-progress）
      speechReady = true;
    }
    await invoke("speech_start");
    listening = true;
    setRecUI(true);
  } catch (err) {
    toast(speechErrText(err), true);
  } finally {
    speechPreparing = false;
    btnMic.disabled = false;
    btnMic.classList.remove("prep");
    btnMic.title = "语音输入（本地识别）";
  }
}
// 打勾后的「处理态」：胶囊保留，原来 ✓/✕ 的位置换成转圈，
// 直到识别定稿 + 纠错完成再收起（参考用户要求：转圈就在打勾/打叉的位置）。
function setRecProcessing(on) {
  recPill.classList.toggle("processing", on);
}
async function stopTalking(keep) {
  if (!listening) return;
  listening = false;
  discardFinal = !keep;
  if (keep) {
    setRecProcessing(true); // 保留胶囊显示转圈，等 speech-final + 纠错完成后再收起
  } else {
    setRecUI(false);
  }
  try {
    await invoke("speech_stop"); // 最终文本异步走 speech-final，不是返回值
  } catch (err) {
    toast(speechErrText(err), true);
    endRecProcessing();
  }
  if (!keep) {
    inputEl.value = inputBeforeRec; // 取消 → 还原录音前的输入框
    autoGrow();
  }
}

btnMic.addEventListener("click", () => (listening ? stopTalking(true) : startTalking()));
recCancelBtn.addEventListener("click", () => stopTalking(false));
recConfirmBtn.addEventListener("click", () => stopTalking(true));

// ── 语音纠错子代理：打勾后把识别文本交给当前模型润色 ──────────
// 目的：去多余空格、修正同音错别字、恢复语序、尽量还原用户意图（参考千问 App 的自动纠错）。
// 复用 AI 面板当前所选模型（getModel()）；失败/未配置 AI 时保留原始识别结果，不阻塞用户。
// 进行中：录音胶囊保留，✓/✕ 位置转圈；结束（成功/失败/无文本）统一收尾。
let polishing = false;
let polishErrShown = false;
function endRecProcessing() {
  setRecProcessing(false);
  setRecUI(false);
}
async function polishSpeech(raw) {
  const src = String(raw || "").trim();
  if (!src || polishing) {
    endRecProcessing();
    return;
  }
  polishing = true;
  try {
    const fixed = await invoke("ai_polish", { text: src, modelOverride: getModel() });
    console.log("[语音·前端] 纠错返回：", JSON.stringify(fixed));
    // 仅当用户没手动改动输入框内容时才替换，避免覆盖正在编辑的文字
    if (inputEl.value.trim() === src && fixed && fixed !== src) {
      inputEl.value = fixed;
      autoGrow();
    }
  } catch (err) {
    console.error("[语音·前端] 纠错失败：", err);
    invoke("js_log", { msg: "语音纠错失败：" + err }).catch(() => {});
    if (!polishErrShown) {
      polishErrShown = true;
      toast("语音纠错未生效，已保留原始识别结果", false);
    }
  } finally {
    polishing = false;
    endRecProcessing();
    inputEl.focus();
  }
}

// 后端状态机推送：以它为准刷新按钮，不轮询 speech_status
listen("speech-state", (e) => applySpeechState(e && e.payload));
// 搬运/加载进度：只在文案变化时刷新 toast，避免刷屏
listen("speech-progress", (e) => {
  const p = (e && e.payload) || {};
  const phase = p.phase === "copy" ? "搬运语音模型" : "加载语音模型";
  const text = p.total > 0 ? `${phase} ${p.done}/${p.total}…` : `${phase}…`;
  if (text !== lastProgressText) { lastProgressText = text; toast(text); }
});
// 增量识别：整段覆盖（Vosk 每次给"到目前为止的完整结果"）
listen("speech-partial", (e) => {
  const t = (e && e.payload && e.payload.text) || "";
  console.log("[语音·前端] speech-partial 收到：", JSON.stringify(t), "listening=", listening);
  if (listening && t) { inputEl.value = t; autoGrow(); }
});
// 定稿：空串不覆盖（用户没说话）；保留文本留在输入框，由用户手动发送（小模型字错率高，不自动发）
listen("speech-final", (e) => {
  const t = (e && e.payload && e.payload.text) || "";
  console.log("[语音·前端] speech-final 收到：", JSON.stringify(t), "discardFinal=", discardFinal);
  if (discardFinal) return;
  if (t) {
    inputEl.value = t;
    autoGrow();
    polishSpeech(t); // 打勾后自动纠错（去空格 + 正语序 + 还原意图），结束再收起胶囊
  } else {
    endRecProcessing(); // 没识别到内容：直接收起胶囊
  }
  inputEl.focus();
});
listen("speech-error", (e) => {
  const p = (e && e.payload) || {};
  console.log("[语音·前端] speech-error 收到：", JSON.stringify(p));
  if (listening) { listening = false; setRecUI(false); }
  toast(SPEECH_ERR_TEXT[p.code] || p.message || "语音识别出错", true);
});
// 面板加载时轻量查一次状态：决定麦克风按钮可不可点（不触发 prepare）
invoke("speech_status")
  .then((st) => { applySpeechState(st); if (st && st.modelOk) speechReady = true; })
  .catch(() => { btnMic.hidden = true; }); // 后端无语音模块 → 静默隐藏按钮，不报错

render();
renderShot();

// ── 流式事件：后端逐块推回 ──────────────────────────────
listen("ai-token", (e) => {
  const t = (e.payload && e.payload.text) || "";
  if (!firstToken) {
    firstToken = true;
    stopDots();
    // 清掉「思考中」占位：它可能已不在末尾（工具卡片插在后面），必须按标记找并移除。
    // 旧写法是盲改最后一条 —— 那会把工具过程卡片直接顶掉，还会让占位留在上面。
    const ph = history.findIndex((m) => m.role === "assistant" && m.placeholder);
    if (ph >= 0) history.splice(ph, 1);
  }
  // 工具过程卡片会插在回答之间：第二轮回答到达时最后一条可能是工具卡，
  // 这时补一条 assistant，否则回答文本会被追加到卡片上（表现为"回答不见了"）。
  let last = history[history.length - 1];
  if (!last || last.role !== "assistant") {
    last = { role: "assistant", text: "" };
    history.push(last);
  }
  last.text = (last.text || "") + t;
  render();
});

listen("ai-done", async () => {
  stopDots();
  busy = false;
  btnSend.disabled = false;
  // 收尾兜底：整轮一个 token 都没出（例如只执行了工具）时，占位会永远留在界面上
  const phDone = history.findIndex((m) => m.role === "assistant" && m.placeholder);
  if (phDone >= 0) history.splice(phDone, 1);
  // 写文件已升级为真正的 AI 工具（write_file toolcall，后端 execute_tool 调用 write_ai_file），
  // 不再需要前端拦截 ```writethings 围栏块；会话里也不会残留原始代码块。
  // 对话结束自动存会话：标题取首条 user 文本（模型选择不在会话里，后端正交处理）
  const title = (history.find((m) => m.role === "user") || {}).text || "未命名对话";
  // 工具过程卡片只是当时的界面过程，不进会话存档（恢复时也不需要重放进度）；
  // 空 assistant 也一并丢掉（ai-clear 清空后的残留），避免污染会话记录
  const clean = history
    .filter(
      (m) => m.role !== "tool" && !(m.role === "assistant" && !m.text && !msgImages(m).length),
    )
    .map((m) => ({ role: m.role, text: m.text || "", images: msgImages(m) }));
  if (currentSessionId) {
    invoke("save_ai_session", {
      id: currentSessionId,
      title: title.slice(0, 40),
      messages: clean,
    }).catch(() => {});
  }
  render();
});
listen("ai-error", (e) => {
  stopDots();
  const msg = (e.payload && e.payload.text) || String(e.payload) || "AI 出错了";
  // 同样按标记定位：工具执行失败时末尾是工具卡片，盲改最后一条会把卡片顶掉
  const phErr = history.findIndex((m) => m.role === "assistant" && m.placeholder);
  if (phErr >= 0) history[phErr] = { role: "error", text: msg };
  else history.push({ role: "error", text: msg });
  render();
});
// ── AI 工具过程：渲染成对话流里的「过程卡片」，不再用气泡提示 ──
// 后端广播三阶段（start / progress / done），这里把它们合并成同一条消息持续更新：
//   正在搜索…                ← 搜索，不展开过程
//   写文件调用中 ✓
//   | 内容第 1 行…
//   正在写入 X 第 N/M 行… / 已完成写入文件
listen("ai-tool", (e) => {
  const p = (e && e.payload) || {};
  const name = p.name || "";
  const phase = p.phase || (p.running ? "start" : "done");

  if (phase === "start") {
    history.push({
      role: "tool",
      tool: {
        name,
        phase: "start",
        file: p.file || "",
        preview: Array.isArray(p.preview) ? p.preview : [],
        total: p.total || 0,
        line: 0,
        ok: null,
        text: "",
      },
    });
  } else {
    // 找到这张卡片：最近一条「同名且尚未结束」的工具消息
    let card = null;
    for (let i = history.length - 1; i >= 0; i -= 1) {
      const m = history[i];
      if (m.role === "tool" && m.tool && m.tool.name === name && m.tool.phase !== "done") {
        card = m.tool;
        break;
      }
    }
    if (!card) return; // 没有对应卡片（例如被 ai-clear 清掉了）就忽略，避免凭空插一条
    if (phase === "progress") {
      card.phase = "progress";
      card.line = p.line || 0;
      if (p.total) card.total = p.total;
    } else {
      card.phase = "done";
      card.ok = !!p.ok;
      card.text = p.text || "";
    }
  }
  render();
});
// 后端在「模型把工具调用写成文本」的兜底路径下，会先流原始工具文本、再清掉重出干净终答
listen("ai-clear", () => {
  const last = history[history.length - 1];
  if (!last) return;
  // 若还没出过 token（末尾仍是「思考中」占位），直接摘掉它，别留一条空消息
  if (last.role === "assistant" && last.placeholder) {
    history.pop();
    render();
    return;
  }
  if (last.role === "assistant") {
    last.text = "";
    render();
  }
});

// ── 时光机：历史会话遮罩层 ─────────────────────────────
let openMenuEl = null;
function closeMenu() {
  if (openMenuEl) { openMenuEl.hidden = true; openMenuEl = null; }
}
async function refreshHistory() {
  try {
    const list = await invoke("list_ai_sessions");
    histList.innerHTML = "";
    if (!list || list.length === 0) {
      const empty = document.createElement("div");
      empty.className = "histEmpty";
      empty.textContent = "还没有历史绘画";
      histList.appendChild(empty);
      return;
    }
    for (const s of list) {
      const item = document.createElement("div");
      item.className = "histItem";
      item.dataset.id = s.id;

      const main = document.createElement("div");
      main.className = "histMain";
      const title = document.createElement("div");
      title.className = "histItemTitle";
      title.textContent = s.title || "未命名对话";
      const prev = document.createElement("div");
      prev.className = "histItemPreview";
      prev.textContent = s.preview || "";
      main.appendChild(title);
      main.appendChild(prev);

      const more = document.createElement("button");
      more.className = "histMore";
      more.type = "button";
      more.textContent = "⋯";

      const menu = document.createElement("div");
      menu.className = "histMenu";
      menu.hidden = true;
      const bRename = document.createElement("button");
      bRename.type = "button";
      bRename.textContent = "重命名";
      const bDel = document.createElement("button");
      bDel.type = "button";
      bDel.textContent = "删除";
      menu.appendChild(bRename);
      menu.appendChild(bDel);

      item.appendChild(main);
      item.appendChild(more);
      item.appendChild(menu);
      histList.appendChild(item);

      // 行内重命名用的临时输入框引用（编辑态专用）
      let editInput = null;
      function finishEdit() {
        item.classList.remove("editing");
        more.textContent = "⋯";
        more.classList.remove("confirm");
        title.textContent = s.title || "未命名对话";
        editInput = null;
      }
      function commitRename() {
        if (!item.classList.contains("editing")) return;
        const val = (editInput ? editInput.value : "").trim();
        finishEdit();
        if (val && val !== (s.title || "")) {
          invoke("rename_ai_session", { id: s.id, title: val })
            .then(refreshHistory)
            .catch((e) => toast("重命名失败：" + e, true));
        }
      }
      function startEdit() {
        item.classList.add("editing");
        title.innerHTML = "";
        const input = document.createElement("input");
        input.className = "histEdit";
        input.type = "text";
        input.value = s.title || "";
        title.appendChild(input);
        editInput = input;
        more.textContent = "✓";
        more.classList.add("confirm");
        input.focus();
        input.select();
        input.addEventListener("keydown", (ke) => {
          if (ke.key === "Enter") { ke.preventDefault(); commitRename(); }
          else if (ke.key === "Escape") { ke.preventDefault(); finishEdit(); }
        });
        input.addEventListener("blur", () => commitRename());
      }

      // 点击主区域 = 加载该会话（编辑态下忽略，避免误触）
      item.addEventListener("click", (ev) => {
        if (item.classList.contains("editing")) return;
        if (ev.target === more || menu.contains(ev.target)) return;
        loadSession(s.id);
      });
      // 三个点 = 弹出菜单；编辑态下 = 确认重命名（临时变打勾）
      more.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (item.classList.contains("editing")) { commitRename(); return; }
        closeMenu();
        menu.hidden = !menu.hidden;
        if (!menu.hidden) openMenuEl = menu;
      });
      bRename.addEventListener("click", (ev) => {
        ev.stopPropagation();
        menu.hidden = true;
        openMenuEl = null;
        startEdit();
      });

      // 删除：两步确认（首点「删除」→ 变成「确认删除？」，再点才真删）
      let delArmed = false;
      let delTimer = null;
      bDel.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (!delArmed) {
          delArmed = true;
          bDel.textContent = "确认删除？";
          bDel.style.color = "var(--bubble-err-fg)";
          delTimer = setTimeout(() => {
            delArmed = false;
            bDel.textContent = "删除";
            bDel.style.color = "";
          }, 3000);
          return;
        }
        clearTimeout(delTimer);
        delArmed = false;
        bDel.textContent = "删除";
        bDel.style.color = "";
        menu.hidden = true;
        openMenuEl = null;
        invoke("delete_ai_session", { id: s.id })
          .then(refreshHistory)
          .catch((e) => toast("删除失败：" + e, true));
      });
    }
  } catch (err) {
    histList.innerHTML = "";
    const empty = document.createElement("div");
    empty.className = "histEmpty";
    empty.textContent = "读取历史失败：" + err;
    histList.appendChild(empty);
  }
}
async function loadSession(id) {
  try {
    const msgs = await invoke("load_ai_session", { id });
    history.length = 0;
    for (const m of msgs) {
      history.push({ role: m.role, text: m.text || "", images: msgImages(m) });
    }
    currentSessionId = id;
    historyOverlay.hidden = true;
    closeMenu();
    render();
    bodyEl.scrollTop = bodyEl.scrollHeight;
  } catch (err) {
    toast("加载失败：" + err, true);
  }
}
function openHistory() {
  historyOverlay.hidden = false;
  refreshHistory();
}
btnHistory.addEventListener("click", openHistory);
btnHistClose.addEventListener("click", () => { historyOverlay.hidden = true; closeMenu(); });
btnNewChat.addEventListener("click", () => {
  history.length = 0;
  currentSessionId = null;
  historyOverlay.hidden = true;
  closeMenu();
  render();
});
document.addEventListener("click", (e) => {
  if (openMenuEl && !openMenuEl.contains(e.target)) closeMenu();
});
