/**
 * 主题色与明暗的应用逻辑（工具栏和设置窗口共用）。
 *
 * 为什么要单独一个文件：dock 和 settings 两个窗口都要改主题，
 * 各写一份的话，迟早有一天两边算出来的颜色不一样
 * （比如一个记得重算淡染底、另一个忘了）。
 */

/** 默认设置。后端 settings.json 缺失 / 损坏时也是这套值，两边保持一致。 */
export const DEFAULT_SETTINGS = {
  accent: "#1D9E75",
  theme: "light",
  /** 自动冻结：关闭穿透（开始批注）的瞬间自动抓一帧屏幕当底图。不再启动时冻结。 */
  autoFreeze: false,
  /** 每次展开（打开）悬浮球时，强制切回穿透模式。
   *  收起态始终是穿透（让路），这个开关管的是「展开瞬间」是否也先让路；
   *  之后用户选「笔 / 橡皮」仍会切回可书写，符合「打开先让路、再选工具开写」的直觉。 */
  autoThrough: true,
  /** 显示批注层上的状态调试窗（#hud：live / 穿透状态 / 笔画数等）。
   *  默认 false —— 调试窗只在开发期有用，生产环境不该默认露给用户。 */
  showDebug: false,
  /** 工具栏自动置底：开启后工具栏钉在屏幕底部中央（类似希沃白板），
   *  而不是悬浮球右上角。底部模式不显示「更多」按钮。立即生效。 */
  dockBottom: false,
  /** PPT 放映时是否隐藏主工具栏（含悬浮球），只保留底部翻页底栏。
   *  默认 false —— 放映时工具栏与翻页底栏都显示；开启则只留翻页底栏。立即生效。 */
  pptHideToolbar: false,
  /** PPT 放映时工具栏置底策略（三态）：
   *  "on"      = 进入放映强制置底（退出还原）
   *  "off"     = 进入放映强制不置底（退出还原）
   *  "inherit" = 完全跟随「工具栏自动置底」开关，放映时不干预 */
  pptDockBottom: "inherit",
  /** 工具栏 / 悬浮球缩放比例，单位 %，范围 50–200。300% 一体机上需要调小。 */
  toolbarScale: 100,
  /** AI 面板缩放比例，单位 %，范围 50–200。 */
  aiScale: 100,
  /** 手掌判定阈值：并发触点数达到此值且包围盒够大，才判为「手掌 → 大橡皮」。
   *  红外屏差异大，教室机需真机标定，故放在设置里可调（默认 5，范围 3–10）。 */
  palmContacts: 5,
  /** 手掌「探测方式」（旧字段，保留兼容）：multi = 并发点数+几何；area = 接触面积。 */
  palmDetect: "multi",
  /** 橡皮监测方式规则集（R2）：area = 接触面积；contacts = 并发点数；both = 两者兼具。 */
  eraserDetect: "contacts",
  /** both 模式下两信号的关系：and = 同时满足；or = 满足其一。 */
  bothMode: "and",
  /** 手掌触发大小，单位 %（10–250）。100% = 出厂参考面积 3600 px²。
   *  调大 = 更难判成手掌（小手掌不容易误触发大橡皮）；调小 = 更容易触发。
   *  两种探测方式共用这一个系数：multi 比「包围盒面积」，area 比「接触面积之和」。 */
  palmSizePct: 100,
  /** 橡皮二次缩放，单位 %（30–250）。100% = 橡皮短边严格等于拟合圆直径。
   *  生成后再乘一次，用来把"手掌那么大"的橡皮调成顺手的大小。 */
  eraserGain: 100,
  /** 橡皮中心相对拟合圆圆心的偏移（px，-150~150）。0 = 正对掌心。 */
  eraserDx: 0,
  eraserDy: 0,
  /** 最小触点有效尺寸（单位 px，0–200）。低于此值的触点视为伪触点/噪声。
   *  它是**全局去噪层**：无论选「并发点数 / 接触面积 / 两者兼具」哪种监测方式，
   *  都先过此阈值——低于它的抖动小点不计入并发点数、不进包围盒、也不进接触面积求和。
   *  这就是「最小触点尺寸」与「多点并发」共存的基础：教室机先开调试窗看实机触点大小，
   *  再把此值设到"正常手指/手掌的最小值"即可去噪，且不影响任何监测方式的手感。 */
  minTouchSize: 12,
  /** 语音识别引擎：auto = 按已安装模型自动选；sensevoice = 高精度（加载慢）；
   *  vosk = 轻量，低配机回退。后端 read_cfg 读 speechEngine 键，缺省回落 auto。 */
  speechEngine: "auto",
  /** 降噪（GTCRN 语音增强）。抑制空调/风扇等稳态噪声，对人声干扰效果有限。
   *  默认开；若真机发现降噪后准确率反而下降（极低 SNR 过度抑制），关掉即可。
   *  后端 read_cfg 读 speechDenoise 键。 */
  speechDenoise: true,
  /* ── AI 面板的配置不在这里 ──
   *  它走**分离式配置**，由后端 ai_chat 直接读文件：
   *    `<数据目录>\ai\config.toml`  接口地址 / 模型 / 接口形态（非敏感）
   *    `<数据目录>\ai\auth.json`    密钥（敏感，便于单独替换或排除出安装包）
   *  两个文件首次运行时自动生成，默认 DeepSeek + deepseek-flash，开箱即用。
   *  刻意不在 DEFAULT_SETTINGS 里留副本：否则设置窗口一保存就会把它们
   *  写进 settings.json，变成一份会和 config.toml 打架的陈旧配置。 */
};

/** 主题色预设：够用就好，不做取色器——红外屏上拖色彩盘很难点准 */
export const ACCENTS = [
  "#1D9E75",
  "#185FA5",
  "#7C5CFF",
  "#D4537E",
  "#EF9F27",
  "#E24B4A",
];

/** 按倍率压暗（ratio < 1 越暗） */
export function shade(hex, ratio) {
  let c = String(hex).replace("#", "");
  if (c.length === 3) c = c.split("").map((x) => x + x).join("");
  const num = parseInt(c, 16);
  const to = (v) =>
    Math.max(0, Math.min(255, Math.round(v * ratio))).toString(16).padStart(2, "0");
  return `#${to((num >> 16) & 255)}${to((num >> 8) & 255)}${to(num & 255)}`;
}

/** 两色混合，t 是前一色所占比例 */
export function mix(hexA, hexB, t) {
  const parse = (h) => {
    const num = parseInt(String(h).replace("#", ""), 16);
    return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
  };
  const a = parse(hexA);
  const b = parse(hexB);
  const to = (i) => Math.round(a[i] * t + b[i] * (1 - t)).toString(16).padStart(2, "0");
  return `#${to(0)}${to(1)}${to(2)}`;
}

/**
 * 把主题色写进 CSS 令牌。
 * 悬停 / 按下 / 淡染底都由主色算出来，不用手填三四个色值——
 * 换主题色因此只需要改 --accent 一处。
 */
export function applyAccent(hex, theme) {
  const root = document.documentElement;
  root.style.setProperty("--accent", hex);
  root.style.setProperty("--accent-hover", shade(hex, 0.86));
  root.style.setProperty("--accent-press", shade(hex, 0.74));
  // 淡染底要贴着当前明暗走，否则深色模式下会亮得刺眼
  root.style.setProperty(
    "--accent-soft",
    mix(hex, theme === "dark" ? "#2C2C2C" : "#FFFFFF", 0.16)
  );
}

/** 切换明暗：CSS 里已有 [data-theme="dark"] 覆盖块，这里只负责挂属性 */
export function applyTheme(settings) {
  document.documentElement.dataset.theme =
    settings && settings.theme === "dark" ? "dark" : "light";
  // 淡染底依赖明暗，所以换明暗后主题色要重算一遍
  applyAccent((settings && settings.accent) || DEFAULT_SETTINGS.accent, settings && settings.theme);
}
