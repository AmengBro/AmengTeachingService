import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { applyTheme, ACCENTS, DEFAULT_SETTINGS } from "./theme.js";

const accentGrid = document.getElementById("accentGrid");
const themeSeg = document.getElementById("themeSeg");
const swAutoFreeze = document.getElementById("swAutoFreeze");
const swAutostart = document.getElementById("swAutostart");
const btnShortcut = document.getElementById("btnShortcut");
const shortcutHint = document.getElementById("shortcutHint");
const swAutoThrough = document.getElementById("swAutoThrough");
const swShowDebug = document.getElementById("swShowDebug");
const swDockBottom = document.getElementById("swDockBottom");
const swPptHideToolbar = document.getElementById("swPptHideToolbar");
const segPptDockBottom = document.getElementById("segPptDockBottom");
const slideScale = document.getElementById("slideScale");
const scaleVal = document.getElementById("scaleVal");
const slideAiScale = document.getElementById("slideAiScale");
const aiScaleVal = document.getElementById("aiScaleVal");
const rngPalm = document.getElementById("rngPalm");
const palmVal = document.getElementById("palmVal");
// 「橡皮」页：手掌探测方式 / 触发大小 / 橡皮二次缩放 / 偏移
const segEraserDetect = document.getElementById("segEraserDetect");
const bothModeRow = document.getElementById("bothModeRow");
const segBothMode = document.getElementById("segBothMode");
const rngPalmSize = document.getElementById("rngPalmSize");
const palmSizeVal = document.getElementById("palmSizeVal");
const rngEraserGain = document.getElementById("rngEraserGain");
const eraserGainVal = document.getElementById("eraserGainVal");
const rngEraserDx = document.getElementById("rngEraserDx");
const eraserDxVal = document.getElementById("eraserDxVal");
const rngEraserDy = document.getElementById("rngEraserDy");
const eraserDyVal = document.getElementById("eraserDyVal");
// 「橡皮」页：最小触点尺寸（抗伪触点，现场标定）
const rngMinTouch = document.getElementById("rngMinTouch");
const minTouchVal = document.getElementById("minTouchVal");
// 「语音」页：当前模型位置展示 + 清除模型目录记录按钮
const speechModelPath = document.getElementById("speechModelPath");
const btnClearSpeech = document.getElementById("btnClearSpeech");
const speechClearHint = document.getElementById("speechClearHint");
// 「语音」页：识别引擎选择器 + 可用性状态
const segEngine = document.getElementById("segEngine");
const engineStatus = document.getElementById("engineStatus");
// 「语音」页：降噪开关
const swDenoise = document.getElementById("swDenoise");
const denoiseHint = document.getElementById("denoiseHint");

/** 设置数据。默认值与后端 settings.json 的兜底值一致。 */
let settings = { ...DEFAULT_SETTINGS };
/**
 * 开机自启的真实状态。
 * 刻意不存进 settings.json —— 用户完全可能在系统设置里改掉它，
 * 存一份副本只会让界面显示和实际情况对不上，所以每次打开都现查。
 */
let autostartOn = false;

// ── 渲染 ────────────────────────────────────────────────────────
function renderAccents() {
  accentGrid.innerHTML = "";
  ACCENTS.forEach((color) => {
    const cell = document.createElement("i");
    cell.style.background = color;
    cell.classList.toggle("on", color.toLowerCase() === String(settings.accent).toLowerCase());
    cell.addEventListener("click", () => {
      settings.accent = color;
      applyTheme(settings);
      renderAccents();
      save("accent");
    });
    accentGrid.appendChild(cell);
  });
}

function syncUI() {
  renderAccents();
  themeSeg.querySelectorAll("button").forEach((b) => {
    b.classList.toggle("on", b.dataset.themeSet === settings.theme);
  });
  swAutoFreeze.classList.toggle("on", !!settings.autoFreeze);
  swAutoFreeze.setAttribute("aria-checked", String(!!settings.autoFreeze));
  swAutostart.classList.toggle("on", autostartOn);
  swAutostart.setAttribute("aria-checked", String(autostartOn));
  swAutoThrough.classList.toggle("on", !!settings.autoThrough);
  swAutoThrough.setAttribute("aria-checked", String(!!settings.autoThrough));
  swShowDebug.classList.toggle("on", !!settings.showDebug);
  swShowDebug.setAttribute("aria-checked", String(!!settings.showDebug));
  swDockBottom.classList.toggle("on", !!settings.dockBottom);
  swDockBottom.setAttribute("aria-checked", String(!!settings.dockBottom));
  swPptHideToolbar.classList.toggle("on", !!settings.pptHideToolbar);
  swPptHideToolbar.setAttribute("aria-checked", String(!!settings.pptHideToolbar));
  // 三段胶囊：高亮当前策略（on / off / inherit），未知值回落 inherit
  const pptDockVal = segPptDockBottom && ["on", "off", "inherit"].includes(settings.pptDockBottom)
    ? settings.pptDockBottom : "inherit";
  segPptDockBottom.querySelectorAll("button[data-val]").forEach((b) =>
    b.classList.toggle("on", b.dataset.val === pptDockVal)
  );
  slideScale.value = String(settings.toolbarScale ?? 100);
  scaleVal.textContent = (settings.toolbarScale ?? 100) + "%";
  slideAiScale.value = String(settings.aiScale ?? 100);
  aiScaleVal.textContent = (settings.aiScale ?? 100) + "%";
  rngPalm.value = String(settings.palmContacts || 5);
  palmVal.textContent = String(settings.palmContacts || 5);
  // ── 橡皮页 ──
  segEraserDetect.querySelectorAll("button").forEach((b) => {
    b.classList.toggle("on", b.dataset.detect === (settings.eraserDetect || "contacts"));
  });
  bothModeRow.style.display = settings.eraserDetect === "both" ? "" : "none";
  segBothMode.querySelectorAll("button").forEach((b) => {
    b.classList.toggle("on", b.dataset.mode === (settings.bothMode || "and"));
  });
  // 语音识别引擎：高亮当前选择（auto / sensevoice / vosk）
  const curEngine = settings.speechEngine || "auto";
  segEngine.querySelectorAll("button").forEach((b) =>
    b.classList.toggle("on", b.dataset.engine === curEngine)
  );
  // 降噪开关
  swDenoise.classList.toggle("on", !!settings.speechDenoise);
  swDenoise.setAttribute("aria-checked", String(!!settings.speechDenoise));
  rngPalmSize.value = String(settings.palmSizePct ?? 100);
  palmSizeVal.textContent = (settings.palmSizePct ?? 100) + "%";
  rngEraserGain.value = String(settings.eraserGain ?? 100);
  eraserGainVal.textContent = (settings.eraserGain ?? 100) + "%";
  rngEraserDx.value = String(settings.eraserDx ?? 0);
  eraserDxVal.textContent = (settings.eraserDx ?? 0) + " px";
  rngEraserDy.value = String(settings.eraserDy ?? 0);
  eraserDyVal.textContent = (settings.eraserDy ?? 0) + " px";
  // ── 最小触点尺寸 ──
  rngMinTouch.value = String(settings.minTouchSize ?? 12);
  minTouchVal.textContent = (settings.minTouchSize ?? 12) + " px";
}

/**
 * 落盘并广播。
 * 广播是必要的：工具栏和批注层各自持有一份主题，
 * 不广播就会出现"设置里改成蓝色、工具栏还是绿色"。
 *
 * 为什么只写「本次真正改过的键」（稀疏写入）：
 *   settings.json 的优先级高于 config.json（现场微调要能盖掉部署预置）。
 *   如果这里每次保存都把整份设置写进去，settings.json 就会包含全部键，
 *   config.json 里预置的值会被整体遮蔽——"改了 config.json 却没反应"。
 *   所以只落盘用户动过的键，没动过的继续由 config.json / 内置默认兜着。
 */
const dirty = new Set();

async function save(...keys) {
  keys.forEach((k) => dirty.add(k));
  if (!dirty.size) return;
  const payload = {};
  dirty.forEach((k) => {
    payload[k] = settings[k];
  });
  try {
    await invoke("save_settings", { json: JSON.stringify(payload) });
    await emit("settings-changed", settings);
  } catch (err) {
    console.error("保存设置失败", err);
  }
}

/** 重新读取设置与自启状态（打开窗口、或窗口重新获得焦点时调用） */
async function refresh() {
  try {
    const raw = await invoke("get_settings");
    const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
    settings = { ...DEFAULT_SETTINGS, ...(parsed || {}) };
  } catch (err) {
    console.error("读取设置失败，用默认值", err);
  }
  try {
    autostartOn = await invoke("get_autostart");
  } catch (err) {
    console.error("读取开机自启状态失败", err);
  }
  applyTheme(settings);
  syncUI();
  loadSpeechRecord();
  loadEngineStatus();
}

// ── 交互 ────────────────────────────────────────────────────────
themeSeg.querySelectorAll("button").forEach((btn) => {
  btn.addEventListener("click", () => {
    settings.theme = btn.dataset.themeSet;
    applyTheme(settings);
    syncUI();
    save("theme");
  });
});

// 自动冻结：下一次启动生效
swAutoFreeze.addEventListener("click", () => {
  settings.autoFreeze = !settings.autoFreeze;
  syncUI();
  save("autoFreeze");
});

// 开机自启：以调用结果为准，不先改 UI 再回滚
swAutostart.addEventListener("click", async () => {
  const next = !autostartOn;
  try {
    await invoke("set_autostart", { enable: next });
    autostartOn = next;
  } catch (err) {
    console.error("设置开机自启失败", err);
    shortcutHint.textContent = "开机自启设置失败：" + err;
  }
  syncUI();
});

btnShortcut.addEventListener("click", async () => {
  btnShortcut.disabled = true;
  shortcutHint.textContent = "正在创建…";
  try {
    const path = await invoke("create_desktop_shortcut");
    shortcutHint.textContent = "已创建 " + String(path).split("\\").pop();
  } catch (err) {
    console.error("创建快捷方式失败", err);
    shortcutHint.textContent = "创建失败：" + err;
  } finally {
    btnShortcut.disabled = false;
  }
});

// 穿透（打开悬浮球切回）：保存即广播，下一次展开悬浮球生效
swAutoThrough.addEventListener("click", () => {
  settings.autoThrough = !settings.autoThrough;
  syncUI();
  save("autoThrough");
});

// 显示状态调试窗：即时广播给批注层，开关一开一关马上看得见
swShowDebug.addEventListener("click", () => {
  settings.showDebug = !settings.showDebug;
  syncUI();
  save("showDebug");
});

// 工具栏自动置底（底部中央）：保存即广播，工具栏立刻切换锚点并重排位置
swDockBottom.addEventListener("click", () => {
  settings.dockBottom = !settings.dockBottom;
  syncUI();
  save("dockBottom");
});

// PPT 放映时隐藏工具栏：保存即广播，进入放映后立即只留翻页底栏
swPptHideToolbar.addEventListener("click", () => {
  settings.pptHideToolbar = !settings.pptHideToolbar;
  syncUI();
  save("pptHideToolbar");
});

// PPT 放映置底策略（三态）：点哪段切哪段，保存即广播
segPptDockBottom.addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-val]");
  if (!btn) return;
  settings.pptDockBottom = btn.dataset.val;
  syncUI();
  save("pptDockBottom");
});

// 主界面大小：拖动时实时预览（广播给工具栏即时缩放，但不落盘，避免频繁写文件），
// 松手才保存。这样拉滑块时工具栏会跟着变大变小，体验是即时的。
slideScale.addEventListener("input", () => {
  const v = Number(slideScale.value);
  settings.toolbarScale = v;
  scaleVal.textContent = v + "%";
  emit("settings-changed", settings).catch(() => {});
});
slideScale.addEventListener("change", () => {
  save("toolbarScale");
});

// AI 面板大小：拖动实时预览（广播给 AI 窗口即时缩放），松手才保存
slideAiScale.addEventListener("input", () => {
  const v = Number(slideAiScale.value);
  settings.aiScale = v;
  aiScaleVal.textContent = v + "%";
  emit("settings-changed", settings).catch(() => {});
});
slideAiScale.addEventListener("change", () => {
  save("aiScale");
});

// 手掌触点阈值：拖动实时预览（广播给批注层即时生效），松手才落盘
rngPalm.addEventListener("input", () => {
  const v = Number(rngPalm.value);
  settings.palmContacts = v;
  palmVal.textContent = String(v);
  emit("settings-changed", settings).catch(() => {});
});
rngPalm.addEventListener("change", () => {
  save("palmContacts");
});

// ── 橡皮页的四个控件 ──────────────────────────────────────────
// 全部沿用"拖动实时预览（广播，不落盘）→ 松手才保存"的节奏：
// 批注层能立刻看到橡皮大小/位置变化，又不会因为拖动而频繁写文件。
segEraserDetect.querySelectorAll("button").forEach((btn) => {
  btn.addEventListener("click", () => {
    settings.eraserDetect = btn.dataset.detect;
    syncUI();
    save("eraserDetect");
  });
});
segBothMode.querySelectorAll("button").forEach((btn) => {
  btn.addEventListener("click", () => {
    settings.bothMode = btn.dataset.mode;
    syncUI();
    save("bothMode");
  });
});

/** 给某个滑块接上「实时预览 + 松手保存」的通用绑定。 */
function bindSlider(input, key, label, format) {
  input.addEventListener("input", () => {
    const v = Number(input.value);
    settings[key] = v;
    label.textContent = format(v);
    emit("settings-changed", settings).catch(() => {});
  });
  input.addEventListener("change", () => save(key));
}

bindSlider(rngPalmSize, "palmSizePct", palmSizeVal, (v) => v + "%");
bindSlider(rngEraserGain, "eraserGain", eraserGainVal, (v) => v + "%");
bindSlider(rngEraserDx, "eraserDx", eraserDxVal, (v) => v + " px");
bindSlider(rngEraserDy, "eraserDy", eraserDyVal, (v) => v + " px");
// 最小触点尺寸：拖动实时预览（广播给批注层即时生效），松手才落盘
bindSlider(rngMinTouch, "minTouchSize", minTouchVal, (v) => v + " px");

// ── 语音页：读当前模型记录 + 清除 ───────────────────────────
async function loadSpeechRecord() {
  try {
    const rec = await invoke("speech_model_record");
    if (rec && rec.modelPath) {
      speechModelPath.textContent = String(rec.modelPath);
    } else {
      speechModelPath.textContent = "（无记录）";
    }
  } catch (err) {
    speechModelPath.textContent = "读取失败：" + err;
  }
}

// 「模型存放位置」弹窗装完模型会广播 setup-done —— 设置页通常还开着，
// 不听的话「当前模型位置」就一直是旧值（2026-09-26 A萌菌 实测：记录没更新）。
listen("setup-done", () => {
  loadSpeechRecord();
  speechClearHint.textContent = "模型安装完成，记录已更新。";
}).catch(() => {});

// 两步确认：第一次点变红「再次点击确认」，3 秒内再点才真正执行（避免误触清空记录）
let clearArmed = false;
let clearTimer = null;
btnClearSpeech.addEventListener("click", async () => {
  if (!clearArmed) {
    clearArmed = true;
    btnClearSpeech.textContent = "再次点击确认";
    btnClearSpeech.classList.add("btnDanger");
    clearTimer = setTimeout(() => {
      clearArmed = false;
      btnClearSpeech.textContent = "清除";
      btnClearSpeech.classList.remove("btnDanger");
    }, 3000);
    return;
  }
  clearTimeout(clearTimer);
  clearArmed = false;
  btnClearSpeech.textContent = "清除";
  btnClearSpeech.classList.remove("btnDanger");
  try {
    const shouldShow = await invoke("speech_reset_model_record");
    if (shouldShow) {
      speechClearHint.textContent = "已清除，正在重新打开「模型存放位置」窗口…";
    } else {
      speechClearHint.textContent = "已清除记录（当前目录无需重新配置）。";
    }
    await loadSpeechRecord();
  } catch (err) {
    speechClearHint.textContent = "清除失败：" + err;
  }
});

// ── 语音页：识别引擎选择器 ─────────────────────────────
const ENGINE_NAMES = { auto: "自动", sensevoice: "SenseVoice", vosk: "Vosk" };

// 读后端 speech_status：available_engines 是「模型在 + 组件 DLL 在」的引擎，
// 不在其中的选项禁用，避免选了却因缺 DLL/模型直接报错。
async function loadEngineStatus() {
  try {
    const st = await invoke("speech_status");
    const avail = new Set(st.availableEngines || []);
    segEngine.querySelectorAll("button").forEach((b) => {
      const e = b.dataset.engine;
      // auto 永远可点（总有一个引擎兜底）；其余按实际可用性
      b.disabled = e !== "auto" && !avail.has(e);
    });
    const eff = st.engine || settings.speechEngine || "auto";
    const availNames = [...avail].map((e) => ENGINE_NAMES[e] || e).join("、") || "无";
    engineStatus.textContent = `当前生效：${ENGINE_NAMES[eff] || eff}；可用引擎：${availNames}`;
    // 降噪可用性：开了但模型缺失时明说，别让用户以为降噪生效了
    const dOn = !!settings.speechDenoise;
    const dAvail = !!st.denoiseAvailable;
    denoiseHint.textContent = !dOn
      ? "已关闭。开启可抑制空调/风扇等稳态噪声"
      : dAvail
        ? "已开启。抑制空调/风扇等稳态噪声；对人声干扰效果有限"
        : "已开启，但降噪模型缺失（gtcrn_simple.onnx），实际不会生效";
  } catch (err) {
    engineStatus.textContent = "读取引擎状态失败：" + err;
  }
}

segEngine.querySelectorAll("button").forEach((b) => {
  b.addEventListener("click", () => {
    if (b.disabled) return;
    settings.speechEngine = b.dataset.engine;
    syncUI();
    save("speechEngine");
    loadEngineStatus();
  });
});

swDenoise.addEventListener("click", () => {
  settings.speechDenoise = !settings.speechDenoise;
  syncUI();
  save("speechDenoise");
  loadEngineStatus();
});

// ── AI 与联网 ──────────────────────────────────────────────────
// 之前这些配置只能手改文件，而 Websearch.json 又从不在首次运行生成 → 用户根本找不到。
// 这里给出读写界面 + 配置目录一键打开；密钥只回传脱敏提示，绝不回传明文。
const aiDataDir = document.getElementById("aiDataDir");
const btnOpenDataDir = document.getElementById("btnOpenDataDir");
const inBochaBase = document.getElementById("inBochaBase");
const inBochaKey = document.getElementById("inBochaKey");
const bochaKeyHint = document.getElementById("bochaKeyHint");
const bochaSaveHint = document.getElementById("bochaSaveHint");
const btnSaveBocha = document.getElementById("btnSaveBocha");
const aiProviderList = document.getElementById("aiProviderList");
const btnAddProvider = document.getElementById("btnAddProvider");

let aiProviders = [];
const providerCards = []; // 每张卡的输入框引用，保存时取用

/** 造一行「上标签、下输入框」的字段（不与说明文字并排，避免被挤窄） */
function makeField(label, value, placeholder, isPassword) {
  const wrap = document.createElement("div");
  wrap.className = "pcField";
  const lab = document.createElement("span");
  lab.className = "pcLab";
  lab.textContent = label;
  const inp = document.createElement("input");
  inp.type = isPassword ? "password" : "text";
  inp.className = "field";
  inp.value = value || "";
  inp.placeholder = placeholder || "";
  wrap.appendChild(lab);
  wrap.appendChild(inp);
  return { wrap, inp };
}

function renderProviders() {
  aiProviderList.innerHTML = "";
  providerCards.length = 0;

  aiProviders.forEach((p) => {
    const card = document.createElement("div");
    card.className = "providerCard";

    const head = document.createElement("div");
    head.className = "pcHead";
    const title = document.createElement("span");
    title.className = "pcTitle";
    title.textContent = p.name || `厂商 ${p.index}`;
    const idx = document.createElement("span");
    idx.className = "pcIdx";
    idx.textContent = `#${p.index}`;
    const state = document.createElement("span");
    state.className = "pcKeyState" + (p.has_key ? " on" : "");
    state.textContent = p.has_key ? "已配置密钥" : "未配置密钥";
    head.appendChild(title);
    head.appendChild(idx);
    head.appendChild(state);
    card.appendChild(head);

    const fName = makeField("显示名", p.name, "例如 DeepSeek");
    const fBase = makeField("接口地址", p.base_url, "https://api.xxx.com");
    const fModels = makeField("模型列表（逗号分隔，第一项为默认）", (p.models || []).join(", "), "model-a, model-b");
    const fThink = makeField("深度思考改用模型（留空 = 不切换）", p.think_model, "可留空");
    const fKey = makeField("API Key（留空 = 不改动）", "", p.has_key ? "已保存，留空则不改" : "sk-…", true);

    // 接口形态：chat / responses —— 用分段控件，不用原生下拉
    const typeWrap = document.createElement("div");
    typeWrap.className = "pcField";
    const typeLab = document.createElement("span");
    typeLab.className = "pcLab";
    typeLab.textContent = "接口形态";
    const seg = document.createElement("div");
    seg.className = "seg";
    let curType = (p.api_type || "chat").toLowerCase();
    ["chat", "responses"].forEach((t) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = t;
      b.classList.toggle("on", t === curType);
      b.addEventListener("click", () => {
        curType = t;
        [...seg.children].forEach((c) => c.classList.toggle("on", c === b));
      });
      seg.appendChild(b);
    });
    typeWrap.appendChild(typeLab);
    typeWrap.appendChild(seg);

    [fName, fBase, fModels, fThink, typeWrap, fKey].forEach((f) =>
      card.appendChild(f.wrap || f)
    );

    const foot = document.createElement("div");
    foot.className = "pcFoot";
    const hint = document.createElement("div");
    hint.className = "pcHint";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn";
    btn.textContent = "保存";
    btn.addEventListener("click", async () => {
      hint.textContent = "保存中…";
      try {
        await invoke("save_ai_provider", {
          index: p.index,
          name: fName.inp.value.trim(),
          baseUrl: fBase.inp.value.trim(),
          apiType: curType,
          models: fModels.inp.value
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
          thinkModel: fThink.inp.value.trim(),
          apiKey: fKey.inp.value.trim() === "" ? null : fKey.inp.value.trim(),
        });
        fKey.inp.value = "";
        hint.textContent = "已保存，立即生效";
        await loadAiAdmin();
      } catch (err) {
        hint.textContent = "保存失败：" + err;
      }
    });
    foot.appendChild(hint);
    foot.appendChild(btn);
    card.appendChild(foot);

    aiProviderList.appendChild(card);
    providerCards.push({ p, fName, fBase, fKey });
  });
}

async function loadAiAdmin() {
  try {
    const cfg = await invoke("get_ai_admin");
    aiDataDir.textContent = cfg.data_dir || "";
    if (!inBochaBase.value) inBochaBase.value = cfg.bocha_base_url || "";
    bochaKeyHint.textContent = cfg.bocha_has_key
      ? `已配置：${cfg.bocha_key_hint}（输入框留空则保持不变）`
      : "未配置 → 联网搜索不可用，请填入 sk- 开头的 Key";
    aiProviders = cfg.providers || [];
    renderProviders();
  } catch (err) {
    aiDataDir.textContent = "读取失败：" + err;
  }
}

btnOpenDataDir.addEventListener("click", async () => {
  try {
    await invoke("open_data_dir");
  } catch (err) {
    aiDataDir.textContent = "打开失败：" + err;
  }
});

btnSaveBocha.addEventListener("click", async () => {
  const key = inBochaKey.value.trim();
  bochaSaveHint.textContent = "保存中…";
  try {
    await invoke("save_websearch", {
      baseUrl: inBochaBase.value.trim() || null,
      apiKey: key === "" ? null : key,
    });
    inBochaKey.value = "";
    bochaSaveHint.textContent = "已保存，立即生效";
    await loadAiAdmin();
  } catch (err) {
    bochaSaveHint.textContent = "保存失败：" + err;
  }
});

btnAddProvider.addEventListener("click", async () => {
  try {
    await invoke("add_ai_provider", {
      name: "新厂商",
      baseUrl: "",
      apiType: "chat",
      models: [],
      thinkModel: "",
      apiKey: null,
    });
    await loadAiAdmin();
  } catch (err) {
    bochaSaveHint.textContent = "添加失败：" + err;
  }
});

// ── 左侧导航：卡片菜单式左右布局的分类切换 ────────────────────
const navItems = document.querySelectorAll(".navItem");
const categories = document.querySelectorAll(".category");
navItems.forEach((item) => {
  item.addEventListener("click", () => {
    const cat = item.dataset.cat;
    navItems.forEach((n) => n.classList.toggle("on", n === item));
    categories.forEach((c) => {
      c.style.display = c.dataset.cat === cat ? "block" : "none";
    });
    // 切到语音分类时顺手刷新一次记录与引擎状态（清单/模型可能在别的窗口被改过）
    if (cat === "speech") { loadSpeechRecord(); loadEngineStatus(); }
    // 切到 AI 分类时才读盘：配置可能被手改过，且没必要在启动时多读一次
    if (cat === "ai") loadAiAdmin();
  });
});

// 只在首次加载时读一次。
// 窗口是"隐藏不销毁"的，JS 不会重新执行；而 focus 事件每次切回窗口都会触发，
// 绑在这里就会反复拉起子进程去查注册表——完全没必要：
// 自启状态由开关就地更新，不依赖重新查询。
refresh();
