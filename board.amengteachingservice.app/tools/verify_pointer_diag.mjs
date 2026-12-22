/**
 * 指针诊断探针（12-22，codex #2 悬浮球附近串线定位）。
 * 直接 import 生产模块 src/pointer-diag.js：验证格式化 / 跳变判定 / 节流与异常吐环
 * 以及 ink / dock 两侧接线（静态）。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  fmtPointerLine,
  isPointerJump,
  createPointerDiag,
  JUMP_MIN_DIST_PX,
  JUMP_MAX_DT_MS,
  MOVE_MIN_MS,
} from "../src/pointer-diag.js";

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ink = readFileSync(path.join(APP, "src/ink.js"), "utf8");
const dock = readFileSync(path.join(APP, "src/dock.js"), "utf8");

let pass = 0, fail = 0;
function t(name, ok, extra = "") {
  if (ok) { pass++; console.log("  OK  ", name); }
  else { fail++; console.log("  FAIL", name, extra); }
}
const ev = (id, x, y) => ({ pointerId: id, pointerType: "touch", clientX: x, clientY: y, buttons: 1 });

console.log("== A. 日志行格式 ==");
{
  const line = fmtPointerLine(
    { win: "ink", phase: "pointerdown", id: 7, type: "touch", x: 120.4, y: 88.6, buttons: 1, t: 1234 },
    "target=#ink"
  );
  t("A1 含窗口/阶段/id/类型/坐标/时间/附加",
    /win=ink/.test(line) && /phase=pointerdown/.test(line) && /id=7/.test(line)
    && /type=touch/.test(line) && /x=120/.test(line) && /y=89/.test(line)
    && /t=1234/.test(line) && /target=#ink/.test(line), line);
  const j = fmtPointerLine(
    { win: "dock", phase: "pointermove", id: 7, type: "touch", x: 900, y: 10, t: 1300 },
    "", { dx: 800, dy: -400, dt: 16 }
  );
  t("A2 跳变额外带 JUMP dx/dy/dt", /JUMP dx=800 dy=-400 dt=16/.test(j), j);
}

console.log("== B. 跳变判定 ==");
{
  const p = (id, x, y, t) => ({ id, x, y, t });
  t("B1 同 ID 短时大位移 ⇒ 判跳变",
    !!isPointerJump(p(1, 100, 100, 1000), p(1, 900, 100, 1016)));
  t("B2 不同 ID ⇒ 不是（慢速不同指不算）",
    isPointerJump(p(1, 100, 100, 1000), p(2, 900, 100, 1016)) === null);
  t("B3 间隔超阈值 ⇒ 不是（慢速长距离）",
    isPointerJump(p(1, 100, 100, 1000), p(1, 900, 100, 1000 + JUMP_MAX_DT_MS + 1)) === null);
  t("B4 位移小于阈值 ⇒ 不是",
    isPointerJump(p(1, 100, 100, 1000), p(1, 100 + JUMP_MIN_DIST_PX - 1, 100, 1010)) === null);
  t("B5 时间倒流 ⇒ 不是", isPointerJump(p(1, 100, 100, 2000), p(1, 900, 100, 1000)) === null);
  t("B6 返回 dx/dy/dt", (() => {
    const j = isPointerJump(p(1, 100, 100, 1000), p(1, 100, 400, 1020));
    return j && j.dx === 0 && j.dy === 300 && j.dt === 20;
  })());
  t("B7 阈值收紧：正常快划（200px/30ms ≈ 6.7k px/s）不再误报",
    JUMP_MIN_DIST_PX >= 300 && JUMP_MAX_DT_MS <= 40
    && isPointerJump(p(1, 100, 100, 1000), p(1, 300, 100, 1030)) === null);
  t("B8 旧阈值会误报的 80px/200ms 快划（400px/s）现在不报",
    isPointerJump(p(1, 100, 100, 1000), p(1, 180, 100, 1200)) === null);
}

console.log("== C. 记录器：未开调试窗时只吐异常环 ==");
{
  let now = 5000;
  const logs = [];
  const d = createPointerDiag("ink", {
    isEnabled: () => false,
    log: (l) => logs.push(l),
    now: () => now,
  });
  t("C1 down 不记（未开）", d.record("pointerdown", ev(1, 100, 100)) === null && logs.length === 0);
  now += 10;
  t("C2 普通 move 不记", d.record("pointermove", ev(1, 110, 100)) === null && logs.length === 0);
  now += 10;
  const jumpLine = d.record("pointermove", ev(1, 900, 100));
  t("C3 同 ID 大跳变 ⇒ 吐上下文环", jumpLine && logs.length === 1 && /JUMP 上下文/.test(logs[0])
    && /win=ink phase=pointerdown id=1/.test(logs[0]) && /JUMP dx=790/.test(logs[0]), logs[0] || "");
  t("C4 环里保留前序 down/move 作为前因",
    /phase=pointerdown/.test(logs[0]) && /x=110/.test(logs[0]));
}

console.log("== D. 记录器：开调试窗时全量（move 节流、down/up 全量） ==");
{
  let now = 1000;
  const logs = [];
  const d = createPointerDiag("dock", {
    isEnabled: () => true,
    log: (l) => logs.push(l),
    now: () => now,
  });
  d.record("pointerdown", ev(2, 50, 50));
  now += 16;
  d.record("pointermove", ev(2, 60, 50));   // 首条 move 记
  now += 16;
  d.record("pointermove", ev(2, 70, 50));   // 节流内跳过
  now += MOVE_MIN_MS + 1;
  d.record("pointermove", ev(2, 80, 50));   // 超节流记
  d.record("pointerup", ev(2, 80, 50));
  t("D1 down + 首条 move + 超时 move + up = 4 条", logs.length === 4, String(logs.length));
  t("D2 节流内 move 被跳过", !logs.some((l) => /x=70/.test(l) && /pointermove/.test(l)));
  t("D3 多指节流互不影响（第二指首条 move 即记）", (() => {
    const before = logs.length;
    d.record("pointerdown", ev(3, 200, 50));
    d.record("pointermove", ev(3, 205, 50));
    return logs.length === before + 2 && logs.some((l) => /id=3.*x=205|id=3.*x=205/.test(l));
  })());
  t("D4 up 清掉 lastPos：同 ID 重新落下远点不算跳变", (() => {
    d.record("pointerdown", ev(2, 800, 400));
    return !logs.some((l) => /JUMP/.test(l));
  })());
}

console.log("== E. 接线（ink / dock 两侧） ==");
t("E1 ink.js import createPointerDiag 并以 win=ink 挂 window 捕获",
  /import \{ createPointerDiag \} from "\.\/pointer-diag\.js"/.test(ink)
  && /createPointerDiag\("ink"[\s\S]{0,400}?ptrDiag\.attach\(window/.test(ink));
t("E2 ink 开关：debugOn 或 window.__AT_PTR_DIAG",
  /createPointerDiag\("ink"[\s\S]{0,220}?debugOn \|\| window\.__AT_PTR_DIAG === true/.test(ink));
t("E3 dock.js import 并以 win=dock 挂 window 捕获",
  /import \{ createPointerDiag \} from "\.\/pointer-diag\.js"/.test(dock)
  && /createPointerDiag\("dock"[\s\S]{0,400}?ptrDiag\.attach\(window/.test(dock));
t("E4 dock 开关：settings.showDebug 或 window.__AT_PTR_DIAG",
  /createPointerDiag\("dock"[\s\S]{0,220}?settings\.showDebug === true \|\| window\.__AT_PTR_DIAG === true/.test(dock));
t("E5 诊断只走 js_log、不改事件流（attach 用捕获，无 stopPropagation/preventDefault）",
  !/function attach[\s\S]{0,500}?(stopPropagation|preventDefault)/.test(readFileSync(path.join(APP, "src/pointer-diag.js"), "utf8")));

console.log("== F. 语法 ==");
for (const f of ["src/pointer-diag.js", "src/ink.js", "src/dock.js"]) {
  const r = spawnSync(process.execPath, ["--check", path.join(APP, f)], { encoding: "utf8" });
  t(`node --check ${f}`, r.status === 0, r.stderr || "");
}

console.log(`RESULT ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
