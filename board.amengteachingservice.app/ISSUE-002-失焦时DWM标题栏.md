# ISSUE-002：无边框窗口意外显示「Windows 2000 式左→右渐变」标题栏

> 排查日期：2026-10-24（当晚修订 v2）｜ 架构：Tauri 2 + tao 0.35.3 ｜ 状态：**机制已在 tao 源码级闭环，修复分层方案已给出**

## 现象

- **dock（悬浮球工具栏）失去焦点时**，顶部出现一条 **Windows 2000 风格左→右渐变**（横向线性渐变）标题栏，文字 `AmengBoard Dock`，常驻。
- **ink（批注层）有时突然复现** `AmengBoard Ink` 同款渐变栏，时机不固定。
- exitorb 10-15 的实机描述同源：「蓝→天蓝渐变、Win98 样式但更浅」。
- 用户判断：大部分无边框窗口都存在此问题。**审计属实（见 §2.4）。**

## ⚠️ v2 核心修订：那条栏不是 DWM 画的，是 GDI 经典绘制

**v1 及此前所有轮排查（含技能档案）共享一个未经检验的假设：那条栏是 DWM 合成的现代标题栏。用户对「渐变」的澄清推翻了它。**

- Win11 DWM 现代标题栏：**纯色**（强调色/Mica/Acrylic），不渐变；
- **左→右线性渐变 = GDI 经典主题绘制**（`DrawCaption` 的 `DC_GRADIENT`），Win2000/XP 观感；
- 激活=蓝渐变、失焦=灰渐变。v1 文档把「失焦变色」误读为 Win11 变色动画——实际是 DefWindowProc 用**非激活渐变色重画**了同一条 GDI 栏。

**先判绘制路径，再谈修法**——两条路径的可用手段完全不同，此前把两路手段混着试，是这个问题「久治不愈」的元凶之一。

---

# Part I：机制（tao 0.35.3 源码级闭环）

## 1.1 tao 的无边框实现：只堵空间，不堵绘制

tao 源码（`~/.cargo/registry/src/index.crates.io-.../tao-0.35.3/src/platform_impl/windows/`）：

**① `window_state.rs` `to_window_styles()`（约 241-245 行）——样式位无条件带框：**

```rust
style |= WS_CAPTION | WS_CLIPSIBLINGS | WS_SYSMENU;   // 顶层窗口无条件，不看 decorations
```

任何 `set_window_flags` → `apply_diff()` → `SetWindowLongW(GWL_STYLE)` + `SWP_FRAMECHANGED`，都会把这三个位写回。触发面（tauri API 一调就中）：切穿透、置顶、改尺寸、`set_focus`、`show`、`set_skip_taskbar`……（tauri 侧 `set_ignore_cursor_events` 必中，本项目启动自检就在调它）。

**② `event_loop.rs:2124` / `window.rs:1389` 的 `WM_NCCALCSIZE`——客户区吞掉全部 NC 空间：**

```rust
if wparam == 0 || window_flags.contains(MARKER_DECORATIONS) {
    DefWindowProc(…)            // decorations=true：让出 NC 区
} else {
    …
    return LRESULT(0);          // decorations=false：全客户区，无 NC 空间
}
```

这是 Chromium/Electron 式 frameless：**保留 `WS_CAPTION`（换取系统完整窗口行为）+ `NCCALCSIZE` 返回 0（视觉无框）**。

**③ 暗坑在此**：DWM 现代标题栏需要 NC 空间才能画（被②屏蔽，所以平时看不见栏）；但带 `WS_CAPTION` 的窗口收到 **`WM_NCACTIVATE`（激活/失焦）** 时，`DefWindowProc` 会走 **GDI 经典兜底绘制**，`DrawCaption` 拿全窗 DC 把标题栏画在窗口顶部——**NC 计算被吞也照画，直接画在客户区上**，且 `DC_GRADIENT` 默认就是左→右渐变。

## 1.2 完整因果链

```
tao apply_diff 写回 WS_CAPTION（任何窗口操作可触发，时机不可控）
        ↓
窗口收到 WM_NCACTIVATE（点击激活 / 失焦 / 见 1.3 的隐藏触发源）
        ↓
DefWindowProc 走 GDI 经典路径 → DrawCaption 画左→右渐变栏（落在客户区顶部）
        ↓
此后：
  · 看门狗 strip_caption 剥掉 WS_CAPTION → 防住「下一次」绘制
  · 但已落屏的 GDI 像素不会自己消失 → 样式位读出来是「干净」的，画面却画着栏
  · 失焦再来一次 WM_NCACTIVATE → DefWindowProc 重画成非激活渐变（灰）→ 栏常驻变色
        ↓
唯一可靠的擦除：整窗强制重绘（RedrawWindow），让客户区内容盖掉 GDI 像素
```

## 1.3 隐藏触发源（v2 新发现，ink「突然复现」的头号嫌疑）

tao `dark_mode.rs:181-193`：系统**主题/深色模式切换**时，tao 会主动执行

```rust
DefWindowProcW(hwnd, WM_NCACTIVATE, …);   // 投两次 WM_NCACTIVATE 强制重画标题栏
```

也就是说：**系统深浅色切换、夜间模式定时、壁纸自动换色都可能让 tao 亲手把 WM_NCACTIVATE 投到窗口上** → 只要此刻样式位恰好带 WS_CAPTION（在写回与剥除之间），渐变栏当场落屏。ink「没人碰它也突然冒栏」与此高度吻合。

## 1.4 该模型对全部历史怪象的统一解释（v1 无法解释的）

| 历史实测怪象 | v2 解释 |
|---|---|
| GWL_STYLE 干净（无 CAPTION）+ 客户区=窗口矩形，画面却画着栏 | **GDI 像素残留**。时序：写回→画栏→剥位（防下次）→像素留屏。探针恰在「已剥未重绘」窗口里读样式 |
| 事后剥样式位/SWP_FRAMECHANGED 全部无效 | 剥位只防下次绘制，不擦已画像素 |
| 剥 `WS_SYSMENU` + FRAMECHANGED 时「标题栏当场消失」（win32.rs:308 旧实测） | FRAMECHANGED 触发 NC 重算+重绘，DefWindowProc 用「无栏绘制」覆盖了旧像素——原理同 RedrawWindow，当时误归因给 SYSMENU |
| 拦 `WM_NCPAINT` 无效 | 栏画在 `WM_NCACTIVATE` 的 DefWindowProc **内部**（同步绘制，不依赖后续 WM_NCPAINT），拦 NCPAINT 拦不到它 |
| `WM_NCACTIVATE(FALSE)` 后栏不消失、只从活动色变灰 | DefWindowProc 收到 FALSE 用非激活渐变**重画**——正是用户看到的失焦渐变 |
| `RedrawWindow` 有效且零代价 | 强制整窗+子窗口同步重绘，客户区内容盖掉 GDI 像素 |
| 栏是「Win2K 左→右渐变」 | `DrawCaption` + `DC_GRADIENT` 的经典观感，实锤 GDI 路径 |
| ink 带 `WS_EX_LAYERED`（穿透态）时被分层合成「挡住」，摘掉 LAYERED 才显形 | 分层窗口内容走重定向表面，GDI 栏被分层合成管线处理；摘除瞬间切回直接合成，已画内容显形 |

---

# Part II：回答「现有解决方式是不是错的？」

**判决：方向不算错，但层级错了——它在追着像素跑，而机制的开关在更上游。**

现有方案 = ①看门狗剥样式位（防下次绘制）+ ②事后 RedrawWindow 连擦 8 次竞速（擦已画像素）+ ③前后台边沿检测补擦。这套是**症状管理**：

- 写回源（tao ①）和绘制触发（WM_NCACTIVATE ③）都不可控，只能两头追；
- 擦除有 200ms×8 竞速窗口 + 1.5s 轮询兜底，慢机器/慢时机就漏 → 「有时复现」；
- **覆盖靠名单**：名单漏一个窗口，那个窗口就裸奔——dock、ai 就是这么漏的（名单维护成本随窗口数线性增长，10-15 的 exitOrb、10-11 的 pptWait 都是事后补的）。

真正分层的方案（Part III），其中 ③④ 正是「mountvol 式」的。

---

# Part III：修复方案（分层，含 mountvol 式候选）

## 3.1 既有缺口的补齐（P0，照抄 exitorb 模式，零风险）

1. `dock.js` 补 `scheduleCaptionRefresh`（pointerdown + `onFocusChanged(blur)` 失焦立即擦）；
2. `"dock"`、`"ai"` 加进 `PURE_OVERLAYS`（lib.rs:4485）与 `LAYERS`；
3. `set_click_through` 里补一次 `refresh_caption`（摘 LAYERED 瞬间）。

## 3.2 时序正解：把擦除搬进 wndproc，消灭竞速（P1）

现在的竞速（前端叫一声 → 后端 200ms 连擦 8 次）本质上是在猜 GDI 的落笔时机。**冷门但零竞态的做法**：子类化窗口过程，`WM_NCACTIVATE` **先让原过程跑完（画完），紧接着在同一消息处理内同步 `RedrawWindow`**——画完的下一微秒就擦，时序必然正确，不需要任何猜测：

```rust
// 子类化 wndproc 内：
if msg == WM_NCACTIVATE {
    let r = CallWindowProcW(orig, hwnd, msg, wparam, lparam);  // DefWindowProc 画完栏
    RedrawWindow(Some(hwnd), None, None,
                 RDW_FRAME | RDW_INVALIDATE | RDW_UPDATENOW | RDW_ALLCHILDREN); // 立刻擦
    return r;   // 返回值语义不变（TRUE），激活状态机不受影响
}
```

- 与已死的「拦 WM_NCACTIVATE 返回 FALSE」路线的本质区别：**状态照常更新，只是画完就擦**；
- 2026-10-02 守卫停用的教训需要修正：当时破坏激活状态机的是拦 `WM_MOUSEACTIVATE` / `WM_NCACTIVATE`(改返回值) 的版本；现存的 `no_caption_wndproc`（只拦 WM_NCPAINT）有被连坐的嫌疑——本方案甚至不用拦任何消息，只是「事后追加一次重绘」；
- 装上它之后，看门狗的边沿检测、前端 8 连擦全部降级为兜底。

## 3.3 物理防：`SetWindowRgn` 裁掉顶部（P2，mountvol 式）

技能档案实测过「SetWindowRgn 有效，但把 punch_hole 的洞填掉了」——**当时因为怕丢洞而放弃，其实是把正解误杀了**。项目本来就重度使用 `SetWindowRgn`（punch_hole）：区域 = `full − hole` 本来就在维护，**再减掉顶部一条 `(0,0,w,32)`**，GDI/DWM 就物理上画不出标题栏（区域外不渲染）。挖洞与防栏合成同一操作，无额外代价。副作用（区域窗口不走 DWM 圆角）对覆盖层无关紧要。

## 3.4 根治：`[patch.crates-io]` 修 tao 一行（P3，mountvol 式）

写回源是 tao `window_state.rs:241-245` 的**三行无条件样式**。Rust 生态的标准做法：

```toml
# Cargo.toml
[patch.crates-io]
tao = { git = "https://gitee.com/你的fork/tao" }   # 或 path = "../tao-fork"
```

fork 里改一处：

```rust
// window_state.rs to_window_styles()
if self.contains(WindowFlags::MARKER_DECORATIONS) {
    style |= WS_CAPTION | WS_CLIPSIBLINGS | WS_SYSMENU;   // 只有带装饰才加框
}
```

写回源消失 → `WM_NCACTIVATE` 到来时样式位本来就没有 `WS_CAPTION` → GDI 经典路径**根本不会启动**。看门狗、擦除、竞速全部退休。风险：fork 跟随上游升级的成本（对一行 patch 而言可忽略）；顺手可以给 tauri-apps/tao 提 PR/issue 附上本项目取证。

## 3.5 诊断三件套（mountvol 式冷门命令）

| 手段 | 用途 | 冷门点 |
|---|---|---|
| `DwmGetWindowAttribute(hwnd, DWMWA_NCRENDERING_POLICY=2, …)` | 读窗口当前 DWM NC 渲染策略，验证「DWM 不管 NC → 走 GDI」的分岔 | 人人知道 Set，几乎没人知道能 Get |
| 截图条带做**列均值线性回归** | 每列 RGB 均值对 x 做线性拟合，R² > 0.98 = 左→右线性渐变 = **实锤 GDI `DrawCaption`** | 比目视可靠，可自动化进探针 |
| `SendMessageW(hwnd, WM_NCACTIVATE, 1, 0)` 后立刻截图 | 无需真鼠标，单消息复现绘制路径 | 现有 focus_probe 已有雏形，方向改为「先 SendMessage 再连拍」 |

---

# Part IV：复现与验证设计（更新）

1. **绘制路径实锤（最优先）**：复现出栏后截顶部 34px 条带，跑列均值线性回归（3.5）。线性渐变 → GDI 路径定案，本 v2 文档的修复分层成立；若不是渐变 → 回到 v1 的 DWM 路径假说。
2. **dark_mode 触发复现**：手动切系统深色模式（设置→个性化→颜色），观察 ink 是否冒栏。中了就实锤 1.3 的隐藏触发源。
3. **dock 失焦最小复现**：`SetForegroundWindow(dock)` → `SetForegroundWindow(别的)` → 连拍 dock 顶部。修复前后各跑一轮作对照。
4. **3.2 的 A/B**：装「WM_NCACTIVATE 后补擦」的 wndproc 前后，用 `SendMessage(WM_NCACTIVATE)` 单消息注入对比栏是否落屏。
5. 日志判据不变：`grep "标题栏看门狗"`；修复后 `dock 进入/离开前台` 行应开始出现。

---

# Part V：死路清单（v2 重新注解为什么死）

| 手段 | 结果 | v2 注解 |
|---|---|---|
| 拦 `WM_MOUSEACTIVATE`→MA_NOACTIVATE | ❌ 炸 WebView2/模态循环 | 阻止激活本身，功能代价，不碰 |
| 拦 `WM_NCACTIVATE` 返回 FALSE | ❌ 破坏激活状态机 | 阻止的是「状态更新」，画不画拦不住；3.2 改为「放行+事后擦」绕开此坑 |
| 拦 `WM_NCPAINT` 返回 0 | ❌ 拦不住 | 栏画在 WM_NCACTIVATE 内部，不依赖 NCPAINT |
| 事后剥样式位 | ❌ | 防下次不擦已画像素 |
| `DwmSetWindowAttribute`（CAPTION_COLOR/BORDER_COLOR/backdrop…） | ❌ | 那条栏不归 DWM 属性管（GDI 路径） |
| `DwmExtendFrameIntoClientArea(0,0,0,0)` / `SetWindowTheme("")` | ❌ | 同上 |
| 运行期 `WS_EX_NOACTIVATE` | ❌ | 只在建窗时生效；且跨进程子窗口点击照样激活 |
| `SW_HIDE + SW_SHOWNOACTIVATE` | ⚠️ 能擦 | 框架重建副作用大，且污染 A/B 实验 |
| —— 以下 v2 新增 —— | | |
| `DWMWA_NCRENDERING_POLICY=DISABLED` 想「关掉 DWM 画栏」 | ❌ 方向反了 | 本来就没走 DWM；关了反而更依赖 GDI 兜底 |
| 指望升级 tao 版本自动修复 | ❓ | tao 0.35.3 仍是 `style |= WS_CAPTION` 无条件写法，上游未修（动手前可再查最新 changelog） |

---

## 附：v1 的结论中仍然成立的部分

- dock/ai 是两个无擦除覆盖的裸奔窗口（`PURE_OVERLAYS` 漏 dock 的「过度泛化」分析成立）；
- 全家族窗口覆盖审计表成立（lib.rs:4485 `PURE_OVERLAYS` / 4494 `LAYERS` 两份名单的现状）；
- P0 补齐清单（3.1）不变；
- 「失焦边沿检测双向擦除」的必要性成立（失焦重画非激活渐变那条路径）；
- v1 的复现设计（dock 失焦三步法、日志判据）并入 Part IV。
