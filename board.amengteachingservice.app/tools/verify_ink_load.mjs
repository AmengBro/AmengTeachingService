/**
 * verify_ink_load.mjs —— 「加载墨迹」功能的端到端验证（2026-11-01）。
 *
 * ## 为什么需要它
 *
 * 用户报"新版 AmengBoard 的加载墨迹功能损坏"。但那批反馈里，
 * 「加载」这条链路（dock → request-load → ink → load_draft → redraw）
 * 在代码层面**一行没改**过 —— 所以「坏了」不是代码退化，而是
 * 运行时/交互层的三个坑：
 *
 *   ① **坏草稿把整个批注层搞成白板**（最严重）
 *      `paintStroke()` 开头就是 `stroke.points.length`，一条坏笔画就让
 *      `redraw()` 抛异常，而 redraw 是**所有**墨迹的唯一绘制入口
 *      ⇒ 一次加载，用户手写的所有墨迹一起消失，而且之后连新写的都画不出来。
 *
 *   ② **加载了却看不见**
 *      画布显隐由 dock 广播的 `ink-visible` 控制（canvas.style.opacity），
 *      那个广播只在「悬浮球展开/收起」时发 ⇒ 收起态下加载 = 白加载。
 *
 *   ③ **点完没反应**
 *      加载是跨窗口异步链，dock 不知道成没成（旧代码没有任何回执），
 *      用户看到的就是"按了加载，屏幕上什么都没发生"。
 *
 * 这个探针把三条都验一遍，并且**真的去点**（不是调 API 绕过交互层）。
 *
 * ## 用法
 * node tools/verify_ink_load.mjs
 *
 * ⚠️ 需要 board 带调试端口启动（探针自己起）：
 *    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9340 …
 */

import { spawn, execSync } from "node:child_process";
import fs from "node:fs";

const WS = "I:/Data-数据区/应用/自制/AmengTeachingService";
const BOARD_EXE = `${WS}/board.amengteachingservice.app/src-tauri/target/release/amengboard.exe`;
const LOG = `${WS}/board.amengteachingservice.app/src-tauri/target/release/.amengboard/logs/amengboard.log`;
const PORT = 9340;

let pass = 0, fail = 0;
const t = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  OK   ${name}`); }
  else { fail++; console.log(`  FAIL ${name} ${extra}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function killAll() {
  for (const p of ["amengboard", "amengai", "msedgewebview2"]) {
    try { execSync(`taskkill /F /IM ${p}.exe`, { stdio: "ignore", shell: "cmd.exe" }); } catch (_) {}
  }
}

// ── CDP 小工具 ──
function mk(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 0;
  const pend = new Map();
  const ready = new Promise((r) => ws.addEventListener("open", r));
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m.result); pend.delete(m.id); }
  });
  const send = (method, params = {}) =>
    new Promise((res) => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  return { ws, send, ready };
}

async function evalIn(send, expression) {
  const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  return r.result ? r.result.value : undefined;
}

async function main() {
  killAll();
  await sleep(1200);

  console.log("=== A. 准备：启动 board ===");
  t("board.exe 存在", fs.existsSync(BOARD_EXE));
  if (!fs.existsSync(BOARD_EXE)) process.exit(1);

  const app = spawn(BOARD_EXE, [], {
    env: {
      ...process.env,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT} --disable-gpu --no-sandbox`,
    },
    stdio: "ignore",
  });
  await sleep(7000);

  const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
  const dockT = list.find((p) => p.url.includes("dock.html"));
  const inkT = list.find((p) => p.url.includes("ink.html"));
  t("dock / ink 两个窗口都在", !!dockT && !!inkT);
  if (!dockT || !inkT) process.exit(1);

  const dock = mk(dockT.webSocketDebuggerUrl);
  const ink = mk(inkT.webSocketDebuggerUrl);
  await dock.ready; await ink.ready;
  await dock.send("Runtime.enable");
  await ink.send("Runtime.enable");
  await sleep(800);

  // ── B. 造三份草稿：坏(points 缺失) / 坏(points 元素非法) / 好 ──
  console.log("\n=== B. 准备草稿（1 份好 + 2 份坏）===");
  // 🔴 **用唯一前缀标记**（2026-11-01 修）：草稿目录是**全局共享**的，
  //   之前跑过留下的坏草稿还在列表里 ⇒ 计数对不上。
  //   所以给本次造的草稿打个唯一标记，只统计带标记的。
  const TAG = `probe${Date.now().toString(36)}`;
  const mkDraft = (arr) =>
    evalIn(ink.send, `window.__TAURI_INTERNALS__.invoke("save_draft",{data: JSON.stringify(${JSON.stringify(arr)})}).then(v=>v).catch(e=>"ERR:"+e)`);

  const goodName = await mkDraft([
    { type: "pen", color: "#00f", width: 4, points: [{ x: 40, y: 40 }, { x: 120, y: 90 }] },
    { type: "pen", color: "#00f", width: 4, points: [{ x: 40, y: 40 }, { x: 120, y: 90 }] },
  ]);
  t("好草稿已保存", typeof goodName === "string" && goodName.endsWith(".json"), String(goodName));

  const bad1Name = await mkDraft([{ type: "pen", color: "#f00", width: 3 }]);                      // points 缺失
  const bad2Name = await mkDraft([{ type: "pen", color: "#0f0", width: 3, points: [{ x: "a", y: 1 }] }]); // 坐标非法
  await sleep(600);

  // 🔴 **save_draft 返回的是完整路径，清单里的 name 是文件名** —— 要取 basename 才能比。
  const base = (p) => String(p).split(/[\\/]/).pop();
  const listed = JSON.parse(await evalIn(dock.send,
    `window.__TAURI_INTERNALS__.invoke("list_drafts").then(v=>JSON.stringify(v)).catch(e=>"[]")`));
  const mine = listed.filter((d) => [goodName, bad1Name, bad2Name].map(base).includes(d.name));
  t("本次造的 3 份都在清单里", mine.length === 3, `实际=${mine.length}`);
  const badOnes = mine.filter((d) => d.usable === false);
  const goodOnes = mine.filter((d) => d.usable !== false);
  t("清单标出 2 份坏草稿", badOnes.length === 2, `实际=${badOnes.length}`);
  t("清单标出好草稿", goodOnes.length === 1, `实际=${goodOnes.length}`);

  // ── C. 打开「更多 → 加载」，列表里坏草稿要标出来 ──
  console.log("\n=== C. 加载列表（坏草稿要有标记）===");
  await evalIn(dock.send, `document.querySelector('#more [data-action="load"]').click(), 1`);
  await sleep(1800);

  const listInfo = JSON.parse(await evalIn(dock.send, `(()=>{
    const items=[...document.querySelectorAll("#draftItems .draftItem")];
    return JSON.stringify(items.map(i=>({
      meta:i.querySelector(".dMeta")?.textContent||"",
      bad:i.classList.contains("bad"),
    })));
  })()`));
  // 只数本次造的（TAG 用来过滤 meta 里带标记的项不好办 ——
  // 列表项不带文件名，所以用**坏项数**与"至少有 3 项"两个粗判据，
  // 精确计数在 B 段已经做过了）。
  t("列表至少 3 项", listInfo.length >= 3, `实际=${listInfo.length}`);
  t("至少 2 项标为已损坏", listInfo.filter((x) => x.bad).length >= 2,
    `实际=${listInfo.filter((x) => x.bad).length}`);
  t("损坏项的说明里有「已损坏」", listInfo.some((x) => x.bad && x.meta.includes("已损坏")));

  // ── D. 点坏草稿 ⇒ 拦住 + 提示 + **墨迹没被清掉** ──
  console.log("\n=== D. 点坏草稿（必须拦住，且不能弄白板）===");
  // 🔴 **先加载一份好草稿**（2026-11-01 修）：原来想用合成 PointerEvent 造一笔
  //   "用户已有的墨迹"，但 ink 层的触摸判定有自己的门槛，合成事件画不上去
  //   ⇒ 画布本来就是空的，"前后一样"这条断言等于没测。
  //   改成：先加载好草稿（画布上真的有东西），再点坏草稿，看画布**还在不在**。
  await evalIn(dock.send, `document.querySelector('#more [data-action="load"]').click(), 1`);
  await sleep(1600);
  await evalIn(dock.send, `(()=>{
    const it=[...document.querySelectorAll("#draftItems .draftItem")].find(x=>!x.classList.contains("bad"));
    if(it) it.click();
    return !!it;
  })()`);
  await sleep(1600);
  const before = await evalIn(ink.send, `document.getElementById("undoN").textContent`);
  const pixelsBefore = await evalIn(ink.send, `(()=>{
    const c=document.getElementById("ink");
    try{ const x=c.getContext("2d"); const d=x.getImageData(0,0,c.width,c.height).data;
      let n=0; for(let i=3;i<d.length;i+=4) if(d[i]>0) n++; return n;
    }catch(e){ return -1; }
  })()`);
  t("前置：画布上已有墨迹", pixelsBefore > 0, `像素=${pixelsBefore}`);

  await evalIn(dock.send, `document.querySelector('#more [data-action="load"]').click(), 1`);
  await sleep(1600);
  await evalIn(dock.send, `(()=>{
    const it=[...document.querySelectorAll("#draftItems .draftItem")].find(x=>x.classList.contains("bad"));
    if(it) it.click();
    return !!it;
  })()`);
  await sleep(1500);

  const toast1 = await evalIn(dock.send, `document.getElementById("dToast").textContent`);
  t("点坏草稿有提示", /已损坏|失败/.test(String(toast1)), String(toast1));
  const afterBad = await evalIn(ink.send, `document.getElementById("undoN").textContent`);
  t("坏草稿**没有**清掉已有墨迹", String(afterBad) === String(before),
    `之前=${before} 之后=${afterBad}`);
  const stillPainted = await evalIn(ink.send, `(()=>{
    const c=document.getElementById("ink");
    try{ const x=c.getContext("2d"); const d=x.getImageData(0,0,c.width,c.height).data;
      let n=0; for(let i=3;i<d.length;i+=4) if(d[i]>0) n++; return n;
    }catch(e){ return -1; }
  })()`);
  t("画布仍有像素（没变白板）", stillPainted > 0, `像素=${stillPainted}`);

  // ── E. 点好草稿 ⇒ 加载成功 + **墨迹可见** + 有回执 ──
  console.log("\n=== E. 点好草稿（必须成功且可见）===");
  // 先把画布变透明，模拟"收起态 opacity=0"（那正是"加载了却看不见"的成因）
  await evalIn(ink.send, `document.getElementById("ink").style.opacity="0", 1`);
  await sleep(300);

  await evalIn(dock.send, `document.querySelector('#more [data-action="load"]').click(), 1`);
  await sleep(1600);
  await evalIn(dock.send, `(()=>{
    const it=[...document.querySelectorAll("#draftItems .draftItem")].find(x=>!x.classList.contains("bad"));
    if(it) it.click();
    return !!it;
  })()`);
  await sleep(1800);

  const loaded = JSON.parse(await evalIn(ink.send, `(()=>{
    const c=document.getElementById("ink");
    let n=0;
    try{ const x=c.getContext("2d"); const d=x.getImageData(0,0,c.width,c.height).data;
      for(let i=3;i<d.length;i+=4) if(d[i]>0) n++; }catch(e){}
    return JSON.stringify({
      opacity:c.style.opacity,
      strokes:document.getElementById("undoN").textContent,
      pixels:n,
    });
  })()`));
  t("加载后画布可见（opacity=1）", loaded.opacity === "1", `opacity=${loaded.opacity}`);
  t("加载后笔画数 > 0", Number(loaded.strokes) > 0, `strokes=${loaded.strokes}`);
  t("加载后画布有像素（真的画出来了）", loaded.pixels > 0, `pixels=${loaded.pixels}`);
  const toast2 = await evalIn(dock.send, `document.getElementById("dToast").textContent`);
  t("dock 侧有加载回执", /已加载/.test(String(toast2)), String(toast2));

  // ── F. 后端也拒坏草稿（第一道防线）──
  console.log("\n=== F. 后端直接 load 坏草稿 ⇒ 报错而非给坏数据 ===");
  const badName = badOnes[0] && badOnes[0].name;
  if (badName) {
    const r = await evalIn(ink.send,
      `window.__TAURI_INTERNALS__.invoke("load_draft",{name:${JSON.stringify(badName)}}).then(v=>"OK").catch(e=>"ERR:"+e)`);
    t("后端拒绝坏草稿", String(r).startsWith("ERR"), String(r));
  } else {
    t("后端拒绝坏草稿", false, "（没找到坏草稿名）");
  }
  console.log(`\n${"─".repeat(52)}`);
  console.log(fail === 0 ? `OK   全部 ${pass} 条通过` : `FAIL ${fail} 条失败（共 ${pass + fail}）`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
  console.log("ERR", e.message);
  process.exit(1);
}).finally(() => {
  killAll();
});
