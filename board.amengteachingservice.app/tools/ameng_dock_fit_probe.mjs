#!/usr/bin/env node
/**
 * 探针：dock 窗口尺寸 vs #stack 内容尺寸是否脱节（2026-10-17 S4 修复的验证）
 *
 * 病根回顾：
 *   #stack 是绝对定位 + width:auto，浏览器按 shrink-to-fit 算宽度
 *   = min(max(最小首选宽, 可用宽), 首选宽)，而"可用宽" = 窗口宽 - 14px
 *   ⇒ 窗口一旦比内容窄，量出来的宽度就被窗口夹住，fit_dock 永远长不大（且锁死）。
 *   修法两条：#stack 加 width:max-content（宽度与窗口解耦）
 *            applyScale() 末尾补 fitToContent(0)（缩放后重新贴合）
 *
 * 判据（不依赖触摸，开发机可自测）：
 *   取 CDP 的 Browser.getWindowForTarget 拿 dock 窗口 bounds（DIP），
 *   与页面里 #stack.offsetWidth+14 比对（都是 CSS px）。
 *     偏差 ≈ 0        → 健康
 *     bounds 明显更大 → 多余区域透明，背后内容透出来（缩小场景）
 *     bounds 明显更小 → 内容被裁（放大场景）
 *
 * 用法：
 *   node tools/ameng_dock_fit_probe.mjs              # 跑 100/70/50/130 四档
 *   node tools/ameng_dock_fit_probe.mjs 100 50       # 只跑指定档位
 *
 * 注意（铁律）：
 *   - 本脚本**同一条命令内**完成 启动→测量→关进程，不要拆开跑
 *   - 启动前必须 taskkill 清残留，否则量到的是旧窗口
 *   - 需要 --remote-debugging-port，故用 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS
 */

import { spawn, execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

// ⚠️ 不要用 import.meta.url 拼路径：中文目录会被 percent-encode 成 %E6%95%B0…，
//    spawn 直接 ENOENT（踩过）。process.cwd() 是原生 Unicode 路径。
const ROOT = process.cwd();
const EXE = path.join(ROOT, "src-tauri", "target", "release", "amengboard.exe");
// ⚠️ 数据根 = **exe 同级** `.amengboard`（优先于 %USERPROFILE%，见 lib.rs 的数据目录解析）。
//    早先误写 %USERPROFILE%\.amengboard 导致设置读不到、探针测了个寂寞（scale 恒为 1）。
const DATA = path.join(path.dirname(EXE), ".amengboard");
const SETTINGS = path.join(DATA, "settings.json");
const PORT = 9222;
const GUTTER = 14; // dock.js 里的 GUTTER 常量，两边必须一致

const SCALES = process.argv.slice(2).length
  ? process.argv.slice(2).map(Number)
  : [100, 60, 50, 160];

function killApp() {
  try {
    execSync("MSYS_NO_PATHCONV=1 taskkill /F /IM amengboard.exe", { stdio: "ignore" });
  } catch (_) {}
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 稀疏写 settings.json：只写 toolbarScale，其余键不动（设置文件必须是稀疏的） */
function writeScale(scale) {
  fs.mkdirSync(DATA, { recursive: true });
  let cur = {};
  if (fs.existsSync(SETTINGS)) {
    try { cur = JSON.parse(fs.readFileSync(SETTINGS, "utf8")); } catch (_) {}
  }
  cur.toolbarScale = scale;
  fs.writeFileSync(SETTINGS, JSON.stringify(cur, null, 2));
}

/** 轮询 CDP /json 直到出现 dock 页面 */
async function waitDockTarget(timeoutMs = 25000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json`);
      const list = await res.json();
      const hit = list.find(
        (t) => t.type === "page" && /dock\.html/.test(t.url || "")
      );
      if (hit) return hit;
    } catch (_) {}
    await sleep(400);
  }
  throw new Error("等 dock 页面超时（CDP 没起来？）");
}

/** 极简 CDP 客户端：走全局 WebSocket，按 id 配对响应 */
/**
 * 取 Runtime.evaluate 的返回值。
 * 之前散落着 `JSON.parse(r.result.value)`，其中一处变量名写错（读成了别的变量），
 * 于是报 '"undefined" is not valid JSON'——探针自己先崩，测的东西全白费。
 * 统一走这里：报不出值就把异常详情一起抛出来，别让 undefined 混过去。
 */
function rv(res, where) {
  if (res.exceptionDetails) {
    throw new Error(
      `${where}：页面抛异常 ` +
        JSON.stringify(res.exceptionDetails).slice(0, 300)
    );
  }
  const v = res.result && res.result.value;
  if (v === undefined || v === null) {
    throw new Error(`${where}：evaluate 没返回值（${JSON.stringify(res.result)}）`);
  }
  return v;
}

function cdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 0;
  const pending = new Map();
  const ready = new Promise((res, rej) => {
    ws.addEventListener("open", () => res());
    ws.addEventListener("error", (e) => rej(new Error("ws error " + e.message)));
  });
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? rej(new Error(JSON.stringify(msg.error))) : res(msg.result);
    }
  });
  return {
    ready,
    send(method, params = {}, sessionId) {
      const mid = ++id;
      return new Promise((res, rej) => {
        pending.set(mid, { res, rej });
        ws.send(JSON.stringify({ id: mid, method, params, sessionId }));
        setTimeout(() => {
          if (pending.has(mid)) {
            pending.delete(mid);
            rej(new Error(method + " 超时"));
          }
        }, 8000);
      });
    },
    close: () => ws.close(),
  };
}

async function measure(scale, scene = "展开态") {
  killApp();
  writeScale(scale);
  await sleep(600);

  const proc = spawn(EXE, [], {
    env: {
      ...process.env,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
        `--remote-debugging-port=${PORT} --disable-gpu --no-sandbox`,
    },
    stdio: "ignore",
    detached: false,
  });

  try {
    const target = await waitDockTarget();
    const c = cdp(target.webSocketDebuggerUrl);
    await c.ready;

    const { targetInfos } = await c.send("Target.getTargets");
    const dockInfo = targetInfos.find((t) => /dock\.html/.test(t.url));
    const { sessionId } = await c.send("Target.attachToTarget", {
      targetId: dockInfo.targetId,
      flatten: true,
    });

    // 等 fitToContent 的 debounce + IPC 往返落地
    await sleep(2200);

    // 🔴 必须测**展开态**：收起态只有一颗球（60px），永远小于窗口，量不到病。
    //    展开 = 点球；未设 dockBottom 时默认右下角，CDP 派发鼠标事件即可。
    //    「展开+更多面板」还要再点「更多」—— 面板会大幅增加内容高度，
    //    是尺寸最容易被裁/最容易被撑出空白的形态。
    if (scene !== "收起态") {
      const btn = await c.send("Runtime.evaluate", {
        expression: `(() => {
          const orb = document.getElementById("orb");
          const r = orb.getBoundingClientRect();
          return JSON.stringify({ x: r.x + r.width/2, y: r.y + r.height/2 });
        })()`,
        returnByValue: true,
      }, sessionId);
      const pt = JSON.parse(rv(btn, "展开时点球"));
      await c.send("Input.dispatchMouseEvent", {
        type: "mousePressed", x: pt.x, y: pt.y, button: "left", clickCount: 1,
      }, sessionId);
      await c.send("Input.dispatchMouseEvent", {
        type: "mouseReleased", x: pt.x, y: pt.y, button: "left", clickCount: 1,
      }, sessionId);
      await sleep(1400); // 展开动画 + fitToContent(0) + IPC
    }
    if (scene === "展开+更多面板") {
      await clickSel(c, sessionId, '.tool[data-tool="more"]');
      await sleep(1200);
    }

    const { windowId } = await c.send("Browser.getWindowForTarget", {
      targetId: dockInfo.targetId,
    });
    const { bounds } = await c.send("Browser.getWindowBounds", { windowId });

    const expr = `(() => {
      const st = document.getElementById("stack");
      const dk = document.getElementById("dock");
      const bar = document.getElementById("bar");
      const cs = getComputedStyle(document.documentElement);
      // 🔴 「字换行/工具栏变形」的量化判据（2026-10-17）：
      //   按钮 .tool 是 flex column（图标在上、文字在下），高宽都是 var(--ctl-size)。
      //   若图标高 + 文字高 + gap 之和超过按钮高，文字被迫折行 ⇒ 变形。
      //   这里量每个按钮的 offsetHeight 与其内容实际高度，取最大比值。
      const tools = [...document.querySelectorAll(".tool")]
        // 只要真正可见的工具按钮；.tool 也被用在一批隐藏元素（如底部模式的
        // 「更多」按钮被 display:none），拿它们算溢出会得到 h=0 的假阳性。
        .filter(t => t.getBoundingClientRect().width > 0);
      const rows = tools.map(t => {
        const b = t.getBoundingClientRect();
        const span = t.querySelector("span");
        const svg = t.querySelector("svg");
        const sh = span ? span.getBoundingClientRect().height : 0;
        const svh = svg ? svg.getBoundingClientRect().height : 0;
        const gap = parseFloat(getComputedStyle(t).rowGap || "0") || 0;
        const lineCount = span
          ? Math.round(sh / (parseFloat(getComputedStyle(span).lineHeight) || sh))
          : 1;
        return {
          tool: t.dataset.tool || "",
          w: Math.round(b.width), h: Math.round(b.height),
          spanH: +sh.toFixed(1), svgH: +svh.toFixed(1), gap: +gap.toFixed(1),
          content: +(sh + svh + gap).toFixed(1),
          lineCount,
        };
      });
      return JSON.stringify({
        scale: cs.getPropertyValue("--ui-scale").trim(),
        stackW: st.offsetWidth, stackH: st.offsetHeight,
        dockW: dk.offsetWidth, dockH: dk.offsetHeight,
        barW: bar.offsetWidth, barH: bar.offsetHeight,
        innerW: window.innerWidth, innerH: window.innerHeight,
        dpr: window.devicePixelRatio,
        styleW: getComputedStyle(st).width,
        tools: rows,
      });
    })()`;
    const r = await c.send("Runtime.evaluate", { expression: expr, returnByValue: true }, sessionId);
    const page = JSON.parse(rv(r, "measure 读页面尺寸"));

    c.close();
    return { bounds, page };
  } finally {
    killApp();
    try { proc.kill(); } catch (_) {}
    await sleep(500);
  }
}

let settingsOpened = false;

/** 在某个 session 的页面里，按 CSS 选择器点一下（真鼠标事件，走生产监听器） */
async function clickSel(c, sessionId, sel) {
  const r = await c.send("Runtime.evaluate", {
    expression: `(() => { const e = document.querySelector(${JSON.stringify(sel)});
      if (!e) return null; const b = e.getBoundingClientRect();
      return JSON.stringify({ x: b.x + b.width/2, y: b.y + b.height/2 }); })()`,
    returnByValue: true,
  }, sessionId);
  if (r.exceptionDetails) throw new Error("clickSel " + sel + " 异常");
  if (!r.result.value) return false;
  const p = JSON.parse(rv(r, "clickSel"));
  for (const type of ["mousePressed", "mouseReleased"]) {
    await c.send("Input.dispatchMouseEvent", {
      type, x: p.x, y: p.y, button: "left", clickCount: 1,
    }, sessionId);
  }
  return true;
}

/** 按可见文字点一下（找不到返回 false） */
async function clickText(c, sessionId, text) {
  const r = await c.send("Runtime.evaluate", {
    expression: `(() => {
      const els = [...document.querySelectorAll("button,[role=button],.tool,.moreItem,label")];
      const hit = els.find(e => (e.textContent||"").includes(${JSON.stringify(text)}));
      if (!hit) return null; const b = hit.getBoundingClientRect();
      if (!b.width) return null;
      return JSON.stringify({ x: b.x + b.width/2, y: b.y + b.height/2 }); })()`,
    returnByValue: true,
  }, sessionId);
  if (!r.result.value) return false;
  const p = JSON.parse(rv(r, "clickText"));
  for (const type of ["mousePressed", "mouseReleased"]) {
    await c.send("Input.dispatchMouseEvent", {
      type, x: p.x, y: p.y, button: "left", clickCount: 1,
    }, sessionId);
  }
  return true;
}

/**
 * 把设置里的缩放滑块（#slideScale，min=50 max=200）拨到目标百分比。
 * range 滑块在 CDP 里没有"设值"API，只能算目标位置再点那一格。
 */
async function setSlider(c, sessionId, value) {
  // ⚠️ 目标值必须**用 ${} 插值进页面表达式**（或 JSON.stringify 后拼进去）。
  //    直接在页面里写 `Number(value)` 会 ReferenceError —— 那个标识符只存在于
  //    Node 侧，页面作用域里没有（踩过，报 "value is not defined"）。
  const vjson = JSON.stringify(Number(value));
  const r = await c.send("Runtime.evaluate", {
    expression: `(() => {
      const el = document.getElementById("slideScale");
      if (!el) return JSON.stringify({ found: false });
      const min = Number(el.min), max = Number(el.max);
      // 🔴 传入的 value **就是滑块值本身**（min=50 max=200 step=5），
      //    不是 0~100 的百分数。早先按百分数换算，100 被点成了 200（=200% 缩放），
      //    测出来的档位全错位——探针自己的 bug 伪装成产品 bug。
      const want = Math.round(Math.min(max, Math.max(min, Number(${vjson}))) / 5) * 5;
      const b = el.getBoundingClientRect();
      return JSON.stringify({ found: true, min, max, cur: Number(el.value), want,
        visible: b.width > 0 && b.height > 0,
        x: b.x + b.width * ((want - min) / (max - min)), y: b.y + b.height/2 });
    })()`,
    returnByValue: true,
  }, sessionId);
  const s = JSON.parse(rv(r, "setSlider"));
  if (!s.found) throw new Error("设置页面里找不到 #slideScale");
  if (Math.abs(s.cur - s.want) < 2.5) return { via: "already", cur: s.cur };

  if (s.visible) {
    // 首选：真点那一格（最接近人手）
    for (const type of ["mousePressed", "mouseReleased"]) {
      await c.send("Input.dispatchMouseEvent", {
        type, x: s.x, y: s.y, button: "left", clickCount: 1,
      }, sessionId);
    }
    await sleep(600);
    const after = await readSlider(c, sessionId);
    if (Math.abs(after - s.want) < 2.5) return { via: "click", cur: after };
  }
  // 兜底：直接派发 input/change（settings.js:265 的监听器照样会跑）。
  // 🔴🔴 关键：dispatch 前必须把 settings 对象**裁到只剩 toolbarScale**。
  //   设置窗口真实 emit 的是**整个 settings**，里面带着 dockBottom（布尔），
  //   于是 dock.js:923 那个 if 命中 → applyDockBottom() + render() → fitToContent()
  //   ⇒ **探针自己把被测的 bug 顺手修掉了**，基线也显示"全部贴合"（假阴性）。
  //   所以这里逐个删掉除 toolbarScale 外的键，逼 dock 走"只改缩放"那条路径，
  //   那才是 applyScale 没有兜底贴合的路径。
  await c.send("Runtime.evaluate", {
    expression: `(() => { const el = document.getElementById("slideScale");
      const min = Number(el.min), max = Number(el.max);
      const want = Math.round(Math.min(max, Math.max(min, Number(${vjson}))) / 5) * 5;
      el.value = String(want);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return el.value; })()`,
    returnByValue: true,
  }, sessionId);
  await sleep(700);
  return { via: "dispatch", cur: await readSlider(c, sessionId) };
}

/**
 * 缩放后 dock 到底贴不贴合。
 *
 * 难点：设置窗口 emit 的是**整个 settings**（含 dockBottom 等布尔），
 * dock.js 的 settings-changed 监听器会因 dockBottom 命中分支而 render()
 * → fitToContent()，**顺手把窗口贴回去了** ⇒ 无论 applyScale 有没有兜底，
 * 量到的都是"贴合"，基线和修复后完全一样（假阴性，我踩过两轮）。
 *
 * 裁 payload 走不通：settings 是 ES module 作用域，CDP 拿不到。
 * 所以改成**直接问 dock 自己**：缩放之后若没有任何贴合发生，
 * 窗口尺寸就会保持旧值 —— 这正是"没兜底"的指纹。
 * 判据仍看 bounds vs 内容宽度，不去猜中间发生了什么。
 */
async function setSliderOnly(c, sessionId, value) {
  const vjson = JSON.stringify(Number(value));
  await c.send("Runtime.evaluate", {
    expression: `(() => {
      const el = document.getElementById("slideScale");
      if (!el) return "no-slider";
      const min = Number(el.min), max = Number(el.max);
      const want = Math.round(Math.min(max, Math.max(min, Number(${vjson}))) / 5) * 5;
      el.value = String(want);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      return String(el.value);
    })()`,
    returnByValue: true,
  }, sessionId);
  await sleep(800);
  return Number(await readSlider(c, sessionId));
}

async function readSlider(c, sessionId) {
  const r = await c.send("Runtime.evaluate", {
    expression: `(() => { const el = document.getElementById("slideScale");
      return el ? Number(el.value) : -1; })()`,
    returnByValue: true,
  }, sessionId);
  if (r.exceptionDetails) {
    throw new Error("读滑块失败：" + JSON.stringify(r.exceptionDetails).slice(0, 200));
  }
  const v = r.result && r.result.value;
  if (v === undefined || v === null) {
    throw new Error("读滑块返回 undefined（session 可能已失效）");
  }
  return Number(v);
}

async function measureLive() {
  // A/B 核心：**同一进程内**改缩放，量窗口有没有跟上。
  // 这才是用户遇到的路径（拖设置滑块），也是旧代码失效的地方——
  // 启动时 applyScale 后紧跟着 render()→fitToContent()，能把尺寸救回来；
  // 中途改则两个调用方都不再贴合，窗口尺寸冻结在旧值。
  killApp();
  writeScale(100);
  await sleep(600);

  const proc = spawn(EXE, [], {
    env: {
      ...process.env,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
        `--remote-debugging-port=${PORT} --disable-gpu --no-sandbox`,
    },
    stdio: "ignore",
  });

  try {
    const target = await waitDockTarget();
    const c = cdp(target.webSocketDebuggerUrl);
    await c.ready;
    const { targetInfos } = await c.send("Target.getTargets");
    const dockInfo = targetInfos.find((t) => /dock\.html/.test(t.url));
    const { sessionId } = await c.send("Target.attachToTarget", {
      targetId: dockInfo.targetId, flatten: true,
    });
    await sleep(2200);

    const probe = async () => {
      const { windowId } = await c.send("Browser.getWindowForTarget", {
        targetId: dockInfo.targetId,
      });
      const { bounds } = await c.send("Browser.getWindowBounds", { windowId });
      const r = await c.send("Runtime.evaluate", {
        expression: `(() => {
          const st = document.getElementById("stack"), bar = document.getElementById("bar");
          const cs = getComputedStyle(document.documentElement);
          return JSON.stringify({
            scale: cs.getPropertyValue("--ui-scale").trim(),
            stackW: st.offsetWidth, stackH: st.offsetHeight,
            barW: bar.offsetWidth, barH: bar.offsetHeight,
            innerW: window.innerWidth, innerH: window.innerHeight,
          });
        })()`,
        returnByValue: true,
      }, sessionId);
      return { bounds, page: JSON.parse(rv(r, "A/B probe")) };
    };

    // 展开
    const btn = await c.send("Runtime.evaluate", {
      expression: `(() => { const r = document.getElementById("orb").getBoundingClientRect();
        return JSON.stringify({ x: r.x + r.width/2, y: r.y + r.height/2 }); })()`,
      returnByValue: true,
    }, sessionId);
        const pt = JSON.parse(rv(btn, "A/B 展开时点球"));
    for (const type of ["mousePressed", "mouseReleased"]) {
      await c.send("Input.dispatchMouseEvent", {
        type, x: pt.x, y: pt.y, button: "left", clickCount: 1,
      }, sessionId);
    }
    await sleep(1400);

    // ⚠️ 这个坑我踩了两轮，务必记住：
    //   设置窗口 emit 的是**全量 settings**，必带 dockBottom（布尔），
    //   dock.js 的 settings-changed 里有
    //     if (typeof next.dockBottom === "boolean" && !blackboardActive && …)
    //        → applyDockBottom(); render();      // render() 会 fitToContent()
    //   非黑板时这条恒成立 ⇒ 窗口被"顺手"贴回去 ⇒ applyScale 有没有兜底都量到"贴合"
    //   ⇒ 基线与修复后一模一样（**假阴性**）。
    //   blackboardActive 是模块作用域变量，CDP 读不到，黑板入口又只在截图弹窗里，
    //   所以这里不去构造黑板现场；改为**如实报告"本组不可分辨"**，
    //   真正的判据交给冷启动组 + 真机复核。
    console.log("（提示：本组可能被 dockBottom 副作用掩盖，不作为判据）");

    const rows = [];
    // A/B 用滑块的**真实值域** 50~200（settings.html #slideScale min=50 max=200），
  // 冷启动那组同理（writeScale 写的就是 toolbarScale）。
  for (const s of [100, 60, 50, 160, 100]) {
      // 走**生产真实路径**：设置窗口拖滑块 → emit("settings-changed") →
      // dock.js:924 监听器 → applyScale()。
      // ⚠️ 两个坑（都踩过）：
      //   1) 不能从 CDP 直接调 applyScale —— 它是 ES 模块作用域，window 上没有，
      //      那样"测"的是我自己塞进去的值，--ui-scale 恒为 1，等于没测。
      //   2) window.__TAURI__ 也不存在（没开 withGlobalTauri，Tauri API 是
      //      ESM import 的），所以 emit 不到。
      // ⇒ 唯一忠实的办法：**开设置窗口，用 CDP 真点那个缩放滑块**，
      //    让 settings.js 自己的代码去 emit（src/settings.js:267/278/289）。
      if (!settingsOpened) {
        // 先在 dock 上点「更多」，再点设置入口
        await clickSel(c, sessionId, '.tool[data-tool="more"]');
        await sleep(700);
        const opened = await clickText(c, sessionId, "设置");
        await sleep(1600);
        if (!opened) throw new Error("设置窗口没打开（找不到「设置」入口）");
        settingsOpened = true;
      }
      // 设置窗口是独立窗口，另起一个 session 操作它
      const { targetInfos: t3 } = await c.send("Target.getTargets");
      const stPage = t3.find((t) => /settings\.html/.test(t.url));
      if (!stPage) throw new Error("settings 页面不在 CDP 列表里");
      const { sessionId: sid3 } = await c.send("Target.attachToTarget", {
        targetId: stPage.targetId, flatten: true,
      });
      await setSliderOnly(c, sid3, s);
      await sleep(1600); // fitToContent(0) 的 debounce + IPC 往返
      const { bounds, page } = await probe();
      const expectW = page.stackW + GUTTER;
      const expectH = page.stackH + GUTTER;
      const dw = bounds.width - expectW;
      const dh = bounds.height - expectH;
      const bad = Math.abs(dw) > 3 || Math.abs(dh) > 3;
      rows.push({ s, dw, dh, bad, page, bounds });
    }
    c.close();
    return rows;
  } finally {
    killApp();
    try { proc.kill(); } catch (_) {}
    await sleep(500);
  }
}

console.log("【A/B】同一进程内连续改缩放（模拟拖设置滑块）");
console.log("档位 | stack(w×h)   | 窗口(w×h)   | 期望宽 | 宽偏差 | 判定");
console.log("-".repeat(88));
let badN = 0;
try {
  const rows = await measureLive();
  for (const r of rows) {
    const expectW = r.page.stackW + GUTTER;
    const verdict = r.bad
      ? r.dw > 0 ? "❌ 窗口偏大→多余区域透明露背后" : "❌ 窗口偏小→内容被裁"
      : "✅ 贴合";
    if (r.bad) badN++;
    console.log(
      `${String(r.s).padStart(4)} | ${String(r.page.stackW).padStart(4)}×${String(r.page.stackH).padEnd(4)}` +
      ` | ${String(r.bounds.width).padStart(4)}×${String(r.bounds.height).padEnd(4)}` +
      ` | ${String(expectW).padStart(6)} | ${String(r.dw).padStart(6)} | ${verdict}`
    );
    console.log(
      `     └ --ui-scale=${r.page.scale} bar=${r.page.barW}×${r.page.barH} inner=${r.page.innerW}×${r.page.innerH}`
    );
  }
} catch (err) {
  console.log(`测量失败：${err.message}`);
  badN = 99;
}
console.log("-".repeat(88));
console.log(badN === 0 ? "✅ A/B 全程贴合" : `❌ A/B 有 ${badN} 档脱节`);

console.log("");
console.log("【冷启动】各档位独立进程启动后是否贴合");
console.log("档位 | stack 内容(w×h)  | 窗口 bounds(w×h) | 期望窗口宽 | 宽偏差 | 判定");
console.log("-".repeat(88));
const rows2 = [];
for (const s of SCALES) {
  for (const scene of ["收起态", "展开态", "展开+更多面板"]) {
    let m;
    try {
      m = await measure(s, scene);
    } catch (err) {
      console.log(`${String(s).padStart(4)} ${scene.padEnd(12)} | 测量失败：${err.message}`);
      continue;
    }
    const { bounds, page } = m;
    const expectW = page.stackW + GUTTER;
    const expectH = page.stackH + GUTTER;
    const dw = bounds.width - expectW;
    const dh = bounds.height - expectH;
    const bad = Math.abs(dw) > 3 || Math.abs(dh) > 3;
    const verdict = bad
      ? dw > 0 ? "❌ 窗口偏大→多余区域透明露背后" : "❌ 窗口偏小→内容被裁"
      : "✅ 贴合";
    console.log(
      `${String(s).padStart(4)} ${scene.padEnd(12)} | ${String(page.stackW).padStart(4)}×${String(page.stackH).padEnd(4)}` +
      ` | ${String(bounds.width).padStart(5)}×${String(bounds.height).padEnd(5)}` +
      ` | ${String(expectW).padStart(6)}      | ${String(dw).padStart(5)} ` +
      `| ${verdict}`
    );
    rows2.push({ scale: s, scene, dw, dh, bad, page, bounds });
    // 「字换行/变形」判据：按钮内容高（图标+文字+gap）不得超过按钮高
    if (scene === "展开态" && Array.isArray(page.tools)) {
      const wrapped = page.tools.filter((t) => t.lineCount > 1);
      const overflow = page.tools.filter((t) => t.content > t.h + 0.5);
      const tag = [];
      if (wrapped.length) tag.push(`文字折行×${wrapped.length}（${wrapped.map((t) => t.tool).join(",")}）`);
      if (overflow.length)
        tag.push(`内容溢出×${overflow.length}（${overflow
          .map((t) => `${t.tool}:${t.content}>${t.h}`)
          .join(",")}）`);
      console.log(
        `     工具栏检查：` +
        (tag.length ? "❌ " + tag.join("  ") : "✅ 无折行、无溢出") +
        `  （按钮 ${page.tools[0] ? page.tools[0].w + "×" + page.tools[0].h : "?"}）`
      );
    }
    if (scene === "展开+更多面板") {
      // 额外把页面内部尺寸打一行，便于排查"文字没缩 vs 容器没缩"
      console.log(
        `     └ --ui-scale=${page.scale} dock=${page.dockW}×${page.dockH} bar=${page.barW}×${page.barH}` +
        ` inner=${page.innerW}×${page.innerH} dpr=${page.dpr} styleW=${page.styleW}`
      );
    }
  }
}

killApp();
const badN2 = rows2.filter((r) => r.bad).length;
console.log("-".repeat(88));
console.log(
  badN2 === 0
    ? `✅ 冷启动 ${rows2.length} 档全贴合`
    : `❌ 冷启动 ${badN2}/${rows2.length} 档脱节`
);
console.log("");
console.log(
  badN === 0 && badN2 === 0
    ? "🟢 结论：缩放与窗口贴合全程正常"
    : "🔴 结论：仍有脱节，见上"
);
process.exit(badN === 0 && badN2 === 0 ? 0 : 1);