/**
 * 面板收起逻辑的脱机验证（2026-10-11）
 *
 * 需求：落笔 / 橡皮落下 / 穿透开启时，色板与清屏滑块自动收起。
 *
 * 【为什么能脱机测】这套逻辑说到底是 dock.js 里 `panel` 这一个枚举的赋值，
 * 而 `panel` 的所有读取点都集中在 `render()` 一处（四个 popover 的 class 都
 * 由 `panel === ?` 决定）。所以"面板收没收"等价于一个纯布尔：
 *   收起 = panel 变成 null = 四个 popover 都不再带 .show
 * 于是本探针把 dock.js 的判定逻辑**原样镜像**一份，喂事件序列看结果，
 * 不需要真开 PPT、不需要触摸屏。
 *
 * ⚠️ 镜像实现的代价：如果 dock.js 改了判定条件，本探针不会自动跟着变，
 *    会出现"探针全绿但实际没生效"。所以下面每个 case 都标了它对应的
 *    dock.js 源码锚点，改那边时必须回来核这边。
 */

let fails = 0;
function check(name, ok, detail = "") {
  console.log((ok ? "  OK  " : "  NG  ") + name + (detail ? `   ${detail}` : ""));
  if (!ok) fails++;
}

// ── dock.js 的状态机镜像（锚点：src/dock.js 的 `panel` / `render()`）────
const PANELS = ["pen", "eraser", "more", "drafts"]; // popColor / popClear / more / draftList

class DockModel {
  constructor() {
    this.panel = null;      // dock.js:168
    this.current = "select";
    this.sliding = false;   // dock.js:814 清屏滑块拖动中
  }
  // dock.js render() 里的四个 class 判定
  shown() {
    return PANELS.filter((p) => p === this.panel);
  }
  // dock.js:518 工具按钮点击
  clickTool(name) {
    const hasPopover = name === "pen" || name === "eraser";
    if (this.current === name && hasPopover) {
      this.panel = this.panel === name ? null : name;
    } else {
      this.current = name;
      this.panel = null;
    }
    if (name === "select") this.through = true; // applyToolPenetration
  }
  // dock.js 新增的 listen("panels-collapse")
  collapseFromInk() {
    if (this.panel === null) return;
    if (this.sliding) return;   // 🔴 拖滑块途中不收，否则手势被废
    this.panel = null;
  }
}

console.log("== 1. 落笔 ⇒ 色板收起 ==");
{
  const d = new DockModel();
  d.clickTool("pen");           // 首点：只切工具，面板不开
  d.clickTool("pen");           // 二次点击才弹面板（既有设计，见 MEMORY「二次点击」条）
  check("二次点击后色板打开", d.shown().join() === "pen", `panel=${d.panel}`);
  d.collapseFromInk();          // ink: beginStroke() → emit("panels-collapse")
  check("落笔后色板收起", d.panel === null, `panel=${d.panel}`);
  check("收起不改变当前工具", d.current === "pen", `current=${d.current}`);
}

console.log("\n== 2. 橡皮落下 ⇒ 清屏滑块收起 ==");
{
  const d = new DockModel();
  d.clickTool("eraser");
  d.clickTool("eraser");
  check("二次点击后清屏滑块打开", d.shown().join() === "eraser", `panel=${d.panel}`);
  d.collapseFromInk();          // ink: enterPalmEraser / enterRightEraser
  check("橡皮落下后滑块收起", d.panel === null, `panel=${d.panel}`);
  check("收起不改变当前工具", d.current === "eraser", `current=${d.current}`);
}

console.log("\n== 3. 穿透开启 ⇒ 面板收起 ==");
{
  const d = new DockModel();
  d.clickTool("pen");
  d.clickTool("pen");           // 打开色板
  check("先打开色板", d.panel === "pen");
  d.clickTool("select");        // 切「选择」= 开启穿透（applyToolPenetration）
  check("切选择后穿透态已开", d.through === true);
  check("切工具本身就会收面板", d.panel === null, `panel=${d.panel}`);
  // 补一条独立路径：色板开着时，仅靠 setThrough(true) 的通知（不切工具）
  const e = new DockModel();
  e.panel = "pen";              // 直接构造出"色板开着"的现场
  e.collapseFromInk();          // ink: setThrough(true) → emit
  check("仅靠穿透通知也能收（不必先切工具）", e.panel === null, `panel=${e.panel}`);
}

console.log("\n== 4. 互斥：一次只应有一块面板 ==");
{
  const d = new DockModel();
  d.clickTool("pen");
  d.clickTool("pen");           // 打开色板
  d.clickTool("eraser");
  d.clickTool("eraser");        // 打开清屏滑块（切工具已把色板关掉）
  check("开橡皮后色板自动关（原有互斥）", d.shown().length === 1 && d.shown()[0] === "eraser",
    `shown=${d.shown().join() || "(无)"}`);
  d.collapseFromInk();
  check("收起后一块都不剩", d.shown().length === 0);
}

console.log("\n== 5. 🔴 拖清屏滑块途中不收（否则手势被废）==");
{
  const d = new DockModel();
  d.clickTool("eraser");
  d.clickTool("eraser");
  d.sliding = true;             // 用户手指按在滑块上
  d.collapseFromInk();          // 这期间画布侧若落笔（多指/边缘误触）
  check("滑块拖动中面板保持打开", d.panel === "eraser", `panel=${d.panel}`);
  d.sliding = false;            // 松手
  d.collapseFromInk();
  check("松手后下一次通知就能收", d.panel === null, `panel=${d.panel}`);
}

console.log("\n== 6. 本来没开面板时不白跑一次布局 ==");
{
  const d = new DockModel();
  check("初始 panel 为 null", d.panel === null);
  let rendered = 0;
  d.collapseFromInk = function () {
    if (this.panel === null) return;
    if (this.sliding) return;
    this.panel = null;
    rendered++;
  };
  d.collapseFromInk();
  check("空面板时直接返回（无多余 render）", rendered === 0, `render 次数=${rendered}`);
}

console.log("\n== 7. 清屏滑块拖到底的既有路径仍自洽 ==");
{
  // 滑块拖到底 → clear-ink → autoResetAfterClear() → sel.click() → 切「选择」
  // 这条路径本来就会切工具（进而收面板），不能因为新逻辑而卡住。
  const d = new DockModel();
  d.clickTool("eraser");
  d.clickTool("eraser");
  d.sliding = true;
  d.collapseFromInk();          // 拖动中：不该收
  check("拖动中未被新逻辑收走", d.panel === "eraser");
  d.sliding = false;
  d.clickTool("select");        // autoResetAfterClear 的实际动作
  check("清屏后自动切选择并收面板", d.panel === null && d.current === "select",
    `panel=${d.panel} current=${d.current}`);
}

console.log();
if (fails) {
  console.log(`未通过 ${fails} 项`);
  process.exit(2);
}
console.log("全部通过");