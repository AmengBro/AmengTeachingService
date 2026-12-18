/**
 * 黑板分页导航的纯逻辑（2026-12-18）—— Node 可直接 import 单测，不碰 DOM。
 *
 * 布局参考希沃白板：右下角贴边 [<] [n/N] [> 或 +]。
 *   · 非末页：右按钮是「>」，前往下一页；
 *   · 末页：右按钮变「+」，在当前页之后新建一页并切过去；
 *   · 第一页：「<」禁用；页数至少 1。
 */
export function clampPageIndex(index, total) {
  const n = Math.max(1, Math.floor(Number(total) || 1));
  const i = Number.isFinite(Number(index)) ? Math.floor(Number(index)) : 0;
  return Math.max(0, Math.min(n - 1, i));
}

/** 页码文案：1/N（永远按合法范围显示，不出现 0/N 或 N+1/N）。 */
export function pageLabel(index, total) {
  const n = Math.max(1, Math.floor(Number(total) || 1));
  return `${clampPageIndex(index, n) + 1}/${n}`;
}

export function isLastPage(index, total) {
  const n = Math.max(1, Math.floor(Number(total) || 1));
  return clampPageIndex(index, n) >= n - 1;
}

/** 右按钮语义："next" = 下一页箭头；"add" = 末页时的「+」新建页。 */
export function nextButtonAction(index, total) {
  return isLastPage(index, total) ? "add" : "next";
}

/** 点右按钮的去向：非末页返回下一页索引；末页返回 "add"（新建页）。 */
export function nextPageTarget(index, total) {
  const n = Math.max(1, Math.floor(Number(total) || 1));
  const i = clampPageIndex(index, n);
  return i >= n - 1 ? "add" : i + 1;
}
