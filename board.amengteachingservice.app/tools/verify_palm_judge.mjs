/**
 * 手掌判定「脱离真机」单测（项目硬约束 C3：开发机没有触摸屏，必须有脱机验证手段）。
 *
 * 直接 import 真实生产模块 ../src/eraser-geom.js —— 跑的就是上线代码，不是副本。
 *
 * 重点是钉住 2026-10-07 修的「接触面积模式下橡皮不显示」：
 *   · 面积基准与几何基准**量纲不同**，不能再共用一个数（用例 3 就是旧行为的反证）
 *   · 「最小触点尺寸」把触点全滤空时必须兜底，否则两种判定一起死（用例 4）
 *
 * 运行：node tools/verify_palm_judge.mjs
 */
import {
  judgePalm,
  pickContacts,
  estimatePalmCircle,
  PALM_AREA_BASE,
  PALM_CONTACT_BASE,
} from "../src/eraser-geom.js";

let pass = 0;
let fail = 0;

function check(name, ok, detail = "") {
  if (ok) {
    pass += 1;
    console.log(`  OK  ${name}${detail ? "  " + detail : ""}`);
  } else {
    fail += 1;
    console.log(`  NG  ${name}${detail ? "  " + detail : ""}`);
  }
}

/** 合成手掌触点：1 个在圆心 + (n-1) 个绕半径 r 均匀分布（贴近真实手掌的落点散布）。 */
function palmContacts(edge, r = 70, n = 6) {
  const out = [{ x: 0, y: 0, w: edge, h: edge }];
  for (let i = 0; i < n - 1; i += 1) {
    const a = (Math.PI * 2 * i) / (n - 1);
    out.push({ x: r * Math.cos(a), y: r * Math.sin(a), w: edge, h: edge });
  }
  return out;
}

const OPTS = { minTouchSize: 12, palmMinContacts: 5, palmSizeScale: 1 };

console.log("== 1. 正常手掌触点（40×40 × 6，散布 r=70）：三种方式都应判为手掌 ==");
for (const mode of ["contacts", "area", "both"]) {
  const r = judgePalm(palmContacts(40), { ...OPTS, mode });
  check(`mode=${mode}`, r.ok, `接触面积=${r.contactArea} 包围盒=${r.bboxArea} 几何=${r.geomOk} 面积=${r.areaOk}`);
}

console.log("\n== 2. 手指（单个 40×40 触点）：三种方式都不该误判为手掌 ==");
for (const mode of ["contacts", "area", "both"]) {
  const r = judgePalm([{ x: 0, y: 0, w: 40, h: 40 }], { ...OPTS, mode });
  check(`mode=${mode} 不误判`, !r.ok, `几何=${r.geomOk} 面积=${r.areaOk}`);
}

console.log("\n== 3. 【本次修复的核心】面积基准独立 —— 旧版共用量纲必然误判 ==");
{
  const contacts = palmContacts(20); // 每点 400，6 点合计 2400
  const r = judgePalm(contacts, { ...OPTS, mode: "area" });
  const bbox = r.bboxArea;
  console.log(
    `     接触面积=${r.contactArea}（基准 ${PALM_CONTACT_BASE}）｜包围盒=${bbox}（基准 ${PALM_AREA_BASE}）`,
  );
  console.log(
    `     若沿用旧的单一基准 ${PALM_AREA_BASE}：${r.contactArea} < ${PALM_AREA_BASE} → 恒不触发（这正是旧版症状）`,
  );
  check("面积模式在 20×20 触点下能触发", r.ok, `areaOk=${r.areaOk}`);
  check("几何判定同时成立（对照组）", r.geomOk, `bboxArea=${bbox} >= ${r.geomThreshold}`);
}

console.log("\n== 3b. 【10-10 修正】面积判定不得被「手掌触点阈值」卡死 ==");
{
  // 4 个触点（< palmMinContacts=5）但面积达标：几何不成立、面积必须成立。
  // 这正是实机症状的形状 —— 手掌有几根手指被「最小触点尺寸」去噪层削掉，
  // 有效触点凑不满 5，若面积判定也跟着要 5 个，就彻底触发不了且毫无提示。
  const four = palmContacts(40, 70, 4);
  const r = judgePalm(four, { ...OPTS, mode: "area" });
  check("4 触点时几何判定按设计不成立", !r.geomOk, `触点数=${r.contactsUsed} < ${OPTS.palmMinContacts}`);
  check("同一组触点下面积判定仍成立（不再被点数门槛卡死）", r.ok, `接触面积=${r.contactArea}`);
  // 2 个触点：面积达标也应成立（≥2 就是它的下限）
  const two = [{ x: 0, y: 0, w: 40, h: 40 }, { x: 60, y: 0, w: 40, h: 40 }];
  check("2 触点 + 面积达标 → 面积模式成立", judgePalm(two, { ...OPTS, mode: "area" }).ok);
  // 1 个触点：即便面积超过基准也不成立 —— 这就是 ≥2 门槛存在的唯一理由
  const one = [{ x: 0, y: 0, w: 40, h: 40 }];
  check("单指（面积 1600 > 基准 1200）仍不成立", !judgePalm(one, { ...OPTS, mode: "area" }).ok);
}

console.log("\n== 4. 【本次修复的第二处】「最小触点尺寸」全滤空时必须兜底 ==");
{
  const contacts = palmContacts(40);
  const strict = judgePalm(contacts, { ...OPTS, mode: "contacts", minTouchSize: 100 });
  check("全滤空被标记（fellBack）", strict.fellBack === true, `maxEdge=${strict.maxEdge}`);
  check("兜底后仍判为手掌（不再出现橡皮完全不显示）", strict.ok, `几何=${strict.geomOk}`);
  check("兜底后面积方式同样不被滤死", judgePalm(contacts, { ...OPTS, mode: "area", minTouchSize: 100 }).ok);
  // 正常过滤不应被误标为兜底
  const mixed = [{ x: 0, y: 0, w: 40, h: 40 }, ...palmContacts(40).slice(1), { x: 5, y: 5, w: 6, h: 6 }];
  const r2 = judgePalm(mixed, { ...OPTS, mode: "contacts" });
  check("部分触点低于阈值时只做过滤、不触发兜底", r2.fellBack === false, `采纳触点=${r2.contactsUsed}`);
}

console.log("\n== 5. 屏幕不上报接触面积（w/h ≤ 1）：area 改走「触点散布代理」 ==");
{
  // 🔴 2026-10-11 语义已变：以前 area 模式遇到"屏幕不报接触框"会**退回几何判定**，
  //    现在改成走**散布代理信号**（触点铺开的密集程度）。
  // 退回几何是错的 —— 那一等于把「接触面积」偷换成「并发点数」，
  // 用户侧观感就是"选哪个都一样、调什么都没区别"（10-09 反馈原话）。
  const contacts = palmContacts(0).map((p) => ({ x: p.x, y: p.y, w: 0, h: 0 }));
  const r = judgePalm(contacts, { ...OPTS, mode: "area" });
  check("如实标记为「无真实接触面积」", r.hasRealArea === false);
  check("不再退回几何判定（areaFellBackToGeom 恒 false）", r.areaFellBackToGeom === false);
  check("代理信号已启用且有值", r.spreadProxy > 0, `代理=${Math.round(r.spreadProxy)}`);
  check("密集铺开的手掌在 area 模式下成立", r.ok === true,
    `代理=${Math.round(r.spreadProxy)} 阈值=${r.spreadThreshold}`);
  // 对照：同一组点若同时跑 contacts，结论应一致但走的是另一条路径
  const c = judgePalm(contacts, { ...OPTS, mode: "contacts" });
  check("对照组 contacts 同样成立（两条路径独立）", c.ok === true);
}

console.log("\n== 6. both 的 and / or 组合语义 ==");
{
  // 触点小 → 面积不达标；散布大 → 几何达标 ⇒ and=false / or=true
  const contacts = palmContacts(12);
  const andR = judgePalm(contacts, { ...OPTS, mode: "both", bothMode: "and" });
  const orR = judgePalm(contacts, { ...OPTS, mode: "both", bothMode: "or" });
  console.log(`     几何=${andR.geomOk} 面积=${andR.areaOk}（接触面积=${andR.contactArea}）`);
  check("and：两者都达标才算", andR.ok === (andR.geomOk && andR.areaOk), `ok=${andR.ok}`);
  check("or：任一达标即可", orR.ok === (orR.geomOk || orR.areaOk), `ok=${orR.ok}`);
}

console.log("\n== 7. pickContacts 的边界：空集合 ==");
{
  const p = pickContacts([], 12);
  check("空集合不触发兜底、不报错", p.fellBack === false && p.used.length === 0);
}

console.log("\n== 8. 🔴 教室机实测三种情形：单根手指 / 单点手掌 / 多点手掌 ==");
{
  // 背景（2026-10-11 实机反馈）：希沃红外一体机**有时把整只手掌识别成一个大触点**
  // （不是 5~6 个小点）。旧版两条判据在这种情形下**都识别不了**：
  //   · 并发点数：要 5 个触点，而只有 1 个 → 必然 false
  //   · 面积：要求 used.length >= 2 → 同样被卡住
  // 而"面积和"对多触点又天然分不清手指与手掌（4 根 30×35 的手指合计 4200 > 1200）。
  // 本组用例把"该触发的触发 / 不该触发的不触发"钉死。
  const oneBig = (w, h) => [{ x: 600, y: 500, w, h, pressure: 0.5 }];
  const fingers = (pts, w = 30, h = 35) =>
    pts.map(([x, y]) => ({ x, y, w, h, pressure: 0.4 }));

  // — 单根手指：一律不得触发（任何模式）
  for (const [label, wh] of [
    ["细指 20x22", [20, 22]],
    ["中指 30x35", [30, 35]],
    ["粗指 45x50", [45, 50]], // 面积 2250，最接近门槛的手指
  ]) {
    const cs = oneBig(wh[0], wh[1]);
    const a = judgePalm(cs, { ...OPTS, mode: "area" });
    const c = judgePalm(cs, { ...OPTS, mode: "contacts" });
    check(`单根手指（${label}）不被判成手掌`, a.ok === false && c.ok === false,
      `area=${a.ok} contacts=${c.ok} 面积=${a.contactArea}`);
  }

  // — 单点手掌：area 模式**必须**能触发（这正是旧版失效的那一类）
  for (const [label, wh] of [
    ["小手掌 60x80", [60, 80]],
    ["大手掌 140x200", [140, 200]],
  ]) {
    const cs = oneBig(wh[0], wh[1]);
    const a = judgePalm(cs, { ...OPTS, mode: "area" });
    check(`单点手掌（${label}）area 模式可触发`, a.ok === true,
      `ok=${a.ok} 面积=${a.contactArea}`);
    // 且 contacts 模式仍不该触发（只有 1 个触点）—— 证明两条判据真的不同
    const c = judgePalm(cs, { ...OPTS, mode: "contacts" });
    check(`单点手掌（${label}）contacts 模式不触发（判据确实独立）`, c.ok === false);
    // 尺寸：单点无多点可拟合，橡皮短边必须取自接触框而不是 0
    const e = estimatePalmCircle(cs, 1);
    const expectShort = Math.round(Math.sqrt(wh[0] * wh[1]));
    check(`单点手掌（${label}）能算出橡皮尺寸`, !!e && Math.abs(e.short - expectShort) <= 2,
      `short=${e && e.short} 期望≈${expectShort}`);
  }

  // — 多根手指：面积"和"不得把它们当手掌
  {
    const cs = fingers([[250, 350], [450, 330], [620, 400], [380, 520]]);
    const a = judgePalm(cs, { ...OPTS, mode: "area" });
    check("4 根分散手指不被 area 判成手掌（每点面积都太小）", a.ok === false,
      `ok=${a.ok} 每点最小面积应 < 2400 门槛`);
  }

  // — 多点手掌（每点都够大）：area 与 contacts 都该触发
  {
    const cs = [[200, 200], [320, 215], [430, 205], [255, 320], [390, 330]].map(
      ([x, y]) => ({ x, y, w: 55, h: 58, pressure: 0.5 }),
    );
    const a = judgePalm(cs, { ...OPTS, mode: "area" });
    const c = judgePalm(cs, { ...OPTS, mode: "contacts" });
    check("多点手掌 area 模式可触发", a.ok === true, `ok=${a.ok}`);
    check("多点手掌 contacts 模式可触发", c.ok === true, `ok=${c.ok}`);
  }

  // — 退化屏（w/h 恒 1，用压力估算）：area 改走"触点散布代理"
  {
    const est = [[200, 200], [320, 215], [430, 205], [255, 320], [390, 330]].map(
      ([x, y]) => ({ x, y, w: 4, h: 4, pressure: 0.35, sizeEstimated: true }),
    );
    const a = judgePalm(est, { ...OPTS, mode: "area" });
    check("退化屏：area 走散布代理并可触发手掌", a.ok === true,
      `ok=${a.ok} 代理=${Math.round(a.spreadProxy)} 阈值=${a.spreadThreshold}`);
    check("退化屏：如实标记 hasRealArea=false", a.hasRealArea === false);
    // 两根手指铺得很开时不该触发代理
    const two = [[300, 400], [620, 420]].map(([x, y]) => ({
      x, y, w: 4, h: 4, pressure: 0.3, sizeEstimated: true,
    }));
    const t = judgePalm(two, { ...OPTS, mode: "area" });
    check("退化屏：两根分散手指不触发代理", t.ok === false,
      `ok=${t.ok} 代理=${Math.round(t.spreadProxy)}`);
    // 同一处的抖动（挤成一团）代理值必须为 0
    const jit = [[500, 500], [503, 502], [498, 505], [502, 499]].map(([x, y]) => ({
      x, y, w: 4, h: 4, pressure: 0.3, sizeEstimated: true,
    }));
    const j = judgePalm(jit, { ...OPTS, mode: "area" });
    check("退化屏：同一点抖动被代理信号归零", j.spreadProxy === 0 && j.ok === false,
      `代理=${j.spreadProxy}`);
  }
}

console.log(`\n合计：通过 ${pass}，失败 ${fail}`);
process.exit(fail ? 1 : 0);
