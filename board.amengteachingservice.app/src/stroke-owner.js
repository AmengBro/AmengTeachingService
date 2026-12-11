/**
 * 笔画归属：防止不同手指的坐标串进同一条笔画（12-11，codex 分析结论）。
 *
 * 真凶：activePointers 虽按 pointerId 分手指，但书写逻辑只允许一条 active，
 * 第二指落下不会新建笔画；随后第二指的 pointermove 被无条件 push 进第一指的
 * points，lineTo 直接连出一条长直线。任一指抬起又会提前提交这条混血笔画。
 *
 * 修法（最小）：给 active 记下起笔的 pointerId（ownerId），
 *   · 只有该 ID 的移动样本可以追加（含 getCoalescedEvents 逐样本过滤）
 *   · 只有该 ID 的 pointerup / pointercancel 可以提交
 * 第二指仍进 activePointers 供手掌判定使用；无边黑板的多指分流优先级不变。
 *
 * ownerId == null（手掌橡皮 / 右键橡皮 / 中键合成演示）表示"不按 ID 拦截"，
 * 这些笔画走各自的专用分支，路径来自拟合圆心或单一事件，不存在串笔。
 * 纯函数模块，无 DOM 依赖，Node 可直接单测。
 */

/** 这个样本能不能写进当前笔画？ */
export function ownsStroke(ownerId, pointerId) {
  if (ownerId === null || ownerId === undefined) return true; // 特殊笔画：不拦截
  return ownerId === pointerId;
}

/**
 * 从一次 pointermove 里挑出属于当前笔画的样本。
 *
 * - 有合并样本（getCoalescedEvents）：**逐样本**查 ID，只留归属者的；
 *   全是别人的 ⇒ 返回空，绝不回退用外层事件（否则又把别人的坐标塞进来）。
 * - 没有合并样本：回退到外层事件，但它自己的 ID 也必须匹配。
 */
export function strokeSamplesFor(samples, outer, ownerId) {
  const list = samples && samples.length ? samples : [outer];
  return list.filter((s) => ownsStroke(ownerId, s && s.pointerId));
}

/** 这个 pointerup / pointercancel 是否收尾当前笔画？ */
export function shouldCommitStroke(upPointerId, ownerId) {
  return ownsStroke(ownerId, upPointerId);
}
