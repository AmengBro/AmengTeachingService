/**
 * 左右翻页器的协同逻辑（**纯函数，无副作用**）—— 由 tools/verify_pager_relay.mjs 离线验。
 *
 * 为什么抽出来：CDP 往 release 窗口注入 Tauri 事件这条路打不通
 * （`__TAURI_INTERNALS__.invoke` 与 ESM import 都试过，事件压根不达），
 * 与其跟注入机制较劲，不如把决策抽成纯函数离线验 —— 本项目对橡皮判定
 * 就是这么干的（eraser-geom.js + verify_eraser_geom.mjs）。
 *
 * 🔴 **两窗是同一份 pptpager.html 的两个独立窗口，各有一份状态**，所以：
 *   · 状态不一致 ⇒ 谁先加载完谁先知道（实测右窗比左窗晚约 2~3 秒）
 *   · 面板不互斥   ⇒ 两块面板会并排杵在屏幕上
 * 这两条都在这里决策，pptpager.js 只负责调用。
 */

/**
 * 收到 ppt-state 时，要不要转播给别的窗口。
 *
 * 🔴 **转播来的事件绝不能再转播** —— `ppt-state` 是全局广播、自己也会收到，
 *   不设这道闸就是 A→B→A→B 永不收敛的事件风暴。
 *   判据是 payload 里**有没有 relay_from**：没有 = 后端原始事件 = 才转播。
 *
 * @param {object} s       ppt-state 的 payload
 * @param {string} mySide  本窗身份（"left" / "right"）
 * @returns {object|null}  要转播的 payload；null = 不转播
 */
export function relayDecision(s, mySide) {
  const total = typeof s.total === "number" ? s.total : 0;
  const current = typeof s.current === "number" ? s.current : 0;
  const isRelay = typeof s.relay_from === "string" && s.relay_from !== "";
  if (total <= 0 || current <= 0 || isRelay) return null;
  return {
    total,
    current,
    total_source: s.total_source,
    active_source: s.active_source,
    com_worker_ok: s.com_worker_ok,
    relay_from: mySide,
  };
}

/**
 * 收到「某窗展开了面板」时，自己该不该让位（收起）。
 *
 * @param {object} payload  ppt-grid-opened 的 payload（带 side）
 * @param {string} mySide   本窗身份
 * @param {boolean} gridOpen 本窗面板当前是否开着
 * @returns {boolean} 该收起就返回 true
 */
export function shouldYieldOnPeerOpen(payload, mySide, gridOpen) {
  const side = (payload && payload.side) || "";
  if (!side) return false;
  // 自己广播出去的事件自己也会收到 ⇒ 必须排除，否则会自己收起自己
  if (side === mySide) return false;
  return gridOpen === true;
}