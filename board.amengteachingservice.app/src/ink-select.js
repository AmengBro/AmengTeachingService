/**
 * 笔迹选择（全选 / 套索）与选区移动 / 缩放的纯函数（12-19）。
 *
 * 为什么要独立成纯模块：本机没有触摸屏 / 真机教室环境，套索闭合、点在多边形内、
 * 8 向缩放锚点这类几何最容易写反。全部抽成无 DOM、无状态的纯函数后，
 * `tools/verify_ink_select.mjs` 可在 Node 下逐条断言，不依赖 WebView 运行时。
 *
 * 约定：
 *   - 所有笔迹坐标 / 选区边界都在**世界坐标**系（普通透明层即屏幕坐标，pan=0, scale=1）；
 *     只有 `hitSelectionBox` / `selectionScreenRect` 操作屏幕坐标（CSS px）。
 *   - 只处理笔迹（strokes），**不涉及任何图片**（bbImages）。
 *   - 套索路径松手后不要求末点严格回到起点：多边形隐式把末点连回起点（自动闭合），
 *     端点有几像素到几十像素偏差都能正常圈选。
 */

import { eraserHeightOf } from "./eraser-geom.js";

const finite = (v) => typeof v === "number" && Number.isFinite(v);

/**
 * 射线法判断点在多边形内。
 *
 * 多边形按数组顺序首尾相接；**自动把最后一点连回第一点**——
 * 所以套索松手时未回到起点（端点偏差）也照常闭合，不要求严格闭合。
 * 边界点因浮点误差可能判在内外之间，圈选按「任一点在内」的宽松口径已足够。
 */
export function pointInPolygon(x, y, polygon) {
  if (!finite(x) || !finite(y) || !Array.isArray(polygon) || polygon.length < 3) return false;
  let inside = false;
  // j 从末点开始、每轮变成 i 的前一点 ⇒ 边 (last→0) 自然被算进去（自动闭合）
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i];
    const b = polygon[j];
    if (!a || !b || !finite(a.x) || !finite(a.y) || !finite(b.x) || !finite(b.y)) continue;
    const crosses = (a.y > y) !== (b.y > y);
    if (!crosses) continue;
    const xAtY = ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x;
    if (x < xAtY) inside = !inside;
  }
  return inside;
}

function orient(a, b, c) {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

/** 两条线段是否相交（含端点接触），用于「长笔画穿过套索但采样点都不在内部」的兜底。 */
function segmentsIntersect(a, b, c, d) {
  const o1 = orient(a, b, c);
  const o2 = orient(a, b, d);
  const o3 = orient(c, d, a);
  const o4 = orient(c, d, b);
  if (((o1 > 0 && o2 < 0) || (o1 < 0 && o2 > 0))
    && ((o3 > 0 && o4 < 0) || (o3 < 0 && o4 > 0))) return true;
  // 共线 / 端点落在线段上：用包围盒包含判断
  const onSeg = (p, q, r) =>
    Math.min(p.x, q.x) <= r.x + 1e-9 && r.x <= Math.max(p.x, q.x) + 1e-9
    && Math.min(p.y, q.y) <= r.y + 1e-9 && r.y <= Math.max(p.y, q.y) + 1e-9;
  if (Math.abs(o1) < 1e-9 && onSeg(a, b, c)) return true;
  if (Math.abs(o2) < 1e-9 && onSeg(a, b, d)) return true;
  if (Math.abs(o3) < 1e-9 && onSeg(c, d, a)) return true;
  if (Math.abs(o4) < 1e-9 && onSeg(c, d, b)) return true;
  return false;
}

/**
 * 套索圈选：返回被圈中的笔迹子集（保持原顺序）。
 *
 * 判据（宽松、适合触摸手绘套索）：
 *   1. 路径至少 3 个有效点，且包围盒有面积；否则返回空数组；
 *   2. 笔迹任一点落在（自动闭合的）多边形内 ⇒ 选中；
 *   3. 否则若任一线段与多边形边相交（长笔画横穿小套索）⇒ 也选中。
 *
 * 不检查 / 不返回任何图片：调用方只传 strokes。
 */
export function lassoSelectStrokes(strokes, path) {
  const poly = (Array.isArray(path) ? path : []).filter((p) => p && finite(p.x) && finite(p.y));
  if (poly.length < 3) return [];
  let pminX = Infinity, pminY = Infinity, pmaxX = -Infinity, pmaxY = -Infinity;
  for (const p of poly) {
    if (p.x < pminX) pminX = p.x;
    if (p.x > pmaxX) pmaxX = p.x;
    if (p.y < pminY) pminY = p.y;
    if (p.y > pmaxY) pmaxY = p.y;
  }
  if (pmaxX - pminX < 1e-6 || pmaxY - pminY < 1e-6) return [];

  const out = [];
  const n = poly.length;
  for (const s of Array.isArray(strokes) ? strokes : []) {
    if (!s || !Array.isArray(s.points) || !s.points.length) continue;
    // 粗筛：笔迹点包围盒与套索包围盒不相交 ⇒ 必然不中
    let sminX = Infinity, sminY = Infinity, smaxX = -Infinity, smaxY = -Infinity;
    let validPts = 0;
    for (const p of s.points) {
      if (!p || !finite(p.x) || !finite(p.y)) continue;
      validPts += 1;
      if (p.x < sminX) sminX = p.x;
      if (p.x > smaxX) smaxX = p.x;
      if (p.y < sminY) sminY = p.y;
      if (p.y > smaxY) smaxY = p.y;
    }
    if (!validPts) continue;
    if (smaxX < pminX || sminX > pmaxX || smaxY < pminY || sminY > pmaxY) continue;

    let hit = false;
    for (const p of s.points) {
      if (!p || !finite(p.x) || !finite(p.y)) continue;
      if (pointInPolygon(p.x, p.y, poly)) { hit = true; break; }
    }
    if (!hit && validPts >= 2) {
      outer: for (let i = 1; i < s.points.length; i += 1) {
        const a = s.points[i - 1];
        const b = s.points[i];
        if (!a || !b || !finite(a.x) || !finite(a.y) || !finite(b.x) || !finite(b.y)) continue;
        for (let j = 0; j < n; j += 1) {
          const c = poly[j];
          const d = poly[(j + 1) % n];
          if (segmentsIntersect(a, b, c, d)) { hit = true; break outer; }
        }
      }
    }
    if (hit) out.push(s);
  }
  return out;
}

/**
 * 笔迹集合的世界坐标包围盒（含笔宽外扩，和 ink.js 的 strokeBBox 同口径）。
 * 橡皮按矩形章外扩（短边=width、长边=eraserHeightOf），保证选框包住实际擦除范围。
 * 空集合返回 null。
 */
export function selectionBounds(strokes) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const s of Array.isArray(strokes) ? strokes : []) {
    if (!s || !Array.isArray(s.points) || !s.points.length) continue;
    const w = Number(s.width) > 0 ? Number(s.width) : 0;
    const pad = s.type === "eraser"
      ? Math.max(w, eraserHeightOf(w)) / 2 + 2
      : w / 2 + 2;
    for (const p of s.points) {
      if (!p || !finite(p.x) || !finite(p.y)) continue;
      if (p.x - pad < minX) minX = p.x - pad;
      if (p.y - pad < minY) minY = p.y - pad;
      if (p.x + pad > maxX) maxX = p.x + pad;
      if (p.y + pad > maxY) maxY = p.y + pad;
    }
  }
  if (!Number.isFinite(minX)) return null;
  return { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY };
}

/**
 * 8 向手柄拉伸选区框（世界坐标）。
 *
 * - handle 取 "n"/"s"/"e"/"w"/"nw"/"ne"/"sw"/"se"；对边（角手柄则对角）钉住不动；
 * - 不做翻面：缩到 minW/minH 即停；
 * - `keepAspect` 且为角手柄时保持原宽高比（与图片缩放手感一致）；
 * - 边手柄自由拉伸（只改一个轴）。
 */
export function resizeSelectionBox(box, handle, dx, dy, opts = {}) {
  if (!box) return { minX: 0, minY: 0, maxX: 0, maxY: 0, w: 0, h: 0 };
  const fallbackW = Math.max(0, (box.maxX - box.minX) || 0);
  const fallbackH = Math.max(0, (box.maxY - box.minY) || 0);
  if (!(fallbackW > 0) || !(fallbackH > 0)) {
    return { minX: box.minX, minY: box.minY, maxX: box.maxX, maxY: box.maxY, w: fallbackW, h: fallbackH };
  }
  const minW = Number(opts.minW) > 0 ? Number(opts.minW) : 12;
  const minH = Number(opts.minH) > 0 ? Number(opts.minH) : 12;
  const sw = fallbackW;
  const sh = fallbackH;
  const h = String(handle || "");
  let l = box.minX;
  let t = box.minY;
  let w = sw;
  let hh = sh;

  if (h.includes("w")) { l += dx; w -= dx; }
  if (h.includes("e")) { w += dx; }
  if (h.includes("n")) { t += dy; hh -= dy; }
  if (h.includes("s")) { hh += dy; }

  if (w < minW) {
    if (h.includes("w")) l = box.maxX - minW;
    w = minW;
  }
  if (hh < minH) {
    if (h.includes("n")) t = box.maxY - minH;
    hh = minH;
  }

  if (opts.keepAspect && h.length === 2) {
    const ratio = sw / sh;
    const dw = Math.abs(w - sw) / sw;
    const dh = Math.abs(hh - sh) / sh;
    if (dw >= dh) hh = w / ratio;
    else w = hh * ratio;
    // 保持比例时，两个方向都要满足最小尺寸：取更大的那个比例下限
    const minScale = Math.max(minW / sw, minH / sh);
    if (w / sw < minScale) {
      w = sw * minScale;
      hh = sh * minScale;
    }
    l = h.includes("w") ? box.maxX - w : box.minX;
    t = h.includes("n") ? box.maxY - hh : box.minY;
  }
  return { minX: l, minY: t, maxX: l + w, maxY: t + hh, w, h: hh };
}

/** 选区缩放的不动锚点：对边 / 对角固定。 */
export function scaleAnchorOf(box, handle) {
  const h = String(handle || "");
  return {
    x: h.includes("w") ? box.maxX : box.minX,
    y: h.includes("n") ? box.maxY : box.minY,
  };
}

/** 一个点按锚点 + 缩放因子 (sx, sy) 变换后的新坐标。 */
export function pointAfterScale(p, anchor, sx, sy) {
  return {
    x: anchor.x + (p.x - anchor.x) * sx,
    y: anchor.y + (p.y - anchor.y) * sy,
  };
}

/** 笔宽随选区缩放：几何平均（等比缩放时就是同倍率），下限 0.5 世界单位。 */
export function strokeScaleWidth(width, sx, sy) {
  const w = Number(width) > 0 ? Number(width) : 1;
  const f = Math.sqrt(Math.max(1e-6, Math.abs(sx * sy)));
  return Math.max(0.5, w * f);
}

/**
 * 选区 8 向手柄命中（**屏幕坐标**，CSS px）。
 *
 * 返回：`""` = 在选框内（拖动移动）、`"n"/"s"/"e"/"w"/"nw"/"ne"/"sw"/"se"` = 对应手柄、
 * `null` = 选框外（取消选区 / 走其他逻辑）。手柄在选框边缘，判定向外扩 grab px。
 */
export function hitSelectionBox(rect, x, y, grab = 12) {
  if (!rect || !(rect.w > 0) || !(rect.h > 0)) return null;
  const l = rect.x;
  const t = rect.y;
  const r = l + rect.w;
  const b = t + rect.h;
  const g = Number(grab) >= 0 ? Number(grab) : 12;
  if (x < l - g || x > r + g || y < t - g || y > b + g) return null;
  const vert = Math.abs(x - l) <= g ? "w" : Math.abs(x - r) <= g ? "e" : "";
  const horz = Math.abs(y - t) <= g ? "n" : Math.abs(y - b) <= g ? "s" : "";
  return horz + vert;
}

/**
 * 选区世界框 → 屏幕显示框（CSS px）。
 *
 * 笔迹很小（单点 / 短横）时选框至少撑到 minSize 见方（围绕中心外扩），
 * 否则 8 个手柄叠成一团、中心区域也分不清是移动还是拉边。
 * 外扩只影响视觉与命中；实际变换仍按紧凑世界框算，手柄位移与缩放比例保持对齐。
 */
export function selectionScreenRect(box, panX, panY, scale, minSize = 36) {
  if (!box) return null;
  const s = Number(scale) > 0 ? Number(scale) : 1;
  let x = (box.minX - panX) * s;
  let y = (box.minY - panY) * s;
  let w = (box.maxX - box.minX) * s;
  let h = (box.maxY - box.minY) * s;
  const min = Number(minSize) > 0 ? Number(minSize) : 0;
  if (w < min) { x -= (min - w) / 2; w = min; }
  if (h < min) { y -= (min - h) / 2; h = min; }
  return { x, y, w, h };
}
