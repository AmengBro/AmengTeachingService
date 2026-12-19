/**
 * 单测：左右翻页器的「页码同步」转播逻辑（2026-10-17）。
 *
 * 为什么抽纯函数：CDP 注入 Tauri 事件这条路在 release 下打不通
 * （`__TAURI_INTERNALS__` 与 ESM import 都试过，事件压根不达），
 * 与其继续跟注入机制较劲，不如把决策逻辑抽出来离线验 —— 本项目
 * 对橡皮判定就是这么干的（eraser-geom.js + tools/verify_*.mjs）。
 *
 * 两条要验的性质：
 *   ① **收敛**：任一窗收到后端原始事件后，另一窗必须也拿到（不能各看各的）
 *   ② **不回环**：转播出去的事件被对方收到时**不得**再次转播，
 *      否则 A→B→A→B 永不收敛、事件风暴
 *
 * 用法：node tools/verify_pager_relay.mjs
 */

// 🔴 直接 import **生产代码** `src/pager-relay.js`，不是复制一份。
//    （复制的话单测就变成"测另一份代码"，等于没测—— 本项目已吃过这种亏。）
import { relayDecision, shouldYieldOnPeerOpen } from "../src/pager-relay.js";

/**
 * 模拟两个窗的收敛过程。
 * @returns {{rounds:number, relayed:number, left:object, right:object}}
 */
export function simulate(leftSide, rightSide, backendEvent, maxRounds = 20) {
  const state = {
    left: { label: "?/?", gridOpen: false },
    right: { label: "?/?", gridOpen: false },
  };
  let relayed = 0;
  let rounds = 0;

  const label = (s) =>
    s.total > 0 ? `${s.current}/${s.total}` : s.current > 0 ? `${s.current}/?` : "?/?";

  for (; rounds < maxRounds; rounds++) {
    let didSomething = false;

    // 后端把原始事件同时发给两个窗
    for (const [key, side] of [["left", leftSide], ["right", rightSide]]) {
      state[key].label = label(backendEvent);
      const out = relayDecision(backendEvent, side);
      if (out) {
        relayed++;
        didSomething = true;
        // 转播出去的事件被**对方**收到
        const other = key === "left" ? "right" : "left";
        const otherSide = key === "left" ? rightSide : leftSide;
        state[other].label = label(out);
        // 对方收到后是否再转播？—— must be null，否则回环
        const again = relayDecision(out, otherSide);
        if (again) {
          return { rounds: -1, relayed, left: state.left, right: state.right,
                   reason: `回环：${otherSide} 又转播了一次` };
        }
      }
    }
    if (!didSomething) break;
  }
  return { rounds, relayed, left: state.left, right: state.right };
}

// ── 自测 ────────────────────────────────────────────────
let pass = 0;
let fail = 0;
const t = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  ✅ ${name}`); }
  else { fail++; console.log(`  ❌ ${name} ${extra}`); }
};

console.log("【1】原始事件 ⇒ 两窗都拿到页码（收敛）");
{
  const r = simulate("left", "right", {
    total: 13, current: 5,
    total_source: "com", active_source: "com", com_worker_ok: true,
  });
  t("左窗 5/13", r.left.label === "5/13", `实际=${r.left.label}`);
  t("右窗 5/13", r.right.label === "5/13", `实际=${r.right.label}`);
  t("两端一致（无 3 秒差）", r.left.label === r.right.label);
}

console.log("\n【2】转播来的事件不再转播（不回环）");
{
  const first = relayDecision(
    { total: 13, current: 5 }, "left");
  t("左窗收到原始事件 → 转播", first !== null && first.relay_from === "left");
  const second = relayDecision(first, "right");
  t("右窗收到转播事件 → 不再转播", second === null);
  const third = relayDecision(second === null ? first : second, "left");
  t("左窗再收到 → 仍不转播（闭环）", third === null);
}

console.log("\n【3】无效状态不转播（避免刷屏）");
{
  t("total=0 不转播", relayDecision({ total: 0, current: 0 }, "left") === null);
  t("current=0 不转播", relayDecision({ total: 13, current: 0 }, "left") === null);
  t("无字段不转播", relayDecision({}, "left") === null);
  t("正常状态转播", relayDecision({ total: 13, current: 1 }, "left") !== null);
}

console.log("\n【4】左右互斥（一边展开，另一边让位）");
{
  t("对方展开 → 自己让位",
    shouldYieldOnPeerOpen({ side: "left" }, "right", true) === true);
  t("自己广播 → 不让位（否则自己收起自己）",
    shouldYieldOnPeerOpen({ side: "left" }, "left", true) === false);
  t("对方展开但我没开 → 无需动",
    shouldYieldOnPeerOpen({ side: "left" }, "right", false) === false);
  t("空 side → 不动",
    shouldYieldOnPeerOpen({}, "right", true) === false);
  t("对侧展开（right 对 left）同样让位",
    shouldYieldOnPeerOpen({ side: "right" }, "left", true) === true);
}

console.log(`\n${"─".repeat(52)}`);
console.log(fail === 0 ? `✅ 全部 ${pass} 条通过` : `❌ ${fail} 条失败（共 ${pass + fail}）`);
process.exit(fail === 0 ? 0 : 1);