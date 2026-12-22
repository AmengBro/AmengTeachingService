/**
 * 触屏拖动悬浮球探针（12-22，codex 触屏拖动卡顿分析）。
 * 静态核对 src/dock.js 的拖球路径：
 *   A. rAF 合帧：pointermove 不再直接 invoke，每帧最多发一次、只发最新坐标
 *   B. 起点不吞：dragBase 异步未就绪先缓存最新点、就绪即补发；首个超阈值 move 也应用
 *   C. 统计埋点：[dock-drag] 一次手势一行（moves/frames/sends/rtt）
 *   D. 清理：抬起冲尾、cancel/lostpointercapture 复位
 * 纯静态断言 + node --check；不依赖运行时窗口。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { spawnSync } from "node:child_process";

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dock = readFileSync(path.join(APP, "src/dock.js"), "utf8");

let pass = 0, fail = 0;
function t(name, ok, extra = "") {
  if (ok) { pass++; console.log("  OK  ", name); }
  else { fail++; console.log("  FAIL", name, extra); }
}

const moveStart = dock.indexOf('orb.addEventListener("pointermove"');
const moveEnd = dock.indexOf('orb.addEventListener("pointerup"');
const moveBlock = moveStart >= 0 ? dock.slice(moveStart, moveEnd) : "";
const pushStart = dock.indexOf("async function pushDockPos(");
const pushEnd = dock.indexOf("function requestDockPos(");
const pushBlock = pushStart >= 0 ? dock.slice(pushStart, pushEnd) : "";
const reqStart = dock.indexOf("function requestDockPos(");
const reqEnd = dock.indexOf("function dragPosOf(");
const reqBlock = reqStart >= 0 ? dock.slice(reqStart, reqEnd) : "";
const downStart = dock.indexOf('orb.addEventListener("pointerdown"');
const downEnd = moveStart;
const downBlock = downStart >= 0 ? dock.slice(downStart, downEnd) : "";

console.log("== A. rAF 合帧 ==");
t("A1 pointermove 不再直接调用 pushDockPos（改走 requestDockPos）",
  moveBlock.length > 0
  && /requestDockPos\(dragPosOf\(dragLatest\)\)/.test(moveBlock)
  && !/pushDockPos\(/.test(moveBlock));
t("A2 requestDockPos 用 requestAnimationFrame + dockPosRaf 去重",
  /function requestDockPos\(phys\) \{[\s\S]{0,220}?dockPosLatest = phys;[\s\S]{0,120}?if \(dockPosRaf\) return;[\s\S]{0,160}?requestAnimationFrame\(/.test(reqBlock));
t("A3 rAF 回调只发最后一次的最新坐标并清掉 pending",
  /dockPosRaf = 0;[\s\S]{0,160}?const p = dockPosLatest;[\s\S]{0,80}?dockPosLatest = null;[\s\S]{0,160}?pushDockPos\(p\);/.test(reqBlock));
t("A4 背压保留：busy 只覆盖 dockPosNext，完成后再发",
  /if \(dockPosBusy\) \{[\s\S]{0,80}?dockPosNext = phys;[\s\S]{0,40}?return;/.test(pushBlock)
  && /if \(dockPosNext\) \{[\s\S]{0,180}?pushDockPos\(n\);/.test(pushBlock));
t("A5 DPR 换算保留（CSS px × devicePixelRatio = 物理 px）",
  /const sc = window\.devicePixelRatio \|\| 1;/.test(dock)
  && /Math\.round\(dragBase\.wx \+ \(latest\.screenX - dragBase\.px\) \* sc\)/.test(dock));
t("A6 触屏拖动路径没有额外 await 阻塞（pointermove 不 await invoke）",
  !/await invoke\("set_dock_position"/.test(moveBlock));

console.log("== B. 起点不吞 / dragBase 异步 ==");
t("B1 触屏首个超阈值 move 不再被 return 吞掉",
  /if \(event\.pointerType !== "touch"\) \{[\s\S]{0,260}?return;\s*\n\s*\}\s*\n\s*dragStats = newDragStats\(\);/.test(moveBlock)
  && !/if \(event\.pointerType === "touch"\) return;/.test(moveBlock));
t("B2 pointerdown 取 outerPosition 带 seq 守卫，就绪后补发最新点",
  /const seq = \+\+orbPressSeq;/.test(downBlock)
  && /if \(seq !== orbPressSeq \|\| !pointerDownAt\) return;/.test(downBlock)
  && /if \(isDragging && dragLatest\) requestDockPos\(dragPosOf\(dragLatest\)\);/.test(downBlock));
t("B3 dragBase 未就绪时缓存 dragLatest 并计 baseLate",
  /dragLatest = \{ screenX: event\.screenX, screenY: event\.screenY \};[\s\S]{0,160}?if \(!dragBase\) \{[\s\S]{0,120}?baseLate \+= 1;[\s\S]{0,40}?return;/.test(moveBlock));
t("B4 拖动开始即建统计（不再只有触屏才建）",
  /dragStats = newDragStats\(\);/.test(moveBlock));

console.log("== C. 拖动统计埋点 ==");
t("C1 [dock-drag] 日志含 时长/moves/frames/sends/baseLate/rtt_avg/n/rtt_max",
  /\[dock-drag\]/.test(dock)
  && /moves=\$\{s\.moves\}/.test(dock) && /frames=\$\{s\.frames\}/.test(dock)
  && /sends=\$\{s\.sends\}/.test(dock) && /baseLate=\$\{s\.baseLate\}/.test(dock)
  && /rtt_avg=\$\{avg\}ms n=\$\{s\.rttN\}/.test(dock) && /rtt_max=\$\{s\.rttMax\.toFixed\(1\)\}ms/.test(dock));
t("C2 pushDockPos 量 invoke 往返耗时并累加 rttN/rttSum/rttMax",
  /const t0 = performance\.now\(\);[\s\S]{0,180}?await invoke\("set_dock_position", phys\);[\s\S]{0,180}?const rtt = performance\.now\(\) - t0;/.test(pushBlock)
  && /stat\.rttN \+= 1;/.test(pushBlock) && /stat\.rttSum \+= rtt;/.test(pushBlock)
  && /if \(rtt > stat\.rttMax\) stat\.rttMax = rtt;/.test(pushBlock));
t("C3 sends 在发起时计数；统计对象在发起时捕获（结束后的末次 RTT 也记全）",
  /const stat = dragStats;[\s\S]{0,80}?if \(stat\) stat\.sends \+= 1;/.test(pushBlock));
t("C4 finishDragStats 延迟 120ms 打日志（等在途 invoke 回来）",
  /function finishDragStats\(\) \{[\s\S]{0,300}?setTimeout\(\(\) => \{[\s\S]{0,520}?invoke\("js_log"/.test(dock));
t("C5 frames 只在 rAF 真正发送时 +1",
  /if \(dragStats\) dragStats\.frames \+= 1;[\s\S]{0,60}?pushDockPos\(p\);/.test(reqBlock));

console.log("== D. 清理与收尾 ==");
t("D1 抬起时 flushDockPos 冲掉未落地的 rAF（用抬起点兜底 orbHome）",
  /event\.pointerType === "touch"\) \{[\s\S]{0,220}?dragLatest = \{ screenX: event\.screenX, screenY: event\.screenY \};[\s\S]{0,120}?if \(dragBase\) orbHome = dragPosOf\(dragLatest\);[\s\S]{0,60}?flushDockPos\(\);/.test(dock));
t("D2 flushDockPos 先 cancelAnimationFrame 再立刻发最新位置",
  /function flushDockPos\(\) \{[\s\S]{0,260}?cancelAnimationFrame\(dockPosRaf\);[\s\S]{0,220}?pushDockPos\(dragPosOf\(dragLatest\)\);/.test(dock));
t("D3 pointercancel / lostpointercapture 走 abortOrbDrag（冲尾 + 复位）",
  /for \(const name of \["pointercancel", "lostpointercapture"\]\) \{[\s\S]{0,80}?orb\.addEventListener\(name, abortOrbDrag\);/.test(dock)
  && /function abortOrbDrag\(\) \{[\s\S]{0,300}?if \(isDragging && dragLatest && dragBase\) flushDockPos\(\);[\s\S]{0,200}?pointerDownAt = null;/.test(dock));
t("D4 pointerup 复位拖动状态（isDragging/dragBase/dragLatest/pointerDownAt）",
  /isDragging = false;\s*\n\s*dragBase = null;\s*\n\s*dragLatest = null;\s*\n\s*pointerDownAt = null;/.test(dock));
t("D5 pointerup 开头递增 orbPressSeq，作废在途的 outerPosition 回调",
  /orb\.addEventListener\("pointerup", async \(event\) => \{\s*\n\s*orbPressSeq \+= 1;/.test(dock));

console.log("== E. 语法 ==");
for (const f of ["src/dock.js", "src/ink.js", "src/pointer-diag.js"]) {
  const r = spawnSync(process.execPath, ["--check", path.join(APP, f)], { encoding: "utf8" });
  t(`node --check ${f}`, r.status === 0, r.stderr || "");
}

console.log(`RESULT ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
