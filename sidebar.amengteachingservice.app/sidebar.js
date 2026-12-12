/**
 * sidebar.amengteachingservice.app — UI Demo 交互层（WinUI 3 版）
 *
 * 形态（2026-11-15 用户更正后的定义）：
 *   folded  收起 = 贴边的小梯形，中间一个 >（几乎不占屏幕）
 *   rail    展开 = 竖排工具条（原先被误叫「收起态」的那个）
 *   panel   详情 = 较宽的窗口（手稿里「点击某项 → 展开成较宽的窗口」）
 *
 * 纯静态原型：不依赖 Vite / Tauri / npm，双击 index.html 即可运行。
 * 真正接宿主时只动一处：AtsSidebar.attachTransport({ send })，见文件末尾。
 */
(function () {
  "use strict";

  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));

  const stage = $("#stage");
  const screen = $("#screen");
  const sidebar = $("#sidebar");
  const railTools = $("#railTools");
  const toolGrid = $("#toolGrid");
  const eventLog = $("#eventLog");
  const vbadge = $("#vbadge");
  const devStatus = $("#devStatus");

  const TOOLS = [
    { id: "board",  label: "批注",   icon: "ic-pen",      app: "board",  primary: true },
    { id: "eraser", label: "橡皮",   icon: "ic-eraser",   app: "board",  primary: true },
    { id: "ppt",    label: "PPT",    icon: "ic-ppt",      app: "ppt",    primary: true },
    { id: "random", label: "点名",   icon: "ic-users",    app: "random", primary: true },
    { id: "ai",     label: "AI",     icon: "ic-sparkle",  app: "ai",     primary: false },
    { id: "tools",  label: "工具箱", icon: "ic-grid",     app: "board",  primary: false },
  ];

  const params = new URLSearchParams(location.search);
  const validModes = ["folded", "rail", "panel"];
  const modeParam = params.get("mode");
  const state = {
    // 兼容旧参数：open=1 → panel；没给就是 folded（真正的收起态）
    mode: validModes.includes(modeParam) ? modeParam : (params.get("open") === "1" ? "panel" : "folded"),
    dpi: clamp(Number(params.get("dpi")) || 100, 100, 300),
    ui: clamp(Number(params.get("ui")) || 100, 60, 180),
    side: params.get("side") === "right" ? "right" : "left",
    anchor: ["top", "middle", "bottom"].includes(params.get("anchor")) ? params.get("anchor") : "middle",
    theme: ["auto", "light", "dark"].includes(params.get("theme")) ? params.get("theme") : "auto",
    dev: params.get("dev") !== "0",
  };

  function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

  /* ── 1. 舞台：等价模拟 Windows 系统缩放 ───────────────────────────────
     300% 的真实语义 = 逻辑视口变成 1/3，DWM 再把画面放大 3 倍。
     #stage 布局尺寸 = 物理 / dpi，再 transform: scale(dpi) 放大回物理大小。
     布局确实跑在小视口里（换行 / 溢出 / 滚动全是真的），视觉又等同真机。 */
  function layoutStage() {
    const W = screen.clientWidth;
    const H = screen.clientHeight;
    const s = state.dpi / 100;
    stage.style.width = Math.round(W / s) + "px";
    stage.style.height = Math.round(H / s) + "px";
    stage.style.transform = "scale(" + s + ")";
  }

  /** 逻辑视口越矮，密度档越紧。1080p 推：100%→1080 / 200%→540 / 300%→360。 */
  function applyDensity() {
    const h = stage.clientHeight;
    const density = h < 420 ? "dense" : h < 620 ? "normal" : "roomy";
    stage.dataset.density = density;
    return density;
  }

  /** 尺寸令牌由 JS 算成 px 写回 :root，CSS 只消费变量。
      🔴 44 CSS px 是触摸硬下限（WinUI 标准 40，一体机取 44）；
      梯形拉手同样 >= 44，UI 缩到 60% 也不破。 */
  function applyScale(density) {
    const u = (state.ui / 100) * (density === "dense" ? 0.82 : 1);
    const px = (n, min) => Math.max(min, Math.round(n * u));
    const root = document.documentElement.style;
    root.setProperty("--u", String(u));
    root.setProperty("--btn", px(44, 44) + "px");
    root.setProperty("--icon", px(20, 16) + "px");
    root.setProperty("--gap", px(8, 4) + "px");
    root.setProperty("--pad", px(12, 8) + "px");
    root.setProperty("--font", px(14, 12) + "px");
    root.setProperty("--font-caption", px(12, 10) + "px");
    root.setProperty("--radius-ctrl", "4px");
    root.setProperty("--radius-card", "8px");
    root.setProperty("--rail-w", (px(44, 44) + 2 * px(8, 4) + 2) + "px");
    root.setProperty("--panel-w", px(320, 240) + "px");
    root.setProperty("--handle-w", px(44, 44) + "px");
    root.setProperty("--handle-h", px(112, 88) + "px");
  }

  /* ── 2. 工具按钮 ───────────────────────────────────────────────────── */
  function renderTools() {
    railTools.innerHTML = "";
    toolGrid.innerHTML = "";
    for (const t of TOOLS) {
      const railBtn = document.createElement("button");
      railBtn.className = "rail-btn";
      railBtn.dataset.tool = t.id;
      railBtn.title = t.label + " · " + t.app;
      railBtn.innerHTML =
        '<svg class="i"><use href="#' + t.icon + '"/></svg>' +
        '<span class="rail-tip">' + t.label + "</span>";
      railBtn.addEventListener("click", () => fireTool(t, railBtn));
      railTools.appendChild(railBtn);

      const gridBtn = document.createElement("button");
      gridBtn.className = "tool-btn";
      gridBtn.dataset.tool = t.id;
      gridBtn.innerHTML =
        '<svg class="i"><use href="#' + t.icon + '"/></svg><span>' + t.label + "</span>";
      gridBtn.addEventListener("click", () => fireTool(t, gridBtn));
      toolGrid.appendChild(gridBtn);
    }
  }

  function applyDensityToRail(density) {
    // 300% 时逻辑高 ~317px：工具条最多放得下 3 个工具 + 折回 + 面板入口。
    // 次要工具（橡皮 / AI / 工具箱）收进详情面板，面板里六个始终齐全。
    const denseSet = new Set(["board", "ppt", "random"]);
    $$(".rail-btn", railTools).forEach((b) => {
      const t = TOOLS.find((x) => x.id === b.dataset.tool);
      b.hidden = density === "dense" ? !denseSet.has(t.id) : false;
    });
  }

  function fireTool(t, btn) {
    $$(".rail-btn.on, .tool-btn.on").forEach((b) => b.classList.remove("on"));
    btn.classList.add("on");
    window.AtsSidebar.emit("tool:" + t.id, { app: t.app, label: t.label });
    setTimeout(() => btn.classList.remove("on"), 420);
  }

  /* ── 3. 联动桥：现在只记日志，正式版把 send 换成 ats-ipc.js ─────────── */
  const handlers = new Map();
  let transport = null;

  function pushLog(msg) {
    const li = document.createElement("li");
    const detail = Object.keys(msg.payload || {}).length
      ? " " + JSON.stringify(msg.payload)
      : "";
    li.innerHTML = "<b>" + escapeHtml(msg.action) + "</b>" + escapeHtml(detail);
    eventLog.prepend(li);
    while (eventLog.children.length > 6) eventLog.lastElementChild.remove();
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  function setConn(online, text) {
    $("#connDot").classList.toggle("online", !!online);
    $("#connState").textContent = text;
  }

  const Bridge = {
    /** 侧边栏 → 宿主。所有点击收敛到这里，接 Tauri 时不用改 UI 代码。 */
    emit(action, payload, meta) {
      const msg = Object.assign(
        { t: "sidebar", action: action, payload: payload || {}, ts: Date.now() },
        meta || {}
      );
      pushLog(msg);
      window.dispatchEvent(new CustomEvent("ats:sidebar", { detail: msg }));
      if (transport && typeof transport.send === "function") {
        try {
          const r = transport.send(msg);
          if (r && typeof r.catch === "function") {
            r.catch((e) => setConn(false, "board 未响应 · " + String(e).slice(0, 28)));
          }
        } catch (e) {
          setConn(false, "发送失败 · " + String(e).slice(0, 28));
        }
      }
      return msg;
    },
    /** 宿主 → 侧边栏（例如 board 推来的页数 / 签到人数变化）。 */
    on(action, fn) {
      if (!handlers.has(action)) handlers.set(action, new Set());
      handlers.get(action).add(fn);
      return () => handlers.get(action).delete(fn);
    },
    receive(msg) {
      const set = handlers.get(msg && msg.action);
      if (set) for (const fn of set) fn(msg);
    },
    attachTransport(t) {
      transport = t;
      setConn(true, "已连接 · " + (t && t.name ? t.name : "Tauri IPC"));
      window.AtsSidebar.emit("sidebar:ready", {});
    },
    detachTransport() {
      transport = null;
      setConn(false, "Demo 桥接 · 未连接 board");
    },
    setMode(mode) { setMode(mode); },
    getMode() { return state.mode; },
  };
  window.AtsSidebar = Bridge;

  Bridge.on("state:update", (m) => {
    const p = m.payload || {};
    if (p.pptPage != null) {
      const cards = $$(".stat-card strong");
      if (cards[2]) cards[2].textContent = String(p.pptPage);
    }
    if (p.title) $(".call-card[data-call='#title'] strong").textContent = p.title;
  });

  /* ── 4. 状态渲染 ───────────────────────────────────────────────────── */
  function effectiveTheme() {
    if (state.theme !== "auto") return state.theme;
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }

  function setMode(mode) {
    if (!validModes.includes(mode) || mode === state.mode) return;
    const from = state.mode;
    state.mode = mode;
    applyState();
    Bridge.emit("sidebar:mode", { mode: mode, from: from });
    requestAnimationFrame(selfTest);
  }

  function applyState() {
    // auto 时不写 data-theme，交给 CSS 的 prefers-color-scheme 块；
    // 手动切换后才写 light/dark 覆盖系统。
    if (state.theme === "auto") document.documentElement.removeAttribute("data-theme");
    else document.documentElement.dataset.theme = state.theme;

    const icon = state.theme === "auto"
      ? "ic-contrast"
      : (effectiveTheme() === "dark" ? "ic-sun" : "ic-moon");
    const themeBtn = $("#themeBtn");
    themeBtn.innerHTML = '<svg class="i"><use href="#' + icon + '"/></svg>';
    themeBtn.title = "主题：" + ({ auto: "跟随系统", light: "浅色", dark: "深色" }[state.theme]) + "（点击切换）";

    sidebar.dataset.mode = state.mode;
    sidebar.dataset.side = state.side;
    sidebar.dataset.anchor = state.anchor;
    $("#rail").setAttribute("aria-hidden", String(state.mode !== "rail"));
    $("#panel").setAttribute("aria-hidden", String(state.mode !== "panel"));

    // 箭头方向跟着贴边侧走：左侧 →「右箭头展开 / 左箭头收回」，右侧反之
    const openIcon = state.side === "left" ? "ic-chev-right" : "ic-chev-left";
    const backIcon = state.side === "left" ? "ic-chev-left" : "ic-chev-right";
    $("#foldOpen").innerHTML = '<svg class="i"><use href="#' + openIcon + '"/></svg>';
    $("#railFold").innerHTML = '<svg class="i"><use href="#' + backIcon + '"/></svg>';
    $("#panelBack").innerHTML = '<svg class="i"><use href="#' + backIcon + '"/></svg>';
    // 工具条底部的「再展开一层」用同向箭头，三级层次一眼可辨；
    // 只换 <use> 的 href，保留按钮里那行「面板」文字标签。
    $("#railPanel").querySelector("use").setAttribute("href", "#" + openIcon);

    $$("[data-mode-btn]").forEach((b) => b.classList.toggle("on", b.dataset.modeBtn === state.mode));
    $$("[data-dpi]").forEach((b) => b.classList.toggle("on", Number(b.dataset.dpi) === state.dpi));
    $$("[data-side-btn]").forEach((b) => b.classList.toggle("on", b.dataset.sideBtn === state.side));
    $("#uiLabel").textContent = state.ui + "%";
    $("#devbar").classList.toggle("mini", !state.dev);
    document.documentElement.classList.toggle("no-anim", params.get("anim") === "0");
  }

  function reflow() {
    layoutStage();
    const density = applyDensity();
    applyScale(density);
    applyDensityToRail(density);
    vbadge.textContent = "逻辑视口 " + stage.clientWidth + " × " + stage.clientHeight + " · " + density;
    requestAnimationFrame(selfTest);
  }

  /* ── 5. 自检：给 CDP / 真机一条可断言的证据链 ─────────────────────────
     重点：inside（有没有被顶出屏幕）、minTouch / handleW（命中区够不够大）、
     railScrollable / bodyScrollable（高缩放下是否退化成内部滚动）。 */
  function selfTest() {
    const sr = stage.getBoundingClientRect();
    const br = sidebar.getBoundingClientRect();
    const eps = 1.5;
    const inside =
      br.left >= sr.left - eps && br.right <= sr.right + eps &&
      br.top >= sr.top - eps && br.bottom <= sr.bottom + eps;
    const body = $(".panel-body");
    const css = getComputedStyle(document.documentElement);
    const minTouch = parseFloat(css.getPropertyValue("--btn")) || 0;
    const handleW = parseFloat(css.getPropertyValue("--handle-w")) || 0;
    const r = {
      dpi: state.dpi,
      ui: state.ui,
      logicalW: stage.clientWidth,
      logicalH: stage.clientHeight,
      density: stage.dataset.density,
      mode: state.mode,
      expanded: state.mode !== "folded",
      side: state.side,
      theme: state.theme + "/" + effectiveTheme(),
      sidebarW: Math.round(sidebar.offsetWidth),
      sidebarH: Math.round(sidebar.offsetHeight),
      inside: inside,
      minTouch: minTouch,
      handleW: handleW,
      foldVisible: getComputedStyle($("#foldHandle")).display !== "none",
      railScrollable: railTools.scrollHeight > railTools.clientHeight + 1,
      bodyScrollable: body.scrollHeight > body.clientHeight + 1,
    };
    r.ok = r.inside && r.minTouch >= 44 && r.handleW >= 44 &&
      (r.mode === "folded" ? r.foldVisible : !r.foldVisible);
    devStatus.dataset.selftest = JSON.stringify(r);
    devStatus.textContent =
      (r.ok ? "✓ " : "✗ ") + r.logicalW + "×" + r.logicalH +
      " · " + r.density + " · " + r.mode + " · 命中 " + r.minTouch + "px" +
      (r.railScrollable ? " · 工具条滚动" : "") +
      (r.bodyScrollable ? " · 面板滚动" : "");
    return r;
  }
  window.__sbSelfTest = selfTest;

  /* ── 6. 交互绑定 ───────────────────────────────────────────────────── */
  $("#foldOpen").addEventListener("click", () => setMode("rail"));
  $("#railFold").addEventListener("click", () => setMode("folded"));
  $("#railPanel").addEventListener("click", () => setMode("panel"));
  $("#panelBack").addEventListener("click", () => setMode("rail"));
  $("#panelClose").addEventListener("click", () => setMode("folded"));

  $("#modeSeg").addEventListener("click", (e) => {
    const b = e.target.closest("[data-mode-btn]");
    if (b) setMode(b.dataset.modeBtn);
  });

  $("#dpiSeg").addEventListener("click", (e) => {
    const b = e.target.closest("[data-dpi]");
    if (!b) return;
    state.dpi = Number(b.dataset.dpi);
    applyState();
    reflow();
    Bridge.emit("view:dpi", { dpi: state.dpi });
  });

  $("#sideSeg").addEventListener("click", (e) => {
    const b = e.target.closest("[data-side-btn]");
    if (!b) return;
    state.side = b.dataset.sideBtn;
    applyState();
    selfTest();
    Bridge.emit("view:side", { side: state.side });
  });

  $("#uiMinus").addEventListener("click", () => stepUi(-10));
  $("#uiPlus").addEventListener("click", () => stepUi(10));
  function stepUi(d) {
    state.ui = clamp(state.ui + d, 60, 180);
    applyState();
    reflow();
    Bridge.emit("view:uiScale", { scale: state.ui });
  }

  $("#anchorBtn").addEventListener("click", () => {
    const seq = ["top", "middle", "bottom"];
    state.anchor = seq[(seq.indexOf(state.anchor) + 1) % seq.length];
    applyState();
    selfTest();
    Bridge.emit("view:anchor", { anchor: state.anchor });
  });

  $("#themeBtn").addEventListener("click", () => {
    const seq = ["auto", "light", "dark"];
    state.theme = seq[(seq.indexOf(state.theme) + 1) % seq.length];
    applyState();
    Bridge.emit("view:theme", { theme: state.theme });
  });
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    if (state.theme === "auto") applyState();
  });

  $("#devToggle").addEventListener("click", () => {
    state.dev = !state.dev;
    applyState();
  });

  $(".call-card[data-call='#title']").addEventListener("click", (e) =>
    Bridge.emit("call", { call: e.currentTarget.dataset.call }));
  $(".call-card[data-call='#wrap']").addEventListener("click", (e) =>
    Bridge.emit("call", { call: e.currentTarget.dataset.call }));
  $("#openAI").addEventListener("click", () => Bridge.emit("launch", { app: "ai" }));
  $("#openRandom").addEventListener("click", () => Bridge.emit("launch", { app: "random" }));

  /* 拖拽：沿 Y 轴挪动，然后吸附成 free 锚点。
     stage 带 transform: scale，指针坐标必须除以 dpi 才是逻辑坐标。 */
  const dragHandle = $("#dragHandle");
  let dragging = false;
  let dragOffset = 0;
  dragHandle.addEventListener("pointerdown", (e) => {
    const st = stage.getBoundingClientRect();
    const br = sidebar.getBoundingClientRect();
    const s = state.dpi / 100;
    const topLogical = (br.top - st.top) / s;
    dragOffset = (e.clientY - st.top) / s - topLogical;
    sidebar.style.setProperty("--sb-top", topLogical + "px");
    sidebar.dataset.anchor = "free";
    state.anchor = "free";
    dragging = true;
    dragHandle.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  dragHandle.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const st = stage.getBoundingClientRect();
    const s = state.dpi / 100;
    const y = (e.clientY - st.top) / s - dragOffset;
    const max = stage.clientHeight - sidebar.offsetHeight - 12;
    sidebar.style.setProperty("--sb-top", clamp(y, 12, Math.max(12, max)) + "px");
  });
  dragHandle.addEventListener("pointerup", (e) => {
    dragging = false;
    dragHandle.releasePointerCapture(e.pointerId);
    Bridge.emit("view:anchor", { anchor: "free" });
    selfTest();
  });

  window.addEventListener("resize", reflow);
  window.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (state.mode === "panel") setMode("rail");
    else if (state.mode === "rail") setMode("folded");
  });

  /* ── 启动 ─────────────────────────────────────────────────────────── */
  renderTools();
  applyState();
  reflow();
  setConn(false, "Demo 桥接 · 未连接 board");

  /* ── 正式接入示例（现在不启用，避免 file:// 下跨域报错） ──────────────
     把本目录复制成 ai 那样的 Tauri 2 + Vite 工程后，在入口里写：
       import { ipcSend } from "./src/ats-ipc.js";
       window.AtsSidebar.attachTransport({
         name: "board / SSE",
         send: (m) => ipcSend({ t: "sidebar", action: m.action, payload: m.payload })
       });
       window.addEventListener("ats:ipc", (e) => window.AtsSidebar.receive(e.detail));
     board 侧推来的 event 透传成 CustomEvent("ats:ipc") 即可；
     ats-ipc.js 的端点来自 <ATS_HOME>/runtime/board.json，无需硬编码端口。 */
})();
